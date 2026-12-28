import type postgres from 'postgres'
import { qualifiedTableName, schemaName, sql } from './db.js'
import { setSampleTarget } from './indexes.js'

/**
 * Gives a collection's empty pages back to the disk while it keeps being read and saved. The rows
 * are copied into a new table in the order most reads want them, a trigger notes the id of every
 * row saved meanwhile, those rows are copied again, and the two tables trade names under a lock of
 * a few milliseconds.
 *
 * Everything a shrink creates has a fixed name in the collection's schema, so whatever a crash
 * leaves is found and dropped by name (dropLeftovers) and the shrink starts over. Until the names
 * are traded, the collection's own table is only read.
 *
 * A repeatable-read transaction that took its snapshot before the trade and first touches the table
 * after it would see no rows, so those transactions lock the table before their snapshot.
 */

type Conn = postgres.ReservedSql<{}>
type Part = { oid: string; kind: 'index' | 'statistics'; name: string; primary: boolean; definition: string }

const PREFIX = '_ezbase_shrink'
const BATCH_ROWS = 1024
const RETRY_MS = 5_000
/** The most saves the trade catches up with while it holds the lock. */
const LAST_ROWS = 2_000
/** A condition that is always true and rests 20 ms every 1,000 rows or so: reading a whole table and sorting its rows at full speed held up saves. */
const PAUSES = `CASE WHEN random() < 0.001 THEN pg_sleep(0.02) IS NOT NULL ELSE true END`
const LOCK_TIMEOUT = '55P03'
const PARTS_CHANGED = 'EZB01'
const BEHIND = 'EZB02'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function namesIn(database: string) {
  const schema = schemaName(database)
  return {
    copy: `${schema}."${PREFIX}"`,
    log: `${schema}."${PREFIX}_log"`,
    old: `${schema}."${PREFIX}_old"`,
    note: `${schema}."${PREFIX}_note"()`,
  }
}

/**
 * Runs statements as one transaction sent in one message, so how long their locks are held never
 * depends on this process. It gives up after 50 ms of waiting for a lock, because everything that
 * comes after it waits too. Returns why it was refused, or null once done. Compiling a small
 * statement would take longer than running it, so the JIT is off.
 */
async function attempt(conn: Conn, statements: string[]): Promise<string | null> {
  try {
    await conn.unsafe(`BEGIN; SET LOCAL lock_timeout = '50ms'; SET LOCAL jit = off; SET LOCAL synchronous_commit = off; SET LOCAL client_min_messages = warning; ${statements.join('; ')}; COMMIT`)
    return null
  } catch (error) {
    await conn.unsafe('ROLLBACK').catch(() => {})
    const code = (error as { code?: string }).code
    if (code === LOCK_TIMEOUT || code === PARTS_CHANGED || code === BEHIND) return code
    throw error
  }
}

async function whenFree(conn: Conn, statements: string[]) {
  while (await attempt(conn, statements)) await sleep(RETRY_MS)
}

/** Whether the setting below may be on. A process killed while it shrank a table left it on, so this starts as true. */
let flushing = true

/**
 * While a shrink runs, every connection hands the pages it writes to the disk at once. Left to the
 * system, hundreds of MB pile up and go out together, and every save waits a second or more. It
 * slows big reads, so it is on for no longer than the shrink. A Postgres of someone else's may not
 * let ezbase change it; a shrink works there too, with slower saves.
 */
async function setFlushing(on: boolean) {
  if (!on && !flushing) return
  const [{ allowed }] = await sql<{ allowed: boolean }[]>`SELECT has_parameter_privilege('backend_flush_after', 'ALTER SYSTEM') AS allowed`
  if (allowed) {
    flushing = true
    await sql.unsafe(`ALTER SYSTEM ${on ? `SET backend_flush_after = '256kB'` : 'RESET backend_flush_after'}`)
    await sql`SELECT pg_reload_conf()`
  }
  flushing = on
}
export const stopFlushing = () => setFlushing(false)

