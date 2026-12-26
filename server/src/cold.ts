import * as fs from 'node:fs'
import { createHash } from 'node:crypto'
import type postgres from 'postgres'
import {
  bestRank, checksumOf, comparisons, dropRows, encodeLine, isTime, lineId, lineIdEnd, NotExact, openDictionary, openPiece, openWhole,
  packLines, pieceAt, pieceCanHold, pieceRank, pieceStart, rowRank, rowTest, splitLine, timeValue, wholeBlock,
  type Bound, type Directory, type Line, type Range, type Order as ColdOrder,
} from './coldblocks.js'
import { BlockFilter, destinationSet, DestinationUnreachable, frameRange, loadDestination, openFrame, PRINT, readObject, readRange, writeObject } from './arctic.js'
import { connect, jsonPath, qualifiedTableName, schemaName, sql, validateCollectionName, validateDatabaseName } from './db.js'
import { getDeclaredIndexes } from './indexes.js'
import { isSubquery, parseSubquery, type SubqueryAccess, type WhereClause } from './query.js'
import type { AppliedFilter } from './rules.js'

/**
 * Cold storage. /data/cold.json names collections whose old rows are packed into
 * blocks inside Postgres (`db_<name>._ezbase_cold`) and stay readable through the
 * same API. A block holds about 4,096 rows as zstd pieces of about 64 (coldblocks.ts):
 *
 *   { "collections": { "market_quotes": { "afterDays": 30 } } }
 *
 * A row goes cold once it was created and last updated more than afterDays ago.
 * Moving rows is one transaction (insert the block, delete the hot rows), so a crash
 * loses or duplicates nothing. Reads that might touch cold rows run in one
 * repeatable-read snapshot: the hot query, then the pieces that could hold matches
 * (pruned by time range, string values per field, and order-by bounds). A plain list
 * whose filters and order JavaScript decides exactly as Postgres does is merged with
 * the hot page here (mergePage). Everything else loads the rows of those pieces into
 * a temp table and unions it with the hot table, so Postgres filters, sorts, and
 * aggregates exactly as before. Writing to a cold row brings it back hot first.
 * Without cold.json nothing moves; with it, collections it does not name are
 * brought back hot.
 */

export type ColdEntry = { afterDays: number; arcticAfterDays?: number }
export type ColdFile = { collections: Record<string, ColdEntry> }
type Tx = postgres.TransactionSql<{}>

const COLD_PATH = '/data/cold.json'
const DATA_DIR = '/data'
const DAY_MS = 86_400_000
const BLOCK_ROWS = 4096
const BLOCK_RAW_BYTES = 16 * 1024 * 1024
const SELECT_ROWS = 512
/** Rows a restore commits at a time, about 0.6 MB of WAL. */
const THAW_ROWS = 256
const TICK_MS = 30_000
const PASS_EVERY_MS = 60 * 60_000
const SMALL_WASTE = 1 << 20
const VACUUM_POLL_MS = 5_000
// A newly declared collection waits this long, so every process has reloaded cold.json
// and no read that started before it is still running against the hot table alone.
const GRACE_MS = 60_000
const MIN_FREE_FRACTION = 0.1
const REINDEX_FRACTION = 0.1
// Rows packed together, sorted by the collection's main equality field, so one game's rows share a few blocks
// instead of one block per hour of its life (Aura's quotes: p95 3 blocks per game, was 71).
const WINDOW_ROWS = 1 << 20
const BATCH_MS = 7 * DAY_MS
const SETTLE_ROWS = 500
const UNREACHABLE = 'destination unreachable'
const REFUSED = 'destination error'
const FIELD_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/
const FEW_VALUES = 64
// Unpacked pieces kept for reads that come in bursts: one Aura page reads ~1,000 documents by id from a few blocks.
const CACHE_BYTES = 64 * 1024 * 1024
// Blocks whose directories one read fetches together.
const HEADS_AT_ONCE = 32
// A read that unpacks more pieces than this at once is a sweep; caching it would push out what other reads use.
const CACHED_PIECES = 32
/** Arctic pieces a page fetches at least per round. */
const ARCTIC_PIECES = 16
// The longest page put together from hot and cold rows here instead of in Postgres.
const MERGED_ROWS = 10_000

let file: ColdFile = { collections: {} }
let present = false

type Totals = { blocks: number; rows: number; bytes: number; rawBytes: number }
const totals = new Map<string, Totals>()
/** The part of `totals` whose packed rows are at the destination. `bytes` is what they still cost here. */
const arcticTotals = new Map<string, Totals & { objectBytes: number }>()
type Conflicts = { rows: number; last: number | null }
const conflicts = new Map<string, Conflicts>()
const declaredSince = new Map<string, number>()
const lastPass = new Map<string, number>()
type Activity = {
  state:
    | 'archiving' | 'restoring' | 'rekeying' | 'waiting for vacuum' | 'vacuuming' | 'rebuilding indexes' | 'waiting for index' | 'paused: disk full'
    | 'moving to arctic' | 'bringing back from arctic' | 'waiting for destination' | typeof UNREACHABLE | typeof REFUSED
  since: number
}
const activity = new Map<string, Activity>()
let chain: Promise<void> = Promise.resolve()

const keyOf = (database: string, collection: string) => `${database}/${collection}`

function coldTable(database: string): string {
  return `${schemaName(database)}."_ezbase_cold"`
}

/** Blocks whose packed rows are at the destination. It inherits the block table, so a lookup there sees both. */
function arcticTable(database: string): string {
  return `${schemaName(database)}."_ezbase_arctic"`
}

// ── cold.json ────────────────────────────────────────────────────

export function validateCold(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'cold.json must be an object'
  if (Object.keys(value).some((key) => key !== 'collections')) return 'cold.json only takes "collections"'
  const collections = (value as ColdFile).collections ?? {}
  if (typeof collections !== 'object' || collections === null || Array.isArray(collections)) return '"collections" must be an object'
  for (const [name, entry] of Object.entries(collections)) {
    const err = validateCollectionName(name)
    if (err) return `${name}: ${err}`
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return `${name}: needs { "afterDays": n }`
    if (Object.keys(entry).some((key) => key !== 'afterDays' && key !== 'arcticAfterDays')) return `${name}: only takes "afterDays" and "arcticAfterDays"`
    const days = (entry as { afterDays: unknown }).afterDays
    if (!Number.isInteger(days) || (days as number) < 1) return `${name}: "afterDays" must be a whole number of days, at least 1`
    const { arcticAfterDays } = entry as ColdEntry
    if (arcticAfterDays !== undefined && !Number.isInteger(arcticAfterDays)) return `${name}: "arcticAfterDays" must be a whole number of days`
    if (arcticAfterDays !== undefined && arcticAfterDays < (days as number)) {
      return `${name}: "afterDays" (${days}) can't be more than "arcticAfterDays" (${arcticAfterDays})`
    }
  }
  return null
}

function read(): { file: ColdFile; present: boolean } | null {
  if (!fs.existsSync(COLD_PATH)) return { file: { collections: {} }, present: false }
  const parsed = JSON.parse(fs.readFileSync(COLD_PATH, 'utf-8'))
  const err = validateCold(parsed)
  if (err) {
    console.warn(`ezbase: cold.json ignored: ${err}`)
    return null
  }
  return { file: { collections: parsed.collections ?? {} }, present: true }
}

function setFile(next: { file: ColdFile; present: boolean }) {
  const now = Date.now()
  for (const name of Object.keys(next.file.collections)) {
    if (!next.present) continue
    if (!present || !file.collections[name]) declaredSince.set(name, now)
  }
  for (const name of [...declaredSince.keys()]) {
    if (!next.present || !next.file.collections[name]) declaredSince.delete(name)
  }
  file = next.file
  present = next.present
}

export function getColdFile(): { file: ColdFile; present: boolean; writable: boolean } {
  return { file, present, writable: coldWritable() }
}

function coldWritable(): boolean {
  try {
    fs.accessSync(fs.existsSync(COLD_PATH) ? COLD_PATH : DATA_DIR, fs.constants.W_OK)
    return true
  } catch {
    return false
  }
}

export function writeColdFile(next: ColdFile): ColdFile {
  const err = validateCold(next)
  if (err) throw new Error(err)
  if (!coldWritable()) throw new Error('cold.json is read-only (mounted volume)')
  fs.writeFileSync(COLD_PATH, JSON.stringify({ collections: next.collections ?? {} }, null, 2) + '\n')
  setFile({ file: { collections: next.collections ?? {} }, present: true })
  kick()
  return file
}

/** One collection's entry. An `arcticAfterDays` that isn't given stays as it is; null takes it out. */
export function writeColdCollection(collection: string, afterDays: number | null, arcticAfterDays?: number | null): ColdFile {
  const err = validateCollectionName(collection)
  if (err) throw new Error(err)
  const collections = { ...file.collections }
  if (afterDays === null) delete collections[collection]
  else {
    const arctic = arcticAfterDays === undefined ? collections[collection]?.arcticAfterDays : arcticAfterDays
    collections[collection] = { afterDays, ...(typeof arctic === 'number' && { arcticAfterDays: arctic }) }
  }
  return writeColdFile({ collections })
}

// ── State ────────────────────────────────────────────────────────

/**
 * Whether reads and writes on this collection must account for cold rows: it is declared
 * in cold.json, or it still holds blocks. Collections where this is false run exactly
 * the code they ran before cold storage existed.
 */
export function coldEnabled(database: string, collection: string): boolean {
  if (present && file.collections[collection]) return true
  return (totals.get(keyOf(database, collection))?.blocks ?? 0) > 0
}

async function coldDatabases(): Promise<string[]> {
  const rows = await sql<{ schema: string }[]>`
    SELECT n.nspname AS schema FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relname = '_ezbase_cold' AND c.relkind = 'r' AND n.nspname LIKE 'db\\_%' ESCAPE '\\'`
  return rows.map((row) => row.schema.slice(3)).filter((name) => !validateDatabaseName(name))
}

type Held = { all: Map<string, Totals>; arctic: Map<string, Totals & { objectBytes: number }> }

async function readTotals(databases: string[]): Promise<Held> {
  const all: Held['all'] = new Map()
  const away: Held['arctic'] = new Map()
  for (const database of databases) {
    const arctic = arcticDatabases.has(database)
    // Bytes are what a block costs on disk: payload, id and key lists, and its share of the GIN indexes by rows.
    const rows = await sql.unsafe<{ collection: string; away: boolean; blocks: string; rows: string; bytes: string; raw: string; share: string; objects: string | null }[]>(
      `SELECT collection, ${arctic ? 'object IS NOT NULL' : 'false'} AS away, count(*) AS blocks, sum(rows) AS rows, sum(raw_bytes) AS raw,
              sum(pg_column_size(payload) + pg_column_size(ids) + pg_column_size(keys) + pg_column_size(bounds)
                + coalesce(pg_column_size(masks), 0) + coalesce(pg_column_size(pieces), 0)
                ${arctic ? '+ coalesce(pg_column_size(prints), 0) + coalesce(pg_column_size(removed), 0)' : ''}) AS bytes,
              ${arctic ? "sum((pieces->'ends'->>-1)::bigint) FILTER (WHERE object IS NOT NULL)" : 'NULL'} AS objects,
              pg_indexes_size(tableoid) * sum(rows) / greatest(sum(sum(rows)) OVER (PARTITION BY tableoid), 1) AS share
       FROM ${coldTable(database)} GROUP BY collection, away, tableoid`
    )
    for (const row of rows) {
      const key = keyOf(database, row.collection)
      const part = { blocks: Number(row.blocks), rows: Number(row.rows), bytes: Math.round(Number(row.bytes) + Number(row.share)), rawBytes: Number(row.raw) }
      if (row.away) away.set(key, { ...part, objectBytes: Number(row.objects) })
      const other = all.get(key) ?? { blocks: 0, rows: 0, bytes: 0, rawBytes: 0 }
      all.set(key, {
        blocks: other.blocks + part.blocks,
        rows: other.rows + part.rows,
        bytes: other.bytes + part.bytes,
        rawBytes: other.rawBytes + part.rawBytes,
      })
    }
  }
  return { all, arctic: away }
}

async function refreshTotals() {
  const databases = await coldDatabases()
  const next = await readTotals(databases)
  const nextConflicts = new Map<string, Conflicts>()
  for (const database of databases) {
    const [log] = await sql<{ exists: boolean }[]>`SELECT to_regclass(${conflictTable(database)}) IS NOT NULL AS exists`
    if (!log.exists) continue
    for (const row of await sql.unsafe<{ collection: string; rows: string; last_at: string }[]>(`SELECT collection, rows, last_at FROM ${conflictTable(database)}`)) {
      nextConflicts.set(keyOf(database, row.collection), { rows: Number(row.rows), last: Number(row.last_at) })
    }
  }
  conflicts.clear()
  for (const [key, value] of nextConflicts) conflicts.set(key, value)
  // A process that just moved rows knows more than a snapshot taken before it did.
  for (const [key, value] of totals) if (value.blocks > 0 && !next.all.has(key) && activity.has(key)) next.all.set(key, value)
  totals.clear()
  for (const [key, value] of next.all) totals.set(key, value)
  arcticTotals.clear()
  for (const [key, value] of next.arctic) arcticTotals.set(key, value)
}

export function forgetDatabase(database: string) {
  for (const key of [...totals.keys()]) if (key.startsWith(`${database}/`)) totals.delete(key)
  for (const filters of [keyFilters, idFilters, arcticFilters, arcticTotals]) for (const key of [...filters.keys()]) if (key.startsWith(`${database}/`)) filters.delete(key)
  ensuredTables.delete(database)
  existingTables.delete(database)
  arcticDatabases.delete(database)
}

const ensuredTables = new Set<string>()

/**
 * Creates the block table and its indexes once. On an existing table it only switches 1.27's
 * pending-list indexes off: ALTER TABLE ... SET STORAGE and CREATE INDEX take locks that queue
 * every write to the table behind whatever read is running on it.
 */
async function ensureColdTable(database: string) {
  if (ensuredTables.has(database)) return
  const table = coldTable(database)
  await sql.unsafe(`CREATE TABLE IF NOT EXISTS ${conflictTable(database)} (collection TEXT PRIMARY KEY, rows BIGINT NOT NULL, last_at BIGINT NOT NULL)`)
  await sql.unsafe(`CREATE TABLE IF NOT EXISTS ${reclaimedTable(database)} (collection TEXT PRIMARY KEY, archived_at BIGINT NOT NULL)`)
  const [{ exists }] = await sql<{ exists: boolean }[]>`SELECT to_regclass(${table}) IS NOT NULL AS exists`
  if (!exists) await createColdTable(database)
  const [{ pieced }] = await sql<{ pieced: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = ${table}::regclass AND attname = 'pieces') AS pieced`
  if (!pieced) await sql.unsafe(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS masks BIGINT[], ADD COLUMN IF NOT EXISTS pieces JSON`)
  // Entries go straight into each GIN index. A pending list (fastupdate) makes inserts cheaper,
  // but merging it holds up every id lookup meanwhile: on Aura dev, new-row writes waited up to
  // 3 s while an archive or rekey ran. Indexes 1.27 and 1.28 created with a pending list are switched once.
  for (const index of ['_ezbase_cold_ids', '_ezbase_cold_keys']) {
    const name = `${schemaName(database)}."${index}"`
    const [row] = await sql<{ off: boolean }[]>`SELECT coalesce('fastupdate=off' = ANY(reloptions), false) AS off FROM pg_class WHERE oid = to_regclass(${name})`
    if (!row) await sql.unsafe(`CREATE INDEX IF NOT EXISTS "${index}" ON ${table} USING gin (${index.slice(13)}) WITH (fastupdate = off)`)
    else if (!row.off) {
      await sql.unsafe(`ALTER INDEX ${name} SET (fastupdate = off)`)
      await sql.unsafe(`SELECT gin_clean_pending_list('${name.replace(/'/g, "''")}'::regclass)`)
    }
  }
  // A lookup with no declared equality value (a created range, an unfiltered page) finds its
  // collection's blocks here instead of reading every block's row: 0.3-1 ms over 7,600 blocks, more on prod.
  const byCollection = `${schemaName(database)}."_ezbase_cold_collection"`
  const [{ present }] = await sql<{ present: boolean }[]>`SELECT to_regclass(${byCollection}) IS NOT NULL AS present`
  if (!present) await sql.unsafe(`CREATE INDEX IF NOT EXISTS "_ezbase_cold_collection" ON ${table} (collection, created_max)`)
  ensuredTables.add(database)
}