/** Removes what a finished or interrupted shrink left. The trigger goes first: without its log table every save would fail. */
export async function dropLeftovers(database: string) {
  const { copy, log, old, note } = namesIn(database)
  const [left] = await sql<{ any: boolean }[]>`
    SELECT coalesce(to_regclass(${copy}), to_regclass(${log}), to_regclass(${old})) IS NOT NULL OR to_regprocedure(${note}) IS NOT NULL AS any`
  if (!left.any) return
  const conn = await sql.reserve()
  try {
    await whenFree(conn, [`DROP FUNCTION IF EXISTS ${note} CASCADE`])
    await whenFree(conn, [`DROP TABLE IF EXISTS ${old}, ${copy}, ${log}`])
  } finally {
    conn.release()
  }
}

/** A table's indexes and statistics objects. A concurrent build's unfinished copies don't count. */
const partsOf = (table: string) => `
  SELECT i.indexrelid::text AS oid, 'index' AS kind, c.relname::text AS name, i.indisprimary AS primary, pg_get_indexdef(i.indexrelid) AS definition
  FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
  WHERE i.indrelid = '${table}'::regclass AND i.indisvalid AND c.relname !~ '_cc(new|old)[0-9]*$'
  UNION ALL
  SELECT oid::text, 'statistics', stxname::text, false, pg_get_statisticsobjdef(oid)
  FROM pg_statistic_ext WHERE stxrelid = '${table}'::regclass`

/**
 * Gives the copy the indexes and statistics the collection has now, each named after the original's
 * oid. Indexes are built concurrently because an interrupted plain build leaves its file on the disk
 * with nothing pointing to it.
 */
async function matchParts(conn: Conn, database: string, hot: string, copy: string): Promise<Part[]> {
  const schema = schemaName(database)
  const parts = await conn.unsafe<Part[]>(`${partsOf(hot)} ORDER BY oid`)
  const has = await conn.unsafe<Part[]>(partsOf(copy))
  const wanted = new Set(parts.map((part) => `${PREFIX}_${part.oid}`))
  for (const { kind, name, primary } of has) {
    if (wanted.has(name)) continue
    await conn.unsafe(primary ? `ALTER TABLE ${copy} DROP CONSTRAINT "${name}"` : `DROP ${kind} ${schema}."${name}"`)
  }
  const done = new Set(has.map((part) => part.name))
  for (const { oid, kind, primary, definition } of parts) {
    const name = `${PREFIX}_${oid}`
    if (done.has(name)) continue
    await conn.unsafe(kind === 'index'
      ? definition.replace(/^CREATE (UNIQUE )?INDEX .*? USING /, (_, unique = '') => `CREATE ${unique}INDEX CONCURRENTLY "${name}" ON ${copy} USING `)
      : definition.replace(/^CREATE STATISTICS \S+/, `CREATE STATISTICS ${schema}."${name}"`).replace(/ FROM \S+$/, ` FROM ${copy}`))
    if (primary) await conn.unsafe(`ALTER TABLE ${copy} ADD CONSTRAINT "${name}" PRIMARY KEY USING INDEX "${name}"`)
  }
  return [...parts]
}

/** Copies the rows saved since they were last copied, a batch per transaction. */
async function catchUp(conn: Conn, hot: string, copy: string, log: string, rest: (t0: number) => Promise<void>) {
  for (;;) {
    const t0 = performance.now()
    await conn.unsafe('BEGIN')
    let noted: { id: string }[]
    try {
      noted = await conn.unsafe<{ id: string }[]>(`DELETE FROM ${log} WHERE seq IN (SELECT seq FROM ${log} ORDER BY seq LIMIT ${BATCH_ROWS}) RETURNING id`)
      const ids = [...new Set(noted.map((row) => row.id))]
      await conn.unsafe(`DELETE FROM ${copy} WHERE id = ANY($1::text[])`, [ids])
      await conn.unsafe(`INSERT INTO ${copy} SELECT * FROM ${hot} WHERE id = ANY($1::text[])`, [ids])
      await conn.unsafe('COMMIT')
    } catch (error) {
      await conn.unsafe('ROLLBACK').catch(() => {})
      throw error
    }
    if (noted.length < BATCH_ROWS) return
    await rest(t0)
  }
}

/**
 * Rewrites a collection's table without its empty pages. `field` is what its rows are ordered by,
 * `record` is run with the trade of names, so the two happen together or not at all. `proceed` is
 * asked before every batch, and `rest` paces them. Returns whether it finished.
 */
export async function shrink(
  conn: Conn,
  database: string,
  collection: string,
  field: string | null,
  opts: { record: (copy: string) => string; proceed: () => boolean; rest: (t0: number) => Promise<void> }
): Promise<boolean> {
  const { copy, log, note } = namesIn(database)
  const hot = qualifiedTableName(database, collection)
  const t0 = Date.now()
  await dropLeftovers(database)
  try {
    await setFlushing(true)
    const [before] = await conn.unsafe<{ bytes: string; target: number; options: string[] | null }[]>(
      `SELECT pg_total_relation_size(c.oid) AS bytes, a.attstattarget AS target, c.reloptions AS options
       FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'data' WHERE c.oid = '${hot}'::regclass`)
    await conn.unsafe(`CREATE TABLE ${copy} (LIKE ${hot} INCLUDING ALL EXCLUDING INDEXES EXCLUDING STATISTICS) WITH (autovacuum_enabled = off)`)
    await conn.unsafe(`CREATE TABLE ${log} (seq BIGSERIAL PRIMARY KEY, id TEXT NOT NULL)`)
    await conn.unsafe(`
      CREATE FUNCTION ${note} RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF TG_OP <> 'INSERT' THEN INSERT INTO ${log} (id) VALUES (OLD.id); END IF;
        IF TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND NEW.id <> OLD.id) THEN INSERT INTO ${log} (id) VALUES (NEW.id); END IF;
        RETURN NULL;
      END $$`)
    await whenFree(conn, [`CREATE TRIGGER "${PREFIX}" AFTER INSERT OR UPDATE OR DELETE ON ${hot} FOR EACH ROW EXECUTE FUNCTION ${note}`])
    const [{ file }] = await conn.unsafe<{ file: string }[]>(`SELECT pg_relation_filenode('${hot}'::regclass)::text AS file`)

    // From here every change is noted, so the list of rows may go stale: a row that moved or went is
    // skipped when its place no longer holds its id, and catching up copies it as it is then.
    await conn.unsafe('CREATE TEMP TABLE ezbase_order (seq bigint, place tid, id text)')
    await conn.unsafe(`SET work_mem = '64MB'`)
    const { count: rows } = await conn.unsafe(
      `INSERT INTO ezbase_order SELECT * FROM (
         SELECT row_number() OVER (ORDER BY ${field ? `data->>'${field}', ` : ''}created_at, id) AS seq, ctid, id FROM ${hot} WHERE ${PAUSES}
       ) o WHERE ${PAUSES}`)
    await conn.unsafe('CREATE INDEX ON ezbase_order USING brin (seq) WITH (pages_per_range = 8)')
    await conn.unsafe('ANALYZE ezbase_order')
    await conn.unsafe('SET enable_seqscan = off; SET enable_hashjoin = off; SET enable_mergejoin = off')
    for (let seq = 0; seq < rows; seq += BATCH_ROWS) {
      if (!opts.proceed()) return false
      const started = performance.now()
      await conn.unsafe(
        `INSERT INTO ${copy} SELECT h.* FROM ezbase_order o JOIN ${hot} h ON h.ctid = o.place AND h.id = o.id
         WHERE o.seq > ${seq} AND o.seq <= ${seq + BATCH_ROWS} ORDER BY o.seq`)
      await opts.rest(started)
    }
    await conn.unsafe('DROP TABLE ezbase_order')
    // The first read of new rows marks each one as committed, which writes every page again. A vacuum
    // does that at its own pace; left to the first index build, it filled the disk's queue and held saves.
    await conn.unsafe(`VACUUM ${copy}`)

    for (;;) {
      const parts = await matchParts(conn, database, hot, copy)
      await catchUp(conn, hot, copy, log, opts.rest)
      await setSampleTarget(database, copy, before.target)
      await conn.unsafe(`ANALYZE ${copy}`)
      const trade = tradeNames(database, collection, file, parts, before.options ?? [], opts.record(copy))
      let refused: string | null
      do {
        if (!opts.proceed()) return false
        await catchUp(conn, hot, copy, log, opts.rest)
        refused = await attempt(conn, trade)
        if (refused === LOCK_TIMEOUT) await sleep(RETRY_MS)
      } while (refused === LOCK_TIMEOUT || refused === BEHIND)
      if (refused) continue
      const [after] = await conn.unsafe<{ bytes: string }[]>(`SELECT pg_total_relation_size('${hot}'::regclass) AS bytes`)
      const [{ held }] = await conn.unsafe<{ held: string }[]>(`SELECT current_setting('ezbase.shrink_held') AS held`)
      console.log(`ezbase: shrank ${database}.${collection}: ${before.bytes} → ${after.bytes} bytes in ${Math.round((Date.now() - t0) / 1000)} s, locked for ${held} ms`)
      return true
    }
  } finally {
    await conn.unsafe('SET client_min_messages = warning; DROP TABLE IF EXISTS pg_temp.ezbase_order').catch(() => {})
    await stopFlushing()
    await dropLeftovers(database)
  }
}