async function createColdTable(database: string) {
  const table = coldTable(database)
  await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS ${table} (
      id          BIGSERIAL PRIMARY KEY,
      collection  TEXT NOT NULL,
      rows        INT NOT NULL,
      raw_bytes   BIGINT NOT NULL,
      created_min BIGINT NOT NULL,
      created_max BIGINT NOT NULL,
      updated_min BIGINT NOT NULL,
      updated_max BIGINT NOT NULL,
      ids         BIGINT[] NOT NULL,
      keys        BIGINT[] NOT NULL,
      masks       BIGINT[],
      bounds      JSONB NOT NULL,
      pieces      JSON,
      checksum    BIGINT NOT NULL,
      payload     BYTEA NOT NULL,
      archived_at BIGINT NOT NULL
    )`)
  await sql.unsafe(`ALTER TABLE ${table} ALTER COLUMN payload SET STORAGE EXTERNAL, ALTER COLUMN ids SET STORAGE EXTERNAL`)
}

/** Databases with an arctic table; the others' block tables have none of its columns. */
const arcticDatabases = new Set<string>()

/**
 * Creates the arctic table at a database's first move. Moving a block to a table of its own, rather
 * than emptying its payload in place, lets the block table shrink: in place, every block's key list
 * would stay behind in the file between the freed payloads. ALTER TABLE waits for running reads and
 * holds up new ones behind it, so it gives up after a second and the next pass tries again.
 */
async function ensureArcticTable(database: string) {
  if (arcticDatabases.has(database)) return
  const cold = coldTable(database)
  await sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL lock_timeout = '1s'`)
    await tx.unsafe(`ALTER TABLE ${cold} ADD COLUMN IF NOT EXISTS object TEXT, ADD COLUMN IF NOT EXISTS prints BYTEA, ADD COLUMN IF NOT EXISTS removed TEXT[]`)
    await tx.unsafe(`CREATE TABLE IF NOT EXISTS ${arcticTable(database)} (PRIMARY KEY (id)) INHERITS (${cold})`)
    await tx.unsafe(`ALTER TABLE ${arcticTable(database)} ALTER COLUMN prints SET STORAGE EXTERNAL`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS "_ezbase_arctic_keys" ON ${arcticTable(database)} USING gin (keys) WITH (fastupdate = off)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS "_ezbase_arctic_collection" ON ${arcticTable(database)} (collection, created_max)`)
    await tx.unsafe(`CREATE TABLE IF NOT EXISTS ${UNSETTLED} (database TEXT, collection TEXT, id TEXT, PRIMARY KEY (database, collection, id))`)
  })
  arcticDatabases.add(database)
}

/** Rows saved hot over an arctic copy, whose `created` is still at the destination. */
const UNSETTLED = 'public._ezbase_arctic_unsettled'

/** Rows a restore found both hot and cold, per collection: the hot copy was kept. Survives restarts and recreated containers. */
const conflictTable = (database: string) => `${schemaName(database)}."_ezbase_cold_conflicts"`

/**
 * Per collection, the newest block whose rows' space the hot table and its indexes have given back.
 * The row `_ezbase_cold` is there while the block table owes nothing for blocks that moved to the
 * destination: a move takes it out, a finished `shrink` puts it back.
 */
const reclaimedTable = (database: string) => `${schemaName(database)}."_ezbase_cold_reclaimed"`

async function recordConflicts(tx: Tx, database: string, collection: string, rows: number) {
  if (!rows) return
  await tx.unsafe(
    `INSERT INTO ${conflictTable(database)} (collection, rows, last_at) VALUES ($1, $2, $3)
     ON CONFLICT (collection) DO UPDATE SET rows = ${conflictTable(database)}.rows + EXCLUDED.rows, last_at = EXCLUDED.last_at`,
    [collection, rows, Date.now()]
  )
}

// ── Blocks ───────────────────────────────────────────────────────

export type ColdRow = { id: string; data: Record<string, unknown>; created_at: number; updated_at: number }

function parseLine(line: string): ColdRow {
  const [id, created, updated, data] = JSON.parse(line)
  return { id, data, created_at: created, updated_at: updated }
}

type BlockHead = { id: string; rows: number; checksum: string; pieces: Directory | null; bytes: number | null; object?: string | null; removed?: string[] | null }

function headColumns(database: string): string {
  const columns = `id, rows, checksum, pieces, CASE WHEN pieces IS NULL THEN octet_length(payload) END AS bytes`
  return arcticDatabases.has(database) ? `${columns}, object, removed` : columns
}

/** Where a block's pieces lie. A block from 1.27 or 1.28 has no directory and is read as one piece. */
const directory = (head: BlockHead): Directory => head.pieces ?? wholeBlock(head.rows, head.bytes!)

/** Unpacked dictionaries and pieces, least recently used first. The checksum in the key changes with every rewrite of the block. */
const unpacked = new Map<string, { value: Buffer | string[]; bytes: number }>()
let unpackedBytes = 0

const cacheKey = (database: string, head: BlockHead, piece: number | 'dict') => `${database}/${head.id}/${head.checksum}/${piece}`

function cached(key: string): Buffer | string[] | undefined {
  const entry = unpacked.get(key)
  if (!entry) return undefined
  unpacked.delete(key)
  unpacked.set(key, entry)
  return entry.value
}

function remember(key: string, value: Buffer | string[]) {
  const bytes = Buffer.isBuffer(value) ? value.length : value.reduce((sum, line) => sum + line.length, 0)
  unpackedBytes += bytes - (unpacked.get(key)?.bytes ?? 0)
  unpacked.set(key, { value, bytes })
  for (const [oldest, entry] of unpacked) {
    if (unpackedBytes <= CACHE_BYTES) break
    unpacked.delete(oldest)
    unpackedBytes -= entry.bytes
  }
}

type WantedPiece = { head: BlockHead; piece: number }
type Piece = { head: BlockHead; at: number; end: number; bytes?: Uint8Array | null }

export type Fetched = { requests: number; bytes: number }

/** Requests and bytes each transaction on the arctic pool has asked the destination for. */
const fetches = new WeakMap<object, Fetched>()

/** A read on the main pool met an arctic block: it starts over on the arctic pool. */
class NeedsDestination extends Error {}

// A gap this small costs less to read than another request.
const JOIN_BYTES = 64 * 1024
const REQUESTS_AT_ONCE = 32

function joined(ranges: Piece[]): Piece[] {
  const byHead = new Map<BlockHead, Piece[]>()
  for (const range of ranges) byHead.set(range.head, [...(byHead.get(range.head) ?? []), range])
  return [...byHead.values()].flatMap((own) => {
    const out: Piece[] = []
    for (const range of own.sort((a, b) => a.at - b.at)) {
      const last = out[out.length - 1]
      if (last && range.at - last.end <= JOIN_BYTES) last.end = Math.max(last.end, range.end)
      else out.push({ ...range })
    }
    return out
  })
}

/** Fills in each range's bytes from the block table or the destination. */
async function fetchRanges(tx: Tx, database: string, ranges: Piece[]): Promise<Piece[]> {
  const here = ranges.filter((r) => !r.head.object)
  const away = joined(ranges.filter((r) => r.head.object))
  const count = fetches.get(tx)
  if (away.length && !count) throw new NeedsDestination()
  if (here.length) {
    const rows = await tx.unsafe<{ bytes: Buffer | null }[]>(
      `SELECT (SELECT substring(payload FROM w.at + 1 FOR w.len) FROM ONLY ${coldTable(database)} WHERE id = w.id) AS bytes
       FROM unnest($1::bigint[], $2::int[], $3::int[]) AS w(id, at, len)`,
      [here.map((r) => r.head.id), here.map((r) => r.at), here.map((r) => r.end - r.at)] as any[],
      { prepare: true }
    )
    here.forEach((range, i) => (range.bytes = rows[i].bytes))
  }
  for (let i = 0; i < away.length; i += REQUESTS_AT_ONCE) {
    await Promise.all(away.slice(i, i + REQUESTS_AT_ONCE).map(async (range) => {
      count!.requests++
      count!.bytes += range.end - range.at
      range.bytes = await readRange(range.head.object!, range.at, range.end)
    }))
  }
  return [...here, ...away]
}

/** Lines of a piece without the rows an arctic block has lost since it was written. */
function stillThere(head: BlockHead, lines: string[]): string[] {
  if (!head.removed?.length) return lines
  const removed = new Set(head.removed)
  return lines.filter((line) => !removed.has(lineId(line)))
}

/** Where a block's dictionary (frame 0) or nth piece (frame n) is: in its local payload, or encrypted in its object. */
function placeOf(head: BlockHead, frame: number): { at: number; end: number } {
  const dir = directory(head)
  if (head.object) return frameRange(dir, frame)
  return frame === 0 ? { at: 0, end: dir.dict } : { at: pieceStart(dir, frame - 1), end: dir.ends[frame - 1] }
}

/**
 * The lines of each wanted piece, fetching only the bytes not already unpacked, in the caller's
 * snapshot. `keep` caches them for the next read; a read over whole blocks would only push out
 * what other reads use.
 */
async function openPieces(tx: Tx, database: string, wanted: WantedPiece[], keep: boolean): Promise<string[][]> {
  const pieces = wanted.map(({ head, piece }) => cached(cacheKey(database, head, piece)) as string[] | undefined)
  const dictionaries = new Map<BlockHead, Buffer>()
  const ranges: Piece[] = []
  const want = (head: BlockHead, frame: number) => {
    const { at, end } = placeOf(head, frame)
    const last = ranges[ranges.length - 1]
    if (last?.head === head && last.end === at) last.end = end
    else ranges.push({ head, at, end })
  }
  const asked = new Set<BlockHead>()
  wanted.forEach(({ head, piece }, i) => {
    if (pieces[i]) return
    const dir = directory(head)
    if (dir.dict && !asked.has(head)) {
      const dictionary = cached(cacheKey(database, head, 'dict')) as Buffer | undefined
      if (dictionary) dictionaries.set(head, dictionary)
      else want(head, 0)
    }
    asked.add(head)
    want(head, piece + 1)
  })
  const present = () => pieces.map((lines, i) => stillThere(wanted[i].head, lines!))
  if (!ranges.length) return present()

  const fetched = await fetchRanges(tx, database, ranges)
  const bytesOf = (head: BlockHead, frame: number) => {
    const { at, end } = placeOf(head, frame)
    const range = fetched.find((r) => r.head === head && r.at <= at && r.end >= end)
    if (!range?.bytes) throw new Error(`cold block ${head.id} disappeared inside a snapshot`)
    const bytes = Buffer.from(range.bytes.buffer, range.bytes.byteOffset + at - range.at, end - at)
    return head.object ? openFrame(head.object, frame, bytes) : bytes
  }
  for (let i = 0; i < wanted.length; i++) {
    if (pieces[i]) continue
    if (i % 16 === 15) await yieldToRequests()
    const { head, piece } = wanted[i]
    const dir = directory(head)
    try {
      if (dir.dict && !dictionaries.has(head)) {
        const dictionary = openDictionary(bytesOf(head, 0))
        dictionaries.set(head, dictionary)
        if (keep) remember(cacheKey(database, head, 'dict'), dictionary)
      }
      const bytes = bytesOf(head, piece + 1)
      pieces[i] = head.pieces ? openPiece(bytes, dictionaries.get(head) ?? null, dir.rows[piece]) : openWhole(bytes, head.rows, head.checksum)
    } catch (error) {
      if (error instanceof DestinationUnreachable) throw error
      throw new Error(`cold block ${head.id}, piece ${piece}: ${(error as Error).message}`)
    }
    if (keep) remember(cacheKey(database, head, piece), pieces[i]!)
  }
  return present()
}

/** Every line of a block, given its whole payload. */
function openBlock(block: BlockHead & { payload: Buffer }): string[] {
  if (!block.pieces) return openWhole(block.payload, block.rows, block.checksum)
  const dir = block.pieces
  const dictionary = dir.dict ? openDictionary(block.payload.subarray(0, dir.dict)) : null
  return dir.rows.flatMap((rows, i) => (rows ? openPiece(block.payload.subarray(pieceStart(dir, i), dir.ends[i]), dictionary, rows) : []))
}

/**
 * Rows out of encoded lines, as the SQL that inserts them hot or into a temp table, with `lineParams`.
 * Postgres parses only each document: parsing whole lines and taking the document out of each cost
 * 86 ms per 4,300 rows instead of 36.
 */
const LINES_TO_ROWS = `SELECT * FROM unnest($1::text[], $2::text[]::jsonb[], $3::bigint[], $4::bigint[])`

function lineParams(lines: string[]): [string[], string[], string[], string[]] {
  const ids: string[] = []
  const docs: string[] = []
  const created: string[] = []
  const updated: string[] = []
  for (const line of lines) {
    const idEnd = lineIdEnd(line)
    const afterCreated = line.indexOf(',', idEnd + 1)
    const afterUpdated = line.indexOf(',', afterCreated + 1)
    ids.push(JSON.parse(line.slice(1, idEnd)))
    created.push(line.slice(idEnd + 1, afterCreated))
    updated.push(line.slice(afterCreated + 1, afterUpdated))
    docs.push(line.slice(afterUpdated + 1, line.length - 1))
  }
  return [ids, docs, created, updated]
}

/**
 * What a collection's blocks record, from its indexes.json entries:
 * - every value of each declared equality field, and of any other field with few values;
 * - every combination of values of each declared multi-field equality set (gameId + marketType);
 * - min/max of each declared order-by field, and per value of a declared single equality field
 *   with few values in the block (marketType = "runline" → its own lastUpdatedAt range).
 * Blocks carry a hash of this spec; blocks keyed under an older spec are rekeyed in the background.
 */
type KeySpec = { fields: string[]; composites: string[][]; orders: string[]; valueOrders: [string, string][]; marker: string }

const keySpecs = new WeakMap<object, Map<string, KeySpec>>()

/** The collection's key spec under the current indexes.json, computed once per file. */
function keySpec(collection: string): KeySpec {
  const declared = getDeclaredIndexes()
  let specs = keySpecs.get(declared)
  if (!specs) keySpecs.set(declared, (specs = new Map()))
  let spec = specs.get(collection)
  if (!spec) specs.set(collection, (spec = buildKeySpec(declared, collection)))
  return spec
}

function buildKeySpec(declared: ReturnType<typeof getDeclaredIndexes>, collection: string): KeySpec {
  const fields = new Set<string>()
  const composites = new Map<string, string[]>()
  const orders = new Set<string>()
  const valueOrders = new Map<string, [string, string]>()
  for (const index of declared.collections[collection]?.indexes ?? []) {
    const equals = (index.equals ?? []).filter((field) => FIELD_RE.test(field))
    for (const field of equals) fields.add(field)
    if (equals.length > 1 && equals.length === (index.equals ?? []).length) {
      const set = [...new Set(equals)].sort()
      if (set.length > 1) composites.set(set.join(','), set)
    }
    const order = index.orderedBy
    if (order && order !== 'created' && order !== 'updated') {
      orders.add(order)
      if (equals.length === 1 && (index.equals ?? []).length === 1) valueOrders.set(`${equals[0]}|${order}`, [equals[0], order])
    }
  }
  const spec = {
    fields: [...fields].sort(),
    composites: [...composites.values()].sort((a, b) => a.join().localeCompare(b.join())),
    orders: [...orders].sort(),
    valueOrders: [...valueOrders.values()].sort((a, b) => a.join().localeCompare(b.join())),
  }
  const marker = hash64(`${collection}\x1b${JSON.stringify({ v: 3, few: FEW_VALUES, ...spec })}`)
  return { ...spec, marker }
}

const compositeKey = (collection: string, set: string[], values: string[]) => hash64(`${collection}\x1d\x1c${set.join('\x1c')}\x1f${values.join('\x1c')}`)
const compositeMarker = (collection: string, set: string[]) => hash64(`${collection}\x1d\x1c${set.join('\x1c')}\x1e`)
const valueOrderKey = (field: string, value: string, order: string) => `${order}|${field}=${value}`

/** Adds one order-by value to a bound; false when only Postgres can order it (anything but a safe integer or a missing value). */
function extend(bound: Bound, value: unknown): boolean {
  if (value === undefined) {
    bound.nulls = true
    return true
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return false
  if (bound.min === null || value < bound.min) bound.min = value
  if (bound.max === null || value > bound.max) bound.max = value
  return true
}

/** The value at a dotted path, as `data->'a'->'b'` finds it: undefined where Postgres yields NULL. */
function pathValue(data: unknown, field: string): unknown {
  let value = data
  for (const part of field.split('.')) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
    value = (value as Record<string, unknown>)[part]
  }
  return value
}

const yieldToRequests = () => new Promise((resolve) => setImmediate(resolve))

/**
 * Keys a block answers equality with: one hash per distinct string value of every declared
 * equality field and of every other field with few values, a wildcard hash for a field with
 * too many values to list, one hash per combination for each declared multi-field set (plus a
 * marker that the set is listed), and the spec marker. A field absent from every row has no
 * key, since no row in the block can equal anything on it.
 *
 * Beside each key goes a mask of the pieces holding it, and the directory's ranges per piece.
 *
 * Bounds come from the same pass when every order-by value is a whole number (Aura's timestamps):
 * jsonb orders those exactly as JavaScript does. Otherwise bounds is null and Postgres computes them.
 * Parsing yields to waiting requests every few hundred rows.
 */
async function blockMeta(collection: string, lines: Line[], docs: unknown[], pieceRows: number[]) {
  const spec = keySpec(collection)
  const values = new Map<string, Map<string, bigint>>()
  const keys = new Map<string, bigint>()
  const orders = new Map(spec.orders.map((field) => [field, [] as Bound[]]))
  const valueOrders = spec.valueOrders.map(([field, order]) => ({ field, order, groups: new Map<string, Bound>() }))
  const created: Range[] = []
  const updated: Range[] = []
  const flat = new Set([...spec.fields, ...spec.orders].filter((field) => FIELD_RE.test(field)))
  let exact = true
  let row = 0
  for (let piece = 0; piece < pieceRows.length; piece++) {
    await yieldToRequests()
    const bit = 1n << BigInt(piece)
    const here = new Map<string, Set<string>>()
    const combos = new Set<string>()
    for (const bounds of orders.values()) bounds.push({ min: null, max: null, nulls: false })
    const rows = lines.slice(row, row + pieceRows[piece])
    created.push(rangeOf(rows.map((line) => Number(line.created_at))))
    updated.push(rangeOf(rows.map((line) => Number(line.updated_at))))
    for (const line of rows) {
      const data = docs[row++]
      if (exact) {
        for (const [field, bounds] of orders) exact &&= extend(bounds[piece], pathValue(data, field))
        for (const { field, order, groups } of valueOrders) {
          const value = (data as Record<string, unknown> | null)?.[field]
          if (typeof value !== 'string' || Array.isArray(data)) continue
          let bound = groups.get(value)
          if (!bound) groups.set(value, (bound = { min: null, max: null, nulls: false }))
          exact &&= extend(bound, pathValue(data, order))
        }
      }
      if (typeof data !== 'object' || data === null || Array.isArray(data)) {
        flat.clear()
        continue
      }
      for (const field of flat) {
        const name = `"${field}": `
        const first = line.data.indexOf(name)
        if (first >= 0 !== Object.hasOwn(data, field) || (first >= 0 && line.data.indexOf(name, first + 1) >= 0)) flat.delete(field)
      }
      for (const [field, value] of Object.entries(data)) {
        if (typeof value !== 'string' || !FIELD_RE.test(field)) continue
        let set = here.get(field)
        if (!set) here.set(field, (set = new Set()))
        set.add(value)
      }
      for (const set of spec.composites) {
        const combo = set.map((field) => (data as Record<string, unknown>)[field])
        if (combo.every((value) => typeof value === 'string')) combos.add(compositeKey(collection, set, combo as string[]))
      }
    }
    for (const [field, set] of here) {
      let masks = values.get(field)
      if (!masks) values.set(field, (masks = new Map()))
      for (const value of set) masks.set(value, (masks.get(value) ?? 0n) | bit)
    }
    for (const key of combos) keys.set(key, (keys.get(key) ?? 0n) | bit)
  }
  const every = (1n << BigInt(pieceRows.length)) - 1n
  const full = new Set(spec.fields)
  for (const [field, masks] of values) {
    if (masks.size <= FEW_VALUES || full.has(field)) for (const [value, mask] of masks) keys.set(hash64(`${collection}\x1d${field}\x1f${value}`), mask)
    else keys.set(hash64(`${collection}\x1d\x1e${field}`), [...masks.values()].reduce((all, mask) => all | mask, 0n))
  }
  for (const set of spec.composites) keys.set(compositeMarker(collection, set), every)
  keys.set(spec.marker, every)

  let bounds: Record<string, Bound> | null = null
  if (exact) {
    bounds = {}
    for (const [field, pieces] of orders) bounds[field] = pieces.reduce(widen, { min: null, max: null, nulls: false })
    for (const { field, order, groups } of valueOrders) {
      if (groups.size > FEW_VALUES) continue
      for (const [value, bound] of groups) bounds[valueOrderKey(field, value, order)] = bound
    }
  }
  return {
    keys: [...keys.keys()],
    masks: [...keys.values()].map((mask) => BigInt.asIntN(64, mask).toString()),
    bounds,
    created,
    updated,
    orders: exact ? Object.fromEntries(orders) : {},
    flat: [...flat],
  }
}

function rangeOf(values: number[]): Range {
  return [Math.min(...values), Math.max(...values)]
}

function widen(a: Bound, b: Bound): Bound {
  return {
    min: a.min === null ? b.min : b.min === null ? a.min : Math.min(a.min, b.min),
    max: a.max === null ? b.max : b.max === null ? a.max : Math.max(a.max, b.max),
    nulls: a.nulls || b.nulls,
  }
}

/** The same 64-bit hash as h() computes in Postgres: the first 16 hex digits of md5, as a signed integer. */
function hash64(text: string): string {
  return BigInt.asIntN(64, BigInt(`0x${createHash('md5').update(text, 'utf8').digest('hex').slice(0, 16)}`)).toString()
}

const boundSql = (v: string) => `jsonb_build_object(
      'min', (array_agg(${v} ORDER BY ${v} ASC) FILTER (WHERE ${v} IS NOT NULL))[1],
      'max', (array_agg(${v} ORDER BY ${v} DESC) FILTER (WHERE ${v} IS NOT NULL))[1],
      'nulls', coalesce(bool_or(${v} IS NULL), false))`

/** Order-by bounds over the rows `rows` (SQL yielding a `data` column), computed by Postgres for values JavaScript can't order as jsonb does. */
async function blockBounds(tx: Tx | typeof sql, collection: string, rows: string, params: unknown[]): Promise<Record<string, unknown>> {
  const spec = keySpec(collection)
  const bounds: Record<string, unknown> = {}
  if (spec.orders.length) {
    const parts = spec.orders.map((field, i) => `'${field}', ${boundSql(`"v${i}"`)}`)
    const columns = spec.orders.map((field, i) => `${jsonPath(field)} AS "v${i}"`)
    const [row] = await tx.unsafe<{ bounds: Record<string, unknown> }[]>(
      `SELECT jsonb_build_object(${parts.join(', ')}) AS bounds FROM (SELECT ${columns.join(', ')} FROM ${rows}) s`, params as any[])
    Object.assign(bounds, row.bounds)
  }
  for (const [field, order] of spec.valueOrders) {
    const groups = await tx.unsafe<{ value: string; bound: unknown }[]>(
      `SELECT value, ${boundSql('v')} AS bound FROM (SELECT data->>'${field}' AS value, ${jsonPath(order)} AS v FROM ${rows}
         WHERE jsonb_typeof(data->'${field}') = 'string') s GROUP BY value LIMIT ${FEW_VALUES + 1}`, params as any[])
    if (groups.length > FEW_VALUES) continue
    for (const { value, bound } of groups) bounds[valueOrderKey(field, value, order)] = bound
  }
  return bounds
}

/** The order rows lie in inside a block: the collection's main equality field, then the order it is read in. */
function sortFields(collection: string): { cluster: string | null; order: string | null } {
  const cluster = clusterField(collection)
  const main = (getDeclaredIndexes().collections[collection]?.indexes ?? []).find((index) => !cluster || index.equals?.includes(cluster))
  return { cluster, order: main?.orderedBy && !isTime(main.orderedBy) ? main.orderedBy : null }
}

/**
 * Packs lines into a block and writes it: a new row, over the block `id`, or as a new row under the
 * id `returning` has in the arctic table, with the `archived_at` it left with: its rows left the hot
 * table then, so `reclaim` owes nothing new for them. Within the block, rows
 * one read wants together lie in neighbouring pieces, in the order it wants them.
 */
async function writeBlock(tx: Tx, database: string, collection: string, lines: Line[], id: string | null, returning?: string): Promise<{ bytes: number; raw: number }> {
  const { cluster, order } = sortFields(collection)
  const rows: { line: Line; doc: unknown; cluster: string; order: number }[] = []
  for (const line of lines) {
    if (rows.length % 256 === 255) await yieldToRequests()
    const doc = JSON.parse(line.data)
    const value = order ? pathValue(doc, order) : null
    rows.push({ line, doc, cluster: String((cluster && pathValue(doc, cluster)) ?? ''), order: Number.isSafeInteger(value) ? (value as number) : 0 })
  }
  rows.sort((a, b) =>
    (a.cluster < b.cluster ? -1 : a.cluster > b.cluster ? 1 : 0) ||
    a.order - b.order ||
    Number(a.line.created_at) - Number(b.line.created_at) ||
    (a.line.id < b.line.id ? -1 : 1))
  const sorted = rows.map((row) => row.line)
  const { payload, rawBytes, dict, ends, rows: pieceRows } = await packLines(sorted.map(encodeLine))
  const meta = await blockMeta(collection, sorted, rows.map((row) => row.doc), pieceRows)
  const bounds = meta.bounds ?? (await blockBounds(tx, collection, `(SELECT doc::jsonb AS data FROM unnest($1::text[]) AS doc) rows`, [sorted.map((line) => line.data)]))
  const pieces: Directory = { dict, ends, rows: pieceRows, created: meta.created, updated: meta.updated, orders: meta.orders, flat: meta.flat }
  const ids = sorted.map((line) => hash64(`${collection}\x1d${line.id}`))

  const verified = freshSpec.get(keyOf(database, collection))
  if (verified && !meta.keys.includes(verified)) freshSpec.delete(keyOf(database, collection))
  fileKeys(keyFilters, database, collection, meta.keys)
  fileKeys(idFilters, database, collection, ids)

  const created = rangeOf(sorted.map((line) => Number(line.created_at)))
  const updated = rangeOf(sorted.map((line) => Number(line.updated_at)))
  const columns = `rows, raw_bytes, created_min, created_max, updated_min, updated_max, ids, keys, masks, bounds, pieces, checksum, payload`
  const values = `$2, $3, $4, $5, $6, $7, $8::bigint[], $9::bigint[], $10::bigint[], $11::jsonb, $12::json, $13, $14`
  const params = [sorted.length, rawBytes, ...created, ...updated, ids, meta.keys, meta.masks, bounds, pieces, checksumOf(payload), payload]
  if (returning) await tx.unsafe(`INSERT INTO ${coldTable(database)} (collection, ${columns}, archived_at, id) SELECT $1, ${values}, archived_at, id FROM ${arcticTable(database)} WHERE id = $15`, [collection, ...params, returning] as any[])
  else if (id === null) await tx.unsafe(`INSERT INTO ${coldTable(database)} (collection, ${columns}, archived_at) VALUES ($1, ${values}, $15)`, [collection, ...params, Date.now()] as any[])
  else await tx.unsafe(`UPDATE ONLY ${coldTable(database)} SET (${columns}) = (${values}) WHERE id = $1`, [id, ...params] as any[])
  return { bytes: payload.length, raw: rawBytes }
}

/**
 * Archives one block from `ids`, in that order: locks those still eligible, packs them, inserts the
 * block and deletes the rows in the same transaction. `consumed` is how many of `ids` it went through.
 */
async function archiveBlock(
  database: string,
  collection: string,
  cutoff: number,
  ids: string[]
): Promise<{ rows: number; bytes: number; raw: number; consumed: number }> {
  const hot = qualifiedTableName(database, collection)
  return sql.begin(async (tx) => {
    const order = new Map(ids.map((id, i) => [id, i]))
    const lines: Line[] = []
    let raw = 0
    let consumed = 0
    while (consumed < ids.length && lines.length < BLOCK_ROWS && raw < BLOCK_RAW_BYTES) {
      const batch = ids.slice(consumed, consumed + SELECT_ROWS)
      consumed += batch.length
      const rows = await tx.unsafe<Line[]>(
        `SELECT id, data::text AS data, created_at, updated_at FROM ${hot}
         WHERE id = ANY($2::text[]) AND created_at < $1 AND updated_at < $1 FOR UPDATE SKIP LOCKED`,
        [cutoff, batch]
      )
      rows.sort((x, y) => order.get(x.id)! - order.get(y.id)!)
      for (const row of rows) {
        lines.push(row)
        raw += row.data.length + row.id.length + 40
      }
    }
    if (!lines.length) return { rows: 0, bytes: 0, raw: 0, consumed }

    // A restore or save cut off by a crash can leave an older cold copy of a hot row.
    await takeCold(tx, database, collection, lines.map((line) => line.id).filter((id) => mayBeCold(database, collection, id)), 'remove')
    const block = await writeBlock(tx, database, collection, lines, null)
    const deleted = await tx.unsafe(`DELETE FROM ${hot} WHERE id = ANY($1::text[])`, [lines.map((line) => line.id)])
    if (deleted.count !== lines.length) throw new Error(`archiving ${database}.${collection}: deleted ${deleted.count} of ${lines.length} rows`)
    return { rows: lines.length, ...block, consumed }
  })
}

/** The declared equality field the most index entries use, the first on a tie: blocks hold rows in its order. */
function clusterField(collection: string): string | null {
  const uses = fieldRanks(collection)
  let best: string | null = null
  for (const [field, n] of uses) if (best === null || n > uses.get(best)!) best = field
  return best
}

/**
 * Block lookups by key or id go through the GIN indexes. With few blocks the planner picks a
 * sequential scan, and with key arrays it expects to match little, a walk of the primary key; both
 * detoast every block's key list, a cost it does not count (1.7 s for 101 games' keys over 7,600
 * blocks, 0.9 ms through the index). JIT is off because the disabled plans' cost would otherwise
 * trigger compiling a sub-millisecond query.
 * The three statements go out together as soon as this is called, the lookup as a prepared
 * statement: no round trip of their own once the connection has seen the lookup's shape.
 */
function viaIndex<T extends readonly any[]>(tx: Tx, query: string, params: unknown[]): Promise<T> {
  return Promise.all([
    tx.unsafe('SET LOCAL enable_seqscan = off; SET LOCAL enable_indexscan = off; SET LOCAL jit = off'),
    tx.unsafe(query, params as any[], { prepare: true }),
    tx.unsafe('SET LOCAL enable_seqscan TO DEFAULT; SET LOCAL enable_indexscan TO DEFAULT; SET LOCAL jit TO DEFAULT'),
  ]).then(([, rows]) => rows as unknown as T)
}

/**
 * The blocks that may hold these ids, with the positions (from 1) where each could be. The collection
 * test is an expression for the reason in lookupBlocks: 20 ids otherwise read every block's id list.
 */
function blocksWith(tx: Tx, database: string, collection: string, ids: string[], columns: string, tail = ''): Promise<(BlockHead & { positions: number[] })[]> {
  const hashes = [...new Set(ids)].map((id) => hash64(`${collection}\x1d${id}`))
  // A call per id unpacks the block's id list each time; past a few ids, one pass over the list is cheaper.
  const positions = hashes.length < 9
    ? `SELECT unnest(array_positions(ids, k)) FROM unnest($2::bigint[]) AS k`
    : `SELECT n::int FROM unnest(ids) WITH ORDINALITY AS u(x, n) WHERE x = ANY($2::bigint[])`
  return viaIndex(tx, `SELECT ${columns}, ARRAY(${positions}) AS positions FROM ONLY ${coldTable(database)}
     WHERE (collection || '') = $1 AND ids && $2::bigint[] ORDER BY id ${tail}`, [collection, hashes])
}

/**
 * Takes rows out of cold storage inside the caller's transaction. `thaw` puts them back in
 * the hot table, `remove` drops them, `replace` drops them for a hot row already saved, `peek` only
 * reports them. Returns the rows found. None of them asks the destination for anything: an arctic row
 * that goes is named in its block's `removed`, and a replaced one is settled later.
 */
export async function takeCold(
  tx: Tx,
  database: string,
  collection: string,
  ids: string[],
  mode: 'thaw' | 'remove' | 'replace' | 'peek'
): Promise<TakenRow[]> {
  if (!ids.length || !(await hasColdTable(database, tx))) return []
  if (mode === 'peek') return [...(await peekCold(tx, database, collection, ids)), ...(await dropArctic(tx, database, collection, ids, mode))]
  const found = await takePacked(tx, database, collection, ids, mode)
  if (mode === 'thaw' || !arcticFilters.has(keyOf(database, collection))) return found
  return [...found, ...(await dropArctic(tx, database, collection, ids, mode))]
}

type TakenRow = { id: string; created_at?: number }

async function takePacked(tx: Tx, database: string, collection: string, ids: string[], mode: 'thaw' | 'remove' | 'replace'): Promise<ColdRow[]> {
  const blocks = (await blocksWith(tx, database, collection, ids, `${headColumns(database)}, payload`, 'FOR UPDATE')) as (BlockHead & { positions: number[]; payload: Buffer })[]
  const wanted = new Set(ids)
  const isWanted = (line: string) => wanted.has(lineId(line))
  const found: ColdRow[] = []
  for (const block of blocks) {
    let taken: string[]
    let left: number
    if (block.pieces) {
      const rest = await dropRows(block.payload, block.pieces, block.positions.map((n) => n - 1), isWanted)
      taken = rest.dropped
      left = block.rows - taken.length
      if (!taken.length) continue
      if (left) {
        await tx.unsafe(
          `UPDATE ONLY ${coldTable(database)} SET rows = $2, raw_bytes = raw_bytes - $3, checksum = $4, payload = $5, pieces = $6::json,
             ids = ARRAY(SELECT x FROM unnest(ids) WITH ORDINALITY AS u(x, n) WHERE n <> ALL($7::int[]) ORDER BY n) WHERE id = $1`,
          [block.id, left, taken.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0), checksumOf(rest.payload), rest.payload, rest.dir, rest.positions.map((n) => n + 1)] as any[]
        )
      }
    } else {
      const lines = openBlock(block)
      taken = lines.filter(isWanted)
      left = lines.length - taken.length
      if (!taken.length) continue
      if (left) await writeBlock(tx, database, collection, lines.filter((line) => !isWanted(line)).map(splitLine), block.id)
    }
    if (!left) await tx.unsafe(`DELETE FROM ONLY ${coldTable(database)} WHERE id = $1`, [block.id])
    for (const line of taken) found.push(parseLine(line))
    if (mode === 'thaw') {
      await recordConflicts(tx, database, collection, await countConflicts(tx, database, collection, taken))
      await insertHot(tx, database, collection, taken)
    }
    adjustTotals(database, collection, left ? 0 : -1, -taken.length)
  }
  return found
}

/**
 * Cold rows back into the hot table, where a hot copy wins. A save that replaced a cold row, and has not taken its cold
 * copy yet, gave the hot copy a new created; it gets its own back.
 */
function insertHot(tx: Tx, database: string, collection: string, lines: string[]) {
  return tx.unsafe(
    `INSERT INTO ${qualifiedTableName(database, collection)} AS hot (id, data, created_at, updated_at) ${LINES_TO_ROWS}
     ON CONFLICT (id) DO UPDATE SET created_at = EXCLUDED.created_at WHERE hot.created_at > EXCLUDED.created_at`,
    lineParams(lines)
  )
}

/** How many of these cold rows are also hot with other contents; a row a restore has just copied back is the same row. */
async function countConflicts(q: Tx | typeof sql, database: string, collection: string, lines: string[]): Promise<number> {
  const [ids, , , updated] = lineParams(lines)
  const [{ conflicts }] = await q.unsafe<{ conflicts: number }[]>(
    `SELECT count(*)::int AS conflicts FROM unnest($1::text[], $2::bigint[]) AS block(id, updated_at)
     JOIN ${qualifiedTableName(database, collection)} AS hot ON hot.id = block.id AND hot.updated_at <> block.updated_at`, [ids, updated])
  return conflicts
}

/** Cold rows by id, without changing anything, unpacking only the pieces that hold them. */
async function peekCold(tx: Tx, database: string, collection: string, ids: string[]): Promise<ColdRow[]> {
  return rowsOf(tx, database, await blocksWith(tx, database, collection, ids, headColumns(database)), ids)
}

const printOf = (hash: string): Uint8Array => {
  const bytes = Buffer.alloc(8)
  bytes.writeBigInt64BE(BigInt(hash))
  return bytes.subarray(0, PRINT)
}
const printNumber = (bytes: Buffer, at: number) => bytes.readUInt32BE(at) * 65_536 + bytes.readUInt16BE(at + 4)

type ArcticHead = BlockHead & { positions: number[]; held: string[] }

/**
 * The arctic blocks that hold these ids, from what is kept here: the filter names the blocks that may,
 * their `prints` say where each id is (positions from 1). A print is 48 bits of the id's hash; two ids
 * sharing one inside the same block is a 1 in 70 billion chance per lookup.
 */
async function arcticBlocksWith(q: Tx | typeof sql, database: string, collection: string, ids: string[], tail = ''): Promise<{ named: number; heads: ArcticHead[] }> {
  const filter = arcticFilters.get(keyOf(database, collection))
  if (!filter) return { named: 0, heads: [] }
  const byPrint = new Map<number, string>()
  const blocks = new Set<string>()
  for (const id of ids) {
    const print = printOf(hash64(`${collection}\x1d${id}`))
    byPrint.set(printNumber(Buffer.from(print), 0), id)
    for (const block of filter.candidates(print)) blocks.add(block)
  }
  if (!blocks.size) return { named: 0, heads: [] }
  const rows = await q.unsafe<(BlockHead & { prints: Buffer })[]>(
    `SELECT ${headColumns(database)}, prints FROM ${arcticTable(database)} WHERE id = ANY($1::bigint[]) ORDER BY id ${tail}`, [[...blocks]])
  const heads: ArcticHead[] = []
  for (const { prints, ...head } of rows) {
    const removed = new Set(head.removed)
    const positions: number[] = []
    const held: string[] = []
    for (let at = 0; at < prints.length; at += PRINT) {
      const id = byPrint.get(printNumber(prints, at))
      if (id === undefined || removed.has(id)) continue
      positions.push(at / PRINT + 1)
      held.push(id)
    }
    if (held.length) heads.push({ ...head, positions, held })
  }
  return { named: blocks.size, heads }
}

/** The arctic part of `takeCold`. */
async function dropArctic(tx: Tx, database: string, collection: string, ids: string[], mode: 'remove' | 'replace' | 'peek'): Promise<TakenRow[]> {
  const { named, heads } = await arcticBlocksWith(tx, database, collection, ids, mode === 'peek' ? '' : 'FOR UPDATE')
  const found: TakenRow[] = heads.flatMap((head) => head.held.map((id) => ({ id })))
  if (mode === 'peek') return found
  // A block that came back to the block table after `takePacked` looked there has its rows there now.
  if (heads.length < named) found.push(...(await takePacked(tx, database, collection, ids, mode)))
  if (mode === 'replace') {
    const held = heads.flatMap((head) => head.held)
    if (held.length) await tx.unsafe(`INSERT INTO ${UNSETTLED} SELECT $1, $2, unnest($3::text[]) ON CONFLICT DO NOTHING`, [database, collection, held])
    return found
  }
  for (const head of heads) await strike(tx, database, collection, head, head.held)
  return found
}

/** Takes rows out of an arctic block whose row the caller has locked. */
async function strike(tx: Tx, database: string, collection: string, head: BlockHead, ids: string[]) {
  const [{ rows }] = await tx.unsafe<{ rows: number }[]>(
    `UPDATE ${arcticTable(database)} SET removed = coalesce(removed, '{}') || $2::text[], rows = rows - $3 WHERE id = $1 RETURNING rows`, [head.id, ids, ids.length])
  if (rows <= 0) await tx.unsafe(`DELETE FROM ${arcticTable(database)} WHERE id = $1`, [head.id])
  await tx.unsafe(`DELETE FROM ${UNSETTLED} WHERE database = $1 AND collection = $2 AND id = ANY($3::text[])`, [database, collection, ids])
  adjustTotals(database, collection, rows <= 0 ? -1 : 0, -ids.length)
}

/**
 * Brings arctic rows back hot. The rows are fetched first, on the arctic pool, so the transaction
 * that moves them waits on nothing; if another request took a row out of the block meanwhile, that one counts.
 */
export async function recall(database: string, collection: string, ids: string[]) {
  if (!arcticFilters.has(keyOf(database, collection))) return
  const hot = qualifiedTableName(database, collection)
  const { heads } = await arcticBlocksWith(sql, database, collection, ids)
  if (!heads.length) return
  const wanted = new Set(ids)
  for (const head of heads) {
    const pieces = [...new Set(head.positions.map((n) => pieceAt(directory(head), n - 1)))]
    const lines = (await onArcticPool((tx) => openPieces(tx, database, pieces.map((piece) => ({ head, piece })), true))).flat().filter((line) => wanted.has(lineId(line)))
    if (!lines.length) continue
    await sql.begin(async (tx) => {
      const taken = lines.map(lineId)
      // Hot rows before the block, the order a delete by query locks them in.
      await tx.unsafe(`SELECT 1 FROM ${hot} WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE`, [taken])
      const [still] = await tx.unsafe(
        `SELECT 1 FROM ${arcticTable(database)} WHERE id = $1 AND object = $2 AND NOT coalesce(removed, '{}') && $3::text[] FOR UPDATE`, [head.id, head.object!, taken])
      if (!still) return
      await insertHot(tx, database, collection, lines)
      await strike(tx, database, collection, head, taken)
    })
  }
}

async function rowsOf(tx: Tx, database: string, heads: (BlockHead & { positions: number[] })[], ids: string[]): Promise<ColdRow[]> {
  const wanted = new Map<string, WantedPiece>()
  for (const head of heads) {
    for (const position of head.positions) {
      const piece = pieceAt(directory(head), position - 1)
      wanted.set(`${head.id}/${piece}`, { head, piece })
    }
  }
  const names = new Set(ids)
  const pieces = await openPieces(tx, database, [...wanted.values()], true)
  return pieces.flat().filter((line) => names.has(lineId(line))).map(parseLine)
}

function adjustTotals(database: string, collection: string, blocks: number, rows: number) {
  const key = keyOf(database, collection)
  const t = totals.get(key) ?? { blocks: 0, rows: 0, bytes: 0, rawBytes: 0 }
  t.blocks = Math.max(0, t.blocks + blocks)
  t.rows = Math.max(0, t.rows + rows)
  totals.set(key, t)
}

const existingTables = new Set<string>()

/**
 * Per collection, Bloom filters of every key and every row id its blocks were written with. A list
 * whose pinned values none of them hold cannot touch a block, so it runs as the plain hot query: no
 * snapshot, no block lookup, the cost it has without cold storage. Likewise a new row, a delete or a
 * hot miss whose id no block was written with skips the block lookup. Both go in before their block
 * commits, so a list asks again after its query: a row the query missed because it was being packed
 * has its keys in the filter by then. A save needs no such check: a block holding its id
 * commits before the save's own row lock is granted.
 */
class KeyFilter {
  private parts: { bits: Uint32Array; width: number; capacity: number; size: number }[] = []

  add(hi: number, lo: number) {
    let part = this.parts[this.parts.length - 1]
    if (!part || part.size >= part.capacity) {
      const capacity = part ? part.capacity * 2 : 1 << 20
      part = { bits: new Uint32Array((capacity * FILTER_BITS) / 32), width: capacity * FILTER_BITS, capacity, size: 0 }
      this.parts.push(part)
    }
    for (let i = 0; i < FILTER_HASHES; i++) {
      const bit = ((lo + Math.imul(i, hi)) >>> 0) % part.width
      part.bits[bit >>> 5] |= 1 << (bit & 31)
    }
    part.size++
  }

  has(hi: number, lo: number): boolean {
    return this.parts.some((part) => {
      for (let i = 0; i < FILTER_HASHES; i++) {
        const bit = ((lo + Math.imul(i, hi)) >>> 0) % part.width
        if (!(part.bits[bit >>> 5] & (1 << (bit & 31)))) return false
      }
      return true
    })
  }
}

// 12 bits and 8 hashes per entry: 0.3% false positives per full part, about 1.5% over the five parts of 31M row ids.
const FILTER_BITS = 12
const FILTER_HASHES = 8
const keyFilters = new Map<string, KeyFilter>()
const idFilters = new Map<string, KeyFilter>()
/** Per collection, which arctic blocks may hold a row id. A collection has one from its first moved block on. */
const arcticFilters = new Map<string, BlockFilter>()
let filtersReady = false

function filterOf(filters: Map<string, KeyFilter>, key: string): KeyFilter {
  let filter = filters.get(key)
  if (!filter) filters.set(key, (filter = new KeyFilter()))
  return filter
}

/** Adds a block's keys or id hashes (signed 64-bit integers as text) to its collection's filter. */
function fileKeys(filters: Map<string, KeyFilter>, database: string, collection: string, keys: string[]) {
  const filter = filterOf(filters, keyOf(database, collection))
  for (const k of keys) {
    const n = BigInt.asUintN(64, BigInt(k))
    filter.add(Number(n >> 32n), Number(n & 0xffffffffn))
  }
}

/** Fills every collection's filter from its blocks, a few at a time, before any read relies on them. */
async function buildFilters() {
  const t0 = performance.now()
  let blocks = 0
  for (const database of await coldDatabases()) {
    let after = '0'
    for (;;) {
      const rows = await sql.unsafe<{ id: string; collection: string; keys: Buffer | null; ids: Buffer | null }[]>(
        `SELECT id, collection, (SELECT string_agg(int8send(k), ''::bytea) FROM unnest(keys) k) AS keys,
           (SELECT string_agg(int8send(i), ''::bytea) FROM unnest(ids) i) AS ids
         FROM ${coldTable(database)} WHERE id > $1 ORDER BY id LIMIT 64`,
        [after]
      )
      if (!rows.length) break
      for (const row of rows) {
        const key = keyOf(database, row.collection)
        for (const [filters, bytes] of [[keyFilters, row.keys], [idFilters, row.ids]] as const) {
          const filter = filterOf(filters, key)
          for (let o = 0; o + 8 <= (bytes?.length ?? 0); o += 8) filter.add(bytes!.readUInt32BE(o), bytes!.readUInt32BE(o + 4))
        }
      }
      after = rows[rows.length - 1].id
      blocks += rows.length
      await yieldToRequests()
    }
  }
  filtersReady = true
  if (blocks) console.log(`ezbase: read the keys of ${blocks} cold blocks in ${Math.round(performance.now() - t0)} ms`)
}

function fileArctic(database: string, collection: string, block: string, prints: Uint8Array) {
  const key = keyOf(database, collection)
  const filter = arcticFilters.get(key) ?? new BlockFilter()
  filter.add(block, prints)
  arcticFilters.set(key, filter)
}

/** Finds the databases with arctic blocks and files their rows, before the first request: without its filter an arctic row reads as missing. */
async function buildArcticFilters() {
  const t0 = performance.now()
  let blocks = 0
  for (const database of await coldDatabases()) {
    const [{ exists }] = await sql<{ exists: boolean }[]>`SELECT to_regclass(${arcticTable(database)}) IS NOT NULL AS exists`
    if (!exists) continue
    arcticDatabases.add(database)
    let after = '0'
    for (;;) {
      const rows = await sql.unsafe<{ id: string; collection: string; prints: Buffer }[]>(
        `SELECT id, collection, prints FROM ${arcticTable(database)} WHERE id > $1 ORDER BY id LIMIT 256`, [after])
      if (!rows.length) break
      for (const row of rows) fileArctic(database, row.collection, row.id, row.prints)
      after = rows[rows.length - 1].id
      blocks += rows.length
    }
  }
  const bytes = [...arcticFilters.values()].reduce((sum, filter) => sum + filter.bytes, 0)
  if (blocks) console.log(`ezbase: read the rows of ${blocks} arctic blocks in ${Math.round(performance.now() - t0)} ms, ${bytes} bytes in memory`)
}

/** Replaces the collection's id filter with one of the blocks still here, so moving blocks out gives its memory back. */
async function refileIds(database: string, collection: string) {
  const filter = new KeyFilter()
  let after = '0'
  for (;;) {
    const rows = await sql.unsafe<{ id: string; ids: Buffer | null }[]>(
      `SELECT id, (SELECT string_agg(int8send(i), ''::bytea) FROM unnest(ids) i) AS ids
       FROM ONLY ${coldTable(database)} WHERE collection = $1 AND id > $2 ORDER BY id LIMIT 8`, [collection, after])
    if (!rows.length) break
    for (const { ids } of rows) for (let o = 0; o + 8 <= (ids?.length ?? 0); o += 8) filter.add(ids!.readUInt32BE(o), ids!.readUInt32BE(o + 4))
    after = rows[rows.length - 1].id
    await yieldToRequests()
  }
  idFilters.set(keyOf(database, collection), filter)
}

const holds = (filter: KeyFilter, text: string) => {
  const digest = createHash('md5').update(text, 'utf8').digest()
  return filter.has(digest.readUInt32BE(0), digest.readUInt32BE(4))
}

/** Whether a block may have been written with this row: false only once every block's ids are in the filter and this one is not. */
export function mayBeCold(database: string, collection: string, id: string): boolean {
  if (!filtersReady) return true
  const key = keyOf(database, collection)
  const filter = idFilters.get(key)
  if (filter && holds(filter, `${collection}\x1d${id}`)) return true
  return !!arcticFilters.get(key)?.candidates(printOf(hash64(`${collection}\x1d${id}`))).length
}

/** Whether no block of the scope's collection can hold a row it selects: some pinned field has none of its values in the filter. */
function provenHot(database: string, scope: ColdScope): boolean {
  const filter = keyFilters.get(keyOf(database, scope.collection))
  if (!filter) return true
  if (scope.wheres.some(([, op, value]) => op === 'in' && Array.isArray(value) && value.length === 0)) return true
  for (const [field, values] of equalityValues(scope)) {
    if (holds(filter, `${scope.collection}\x1d\x1e${field}`)) continue
    if (values.every((value) => !holds(filter, `${scope.collection}\x1d${field}\x1f${value}`))) return true
  }
  return false
}

/**
 * Per collection, the key spec every block was last seen to carry: set when rekeying finds no block
 * under another spec, cleared when a block is written under another one. Archiving and rekeying are
 * the only writers of block keys, both in this process.
 */
const freshSpec = new Map<string, string>()

/**
 * Whether the database has a block table. Inside a transaction, pass it: a pooled query there
 * waits for a second connection, and when every connection holds such a transaction none comes
 * (saves hung for minutes between declaring a collection and its first pass).
 */
async function hasColdTable(database: string, q: Tx | typeof sql = sql): Promise<boolean> {
  if (ensuredTables.has(database) || existingTables.has(database)) return true
  const [row] = await q.unsafe<{ exists: boolean }[]>(`SELECT to_regclass($1) IS NOT NULL AS exists`, [coldTable(database)])
  if (row.exists) existingTables.add(database)
  return row.exists
}

/**
 * Brings one block back hot, a few rows per commit; the block goes with its last rows. Restored at
 * once, a block wrote 9.4 MB of WAL in one statement, more than Postgres's WAL buffers hold, and under
 * Aura's post-restart burst every save waited up to 1.5 s behind it. Until the block is gone its
 * restored rows are both hot and cold, and read as their hot copy. A row that was hot before with
 * other contents keeps them, the newer ones: every write lands hot. Returns null when no blocks are left here.
 */
async function thawBlock(database: string, collection: string): Promise<{ rows: number; conflicts: number } | null> {
  const cold = coldTable(database)
  let t0 = performance.now()
  const [block] = await sql.unsafe<(BlockHead & { payload: Buffer })[]>(
    `SELECT ${headColumns(database)}, payload FROM ONLY ${cold} WHERE collection = $1 ORDER BY id LIMIT 1`, [collection])
  if (!block) return null
  const lines = openBlock(block)
  const conflicts = await countConflicts(sql, database, collection, lines)
  for (let start = 0; start < lines.length; start += THAW_ROWS) {
    const unchanged = await sql.begin(async (tx) => {
      // A save or delete of a cold row rewrites its block; what was read of it is then out of date.
      const [held] = await tx.unsafe(`SELECT 1 FROM ONLY ${cold} WHERE id = $1 AND checksum = $2 FOR UPDATE`, [block.id, block.checksum])
      if (!held) return false
      await insertHot(tx, database, collection, lines.slice(start, start + THAW_ROWS))
      if (start + THAW_ROWS >= lines.length) {
        await tx.unsafe(`DELETE FROM ONLY ${cold} WHERE id = $1`, [block.id])
        await recordConflicts(tx, database, collection, conflicts)
      }
      return true
    })
    if (!unchanged) return thawBlock(database, collection)
    await rest(database, collection, t0, 9)
    t0 = performance.now()
  }
  return { rows: lines.length, conflicts }
}

// ── Reads ────────────────────────────────────────────────────────

/**
 * Connections for work that waits on the destination. However slow it gets, only reads that need it
 * queue behind each other; every other request keeps the main pool to itself.
 */
const arcticPool = connect(8, 60)

function onArcticPool<T>(work: (tx: Tx) => Promise<T>, isolation = 'isolation level repeatable read'): Promise<T> {
  return arcticPool.begin(isolation, async (tx) => {
    fetches.set(tx, { requests: 0, bytes: 0 })
    return work(tx)
  }) as Promise<T>
}

/** A transaction that may read arctic blocks: it starts on the main pool and over again on the arctic one if it does. */
export async function coldTransaction<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
  try {
    return (await sql.begin(work)) as T
  } catch (error) {
    if (!(error instanceof NeedsDestination)) throw error
    return onArcticPool(work, '')
  }
}

/** One snapshot for work that cannot start over, such as a backup writing its archive. */
export function coldSnapshot<T>(database: string, collection: string, work: (tx: Tx) => Promise<T>): Promise<T> {
  if (arcticFilters.has(keyOf(database, collection))) return onArcticPool(work)
  return sql.begin('isolation level repeatable read', work) as Promise<T>
}

/** Reads in one snapshot, its BEGIN going out in the same write as the first statement and its COMMIT not waited for. */
async function inSnapshot<T>(read: (tx: Tx) => Promise<T>): Promise<T> {
  const conn = await sql.reserve()
  const tx = conn as unknown as Tx
  const end = (statement: string) => tx.unsafe(statement).then(() => conn.release(), () => conn.release())
  tx.unsafe('BEGIN ISOLATION LEVEL REPEATABLE READ').catch(() => {})
  try {
    const out = await read(tx)
    end('COMMIT')
    return out
  } catch (error) {
    end('ROLLBACK')
    if (error instanceof NeedsDestination) return onArcticPool(read)
    throw error
  }
}

/** One document by id, hot first. An id that may be in a block is looked for in both places in one snapshot. */
export async function readDoc(
  database: string,
  collection: string,
  id: string,
  report?: (fetched: Fetched) => void
): Promise<Record<string, unknown> | null> {
  const hot = qualifiedTableName(database, collection)
  const hotRow = async (tx: Tx) => (await tx.unsafe(`SELECT * FROM ${hot} WHERE id = $1`, [id], { prepare: true }))[0]
  const maybeCold = () => coldEnabled(database, collection) && mayBeCold(database, collection, id)
  if (!maybeCold()) {
    const row = await hotRow(sql as unknown as Tx)
    if (row || !maybeCold()) return row ?? null
  }
  if (!(await hasColdTable(database))) return (await hotRow(sql as unknown as Tx)) ?? null
  return inSnapshot(async (tx) => {
    const [row, heads, arctic] = await Promise.all([
      hotRow(tx),
      blocksWith(tx, database, collection, [id], headColumns(database)),
      arcticBlocksWith(tx, database, collection, [id]),
    ])
    if (row) return row
    const [cold] = await rowsOf(tx, database, [...heads, ...arctic.heads], [id])
    const fetched = fetches.get(tx)
    if (fetched) report?.(fetched)
    return cold ?? null
  })
}

export type ColdScope = { collection: string; wheres: WhereClause[]; filters?: AppliedFilter[]; main?: boolean }
export type { ColdOrder }
/** What a read took from cold storage: blocks looked into, pieces unpacked, the rows in them, and what it fetched from the destination. */
export type ColdInfo = { blocks: number; pieces: number; rows: number; ms: number; fetched?: Fetched }

/** The collections a query reads that hold or may hold cold rows: the queried one and any `in` subquery's. */
export function coldScopes(
  database: string,
  collection: string,
  wheres: WhereClause[],
  filters: AppliedFilter[] | undefined,
  subqueries?: SubqueryAccess
): ColdScope[] {
  const scopes: ColdScope[] = []
  if (coldEnabled(database, collection)) scopes.push({ collection, wheres, filters, main: true })
  for (const [, op, value] of wheres) {
    if (op !== 'in' || !isSubquery(value)) continue
    const sub = parseSubquery(value)
    if (coldEnabled(database, sub.collection)) scopes.push({ collection: sub.collection, wheres: sub.where, filters: subqueries?.get(sub.collection)?.filters })
  }
  return scopes
}

type KeyCondition = { hashes: string[]; rank: number; marker: string | null }

/**
 * Per condition of the scope that keys can answer, the hashes a block or piece must hold one of. A
 * declared multi-field set the query pins down is one too, on blocks that carry the set's marker.
 */
function keyConditions(scope: ColdScope): KeyCondition[] {
  const conditions: KeyCondition[] = []
  const rank = fieldRanks(scope.collection)
  const keyed = (field: string, values: string[]) => {
    const hashes = [...values.map((value) => hash64(`${scope.collection}\x1d${field}\x1f${value}`)), hash64(`${scope.collection}\x1d\x1e${field}`)]
    conditions.push({ hashes, rank: rank.get(field) ?? 0, marker: null })
  }
  for (const [field, op, value] of scope.wheres) {
    if (isTime(field) || !FIELD_RE.test(field)) continue
    if (op === '==' && typeof value === 'string') keyed(field, [value])
    else if (op === 'in' && Array.isArray(value) && value.length && value.every((v) => typeof v === 'string')) keyed(field, value as string[])
  }
  for (const f of scope.filters ?? []) {
    if (!FIELD_RE.test(f.field)) continue
    if (f.values?.length) keyed(f.field, f.values)
    else if (!f.values && f.value !== null) keyed(f.field, [f.value])
  }
  const pinned = equalityValues(scope)
  for (const set of keySpec(scope.collection).composites) {
    if (!set.every((field) => pinned.has(field))) continue
    let combos: string[][] = [[]]
    for (const field of set) combos = combos.flatMap((combo) => pinned.get(field)!.map((value) => [...combo, value]))
    if (combos.length > 256) continue
    conditions.push({ hashes: combos.map((combo) => compositeKey(scope.collection, set, combo)), rank: Infinity, marker: compositeMarker(scope.collection, set) })
  }
  return conditions
}

/**
 * SQL conditions on a block that hold whenever the block could contain a row matching the scope, and
 * whether one of them goes through the keys index. Only the most selective key condition does: each
 * further one makes the index read every block holding a common value (4 market types next to 100
 * games: 33 ms instead of 0.15 ms); the others are checked on the few blocks it finds.
 */
function prune(scope: ColdScope, params: unknown[], fresh: boolean): { preds: string[]; indexed: boolean } {
  const preds: string[] = []
  for (const [field, op, value] of scope.wheres) {
    if (field === 'created' || field === 'updated') {
      const n = timeValue(value)
      if (n === null) continue
      params.push(n)
      const p = `$${params.length}::bigint`
      const col = field === 'created' ? 'created' : 'updated'
      if (op === '>') preds.push(`${col}_max > ${p}`)
      else if (op === '>=') preds.push(`${col}_max >= ${p}`)
      else if (op === '<') preds.push(`${col}_min < ${p}`)
      else if (op === '<=') preds.push(`${col}_min <= ${p}`)
      else if (op === '==') preds.push(`${col}_min <= ${p} AND ${col}_max >= ${p}`)
      continue
    }
    if (['<', '<=', '>', '>='].includes(op) && (typeof value === 'number' || typeof value === 'string')) {
      // Blocks record min/max of declared orderedBy fields; a range can skip blocks entirely outside it.
      params.push(field)
      const f = `$${params.length}::text`
      params.push(value)
      const v = `to_jsonb($${params.length}::${typeof value === 'number' ? 'numeric' : 'text'})`
      preds.push(op === '>' || op === '>='
        ? `(NOT bounds ? ${f} OR (bounds->${f}->'max') >= ${v})`
        : `(NOT bounds ? ${f} OR (bounds->${f}->'min') <= ${v})`)
      continue
    }
    if (op === 'in' && Array.isArray(value) && value.length === 0) preds.push('false')
  }
  // Hashes go as one array per condition, so the lookup's text depends only on the query's shape.
  const keyConds: { param: number; rank: number }[] = []
  for (const { hashes, rank, marker } of keyConditions(scope)) {
    params.push(hashes)
    // Blocks keyed before a set was declared lack its marker and could hold any combination. Checking for
    // it reads each candidate block's whole key list; once every block carries the current spec, the index decides.
    if (marker === null || fresh) keyConds.push({ param: params.length, rank })
    else {
      params.push([marker])
      preds.push(`(keys && $${params.length - 1}::bigint[] OR NOT keys @> $${params.length}::bigint[])`)
    }
  }
  const best = keyConds.reduce<{ param: number; rank: number } | null>((top, cond) => (top === null || cond.rank > top.rank ? cond : top), null)
  for (const cond of keyConds) preds.push(cond === best ? `keys && $${cond.param}::bigint[]` : `(keys || '{}'::bigint[]) && $${cond.param}::bigint[]`)
  return { preds, indexed: best !== null }
}

const fieldRankCache = new WeakMap<object, Map<string, Map<string, number>>>()

/** How many declared indexes pin each field of the collection: the most pinned one is the one blocks cluster on. */
function fieldRanks(collection: string): Map<string, number> {
  const declared = getDeclaredIndexes()
  let byCollection = fieldRankCache.get(declared)
  if (!byCollection) fieldRankCache.set(declared, (byCollection = new Map()))
  let ranks = byCollection.get(collection)
  if (!ranks) {
    ranks = new Map()
    for (const index of declared.collections[collection]?.indexes ?? []) {
      for (const field of index.equals ?? []) if (FIELD_RE.test(field)) ranks.set(field, (ranks.get(field) ?? 0) + 1)
    }
    byCollection.set(collection, ranks)
  }
  return ranks
}

/** Top-level fields a scope pins to string values: `==` and `in` clauses and rule filters. */
function equalityValues(scope: ColdScope): Map<string, string[]> {
  const pinned = new Map<string, string[]>()
  const pin = (field: string, values: string[]) => {
    const prev = pinned.get(field)
    pinned.set(field, prev ? prev.filter((value) => values.includes(value)) : values)
  }
  for (const [field, op, value] of scope.wheres) {
    if (!FIELD_RE.test(field)) continue
    if (op === '==' && typeof value === 'string') pin(field, [value])
    else if (op === 'in' && Array.isArray(value) && value.length && value.every((v) => typeof v === 'string')) pin(field, value as string[])
  }
  for (const f of scope.filters ?? []) {
    if (!FIELD_RE.test(f.field)) continue
    if (f.values?.length) pin(f.field, f.values)
    else if (!f.values && f.value !== null) pin(f.field, [f.value])
  }
  return pinned
}

/** The per-value bound key a block may hold for this scope's order: `lastUpdatedAt|marketType=runline`. */
function valueBoundKey(scope: ColdScope, order: ColdOrder): string | null {
  const pinned = equalityValues(scope)
  for (const [field, orderField] of keySpec(scope.collection).valueOrders) {
    const values = pinned.get(field)
    if (orderField === order.field && values?.length === 1) return valueOrderKey(field, values[0], orderField)
  }
  return null
}

/**
 * A block whose rows all sort after the last row of a full hot page cannot change that page.
 * Ties are kept. Postgres puts missing values first in descending order and last in ascending.
 */
function boundaryPredicate(source: string, order: ColdOrder, lastId: string, params: unknown[], valueKey: string | null): string {
  params.push(lastId)
  const idParam = `$${params.length}`
  const last = (expr: string) => `(SELECT ${expr} FROM ${source} WHERE id = ${idParam} LIMIT 1)`
  if (order.field === 'created' || order.field === 'updated') {
    const col = order.field === 'created' ? 'created_at' : 'updated_at'
    return order.desc ? `${order.field}_max >= ${last(col)}` : `${order.field}_min <= ${last(col)}`
  }
  const b = boundExpr(order, params, valueKey)
  const v = last(jsonPath(order.field))
  return order.desc
    ? `(${b} IS NULL OR (${b}->>'nulls')::boolean OR (${b}->'max') >= ${v})`
    : `(${b} IS NULL OR ${v} IS NULL OR (${b}->'min') <= ${v})`
}

/** A block's bounds for the order field: its per-value bounds when it has them, else the block-wide ones. */
function boundExpr(order: ColdOrder, params: unknown[], valueKey: string | null): string {
  params.push(order.field)
  const f = `bounds->$${params.length}::text`
  if (!valueKey) return `(${f})`
  params.push(valueKey)
  return `coalesce(bounds->$${params.length}::text, ${f})`
}

/** Blocks in the order their rows can first appear in a query ordered by `order`. */
function blockOrder(order: ColdOrder | undefined, params: unknown[], valueKey: string | null): string {
  if (!order) return 'id'
  if (order.field === 'created' || order.field === 'updated') {
    return order.desc ? `${order.field}_max DESC, id` : `${order.field}_min ASC, id`
  }
  const b = boundExpr(order, params, valueKey)
  return order.desc
    ? `${b} IS NOT NULL, (${b}->>'nulls')::boolean DESC, (${b}->'max') DESC, id`
    : `(${b}->'min') ASC NULLS FIRST, id`
}

type BlockList = { id: string; rows: number; bound?: Bound | null }[]
type LookupOpts = {
  /** Return each block's bounds for this order. */
  bound?: ColdOrder
  only?: string[]
  order?: ColdOrder
  valueKey?: string | null
  boundary?: (params: unknown[]) => string
}

async function candidates(tx: Tx, database: string, scopes: ColdScope[], opts: LookupOpts = {}): Promise<BlockList> {
  if (!(await hasColdTable(database, tx))) return []
  return lookupBlocks(tx, database, scopes, opts)
}

/** The blocks that could hold rows of the scopes, sent the moment this is called. The block table must exist. */
function lookupBlocks(tx: Tx, database: string, scopes: ColdScope[], opts: LookupOpts = {}): Promise<BlockList> {
  const params: unknown[] = [scopes[0].collection]
  let indexed = true
  const alternatives = scopes.map((scope) => {
    const pruned = prune(scope, params, freshSpec.get(keyOf(database, scope.collection)) === keySpec(scope.collection).marker)
    indexed &&= pruned.indexed
    return pruned.preds.length ? `(${pruned.preds.join(' AND ')})` : 'true'
  })
  // With a key condition in every alternative, the keys index finds the blocks. Written as an
  // expression, the collection test can't send the planner to the collection index instead, which
  // reads every one of the collection's blocks' keys (114 ms for 100 games over 348 blocks).
  let where = `${indexed ? `(collection || '')` : 'collection'} = $1 AND (${alternatives.join(' OR ')})`
  if (opts.only) {
    params.push(opts.only)
    where += ` AND id = ANY($${params.length}::bigint[])`
  }
  if (opts.boundary) where += ` AND ${opts.boundary(params)}`
  const orderBy = blockOrder(opts.order, params, opts.valueKey ?? null)
  const field = opts.bound?.field
  const bound = !opts.bound ? '' : isTime(field!)
    ? `, json_build_object('min', ${field}_min, 'max', ${field}_max, 'nulls', false) AS bound`
    : `, ${boundExpr(opts.bound, params, opts.valueKey ?? null)} AS bound`
  return viaIndex<BlockList>(tx, `SELECT id, rows${bound} FROM ${coldTable(database)} WHERE ${where} ORDER BY ${orderBy}`, params)
}

/** A temp table holding loaded cold rows as text, one row per block, parsed by the query that reads it. */
// lz4 keeps loaded blocks small on disk: a read over every block writes about a tenth of its raw text.
const createTemp = (tx: Tx, name: string) => tx.unsafe(`CREATE TEMP TABLE ${name} (lines text COMPRESSION lz4) ON COMMIT DROP`)

export class ColdReadTooLarge extends Error {}

/** Raw text one read may load: a quarter of the free disk, so cold reads can never fill it. */
function tempBudget(): { left: number } {
  try {
    const stat = fs.statfsSync(DATA_DIR)
    return { left: (stat.bavail * stat.bsize) / 4 }
  } catch {
    return { left: Infinity }
  }
}

const tempRows = (temp: string) =>
  `(SELECT j->>0 AS id, j->3 AS data, (j->>1)::bigint AS created_at, (j->>2)::bigint AS updated_at
    FROM pg_temp.${temp}, string_to_table(${temp}.lines, E'\\n') AS line, LATERAL (SELECT line::jsonb AS j) parsed)`

const unionSource = (database: string, collection: string, temp: string) =>
  `(SELECT id, data, created_at, updated_at FROM ${qualifiedTableName(database, collection)} UNION ALL SELECT * FROM ${tempRows(temp)} AS cold) AS docs`

const NEEDS_ESCAPE = /["\\\u0000-\u001f\ud800-\udfff]/

/** `"field": "value"` exactly as Postgres writes it in jsonb text, or null when escaping could make it differ. */
function needle(field: string, value: unknown): string | null {
  if (typeof value !== 'string' || NEEDS_ESCAPE.test(field) || NEEDS_ESCAPE.test(value)) return null
  return `"${field}": "${value}"`
}

/**
 * A cheap test every line that can match the scope passes: created/updated bounds are exact,
 * and a top-level string equality needs its `"field": "value"` text in the line. Postgres
 * still applies every condition to the lines that pass.
 */
function lineFilter(scope: ColdScope): (line: string) => boolean {
  const tests: ((line: string) => boolean)[] = []
  const anyOf = (field: string, values: unknown[]) => {
    const needles = values.map((value) => needle(field, value))
    if (!needles.length || !needles.every((n) => n !== null)) return
    tests.push((line) => needles.some((n) => line.includes(n!)))
  }
  for (const [field, op, value] of scope.wheres) {
    if (field === 'created' || field === 'updated') {
      const n = timeValue(value)
      if (n === null || !['<', '<=', '>', '>=', '=='].includes(op)) continue
      const second = field === 'updated'
      tests.push((line) => {
        const idEnd = lineIdEnd(line)
        const afterCreated = line.indexOf(',', idEnd + 1)
        const t = second ? Number(line.slice(afterCreated + 1, line.indexOf(',', afterCreated + 1))) : Number(line.slice(idEnd + 1, afterCreated))
        return op === '<' ? t < n : op === '<=' ? t <= n : op === '>' ? t > n : op === '>=' ? t >= n : t === n
      })
      continue
    }
    if (!FIELD_RE.test(field)) continue
    if (op === '==') anyOf(field, [value])
    else if (op === 'in' && Array.isArray(value)) anyOf(field, value)
  }
  for (const f of scope.filters ?? []) {
    if (!FIELD_RE.test(f.field)) continue
    if (f.values?.length) anyOf(f.field, f.values)
    else if (!f.values && f.value !== null) anyOf(f.field, [f.value])
  }
  return (line) => tests.every((test) => test(line))
}

/** Loads blocks into a temp table as text, keeping only lines the scope's own conditions could select. */
async function loadBlocks(tx: Tx, database: string, scopes: ColdScope[], blocks: { id: string }[], name: string, budget: { left: number }, hot: string | null) {
  await createTemp(tx, name)
  return blockLines(tx, database, scopes, blocks, budget, hot, (lines) => tx.unsafe(`INSERT INTO ${name} VALUES ($1)`, [lines.join('\n')]))
}

/** Blocks' lines that the scope's own conditions could select, parsed by Postgres straight into a table of rows. */
async function loadRows(tx: Tx, database: string, scopes: ColdScope[], blocks: { id: string }[], table: string, budget: { left: number }, hot: string) {
  return blockLines(tx, database, scopes, blocks, budget, hot, (lines) =>
    tx.unsafe(`INSERT INTO ${table} (id, data, created_at, updated_at) ${LINES_TO_ROWS}`, lineParams(lines)))
}

/** Every piece of the blocks that could hold a row the scope selects, in the order the blocks are named. */
async function wantedPieces(tx: Tx, database: string, scope: ColdScope | null, ids: string[]): Promise<WantedPiece[]> {
  const conditions = scope ? keyConditions(scope) : []
  const compared = scope ? comparisons(scope.wheres) : []
  const masks = conditions.map((_, i) => `bit_or(m) FILTER (WHERE k = ANY($${i + 2}::bigint[]))`)
  const heads = await tx.unsafe<(BlockHead & { held: (string | null)[] | null })[]>(
    `SELECT ${headColumns(database)}, ${masks.length ? `(SELECT to_json(ARRAY[${masks.join(', ')}]::text[]) FROM unnest(keys, masks) AS held(k, m))` : 'NULL'} AS held
     FROM ${coldTable(database)} WHERE id = ANY($1::bigint[]) ORDER BY array_position($1::bigint[], id)`,
    [ids, ...conditions.map((condition) => condition.hashes)] as any[],
    { prepare: true }
  )
  return heads.flatMap((head) => {
    const dir = directory(head)
    // No mask for a condition means the block has none of its keys to go by: any piece could hold a match.
    const held = (head.held ?? []).reduce((all, mask) => (mask === null ? all : all & BigInt(mask)), -1n)
    return dir.rows.flatMap((_, piece) => ((held >> BigInt(piece)) & 1n && pieceCanHold(dir, piece, compared) ? [{ head, piece }] : []))
  })
}

const rowsIn = ({ head, piece }: WantedPiece) => directory(head).rows[piece]

/**
 * Blocks' lines a scope could select: the pieces that could hold them are fetched and unpacked a
 * block's worth of rows at a time, yielding between, so other requests on this server never wait
 * for long. With `hot` (the collection's table), a line whose id is also hot in this snapshot is
 * dropped: a row both hot and cold reads as its hot copy, the newer one.
 */
async function blockLines(
  tx: Tx,
  database: string,
  scopes: ColdScope[],
  blocks: { id: string }[],
  budget: { left: number },
  hot: string | null,
  sink: (lines: string[]) => Promise<unknown>
): Promise<{ pieces: number; rows: number }> {
  const scope = scopes.length === 1 ? scopes[0] : null
  const matches = scope && lineFilter(scope)
  const read = { pieces: 0, rows: 0 }
  for (let i = 0; i < blocks.length; i += HEADS_AT_ONCE) {
    const pieces = await wantedPieces(tx, database, scope, blocks.slice(i, i + HEADS_AT_ONCE).map((block) => block.id))
    while (pieces.length) {
      let rows = 0
      let n = 0
      while (n < pieces.length && (n === 0 || rows + rowsIn(pieces[n]) <= BLOCK_ROWS)) rows += rowsIn(pieces[n++])
      read.pieces += n
      read.rows += rows
      const opened = await openPieces(tx, database, pieces.splice(0, n), n <= CACHED_PIECES)
      await yieldToRequests()
      const lines = matches ? opened.flatMap((piece) => piece.filter(matches)) : opened.flat()
      if (!lines.length) continue
      for (const line of lines) budget.left -= line.length + 1
      if (budget.left < 0) {
        throw new ColdReadTooLarge('This read would unpack more cold rows than the disk has room for; narrow it with a created range or a declared equals field')
      }
      const [kept] = hot ? await withoutHot(tx, hot, [lines]) : [lines]
      if (kept) await sink(kept)
    }
  }
  return read
}

/** Lines whose id is not also in the hot table, in the caller's snapshot. */
async function withoutHot(tx: Tx, hot: string, found: string[][]): Promise<string[][]> {
  const rows = await tx.unsafe<{ id: string }[]>(`SELECT id FROM ${hot} WHERE id = ANY($1::text[])`, [found.flatMap((lines) => lines.map(lineId))])
  if (!rows.length) return found
  const both = new Set(rows.map((row) => row.id))
  return found.map((lines) => lines.filter((line) => !both.has(lineId(line)))).filter((lines) => lines.length)
}

/** The best rank any row of a block can have. A bound that isn't a whole number says nothing here. */
function blockRank(order: ColdOrder, bound: Bound | null | undefined): number {
  const best = order.desc ? bound?.max : bound?.min
  return Number.isSafeInteger(best) ? bestRank(order, bound) : -Infinity
}

type Ranked = { rank: number; at: number; line: Line }
const byRank = (a: { rank: number; at: number }, b: { rank: number; at: number }) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : a.at - b.at)

/**
 * The first `end` rows of an ordered list, from its hot rows (`hot`, already in order) and the cold
 * pieces that can reach them. Pieces are unpacked in the order their rows can first appear, until the
 * next one starts after the last row of a full page. Equal order values keep one order on every
 * page: hot rows first, then cold ones by block and position.
 *
 * Throws NotExact when only Postgres can say: an order value or condition that isn't a string, a
 * whole number or a boolean, or a cold row that is also hot.
 */
async function mergePage(
  tx: Tx,
  database: string,
  scope: ColdScope,
  test: NonNullable<ReturnType<typeof rowTest>>,
  order: ColdOrder,
  end: number,
  hot: Line[],
  blocks: BlockList
): Promise<{ rows: Line[]; fromCold: Line[]; blocks: number; pieces: number; read: number }> {
  const matches = lineFilter(scope)
  const ranks: number[] = []
  const hotRank = (i: number) => (ranks[i] ??= rowRank(order, hot[i]))
  let cold: Ranked[] = []
  /** How many of the page's rows are cold, and the rank of its last row: Infinity while it isn't full. */
  const cut = () => {
    const total = Math.min(end, hot.length + cold.length)
    let low = Math.max(0, total - hot.length)
    let high = Math.min(total, cold.length)
    while (low < high) {
      const n = (low + high) >> 1
      if (cold[n].rank < hotRank(total - n - 1)) low = n + 1
      else high = n
    }
    const lastCold = low ? cold[low - 1].rank : -Infinity
    const lastHot = total - low ? hotRank(total - low - 1) : -Infinity
    return { coldRows: low, hotRows: total - low, last: total < end ? Infinity : Math.max(lastCold, lastHot) }
  }

  let page = cut()
  const queue = blocks.map((block) => ({ id: block.id, at: Number(block.id), rank: blockRank(order, block.bound) })).sort(byRank)
  const open: (WantedPiece & { rank: number; at: number; flat: Set<string> })[] = []
  const used = { blocks: 0, pieces: 0, read: 0 }
  let headsNext = 4
  let piecesNext = 2
  while (true) {
    if (queue.length && queue[0].rank <= page.last && (!open.length || queue[0].rank <= open[0].rank)) {
      let n = 1
      while (n < headsNext && n < queue.length && queue[n].rank <= page.last) n++
      const wanted = await wantedPieces(tx, database, scope, queue.splice(0, n).map((block) => block.id))
      const flats = new Map<BlockHead, Set<string>>()
      for (const { head, piece } of wanted) {
        const dir = directory(head)
        if (!flats.has(head)) flats.set(head, new Set(dir.flat))
        open.push({ head, piece, flat: flats.get(head)!, rank: pieceRank(order, dir, piece), at: Number(head.id) * 64 + piece })
      }
      open.sort(byRank)
      used.blocks += n
      headsNext = Math.min(headsNext * 2, HEADS_AT_ONCE)
      continue
    }
    const missing = end - page.coldRows - page.hotRows
    piecesNext = Math.max(piecesNext, Math.ceil(missing / 64) + 1)
    // Each round of arctic pieces costs a trip to the destination, so a round takes more of them.
    const away = !!open[0]?.head.object
    if (away) piecesNext = Math.max(piecesNext, ARCTIC_PIECES)
    const most = away ? BLOCK_ROWS * 4 : BLOCK_ROWS
    let n = 0
    let rows = 0
    while (n < open.length && n < piecesNext && open[n].rank <= page.last && (n === 0 || rows + rowsIn(open[n]) <= most)) {
      if (n && queue.length && queue[0].rank <= open[n].rank) break
      rows += rowsIn(open[n++])
    }
    if (!n) break
    piecesNext *= 2
    const batch = open.splice(0, n)
    const opened = await openPieces(tx, database, batch, true)
    for (let i = 0; i < n; i++) {
      if (i % 16 === 15) await yieldToRequests()
      const { head, piece, flat } = batch[i]
      const first = directory(head).rows.slice(0, piece).reduce((sum, count) => sum + count, 0)
      opened[i].forEach((text, row) => {
        if (!matches(text)) return
        const line = splitLine(text)
        if (!test(line, flat)) return
        const rank = rowRank(order, line, flat)
        if (rank <= page.last) cold.push({ rank, at: Number(head.id) * BLOCK_ROWS + first + row, line })
      })
    }
    cold = cold.sort(byRank).slice(0, end)
    page = cut()
    used.pieces += n
    used.read += rows
  }

  const fromCold = cold.slice(0, page.coldRows)
  if (fromCold.length) {
    const both = await tx.unsafe(`SELECT 1 FROM ${qualifiedTableName(database, scope.collection)} WHERE id = ANY($1::text[]) LIMIT 1`, [fromCold.map(({ line }) => line.id)])
    if (both.length) throw new NotExact()
  }
  const merged: Line[] = []
  let next = 0
  for (const { rank, line } of fromCold) {
    let low = next
    let high = page.hotRows
    while (low < high) {
      const n = (low + high) >> 1
      if (rank < hotRank(n)) high = n
      else low = n + 1
    }
    while (next < low) merged.push(hot[next++])
    merged.push(line)
  }
  while (next < page.hotRows) merged.push(hot[next++])
  return { rows: merged, fromCold: fromCold.map(({ line }) => line), ...used }
}

/**
 * Runs a read on collections with cold rows in one repeatable-read snapshot. `build` makes the
 * SQL, given each cold collection's union source; `run` executes it in the transaction.
 *
 * The snapshot opens on a reserved connection without waiting for it, and the block lookups go
 * out with it. With `page` (an ordered read with a limit) the hot query goes out in the same
 * write, so a read that finds no blocks costs what the hot query alone costs. Its commit is not
 * waited for.
 *
 * With `page`, blocks load in the order their rows can first appear, and loading stops once
 * every remaining block sorts entirely after the last row of a full page: the newest page of
 * months of cold rows reads none of them, the oldest reads one. A page whose conditions and order
 * can be decided exactly here is merged from pieces (mergePage); any other is Postgres' to make.
 */
export async function coldQuery<T>(
  database: string,
  scopes: ColdScope[],
  opts: {
    page?: {
      order: ColdOrder
      limit: number | null
      offset: number
      /** The rows carry a projection of their documents. */
      projected: boolean
      /** The caller wants the plan of the query that makes the page. */
      explain: boolean
      top: () => { query: string; params: unknown[] }
    }
    build: (sources?: Map<string, string>) => { query: string; params: unknown[] }
    run: (tx: Tx, query: string, params: unknown[], coldBlocks: number) => Promise<T>
  }
): Promise<{ result: T; cold: ColdInfo }> {
  const t0 = performance.now()
  const budget = tempBudget()
  const groups = new Map<string, ColdScope[]>()
  for (const scope of scopes) groups.set(scope.collection, [...(groups.get(scope.collection) ?? []), scope])
  const main = scopes[0].collection
  const paged = opts.page?.limit != null && scopes[0].main ? opts.page : null
  const valueKey = paged && groups.get(main)!.length === 1 ? valueBoundKey(scopes[0], paged.order) : null
  const mergeable = paged && !paged.explain && scopes.length === 1 && paged.offset + paged.limit! <= MERGED_ROWS
    && !(paged.projected && paged.offset) && FIELD_RE.test(paged.order.field)
  const merge = mergeable ? rowTest(scopes[0].wheres, scopes[0].filters) : null
  const spent = (blocks: number, pieces: number, rows: number): ColdInfo => ({ blocks, pieces, rows, ms: performance.now() - t0 })
  const lastOf = (rows: unknown) => {
    const list = rows as { id: string }[]
    return list.length === paged!.limit ? list[list.length - 1].id : null
  }

  const allHot = () => scopes.every((scope) => provenHot(database, scope))
  if (opts.page && filtersReady && allHot()) {
    const { query, params } = opts.build()
    const result = await opts.run(sql as unknown as Tx, query, params, 0)
    if (allHot()) return { result, cold: spent(0, 0, 0) }
  }

  return inSnapshot(async (tx) => {
    const info = (blocks: number, pieces: number, rows: number): ColdInfo => ({ ...spent(blocks, pieces, rows), fetched: fetches.get(tx) })
    const hotTable = qualifiedTableName(database, main)
    const hotSource = `(SELECT id, data, created_at, updated_at FROM pg_temp.ezbase_hot) AS docs`
    const createHot = () => tx.unsafe(`CREATE TEMP TABLE ezbase_hot (id text, data jsonb COMPRESSION lz4, created_at bigint, updated_at bigint) ON COMMIT DROP`)
    const copyHot = (ids: string[]) =>
      tx.unsafe(`INSERT INTO ezbase_hot SELECT id, data, created_at, updated_at FROM ${hotTable} WHERE id = ANY($1::text[])`, [ids])

    const merged = async (page: T, blocks: BlockList): Promise<{ result: T; cold: ColdInfo }> => {
      const { order, limit, offset, projected, top } = paged!
      let hot = page as unknown as Line[]
      if (offset) {
        const { query, params } = top()
        hot = await tx.unsafe<Line[]>(query, params as any[])
      } else if (projected) {
        const value = isTime(order.field) ? 'NULL::jsonb' : jsonPath(order.field)
        hot = await tx.unsafe<Line[]>(
          `SELECT id, created_at, updated_at, CASE WHEN ${value} IS NULL THEN '{}' ELSE jsonb_build_object('${order.field}', ${value})::text END AS data
           FROM unnest($1::text[]) WITH ORDINALITY AS page(id, n) JOIN ${hotTable} USING (id) ORDER BY n`,
          [hot.map((row) => row.id)]
        )
      }
      const { rows, fromCold, ...used } = await mergePage(tx, database, scopes[0], merge!, order, offset + limit!, hot, blocks)
      const cold = () => info(used.blocks, used.pieces, used.read)
      if (!fromCold.length) return { result: page, cold: cold() }
      if (!projected) return { result: rows.slice(offset) as T, cold: cold() }
      const coldIds = new Set(fromCold.map((line) => line.id))
      await createHot()
      await copyHot(rows.map((row) => row.id).filter((id) => !coldIds.has(id)))
      await tx.unsafe(`INSERT INTO ezbase_hot (id, data, created_at, updated_at) ${LINES_TO_ROWS}`, lineParams(fromCold.map(encodeLine)))
      const { query, params } = opts.build(new Map([[main, hotSource]]))
      return { result: await opts.run(tx, query, params, used.blocks), cold: cold() }
    }

    const lookups = (await hasColdTable(database, tx))
      ? [...groups].map(([collection, group]) => lookupBlocks(tx, database, group, merge && collection === main ? { bound: paged!.order, valueKey } : {}).then((blocks) => [collection, blocks] as const))
      : []
    const first = paged ? opts.build() : null
    const [page0, ...listed] = await Promise.all([first && opts.run(tx, first.query, first.params, 0), ...lookups])
    const found = new Map(listed.filter(([, blocks]) => blocks.length))

    if (paged && [...found.keys()].every((collection) => collection === main)) {
      let page = page0 as T
      if (!found.has(main)) return { result: page, cold: info(0, 0, 0) }
      const group = groups.get(main)!
      if (merge) {
        try {
          return await merged(page, found.get(main)!)
        } catch (error) {
          if (!(error instanceof NotExact)) throw error
        }
      }
      let last = lastOf(page)
      let remaining = await lookupBlocks(tx, database, group, {
        order: paged.order,
        valueKey,
        boundary: last === null ? undefined : (p) => boundaryPredicate(hotTable, paged.order, last!, p, valueKey),
      })
      if (!remaining.length) return { result: page, cold: info(0, 0, 0) }
      // No hot row past the hot query's first offset+limit can reach the page, so those rows are
      // copied once and each round below reads one temp table instead of scanning the hot table again.
      // Without an offset they are the page just read, copied by id. Each round's cold rows are
      // parsed straight into the same table.
      await createHot()
      if (paged.offset === 0) {
        await copyHot((page as unknown as { id: string }[]).map((row) => row.id))
      } else {
        const top = paged.top()
        await tx.unsafe(`INSERT INTO ezbase_hot SELECT id, data::jsonb, created_at, updated_at FROM (${top.query}) top`, top.params as any[])
      }
      const sources = new Map([[main, hotSource]])
      let blocks = 0
      let pieces = 0
      let rows = 0
      let chunk = 1
      while (remaining.length) {
        const take = remaining.slice(0, chunk)
        chunk *= 2
        const loaded = await loadRows(tx, database, group, take, 'ezbase_hot', budget, hotTable)
        pieces += loaded.pieces
        rows += loaded.rows
        blocks += take.length
        const { query, params } = opts.build(sources)
        page = await opts.run(tx, query, params, blocks)
        last = lastOf(page)
        const rest = remaining.slice(take.length)
        if (!rest.length) break
        remaining = last === null
          ? rest
          : await lookupBlocks(tx, database, group, {
              only: rest.map((b) => b.id),
              order: paged.order,
              valueKey,
              boundary: (p) => boundaryPredicate(hotSource, paged.order, last!, p, valueKey),
            })
      }
      return { result: page, cold: info(blocks, pieces, rows) }
    }

    if (found.size === 0) {
      const { query, params } = opts.build()
      return { result: await opts.run(tx, query, params, 0), cold: info(0, 0, 0) }
    }
    const sources = new Map<string, string>()
    let blocks = 0
    let pieces = 0
    let rows = 0
    let n = 0
    for (const [collection, list] of found) {
      const name = `ezbase_cold_${n++}`
      const read = await loadBlocks(tx, database, groups.get(collection)!, list, name, budget, qualifiedTableName(database, collection))
      pieces += read.pieces
      rows += read.rows
      blocks += list.length
      sources.set(collection, unionSource(database, collection, name))
    }
    const loaded = info(blocks, pieces, rows)
    const { query, params } = opts.build(sources)
    return { result: await opts.run(tx, query, params, blocks), cold: loaded }
  })
}

/**
 * Delete by query on a collection with cold rows: matching cold rows leave their blocks and
 * matching hot rows are deleted, in one transaction. Returns the ids of the cold rows that went.
 */
export async function deleteColdWhere(
  tx: Tx,
  database: string,
  collection: string,
  scopes: ColdScope[],
  predicates: (sources: Map<string, string>, params: unknown[]) => string[]
): Promise<{ sources: Map<string, string>; removed: string[] }> {
  const sources = new Map<string, string>()
  const groups = new Map<string, ColdScope[]>()
  for (const scope of scopes) groups.set(scope.collection, [...(groups.get(scope.collection) ?? []), scope])
  let n = 0
  let mainTemp: string | null = null
  for (const [name, group] of groups) {
    const blocks = await candidates(tx, database, group)
    if (!blocks.length) continue
    const temp = `ezbase_cold_${n++}`
    // The collection's own cold copies all load, so a row that is also hot loses both copies.
    await loadBlocks(tx, database, name === collection ? [] : group, blocks, temp, tempBudget(), name === collection ? null : qualifiedTableName(database, name))
    sources.set(name, unionSource(database, name, temp))
    if (name === collection) mainTemp = temp
  }
  if (!mainTemp) return { sources, removed: [] }
  const params: unknown[] = []
  const preds = predicates(sources, params)
  const matched = await tx.unsafe<{ id: string }[]>(
    `SELECT id FROM ${tempRows(mainTemp)} AS docs WHERE ${preds.length ? preds.join(' AND ') : 'true'}`,
    params as any[]
  )
  const removed = await takeCold(tx, database, collection, matched.map((row) => row.id), 'remove')
  return { sources, removed: removed.map((row) => row.id) }
}

/** Every cold row of a collection that is not also hot, as backup JSONL lines, read in the caller's snapshot. */
export async function* coldBackupLines(tx: Tx, database: string, collection: string): AsyncGenerator<string> {
  if (!(await hasColdTable(database, tx))) return
  const ids = await tx.unsafe<{ id: string }[]>(`SELECT id FROM ${coldTable(database)} WHERE collection = $1 ORDER BY id`, [collection])
  for (const { id } of ids) {
    const [block] = await tx.unsafe<(BlockHead & { payload: Buffer })[]>(`SELECT ${headColumns(database)}, payload FROM ${coldTable(database)} WHERE id = $1`, [id])
    if (!block) continue
    if (block.object) block.payload = await readObject(block.object, directory(block))
    const [lines = []] = await withoutHot(tx, qualifiedTableName(database, collection), [stillThere(block, openBlock(block))])
    for (const line of lines) {
      const idEnd = lineIdEnd(line)
      const afterCreated = line.indexOf(',', idEnd + 1)
      const afterUpdated = line.indexOf(',', afterCreated + 1)
      yield `{"id":${line.slice(1, idEnd)},"data":${line.slice(afterUpdated + 1, -1)},"created_at":${line.slice(idEnd + 1, afterCreated)},"updated_at":${line.slice(afterCreated + 1, afterUpdated)}}`
    }
  }
}

export async function coldRowCount(database: string, collection: string): Promise<number> {
  return totals.get(keyOf(database, collection))?.rows ?? 0
}

// ── Archiver ─────────────────────────────────────────────────────

async function createdIndexed(database: string, collection: string): Promise<boolean> {
  const [row] = await sql<{ ok: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM pg_index i
      JOIN pg_class t ON t.oid = i.indrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = i.indkey[0]
      WHERE n.nspname = ${`db_${database}`} AND t.relname = ${`col_${collection}`}
        AND a.attname = 'created_at' AND i.indisvalid AND i.indpred IS NULL
    ) AS ok`
  return row.ok
}

async function collectionTables(): Promise<{ database: string; collection: string }[]> {
  const rows = await sql<{ schema: string; table: string }[]>`
    SELECT n.nspname AS schema, c.relname AS table
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname LIKE 'db\\_%' ESCAPE '\\' AND c.relname LIKE 'col\\_%' ESCAPE '\\' AND c.relkind = 'r'
    ORDER BY 1, 2`
  return rows
    .map((row) => ({ database: row.schema.slice(3), collection: row.table.slice(4) }))
    .filter(({ database, collection }) => !validateDatabaseName(database) && !validateCollectionName(collection))
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Follows every block moved in or out of cold storage: idle for `times` as long as the block took, and
 * for as long as Postgres vacuums the collection or its blocks. Moving a block dirties many pages, and the
 * WAL it writes brings checkpoints closer. A vacuum on top of that filled the disk's queue under
 * Aura's post-restart burst, and saves waited up to 1.9 s for their WAL.
 */
async function rest(database: string, collection: string, t0: number, times: number) {
  await sleep(Math.max(20, times * (performance.now() - t0)))
  if (!(await vacuuming(database, collection))) return
  const key = keyOf(database, collection)
  const paused = activity.get(key)!
  activity.set(key, { state: 'waiting for vacuum', since: Date.now() })
  try {
    do await sleep(VACUUM_POLL_MS)
    while (await vacuuming(database, collection))
  } finally {
    activity.set(key, paused)
  }
}

/** Read from the lock VACUUM holds: Postgres shows autovacuum's progress only to a role that may read every session's statistics. */
async function vacuuming(database: string, collection: string): Promise<boolean> {
  const tables = [qualifiedTableName(database, collection), coldTable(database), ...(arcticDatabases.has(database) ? [arcticTable(database)] : [])]
  const rows = await sql`
    SELECT 1 FROM pg_locks l
    JOIN pg_class c ON l.relation IN (c.oid, c.reltoastrelid)
    WHERE c.oid = ANY(${tables}::regclass[])
      AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND l.mode = 'ShareUpdateExclusiveLock' AND l.granted LIMIT 1`
  return rows.length > 0
}

function diskTooFull(): boolean {
  try {
    const stat = fs.statfsSync(DATA_DIR)
    return stat.bavail / stat.blocks < MIN_FREE_FRACTION
  } catch {
    return false
  }
}

async function archive(database: string, collection: string, afterDays: number) {
  const key = keyOf(database, collection)
  if (!(await createdIndexed(database, collection))) {
    activity.set(key, { state: 'waiting for index', since: Date.now() })
    return
  }
  await ensureColdTable(database)
  await rekey(database, collection)
  const cutoff = Date.now() - afterDays * DAY_MS
  const hot = qualifiedTableName(database, collection)
  // Rows wait until a week of them is due, so a pass packs a week of rows sorted together.
  const [due] = await sql.unsafe(`SELECT 1 FROM ${hot} WHERE created_at < $1 AND updated_at < $1 LIMIT 1`, [cutoff - BATCH_MS])
  if (!due) {
    lastPass.set(key, Date.now())
    await reclaim(database, collection)
    return
  }
  activity.set(key, { state: 'archiving', since: Date.now() })
  const field = clusterField(collection)
  const sortKey = field ? `data->>'${field}'` : 'NULL::text'
  let after: { created: string; id: string } | null = null
  let moved = 0
  // Each window's ids wait in a temp table on a connection of its own, in the order they are packed.
  const conn = await sql.reserve()
  try {
    await conn.unsafe(`CREATE TEMP TABLE IF NOT EXISTS ezbase_window (seq bigint PRIMARY KEY, id text NOT NULL, created_at bigint NOT NULL)`)
    while (present && file.collections[collection]) {
      await conn.unsafe('TRUNCATE ezbase_window')
      const params: unknown[] = [cutoff, WINDOW_ROWS]
      let range = ''
      if (after) {
        params.push(after.created, after.id)
        range = `AND created_at >= $3 AND (created_at > $3 OR id > $4)`
      }
      const filled = await conn.unsafe(
        `INSERT INTO ezbase_window SELECT row_number() OVER (ORDER BY k, created_at, id), id, created_at
         FROM (SELECT id, created_at, ${sortKey} AS k FROM ${hot} WHERE created_at < $1 AND updated_at < $1 ${range}
               ORDER BY created_at, id LIMIT $2) w`,
        params as any[]
      )
      if (!filled.count) break
      const [last] = await conn.unsafe<{ created_at: string; id: string }[]>(`SELECT created_at, id FROM ezbase_window ORDER BY created_at DESC, id DESC LIMIT 1`)
      let seq = 0
      while (present && file.collections[collection]) {
        const t0 = performance.now()
        const ids = (await conn.unsafe<{ id: string }[]>(`SELECT id FROM ezbase_window WHERE seq > $1 ORDER BY seq LIMIT $2`, [seq, BLOCK_ROWS])).map((row) => row.id)
        if (!ids.length) break
        const block = await archiveBlock(database, collection, cutoff, ids)
        seq += block.consumed
        if (block.rows) {
          moved += block.rows
          const t = totals.get(key) ?? { blocks: 0, rows: 0, bytes: 0, rawBytes: 0 }
          totals.set(key, { blocks: t.blocks + 1, rows: t.rows + block.rows, bytes: t.bytes + block.bytes, rawBytes: t.rawBytes + block.raw })
        }
        await rest(database, collection, t0, 29)
      }
      if (filled.count < WINDOW_ROWS) break
      after = { created: String(last.created_at), id: last.id }
    }
  } finally {
    await conn.unsafe('DROP TABLE IF EXISTS ezbase_window').catch(() => {})
    conn.release()
    activity.delete(key)
  }
  lastPass.set(key, Date.now())
  if (moved) console.log(`ezbase: archived ${moved} rows of ${database}.${collection}`)
  await reclaim(database, collection)
}

/**
 * Gives back the space of the rows packed since this last finished: a vacuum, and an index rebuild when
 * they were a large share of the collection. What is owed is read from the blocks, so a restart during
 * the pass, the vacuum or the rebuild only delays it. It runs before the next collection starts, at
 * autovacuum's pace: unthrottled, or overlapping the autovacuums of several freshly archived tables,
 * the write-back held every commit behind it.
 */
async function reclaim(database: string, collection: string) {
  const [{ rows, newest }] = await sql.unsafe<{ rows: number; newest: string | null }[]>(
    `SELECT sum(rows)::float8 AS rows, max(archived_at) AS newest FROM ${coldTable(database)}
     WHERE collection = $1 AND archived_at > coalesce((SELECT archived_at FROM ${reclaimedTable(database)} WHERE collection = $1), 0)`, [collection])
  if (newest === null) return
  const key = keyOf(database, collection)
  const hot = qualifiedTableName(database, collection)
  activity.set(key, { state: 'vacuuming', since: Date.now() })
  try {
    await maintenance(async (conn) => {
      await conn.unsafe(`SET vacuum_cost_delay = '2ms'; SET vacuum_cost_limit = 200`)
      await conn.unsafe(`VACUUM (ANALYZE) ${hot}`)
      await conn.unsafe(`ANALYZE ${coldTable(database)}`)
      const [left] = await conn<{ rows: number }[]>`SELECT greatest(reltuples, 0)::float8 AS rows FROM pg_class WHERE oid = ${hot}::regclass`
      if (rows < (left.rows + rows) * REINDEX_FRACTION) return
      activity.set(key, { state: 'rebuilding indexes', since: Date.now() })
      await reindex(conn, database, `col_${collection}`)
    })
    await sql.unsafe(
      `INSERT INTO ${reclaimedTable(database)} (collection, archived_at) VALUES ($1, $2)
       ON CONFLICT (collection) DO UPDATE SET archived_at = EXCLUDED.archived_at`, [collection, newest])
  } finally {
    activity.delete(key)
  }
}

/**
 * Runs long maintenance statements on a connection of their own, so the settings they change apply
 * to all of them and are reset before the pool gets the connection back.
 */
async function maintenance<T>(fn: (conn: postgres.ReservedSql<{}>) => Promise<T>): Promise<T> {
  const conn = await sql.reserve()
  try {
    return await fn(conn)
  } finally {
    await conn.unsafe('RESET ALL').catch(() => {})
    conn.release()
  }
}

/**
 * Rebuilds a table's indexes after a pass took a large share of its rows. Deleted rows only
 * free their index entries for reuse; REINDEX CONCURRENTLY writes compact copies and returns the
 * space to the disk without blocking reads or writes.
 */
async function reindex(conn: postgres.ReservedSql<{}>, database: string, table: string) {
  await dropHalfBuilt(conn, database, table)
  const indexes = await conn<{ name: string; bytes: string }[]>`
    SELECT c.relname AS name, pg_relation_size(c.oid) AS bytes
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_class t ON t.oid = i.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = ${`db_${database}`} AND t.relname = ${table} AND i.indisvalid
    ORDER BY pg_relation_size(c.oid) DESC`
  let before = 0
  let after = 0
  for (const { name, bytes } of indexes) {
    const index = `${schemaName(database)}."${name}"`
    try {
      await conn.unsafe(`REINDEX INDEX CONCURRENTLY ${index}`)
      const [row] = await conn<{ bytes: string }[]>`SELECT pg_relation_size(${index}::regclass) AS bytes`
      before += Number(bytes)
      after += Number(row.bytes)
    } catch (error) {
      console.error(`ezbase: rebuilding ${database}.${name} failed:`, error)
      await dropHalfBuilt(conn, database, table)
    }
  }
  if (before) console.log(`ezbase: rebuilt ${database}.${table} indexes: ${before} → ${after} bytes`)
}

/** Drops the invalid copies a failed or interrupted concurrent rebuild leaves behind: they take space and every write updates them. */
async function dropHalfBuilt(conn: postgres.ReservedSql<{}>, database: string, table: string) {
  const copies = await conn<{ name: string }[]>`
    SELECT c.relname AS name
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    WHERE i.indrelid = ${`${schemaName(database)}."${table}"`}::regclass AND NOT i.indisvalid AND c.relname ~ '_cc(new|old)[0-9]*$'`
  for (const { name } of copies) await conn.unsafe(`DROP INDEX CONCURRENTLY IF EXISTS ${schemaName(database)}."${name}"`)
}

/**
 * Rewrites blocks packed under an older indexes.json, or by 1.27 and 1.28, from their own rows, so
 * their order, pieces, keys and bounds match the current one. Blocks that are away are `rekeyArctic`'s.
 */
async function rekey(database: string, collection: string) {
  const key = keyOf(database, collection)
  const marker = keySpec(collection).marker
  const old = await sql.unsafe<{ id: string; away: boolean }[]>(
    `SELECT id, tableoid <> $3::regclass AS away FROM ${coldTable(database)} WHERE collection = $1 AND NOT keys @> ARRAY[$2::bigint] ORDER BY id`,
    [collection, marker, coldTable(database)])
  if (!old.length) {
    freshSpec.set(key, marker)
    return
  }
  freshSpec.delete(key)
  const stale = old.filter((block) => !block.away)
  if (!stale.length) return
  activity.set(key, { state: 'rekeying', since: Date.now() })
  try {
    for (const { id } of stale) {
      const t0 = performance.now()
      await sql.begin(async (tx) => {
        const [block] = await tx.unsafe<(BlockHead & { payload: Buffer })[]>(`SELECT ${headColumns(database)}, payload FROM ONLY ${coldTable(database)} WHERE id = $1 FOR UPDATE SKIP LOCKED`, [id])
        if (!block) return
        await writeBlock(tx, database, collection, openBlock(block).map(splitLine), id)
      })
      await rest(database, collection, t0, 9)
    }
  } finally {
    activity.delete(key)
  }
  console.log(`ezbase: rekeyed ${stale.length} blocks of ${database}.${collection}`)
}

/** Fetches blocks that left under another indexes.json and lists what they hold under this one. Their objects stay as they are. */
async function rekeyArctic(database: string, collection: string) {
  if (!arcticDatabases.has(database)) return
  const key = keyOf(database, collection)
  const arctic = arcticTable(database)
  const stale = await sql.unsafe<{ id: string }[]>(
    `SELECT id FROM ${arctic} WHERE collection = $1 AND NOT keys @> ARRAY[$2::bigint] ORDER BY id`, [collection, keySpec(collection).marker])
  if (!stale.length) return
  activity.set(key, { state: 'rekeying', since: Date.now() })
  let refused: unknown
  try {
    for (const { id } of stale) {
      const t0 = performance.now()
      const [head] = await sql.unsafe<BlockHead[]>(`SELECT ${headColumns(database)} FROM ${arctic} WHERE id = $1`, [id])
      if (!head) continue
      let payload: Buffer
      try {
        payload = await readObject(head.object!, directory(head))
      } catch (error) {
        if ((error as DestinationUnreachable).down) throw error
        refused = error
        continue
      }
      const lines = openBlock({ ...head, payload }).map(splitLine)
      const docs: unknown[] = []
      for (const line of lines) {
        if (docs.length % 256 === 255) await yieldToRequests()
        docs.push(JSON.parse(line.data))
      }
      const meta = await blockMeta(collection, lines, docs, directory(head).rows)
      const bounds = meta.bounds ?? (await blockBounds(sql, collection, `(SELECT doc::jsonb AS data FROM unnest($1::text[]) AS doc) rows`, [lines.map((line) => line.data)]))
      fileKeys(keyFilters, database, collection, meta.keys)
      await sql.unsafe(
        `UPDATE ${arctic} SET keys = $2::bigint[], masks = $3::bigint[], bounds = $4::jsonb, pieces = $5::json WHERE id = $1`,
        [id, meta.keys, meta.masks, bounds, { ...directory(head), orders: meta.orders, flat: meta.flat }] as any[])
      await rest(database, collection, t0, 9)
    }
  } finally {
    activity.delete(key)
  }
  if (refused) throw refused
  console.log(`ezbase: rekeyed ${stale.length} arctic blocks of ${database}.${collection}`)
  await rekey(database, collection)
}

async function thaw(database: string, collection: string) {
  const key = keyOf(database, collection)
  activity.set(key, { state: 'restoring', since: Date.now() })
  let moved = 0
  try {
    while (!(present && file.collections[collection])) {
      if (diskTooFull()) {
        activity.set(key, { state: 'paused: disk full', since: Date.now() })
        return
      }
      const block = await thawBlock(database, collection)
      if (!block) {
        if (await returnBlock(database, collection)) continue
        totals.delete(key)
        break
      }
      if (block.conflicts) console.warn(`ezbase: ${block.conflicts} rows of ${database}.${collection} were already hot; kept the hot copy`)
      moved += block.rows
      adjustTotals(database, collection, -1, -block.rows)
      activity.set(key, { state: 'restoring', since: activity.get(key)!.since })
    }
  } finally {
    if (activity.get(key)?.state === 'restoring') activity.delete(key)
  }
  if (moved) {
    console.log(`ezbase: restored ${moved} cold rows of ${database}.${collection}`)
    await maintenance((conn) => conn.unsafe(`ANALYZE ${qualifiedTableName(database, collection)}`))
  }
}

/** Moves the collection's blocks whose rows were all created and last updated more than `afterDays` ago to the destination. */
async function moveOut(database: string, collection: string, afterDays: number) {
  const key = keyOf(database, collection)
  if (!destinationSet()) {
    activity.set(key, { state: 'waiting for destination', since: Date.now() })
    return
  }
  const cutoff = Date.now() - afterDays * DAY_MS
  const due = await sql.unsafe<{ id: string }[]>(
    `SELECT id FROM ONLY ${coldTable(database)} WHERE collection = $1 AND created_max < $2 AND updated_max < $2 AND pieces IS NOT NULL ORDER BY id`, [collection, cutoff])
  if (!due.length) {
    if (activity.get(key)?.state === 'waiting for destination') activity.delete(key)
    if (arcticDatabases.has(database)) {
      const [covered] = await sql.unsafe(`SELECT 1 FROM ${reclaimedTable(database)} WHERE collection = '_ezbase_cold'`)
      if (!covered || (await wasted(sql, database)).any) await shrink(database, collection)
    }
    return
  }
  try {
    await ensureArcticTable(database)
  } catch (error) {
    if ((error as { code?: string }).code !== '55P03') throw error
    lastPass.delete(key)
    return
  }
  await sql.unsafe(`DELETE FROM ${reclaimedTable(database)} WHERE collection = '_ezbase_cold'`)
  activity.set(key, { state: 'moving to arctic', since: Date.now() })
  let moved = 0
  try {
    for (const { id } of due) {
      if (!present || file.collections[collection]?.arcticAfterDays !== afterDays) break
      const t0 = performance.now()
      if (await moveBlock(database, collection, id)) moved++
      await rest(database, collection, t0, 4)
    }
  } finally {
    try {
      if (moved) await refileIds(database, collection)
    } finally {
      activity.delete(key)
    }
    if (moved) {
      console.log(`ezbase: moved ${moved} blocks of ${database}.${collection} to the destination`)
      await shrink(database, collection)
    }
  }
}

/**
 * Moves one block: writes its payload to a new object, reads it back, compares, and only then
 * swaps the block's row from the block table to the arctic one, in one transaction. A crash before it
 * leaves the block here and an unused object there. A block a save or delete rewrote meanwhile stays,
 * and goes with the next pass.
 */
async function moveBlock(database: string, collection: string, id: string): Promise<boolean> {
  const cold = coldTable(database)
  const [block] = await sql.unsafe<{ ids: string[]; checksum: string; payload: Buffer; pieces: Directory }[]>(`SELECT ids, checksum, payload, pieces FROM ONLY ${cold} WHERE id = $1`, [id])
  if (!block) return false
  if (checksumOf(block.payload) !== String(block.checksum)) throw new Error(`cold block ${id} does not match its checksum`)
  const object = await writeObject(block.payload, block.pieces, { database, collection })
  const prints = Buffer.concat(block.ids.map(printOf))
  fileArctic(database, collection, id, prints)
  const columns = `id, collection, rows, raw_bytes, created_min, created_max, updated_min, updated_max, keys, masks, bounds, pieces, checksum, archived_at`
  const swapped = await sql.unsafe(
    `WITH gone AS (DELETE FROM ONLY ${cold} WHERE id = $1 AND checksum = $2 RETURNING *)
     INSERT INTO ${arcticTable(database)} (${columns}, ids, payload, object, prints) SELECT ${columns}, '{}', '', $3, $4 FROM gone`, [id, block.checksum, object, prints])
  return swapped.count > 0
}

/** Brings one arctic block back to the block table, without the rows it has lost. Returns whether there was one. */
async function returnBlock(database: string, collection: string): Promise<boolean> {
  if (!arcticDatabases.has(database)) return false
  const arctic = arcticTable(database)
  const [head] = await sql.unsafe<BlockHead[]>(`SELECT ${headColumns(database)} FROM ${arctic} WHERE collection = $1 ORDER BY id LIMIT 1`, [collection])
  if (!head) return false
  const t0 = performance.now()
  const lines = stillThere(head, openBlock({ ...head, payload: await readObject(head.object!, directory(head)) }))
  await sql.begin(async (tx) => {
    const [same] = await tx.unsafe(
      `SELECT 1 FROM ${arctic} WHERE id = $1 AND object = $2 AND coalesce(removed, '{}') = $3::text[] FOR UPDATE`, [head.id, head.object!, head.removed ?? []])
    if (!same) return
    await writeBlock(tx, database, collection, lines.map(splitLine), null, head.id)
    await tx.unsafe(`DELETE FROM ${arctic} WHERE id = $1`, [head.id])
  })
  await rest(database, collection, t0, 1)
  return true
}

async function bringBack(database: string, collection: string) {
  const key = keyOf(database, collection)
  if (!arcticTotals.has(key)) return
  activity.set(key, { state: 'bringing back from arctic', since: Date.now() })
  try {
    while (file.collections[collection] && file.collections[collection].arcticAfterDays === undefined && (await returnBlock(database, collection)));
  } finally {
    activity.delete(key)
  }
}

/**
 * Whether the block table or its indexes take more than twice what the blocks in it need, read from
 * their sizes so that a restart cannot forget it. The indexes take about five bytes for each byte of
 * the ids and keys they list.
 */
async function wasted(conn: Pick<postgres.Sql<{}>, 'unsafe'>, database: string) {
  const cold = coldTable(database)
  const [size] = await conn.unsafe<{ lists: number; rest: number; table: number; indexes: number }[]>(
    `SELECT coalesce(sum(pg_column_size(ids) + pg_column_size(keys)), 0)::float8 AS lists,
       coalesce(sum(pg_column_size(payload) + pg_column_size(masks)), 0)::float8 AS rest,
       pg_table_size($1::regclass)::float8 AS table, pg_indexes_size($1::regclass)::float8 AS indexes FROM ONLY ${cold}`, [cold])
  const table = size.table > 2 * (size.lists + size.rest) + SMALL_WASTE
  const indexes = size.indexes > 2 * 5 * size.lists + SMALL_WASTE
  return { table, indexes, any: table || indexes }
}

/**
 * Gives the disk back what moved-out blocks took. VACUUM only cuts free pages off the end of a table,
 * and the blocks still here sit there, so when they fill less than half of it they are written again first.
 */
async function shrink(database: string, collection: string) {
  const key = keyOf(database, collection)
  const cold = coldTable(database)
  const before = activity.get(key)
  activity.set(key, { state: 'vacuuming', since: Date.now() })
  try {
    await maintenance(async (conn) => {
      await conn.unsafe(`SET vacuum_cost_delay = '2ms'; SET vacuum_cost_limit = 200`)
      await dropHalfBuilt(conn, database, '_ezbase_cold')
      await conn.unsafe(`VACUUM ${cold}`)
      if ((await wasted(conn, database)).table) {
        const blocks = await conn.unsafe<{ id: string }[]>(`SELECT id FROM ONLY ${cold} ORDER BY id DESC`)
        for (const { id } of blocks) {
          const t0 = performance.now()
          await conn.unsafe(`UPDATE ONLY ${cold} SET payload = payload || ''::bytea, ids = ids || '{}'::bigint[], keys = keys || '{}'::bigint[], masks = masks || '{}'::bigint[] WHERE id = $1`, [id])
          await sleep(Math.max(20, 4 * (performance.now() - t0)))
        }
        await conn.unsafe(`VACUUM ${cold}`)
      }
      await conn.unsafe(`VACUUM (ANALYZE) ${arcticTable(database)}`)
      await conn.unsafe(`ANALYZE ${cold}`)
      if (!(await wasted(conn, database)).indexes) return
      activity.set(key, { state: 'rebuilding indexes', since: Date.now() })
      await reindex(conn, database, '_ezbase_cold')
    })
    await sql.unsafe(`INSERT INTO ${reclaimedTable(database)} (collection, archived_at) VALUES ('_ezbase_cold', $1) ON CONFLICT DO NOTHING`, [Date.now()])
  } finally {
    if (before) activity.set(key, before)
    else activity.delete(key)
  }
}

let settling: Promise<void> | null = null

/** Settles rows saved over arctic copies, soon, once for however many saves ask. */
export function settleSoon() {
  settling ??= sleep(1000)
    .then(settle)
    .catch((error) => error instanceof DestinationUnreachable || console.error('ezbase: settling arctic rows failed:', error))
    .then(() => { settling = null })
}

/** Gives rows saved hot over an arctic copy their own `created` back and takes the copy out of its block. Tried again every tick while the destination is away. */
async function settle() {
  if (!arcticDatabases.size || !destinationSet()) return
  for (;;) {
    const rows = await sql.unsafe<{ database: string; collection: string; ids: string[] }[]>(
      `SELECT database, collection, array_agg(id) AS ids FROM (SELECT * FROM ${UNSETTLED} LIMIT ${SETTLE_ROWS}) AS unsettled GROUP BY 1, 2`)
    if (!rows.length) return
    for (const { database, collection, ids } of rows) {
      await recall(database, collection, ids)
      const hot = qualifiedTableName(database, collection)
      await sql.begin(async (tx) => {
        await tx.unsafe(`DELETE FROM ${UNSETTLED} WHERE database = $1 AND collection = $2 AND id = ANY($3::text[])`, [database, collection, ids])
        // A block that came back to the block table in the meantime still holds its copy.
        const saved = await tx.unsafe<{ id: string }[]>(`SELECT id FROM ${hot} WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE`, [ids])
        const copies = await takeCold(tx, database, collection, saved.map((row) => row.id), 'remove')
        for (const { id, created_at } of copies) {
          if (created_at !== undefined) await tx.unsafe(`UPDATE ${hot} SET created_at = least(created_at, $2) WHERE id = $1`, [id, created_at])
        }
      })
    }
    if (rows.reduce((sum, row) => sum + row.ids.length, 0) < SETTLE_ROWS) return
  }
}

/** Forgets a dropped database's unsettled rows, in the transaction that drops it. */
export async function abandonArctic(tx: Tx, database: string) {
  if (arcticDatabases.has(database)) await tx.unsafe(`DELETE FROM ${UNSETTLED} WHERE database = $1`, [database])
}

export async function arcticInUse(): Promise<boolean> {
  await refreshTotals()
  return arcticTotals.size > 0
}

const stuck = (state?: string) => state === UNREACHABLE || state === REFUSED

/** Work on one collection that may need the destination: without it, the collection waits and the others go on. */
async function trying(key: string, work: () => Promise<void>) {
  const before = activity.get(key)?.state
  try {
    await work()
    if (stuck(before) && stuck(activity.get(key)?.state)) activity.delete(key)
  } catch (error) {
    if (!(error instanceof DestinationUnreachable)) throw error
    const state = error.down ? UNREACHABLE : REFUSED
    if (before !== state) console.warn(`ezbase: ${key}: ${error.message}; trying again every ${TICK_MS / 1000} seconds`)
    activity.set(key, { state, since: Date.now() })
  }
}

async function tick() {
  await refreshTotals()
  if (!present) return
  const now = Date.now()
  for (const key of [...totals.keys()]) {
    const [database, collection] = key.split('/')
    if (!file.collections[collection]) await trying(key, () => thaw(database, collection))
  }
  for (const { database, collection } of await collectionTables()) {
    const entry = file.collections[collection]
    if (!entry) continue
    if (now - (declaredSince.get(collection) ?? now) < GRACE_MS) continue
    const key = keyOf(database, collection)
    const due = now - (lastPass.get(key) ?? 0) >= PASS_EVERY_MS
    const waiting = stuck(activity.get(key)?.state) || activity.get(key)?.state === 'waiting for destination'
    if (due) await archive(database, collection, entry.afterDays)
    if (entry.arcticAfterDays === undefined) await trying(key, () => bringBack(database, collection))
    else if (due || waiting) await trying(key, async () => {
      await moveOut(database, collection, entry.arcticAfterDays!)
      await rekeyArctic(database, collection)
    })
  }
  await trying('arctic', settle)
}

export function kick() {
  lastPass.clear()
  chain = chain.then(tick).catch((error) => console.error('ezbase: cold storage pass failed:', error))
}

export async function initCold() {
  const next = read()
  if (next) setFile(next)
  // Rows declared before this process started have been cold-aware in every earlier process.
  for (const name of declaredSince.keys()) declaredSince.set(name, 0)
  for (const database of await coldDatabases()) await ensureColdTable(database)
  await loadDestination()
  await buildArcticFilters()
  buildFilters().catch((error) => console.error('ezbase: reading cold block keys failed:', error))
  await refreshTotals()
  const count = Object.keys(file.collections).length
  if (present) console.log(`ezbase: cold.json declares ${count} collection${count === 1 ? '' : 's'}`)
  setInterval(() => {
    chain = chain.then(tick).catch((error) => console.error('ezbase: cold storage pass failed:', error))
  }, TICK_MS)
  chain = chain.then(() => sleep(GRACE_MS)).then(tick).catch((error) => console.error('ezbase: cold storage pass failed:', error))
}

export function watchCold() {
  try {
    let debounce: ReturnType<typeof setTimeout> | null = null
    const dir = COLD_PATH.slice(0, COLD_PATH.lastIndexOf('/')) || '.'
    const name = COLD_PATH.slice(COLD_PATH.lastIndexOf('/') + 1)
    fs.watch(dir, (_event, changed) => {
      if (changed !== name) return
      if (debounce) clearTimeout(debounce)
      debounce = setTimeout(() => {
        try {
          const next = read()
          if (!next) return
          setFile(next)
          console.log('ezbase: cold.json reloaded')
          kick()
        } catch (error) {
          console.warn('ezbase: failed to reload cold.json:', error)
        }
      }, 200)
    })
  } catch {
    // No /data directory to watch (local dev): cold.json can still be written through the API.
  }
}

// ── Status ───────────────────────────────────────────────────────

export type ColdStatus = {
  database: string
  collection: string
  afterDays: number | null
  arcticAfterDays: number | null
  hot: { rows: number; bytes: number }
  cold: Totals
  /** Rows at the destination: `bytes` is what they still take here, `objectBytes` what they take there. */
  arctic: (Totals & { objectBytes: number }) | null
  conflicts: Conflicts
  state: Activity['state'] | null
  lastPass: number | null
}

/** Hot and cold rows and bytes for one collection; hot bytes are the table plus its indexes. */
export async function coldStatus(database: string, collection: string, held?: Held): Promise<ColdStatus> {
  const key = keyOf(database, collection)
  held ??= await readTotals((await hasColdTable(database)) ? [database] : [])
  const [hot] = await sql<{ rows: string; bytes: string }[]>`
    SELECT greatest(c.reltuples, 0)::bigint AS rows, pg_total_relation_size(c.oid) AS bytes
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ${`db_${database}`} AND c.relname = ${`col_${collection}`}`
  const all = held.all.get(key) ?? { blocks: 0, rows: 0, bytes: 0, rawBytes: 0 }
  const arctic = held.arctic.get(key) ?? null
  const without = (name: keyof Totals) => Math.max(0, all[name] - (arctic?.[name] ?? 0))
  return {
    database,
    collection,
    afterDays: present ? file.collections[collection]?.afterDays ?? null : null,
    hot: { rows: Number(hot?.rows ?? 0), bytes: Number(hot?.bytes ?? 0) },
    arcticAfterDays: present ? file.collections[collection]?.arcticAfterDays ?? null : null,
    cold: { blocks: without('blocks'), rows: without('rows'), bytes: without('bytes'), rawBytes: without('rawBytes') },
    arctic,
    conflicts: { ...(conflicts.get(key) ?? { rows: 0, last: null }) },
    state: activity.get(key)?.state ?? null,
    lastPass: lastPass.get(key) ?? null,
  }
}

export async function coldOverview(): Promise<ColdStatus[]> {
  await refreshTotals()
  const out: ColdStatus[] = []
  const seen = new Set<string>()
  for (const { database, collection } of await collectionTables()) {
    const key = keyOf(database, collection)
    if (!(present && file.collections[collection]) && !totals.has(key) && !conflicts.has(key)) continue
    seen.add(key)
    out.push(await coldStatus(database, collection, { all: totals, arctic: arcticTotals }))
  }
  return out
}