/**
 * The statements that put the copy in the collection's place. Under the lock they first make sure
 * the copy is complete: the table was not rewritten by hand, which moves rows without the trigger
 * seeing it, the trigger is still there, and the indexes are the ones that were copied. Nothing is
 * dropped here, because deleting files would hold the lock longer.
 */
function tradeNames(database: string, collection: string, file: string, parts: Part[], options: string[], record: string): string[] {
  const { copy, log } = namesIn(database)
  const schema = schemaName(database)
  const hot = qualifiedTableName(database, collection)
  const rename = (kind: string, from: string, to: string) => `ALTER ${kind} ${schema}."${from}" RENAME TO "${to}"`
  return [
    `LOCK TABLE ${hot} IN ACCESS EXCLUSIVE MODE`,
    `SELECT set_config('ezbase.shrink_locked', clock_timestamp()::text, false)`,
    `DO $$ BEGIN
      IF pg_relation_filenode('${hot}'::regclass) <> ${file} OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = '${hot}'::regclass AND tgname = '${PREFIX}')
        THEN RAISE EXCEPTION 'the table was rewritten while it was being copied'; END IF;
      IF (SELECT coalesce(string_agg(oid, ',' ORDER BY oid), '') FROM (${partsOf(hot)}) p) <> '${parts.map((part) => part.oid).join(',')}'
        THEN RAISE EXCEPTION 'the indexes changed' USING ERRCODE = '${PARTS_CHANGED}'; END IF;
      IF EXISTS (SELECT 1 FROM ${log} OFFSET ${LAST_ROWS})
        THEN RAISE EXCEPTION 'too many saves to catch up with' USING ERRCODE = '${BEHIND}'; END IF;
    END $$`,
    `DELETE FROM ${copy} WHERE id = ANY(ARRAY(SELECT id FROM ${log}))`,
    `INSERT INTO ${copy} SELECT * FROM ${hot} WHERE id = ANY(ARRAY(SELECT id FROM ${log}))`,
    record,
    `ALTER TABLE ${copy} RESET (autovacuum_enabled)`,
    ...options.map((option) => {
      const at = option.indexOf('=')
      return `ALTER TABLE ${copy} SET (${option.slice(0, at)} = '${option.slice(at + 1).replace(/'/g, "''")}')`
    }),
    rename('TABLE', `col_${collection}`, `${PREFIX}_old`),
    rename('TABLE', PREFIX, `col_${collection}`),
    ...parts.flatMap(({ oid, kind, name }) => [rename(kind, name, `${PREFIX}_old_${oid}`), rename(kind, `${PREFIX}_${oid}`, name)]),
    `SELECT set_config('ezbase.shrink_held', round(extract(epoch FROM clock_timestamp() - current_setting('ezbase.shrink_locked')::timestamptz) * 1000, 1)::text, false)`,
  ]
}
