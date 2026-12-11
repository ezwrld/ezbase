import * as fs from 'node:fs'
import { createHash } from 'node:crypto'
import type postgres from 'postgres'
import { jsonPath, qualifiedTableName, schemaName, sql, validateCollectionName, validateDatabaseName } from './db.js'
import { getDeclaredIndexes } from './indexes.js'
import { isSubquery, parseSubquery, wherePredicates, type SubqueryAccess, type WhereClause } from './query.js'
import type { AppliedFilter } from './rules.js'

/**
 * Cold storage. /data/cold.json names collections whose old rows are packed into
 * zstd blocks inside Postgres (`db_<name>._ezbase_cold`), one block per few thousand
 * rows, and stay readable through the same API:
 *
 *   { "collections": { "market_quotes": { "afterDays": 30 } } }
 *
 * A row goes cold once it was created and last updated more than afterDays ago.
 * Moving rows is one transaction (insert the block, delete the hot rows), so a crash
 * loses or duplicates nothing. Reads that might touch cold rows run in one
 * repeatable-read snapshot: the hot query, then the blocks that could hold matches
 * (pruned by time range, string values per field, and order-by bounds), loaded into
 * a temp table and unioned with the hot table so Postgres filters, sorts, and
 * aggregates exactly as before. Writing to a cold row brings it back hot first.
 * Without cold.json nothing moves; with it, collections it does not name are
 * brought back hot.
 */

export type ColdFile = { collections: Record<string, { afterDays: number }> }
type Tx = postgres.TransactionSql<{}>

const COLD_PATH = '/data/cold.json'
const DATA_DIR = '/data'
const DAY_MS = 86_400_000
const BLOCK_ROWS = 4096
const BLOCK_RAW_BYTES = 16 * 1024 * 1024
const SELECT_ROWS = 512
const ZSTD_LEVEL = 9
const TICK_MS = 30_000
const PASS_EVERY_MS = 60 * 60_000
// A newly declared collection waits this long, so every process has reloaded cold.json
// and no read that started before it is still running against the hot table alone.
const GRACE_MS = 60_000
const MIN_FREE_FRACTION = 0.1
const REINDEX_FRACTION = 0.1
// Rows packed together, sorted by the collection's main equality field, so one game's rows share a few blocks
// instead of one block per hour of its life (Aura's quotes: p95 3 blocks per game, was 71).
const WINDOW_ROWS = 1 << 20
const BATCH_MS = 7 * DAY_MS
const FIELD_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/
const FEW_VALUES = 64
// Decoded blocks kept for reads that come in bursts: one Aura page reads ~1,000 documents by id from a few blocks.
const CACHE_BYTES = 64 * 1024 * 1024
// Blocks fetched and decompressed together by one read.
const LOAD_PARALLEL = 8

let file: ColdFile = { collections: {} }
let present = false

type Totals = { blocks: number; rows: number; bytes: number; rawBytes: number }
const totals = new Map<string, Totals>()
type Conflicts = { rows: number; last: number | null }
const conflicts = new Map<string, Conflicts>()
const declaredSince = new Map<string, number>()
const lastPass = new Map<string, number>()
type Activity = { state: 'archiving' | 'restoring' | 'rekeying' | 'waiting for index' | 'paused: disk full'; since: number }
const activity = new Map<string, Activity>()
let chain: Promise<void> = Promise.resolve()

const keyOf = (database: string, collection: string) => `${database}/${collection}`

/** 64-bit hash of a text expression, computed by Postgres on both the write and the read side. */
const h = (expr: string) => `('x' || substr(md5(${expr}), 1, 16))::bit(64)::bigint`

function coldTable(database: string): string {
  return `${schemaName(database)}."_ezbase_cold"`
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
    if (Object.keys(entry).some((key) => key !== 'afterDays')) return `${name}: only takes "afterDays"`
    const days = (entry as { afterDays: unknown }).afterDays
    if (!Number.isInteger(days) || (days as number) < 1) return `${name}: "afterDays" must be a whole number of days, at least 1`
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

export function writeColdCollection(collection: string, afterDays: number | null): ColdFile {
  const err = validateCollectionName(collection)
  if (err) throw new Error(err)
  const collections = { ...file.collections }
  if (afterDays === null) delete collections[collection]
  else collections[collection] = { afterDays }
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

async function refreshTotals() {
  const next = new Map<string, Totals>()
  const nextConflicts = new Map<string, Conflicts>()
  for (const database of await coldDatabases()) {
    // Bytes are what a block costs on disk: payload, id and key lists, and its share of the GIN indexes by rows.
    const rows = await sql.unsafe<{ collection: string; blocks: string; rows: string; bytes: string; raw: string; share: string }[]>(
      `SELECT collection, count(*) AS blocks, sum(rows) AS rows, sum(raw_bytes) AS raw,
              sum(pg_column_size(payload) + pg_column_size(ids) + pg_column_size(keys) + pg_column_size(bounds)) AS bytes,
              pg_indexes_size(${`'${coldTable(database).replace(/'/g, "''")}'`}::regclass) * sum(rows) / greatest(sum(sum(rows)) OVER (), 1) AS share
       FROM ${coldTable(database)} GROUP BY collection`
    )
    for (const row of rows) {
      next.set(keyOf(database, row.collection), {
        blocks: Number(row.blocks),
        rows: Number(row.rows),
        bytes: Math.round(Number(row.bytes) + Number(row.share)),
        rawBytes: Number(row.raw),
      })
    }
    const [log] = await sql<{ exists: boolean }[]>`SELECT to_regclass(${conflictTable(database)}) IS NOT NULL AS exists`
    if (!log.exists) continue
    for (const row of await sql.unsafe<{ collection: string; rows: string; last_at: string }[]>(`SELECT collection, rows, last_at FROM ${conflictTable(database)}`)) {
      nextConflicts.set(keyOf(database, row.collection), { rows: Number(row.rows), last: Number(row.last_at) })
    }
  }
  conflicts.clear()
  for (const [key, value] of nextConflicts) conflicts.set(key, value)
  // A process that just moved rows knows more than a snapshot taken before it did.
  for (const [key, value] of totals) if (value.blocks > 0 && !next.has(key) && activity.has(key)) next.set(key, value)
  totals.clear()
  for (const [key, value] of next) totals.set(key, value)
}

export function forgetDatabase(database: string) {
  for (const key of [...totals.keys()]) if (key.startsWith(`${database}/`)) totals.delete(key)
  for (const filters of [keyFilters, idFilters]) for (const key of [...filters.keys()]) if (key.startsWith(`${database}/`)) filters.delete(key)
  ensuredTables.delete(database)
  existingTables.delete(database)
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
  const [{ exists }] = await sql<{ exists: boolean }[]>`SELECT to_regclass(${table}) IS NOT NULL AS exists`
  if (!exists) await createColdTable(database)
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
      bounds      JSONB NOT NULL,
      checksum    BIGINT NOT NULL,
      payload     BYTEA NOT NULL,
      archived_at BIGINT NOT NULL
    )`)
  await sql.unsafe(`ALTER TABLE ${table} ALTER COLUMN payload SET STORAGE EXTERNAL, ALTER COLUMN ids SET STORAGE EXTERNAL`)
}

/** Rows a restore found both hot and cold, per collection: the hot copy was kept. Survives restarts and recreated containers. */
const conflictTable = (database: string) => `${schemaName(database)}."_ezbase_cold_conflicts"`

async function recordConflicts(tx: Tx, database: string, collection: string, rows: number) {
  if (!rows) return
  await tx.unsafe(
    `INSERT INTO ${conflictTable(database)} (collection, rows, last_at) VALUES ($1, $2, $3)
     ON CONFLICT (collection) DO UPDATE SET rows = ${conflictTable(database)}.rows + EXCLUDED.rows, last_at = EXCLUDED.last_at`,
    [collection, rows, Date.now()]
  )
}

// ── Blocks ───────────────────────────────────────────────────────

/** One cold row: data is the jsonb text Postgres produced, so it goes back byte for byte. */
type Line = { id: string; created_at: string | number; updated_at: string | number; data: string }

const encodeLine = (row: Line) => `[${JSON.stringify(row.id)},${row.created_at},${row.updated_at},${row.data}]`

/** Index just past the closing quote of the id that starts an encoded line. */
function lineIdEnd(line: string): number {
  let i = 2
  while (i < line.length) {
    const ch = line.charCodeAt(i)
    if (ch === 92) i += 2
    else if (ch === 34) return i + 1
    else i++
  }
  return i
}

/** The id at the start of an encoded line, without parsing the document. */
const lineId = (line: string): string => JSON.parse(line.slice(1, lineIdEnd(line)))

export type ColdRow = { id: string; data: Record<string, unknown>; created_at: number; updated_at: number }

function parseLine(line: string): ColdRow {
  const [id, created, updated, data] = JSON.parse(line)
  return { id, data, created_at: created, updated_at: updated }
}

async function compress(raw: Buffer): Promise<{ payload: Buffer; checksum: bigint }> {
  const payload = await Bun.zstdCompress(raw, { level: ZSTD_LEVEL })
  const back = await Bun.zstdDecompress(payload)
  if (!back.equals(raw)) throw new Error('cold block failed its round trip')
  return { payload, checksum: BigInt.asIntN(64, BigInt(Bun.hash.xxHash64(raw))) }
}

/** A block's raw text, checked against its checksum and row count. */
async function decodeRaw(block: { id: unknown; payload: Buffer; checksum: string | bigint; rows: number }): Promise<Buffer> {
  const raw = await Bun.zstdDecompress(block.payload)
  if (BigInt.asIntN(64, BigInt(Bun.hash.xxHash64(raw))) !== BigInt(block.checksum)) {
    throw new Error(`cold block ${block.id} is corrupt (checksum mismatch)`)
  }
  let lines = 1
  for (let i = raw.indexOf(10); i >= 0; i = raw.indexOf(10, i + 1)) lines++
  if (lines !== Number(block.rows)) throw new Error(`cold block ${block.id} holds ${lines} rows, expected ${block.rows}`)
  return raw
}

const splitRaw = (raw: Buffer): string[] => raw.toString('utf8').split('\n')

async function decode(block: { id: unknown; payload: Buffer; checksum: string | bigint; rows: number }): Promise<string[]> {
  return splitRaw(await decodeRaw(block))
}

type BlockHead = { id: string; rows: number; checksum: string; raw_bytes: string }
type Decoded = { raw: Buffer; ids: Map<string, number> | null }

/** Decoded blocks by database and block id, least recently used first. An entry is only used while the block's checksum matches. */
const decodedBlocks = new Map<string, { checksum: string; value: Promise<Decoded>; bytes: number }>()
let decodedBytes = 0

function forgetBlock(database: string, id: string) {
  const key = `${database}/${id}`
  const entry = decodedBlocks.get(key)
  if (!entry) return
  decodedBlocks.delete(key)
  decodedBytes -= entry.bytes
}

/** The cached decode of a block, or null when it isn't cached under this checksum. */
function cachedDecode(database: string, head: BlockHead): Promise<Decoded> | null {
  const key = `${database}/${head.id}`
  const entry = decodedBlocks.get(key)
  if (!entry) return null
  if (entry.checksum !== String(head.checksum)) {
    forgetBlock(database, head.id)
    return null
  }
  decodedBlocks.delete(key)
  decodedBlocks.set(key, entry)
  return entry.value
}

/** A block decoded once for every read that wants it; `payload` fetches it on a miss. */
function sharedDecode(database: string, head: BlockHead, payload: () => Promise<Buffer>): Promise<Decoded> {
  const hit = cachedDecode(database, head)
  if (hit) return hit
  const key = `${database}/${head.id}`
  const bytes = Number(head.raw_bytes)
  const value = payload()
    .then((compressed) => decodeRaw({ id: head.id, payload: compressed, checksum: head.checksum, rows: head.rows }))
    .then((raw): Decoded => ({ raw, ids: null }))
  value.catch(() => {
    if (decodedBlocks.get(key)?.value === value) forgetBlock(database, head.id)
  })
  decodedBlocks.set(key, { checksum: String(head.checksum), value, bytes })
  decodedBytes += bytes
  for (const [oldest, entry] of decodedBlocks) {
    if (decodedBytes <= CACHE_BYTES || oldest === key) break
    decodedBlocks.delete(oldest)
    decodedBytes -= entry.bytes
  }
  return value
}

/** The encoded line holding `id`, found through an index of the block's ids built on first use. */
function lineOf(block: Decoded, id: string): string | null {
  const { raw } = block
  if (!block.ids) {
    const ids = new Map<string, number>()
    let start = 0
    while (start < raw.length) {
      let i = start + 2
      while (i < raw.length) {
        const ch = raw[i]
        if (ch === 92) i += 2
        else if (ch === 34) break
        else i++
      }
      ids.set(raw.toString('utf8', start + 1, i + 1), start)
      const end = raw.indexOf(10, i)
      if (end < 0) break
      start = end + 1
    }
    block.ids = ids
  }
  const start = block.ids.get(JSON.stringify(id))
  if (start === undefined) return null
  const end = raw.indexOf(10, start)
  return raw.toString('utf8', start, end < 0 ? raw.length : end)
}

/** The encoded lines of a raw block that contain one of `needles`, in block order. */
function linesWith(raw: Buffer, needles: Buffer[]): string[] {
  const found = new Map<number, number>()
  for (const needle of needles) {
    for (let i = raw.indexOf(needle); i >= 0; ) {
      const start = raw.lastIndexOf(10, i) + 1
      let end = raw.indexOf(10, i)
      if (end < 0) end = raw.length
      found.set(start, end)
      i = raw.indexOf(needle, end)
    }
  }
  return [...found].sort((a, b) => a[0] - b[0]).map(([start, end]) => raw.toString('utf8', start, end))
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
  const marker = hash64(`${collection}\x1b${JSON.stringify({ v: 2, few: FEW_VALUES, ...spec })}`)
  return { ...spec, marker }
}

const compositeKey = (collection: string, set: string[], values: string[]) => hash64(`${collection}\x1d\x1c${set.join('\x1c')}\x1f${values.join('\x1c')}`)
const compositeMarker = (collection: string, set: string[]) => hash64(`${collection}\x1d\x1c${set.join('\x1c')}\x1e`)
const valueOrderKey = (field: string, value: string, order: string) => `${order}|${field}=${value}`

type Bound = { min: number | null; max: number | null; nulls: boolean }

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
 * Bounds come from the same pass when every order-by value is a whole number (Aura's timestamps):
 * jsonb orders those exactly as JavaScript does. Otherwise bounds is null and Postgres computes them.
 * Parsing yields to waiting requests every few hundred rows.
 */
async function blockMeta(collection: string, lines: Line[]): Promise<{ keys: string[]; bounds: Record<string, Bound> | null }> {
  const spec = keySpec(collection)
  const values = new Map<string, Set<string>>()
  const keys = new Set<string>()
  const orders = new Map(spec.orders.map((field) => [field, { min: null, max: null, nulls: false } as Bound]))
  const valueOrders = spec.valueOrders.map(([field, order]) => ({ field, order, groups: new Map<string, Bound>() }))
  let exact = true
  for (let i = 0; i < lines.length; i++) {
    if (i % 256 === 255) await yieldToRequests()
    const data = JSON.parse(lines[i].data)
    if (exact) {
      for (const [field, bound] of orders) exact &&= extend(bound, pathValue(data, field))
      for (const { field, order, groups } of valueOrders) {
        const value = (data as Record<string, unknown> | null)?.[field]
        if (typeof value !== 'string' || Array.isArray(data)) continue
        let bound = groups.get(value)
        if (!bound) groups.set(value, (bound = { min: null, max: null, nulls: false }))
        exact &&= extend(bound, pathValue(data, order))
      }
    }
    if (typeof data !== 'object' || data === null || Array.isArray(data)) continue
    for (const [field, value] of Object.entries(data)) {
      if (typeof value !== 'string' || !FIELD_RE.test(field)) continue
      let set = values.get(field)
      if (!set) values.set(field, (set = new Set()))
      set.add(value)
    }
    for (const set of spec.composites) {
      const combo = set.map((field) => data[field])
      if (combo.every((value) => typeof value === 'string')) keys.add(compositeKey(collection, set, combo as string[]))
    }
  }
  const full = new Set(spec.fields)
  for (const [field, set] of values) {
    if (set.size <= FEW_VALUES || full.has(field)) for (const value of set) keys.add(hash64(`${collection}\x1d${field}\x1f${value}`))
    else keys.add(hash64(`${collection}\x1d\x1e${field}`))
  }
  for (const set of spec.composites) keys.add(compositeMarker(collection, set))
  keys.add(spec.marker)
  if (!exact) return { keys: [...keys], bounds: null }
  const bounds: Record<string, Bound> = Object.fromEntries(orders)
  for (const { field, order, groups } of valueOrders) {
    if (groups.size > FEW_VALUES) continue
    for (const [value, bound] of groups) bounds[valueOrderKey(field, value, order)] = bound
  }
  return { keys: [...keys], bounds }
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
async function blockBounds(tx: Tx, collection: string, rows: string, params: unknown[]): Promise<Record<string, unknown>> {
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
  return movingBlocks(() => sql.begin(async (tx) => {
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

    const rawBuf = Buffer.from(lines.map(encodeLine).join('\n'))
    const { payload, checksum } = await compress(rawBuf)
    const packed = lines.map((line) => line.id)
    const meta = await blockMeta(collection, lines)
    const keys = meta.keys
    const verified = freshSpec.get(keyOf(database, collection))
    if (verified && !keys.includes(verified)) freshSpec.delete(keyOf(database, collection))
    const idHashes = packed.map((id) => hash64(`${collection}\x1d${id}`))
    fileKeys(keyFilters, database, collection, keys)
    fileKeys(idFilters, database, collection, idHashes)
    const bounds = meta.bounds ?? (await blockBounds(tx, collection, `(SELECT data FROM ${hot} WHERE id = ANY($1::text[])) rows`, [packed]))
    const created = lines.map((line) => Number(line.created_at))
    const updated = lines.map((line) => Number(line.updated_at))

    await tx.unsafe(
      `INSERT INTO ${coldTable(database)}
         (collection, rows, raw_bytes, created_min, created_max, updated_min, updated_max, ids, keys, bounds, checksum, payload, archived_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::bigint[], $9::bigint[], $10::jsonb, $11, $12, $13)`,
      [
        collection,
        lines.length,
        rawBuf.length,
        Math.min(...created),
        Math.max(...created),
        Math.min(...updated),
        Math.max(...updated),
        idHashes,
        keys,
        bounds,
        checksum.toString(),
        payload,
        Date.now(),
      ] as any[]
    )
    const deleted = await tx.unsafe(`DELETE FROM ${hot} WHERE id = ANY($1::text[])`, [packed])
    if (deleted.count !== lines.length) throw new Error(`archiving ${database}.${collection}: deleted ${deleted.count} of ${lines.length} rows`)
    return { rows: lines.length, bytes: payload.length, raw: rawBuf.length, consumed }
  }))
}

/** The declared equality field the most index entries use, the first on a tie: blocks hold rows in its order. */
function clusterField(collection: string): string | null {
  const uses = fieldRanks(collection)
  let best: string | null = null
  for (const [field, n] of uses) if (best === null || n > uses.get(best)!) best = field
  return best
}

type BlockRef = { id: string; rows: number; checksum: string; payload: Buffer }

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

/** Rewrites a block without some of its lines, or deletes it when none remain. */
async function rewriteBlock(tx: Tx, database: string, collection: string, block: BlockRef, keep: string[]) {
  forgetBlock(database, block.id)
  if (!keep.length) {
    await tx.unsafe(`DELETE FROM ${coldTable(database)} WHERE id = $1`, [block.id])
    return
  }
  const rawBuf = Buffer.from(keep.join('\n'))
  const { payload, checksum } = await compress(rawBuf)
  await tx.unsafe(
    `UPDATE ${coldTable(database)} SET rows = $2, raw_bytes = $3, checksum = $4, payload = $5,
       ids = ARRAY(SELECT ${h(`$7 || E'\\x1d' || x`)} FROM unnest($6::text[]) x) WHERE id = $1`,
    [block.id, keep.length, rawBuf.length, checksum.toString(), payload, keep.map(lineId), collection] as any[]
  )
}

/**
 * Takes rows out of cold storage inside the caller's transaction. `thaw` puts them back in
 * the hot table, `remove` drops them, `peek` only reports them. Returns the rows found.
 */
export async function takeCold(
  tx: Tx,
  database: string,
  collection: string,
  ids: string[],
  mode: 'thaw' | 'remove' | 'peek'
): Promise<ColdRow[]> {
  if (!ids.length || !(await hasColdTable(database, tx))) return []
  if (mode === 'peek') return peekCold(tx, database, collection, ids)
  const blocks = await viaIndex<BlockRef[]>(
    tx,
    `SELECT id, rows, checksum, payload FROM ${coldTable(database)}
     WHERE collection = $1 AND ids && ARRAY(SELECT ${h(`$1 || E'\\x1d' || x`)} FROM unnest($2::text[]) x)
     ORDER BY id FOR UPDATE`,
    [collection, ids]
  )
  const wanted = new Set(ids)
  const found: ColdRow[] = []
  for (const block of blocks) {
    const lines = await decode(block)
    const keep: string[] = []
    const take: string[] = []
    for (const line of lines) (wanted.has(lineId(line)) ? take : keep).push(line)
    if (!take.length) continue
    for (const line of take) found.push(parseLine(line))
    if (mode === 'thaw') {
      const inserted = await tx.unsafe(
        `INSERT INTO ${qualifiedTableName(database, collection)} (id, data, created_at, updated_at)
         ${LINES_TO_ROWS} ON CONFLICT (id) DO NOTHING`,
        lineParams(take)
      )
      await recordConflicts(tx, database, collection, take.length - inserted.count)
    }
    await rewriteBlock(tx, database, collection, block, keep)
    adjustTotals(database, collection, keep.length ? 0 : -1, -take.length)
  }
  return found
}

/** Cold rows by id, without changing anything: blocks come from the shared decode cache, fetched in this snapshot on a miss. */
async function peekCold(tx: Tx, database: string, collection: string, ids: string[]): Promise<ColdRow[]> {
  const heads = await viaIndex<BlockHead[]>(
    tx,
    `SELECT id, rows, checksum, raw_bytes FROM ${coldTable(database)}
     WHERE collection = $1 AND ids && ARRAY(SELECT ${h(`$1 || E'\\x1d' || x`)} FROM unnest($2::text[]) x) ORDER BY id`,
    [collection, ids]
  )
  const wanted = [...new Set(ids)]
  const found: ColdRow[] = []
  for (const head of heads) {
    const block = await sharedDecode(database, head, () => fetchPayload(tx, database, head.id))
    for (const id of wanted) {
      const line = lineOf(block, id)
      if (line) found.push(parseLine(line))
    }
  }
  return found
}

async function fetchPayload(tx: Tx, database: string, id: string): Promise<Buffer> {
  const [row] = await tx.unsafe<{ payload: Buffer }[]>(`SELECT payload FROM ${coldTable(database)} WHERE id = $1`, [id])
  if (!row) throw new Error(`cold block ${id} disappeared inside a snapshot`)
  return row.payload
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
 * commits; `moving` counts block writes in flight and `moves` the finished ones, so a list that
 * overlapped one runs again the full way. A save needs no such check: a block holding its id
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
let filtersReady = false
let moving = 0
let moves = 0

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

/** Runs a transaction that writes block keys, counted as a block write in flight until it ends. */
async function movingBlocks<T>(work: () => Promise<T>): Promise<T> {
  moving++
  try {
    return await work()
  } finally {
    moves++
    moving--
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

const holds = (filter: KeyFilter, text: string) => {
  const digest = createHash('md5').update(text, 'utf8').digest()
  return filter.has(digest.readUInt32BE(0), digest.readUInt32BE(4))
}

/** Whether a block may have been written with this row: false only once every block's ids are in the filter and this one is not. */
export function mayBeCold(database: string, collection: string, id: string): boolean {
  if (!filtersReady) return true
  const filter = idFilters.get(keyOf(database, collection))
  return !!filter && holds(filter, `${collection}\x1d${id}`)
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
 * Brings one whole block back hot. A row that is already hot keeps its hot copy, which is the newer
 * one: every write lands hot. A block another transaction holds is waited for, not skipped, so
 * null means the collection has no blocks left.
 */
async function thawBlock(database: string, collection: string): Promise<{ rows: number; conflicts: number } | null> {
  return sql.begin(async (tx) => {
    const [block] = await tx.unsafe<BlockRef[]>(
      `SELECT id, rows, checksum, payload FROM ${coldTable(database)} WHERE collection = $1 ORDER BY id LIMIT 1 FOR UPDATE`,
      [collection]
    )
    if (!block) return null
    forgetBlock(database, block.id)
    const lines = await decode(block)
    const inserted = await tx.unsafe(
      `INSERT INTO ${qualifiedTableName(database, collection)} (id, data, created_at, updated_at)
       ${LINES_TO_ROWS} ON CONFLICT (id) DO NOTHING`,
      lineParams(lines)
    )
    await tx.unsafe(`DELETE FROM ${coldTable(database)} WHERE id = $1`, [block.id])
    await recordConflicts(tx, database, collection, lines.length - inserted.count)
    return { rows: lines.length, conflicts: lines.length - inserted.count }
  })
}

// ── Reads ────────────────────────────────────────────────────────

/** One document by id, hot first; a miss on a collection with cold rows looks in its blocks in one snapshot. */
export async function readDoc(database: string, collection: string, id: string): Promise<Record<string, unknown> | null> {
  const hot = qualifiedTableName(database, collection)
  const [row] = await sql.unsafe(`SELECT * FROM ${hot} WHERE id = $1`, [id], { prepare: true })
  if (row || !coldEnabled(database, collection) || !mayBeCold(database, collection, id) || !(await hasColdTable(database))) return row ?? null
  return sql.begin('isolation level repeatable read', async (tx) => {
    const [again] = await tx.unsafe(`SELECT * FROM ${hot} WHERE id = $1`, [id])
    if (again) return again
    const [cold] = await takeCold(tx, database, collection, [id], 'peek')
    return cold ?? null
  })
}

export type ColdScope = { collection: string; wheres: WhereClause[]; filters?: AppliedFilter[]; main?: boolean }
export type ColdOrder = { field: string; desc: boolean }
export type ColdInfo = { blocks: number; rows: number; ms: number }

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

/**
 * SQL conditions on a block that hold whenever the block could contain a row matching the scope, and
 * whether one of them goes through the keys index. Only the most selective key condition does: each
 * further one makes the index read every block holding a common value (4 market types next to 100
 * games: 33 ms instead of 0.15 ms); the others are checked on the few blocks it finds.
 */
function prune(scope: ColdScope, params: unknown[], fresh: boolean): { preds: string[]; indexed: boolean } {
  const preds: string[] = []
  const rank = fieldRanks(scope.collection)
  const keyConds: { param: number; rank: number }[] = []
  // Key hashes are computed here and passed as one array, so the lookup's text depends only on the query's shape.
  const keyed = (field: string, values: string[]) => {
    params.push([...values.map((value) => hash64(`${scope.collection}\x1d${field}\x1f${value}`)), hash64(`${scope.collection}\x1d\x1e${field}`)])
    keyConds.push({ param: params.length, rank: rank.get(field) ?? 0 })
  }
  for (const [field, op, value] of scope.wheres) {
    if (field === 'created' || field === 'updated') {
      const n = typeof value === 'number' ? value : typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : NaN
      if (!Number.isSafeInteger(n)) continue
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
    if (!FIELD_RE.test(field)) continue
    if (op === '==' && typeof value === 'string') keyed(field, [value])
    else if (op === 'in' && Array.isArray(value)) {
      if (value.length === 0) preds.push('false')
      else if (value.every((v) => typeof v === 'string')) keyed(field, value as string[])
    }
  }
  for (const f of scope.filters ?? []) {
    if (!FIELD_RE.test(f.field)) continue
    if (f.values?.length) keyed(f.field, f.values)
    else if (!f.values && f.value !== null) keyed(f.field, [f.value])
  }
  // A declared multi-field set the query pins down: the block must hold a row with that combination,
  // unless it was keyed before the set was declared.
  const pinned = equalityValues(scope)
  for (const set of keySpec(scope.collection).composites) {
    if (!set.every((field) => pinned.has(field))) continue
    let combos: string[][] = [[]]
    for (const field of set) combos = combos.flatMap((combo) => pinned.get(field)!.map((value) => [...combo, value]))
    if (combos.length > 256) continue
    params.push(combos.map((combo) => compositeKey(scope.collection, set, combo)))
    const hashes = params.length
    // Blocks keyed before the set was declared lack its marker and could hold any combination. Checking for
    // it reads each candidate block's whole key list; once every block carries the current spec, the index decides.
    if (fresh) {
      keyConds.push({ param: hashes, rank: Infinity })
      continue
    }
    params.push([compositeMarker(scope.collection, set)])
    preds.push(`(keys && $${hashes}::bigint[] OR NOT keys @> $${params.length}::bigint[])`)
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

type BlockList = { id: string; rows: number }[]
type LookupOpts = { only?: string[]; order?: ColdOrder; valueKey?: string | null; boundary?: (params: unknown[]) => string }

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
  return viaIndex<BlockList>(tx, `SELECT id, rows FROM ${coldTable(database)} WHERE ${where} ORDER BY ${orderBy}`, params)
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
 * still applies every condition to the lines that pass. `needles` are the texts of one such
 * equality, found in a whole block without splitting it into lines.
 */
function lineFilter(scope: ColdScope): { test: (line: string) => boolean; needles: Buffer[] | null } {
  const tests: ((line: string) => boolean)[] = []
  let first: Buffer[] | null = null
  const anyOf = (field: string, values: unknown[]) => {
    const needles = values.map((value) => needle(field, value))
    if (!needles.length || !needles.every((n) => n !== null)) return
    tests.push((line) => needles.some((n) => line.includes(n!)))
    first ??= needles.map((n) => Buffer.from(n!))
  }
  for (const [field, op, value] of scope.wheres) {
    if (field === 'created' || field === 'updated') {
      const n = typeof value === 'number' ? value : typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : NaN
      if (!Number.isSafeInteger(n) || !['<', '<=', '>', '>=', '=='].includes(op)) continue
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
  return { test: (line) => tests.every((test) => test(line)), needles: first }
}

/** Loads blocks into a temp table as text, keeping only lines the scope's own conditions could select. */
async function loadBlocks(tx: Tx, database: string, scopes: ColdScope[], blocks: { id: string }[], name: string, budget: { left: number }, hot: string | null): Promise<number> {
  await createTemp(tx, name)
  let rows = 0
  await blockLines(tx, database, scopes, blocks, budget, hot, async (lines) => {
    rows += lines.length
    await tx.unsafe(`INSERT INTO ${name} VALUES ($1)`, [lines.join('\n')])
  })
  return rows
}

/** Blocks' lines that the scope's own conditions could select, parsed by Postgres straight into a table of rows. */
async function loadRows(tx: Tx, database: string, scopes: ColdScope[], blocks: { id: string }[], table: string, budget: { left: number }, hot: string): Promise<number> {
  let rows = 0
  await blockLines(tx, database, scopes, blocks, budget, hot, async (lines) => {
    rows += lines.length
    await tx.unsafe(`INSERT INTO ${table} (id, data, created_at, updated_at) ${LINES_TO_ROWS}`, lineParams(lines))
  })
  return rows
}

/**
 * Blocks' lines a scope could select: fetched and decompressed a few blocks at a time, handed on one
 * block at a time. With `hot` (the collection's table), a line whose id is also hot in this snapshot is
 * dropped: a row both hot and cold reads as its hot copy, the newer one.
 */
async function blockLines(
  tx: Tx,
  database: string,
  scopes: ColdScope[],
  blocks: { id: string }[],
  budget: { left: number },
  hot: string | null,
  sink: (lines: string[]) => Promise<void>
) {
  const filter = scopes.length === 1 ? lineFilter(scopes[0]) : null
  for (let i = 0; i < blocks.length; i += LOAD_PARALLEL) {
    const ids = blocks.slice(i, i + LOAD_PARALLEL).map((block) => block.id)
    const heads = await tx.unsafe<BlockHead[]>(`SELECT id, rows, checksum, raw_bytes FROM ${coldTable(database)} WHERE id = ANY($1::bigint[])`, [ids])
    const cached = new Map(heads.map((head) => [String(head.id), cachedDecode(database, head)]))
    const missing = heads.filter((head) => !cached.get(String(head.id))).map((head) => head.id)
    const payloads = missing.length
      ? await tx.unsafe<{ id: string; payload: Buffer }[]>(`SELECT id, payload FROM ${coldTable(database)} WHERE id = ANY($1::bigint[])`, [missing])
      : []
    const byId = new Map(payloads.map((row) => [String(row.id), row.payload]))
    const raws = new Map(
      await Promise.all(
        heads.map(async (head) => [String(head.id), (await cached.get(String(head.id)))?.raw ?? (await decodeRaw({ ...head, payload: byId.get(String(head.id))! }))] as const)
      )
    )
    // One block at a time, yielding between them: up to 16 MB of text per block, and holding eight
    // at once kept every other request on this server waiting (saves up to 390 ms behind one aggregate).
    for (const id of ids) {
      await yieldToRequests()
      const raw = raws.get(String(id))
      if (!raw) continue
      raws.delete(String(id))
      const lines = !filter ? splitRaw(raw) : filter.needles ? linesWith(raw, filter.needles).filter(filter.test) : splitRaw(raw).filter(filter.test)
      if (!lines.length) continue
      for (const line of lines) budget.left -= line.length + 1
      if (budget.left < 0) {
        throw new ColdReadTooLarge('This read would unpack more cold rows than the disk has room for; narrow it with a created range or a declared equals field')
      }
      const [kept] = hot ? await withoutHot(tx, hot, [lines]) : [lines]
      if (kept) await sink(kept)
    }
  }
}

/** Lines whose id is not also in the hot table, in the caller's snapshot. */
async function withoutHot(tx: Tx, hot: string, found: string[][]): Promise<string[][]> {
  const rows = await tx.unsafe<{ id: string }[]>(`SELECT id FROM ${hot} WHERE id = ANY($1::text[])`, [found.flatMap((lines) => lines.map(lineId))])
  if (!rows.length) return found
  const both = new Set(rows.map((row) => row.id))
  return found.map((lines) => lines.filter((line) => !both.has(lineId(line)))).filter((lines) => lines.length)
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
 * months of cold rows reads none of them, the oldest reads one.
 */
export async function coldQuery<T>(
  database: string,
  scopes: ColdScope[],
  opts: {
    page?: { order: ColdOrder; limit: number | null; offset: number; top: () => { query: string; params: unknown[] } }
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
  const info = (blocks: number, rows: number) => ({ blocks, rows, ms: performance.now() - t0 })
  const lastOf = (rows: unknown) => {
    const list = rows as { id: string }[]
    return list.length === paged!.limit ? list[list.length - 1].id : null
  }

  if (opts.page && filtersReady && moving === 0 && scopes.every((scope) => provenHot(database, scope))) {
    const seen = moves
    const { query, params } = opts.build()
    const result = await opts.run(sql as unknown as Tx, query, params, 0)
    if (moving === 0 && moves === seen) return { result, cold: info(0, 0) }
  }

  const conn = await sql.reserve()
  const tx = conn as unknown as Tx
  const read = async (): Promise<{ result: T; cold: ColdInfo }> => {
    tx.unsafe('BEGIN ISOLATION LEVEL REPEATABLE READ').catch(() => {})
    const lookups = (await hasColdTable(database, tx))
      ? [...groups].map(([collection, group]) => lookupBlocks(tx, database, group).then((blocks) => [collection, blocks] as const))
      : []
    const first = paged ? opts.build() : null
    const [page0, ...listed] = await Promise.all([first && opts.run(tx, first.query, first.params, 0), ...lookups])
    const found = new Map(listed.filter(([, blocks]) => blocks.length))

    if (paged && [...found.keys()].every((collection) => collection === main)) {
      let page = page0 as T
      if (!found.has(main)) return { result: page, cold: info(0, 0) }
      const group = groups.get(main)!
      const hotTable = qualifiedTableName(database, main)
      const valueKey = group.length === 1 ? valueBoundKey(group[0], paged.order) : null
      let last = lastOf(page)
      let remaining = await lookupBlocks(tx, database, group, {
        order: paged.order,
        valueKey,
        boundary: last === null ? undefined : (p) => boundaryPredicate(hotTable, paged.order, last!, p, valueKey),
      })
      if (!remaining.length) return { result: page, cold: info(0, 0) }
      // No hot row past the hot query's first offset+limit can reach the page, so those rows are
      // copied once and each round below reads one temp table instead of scanning the hot table again.
      // Without an offset they are the page just read, copied by id. Each round's cold rows are
      // parsed straight into the same table.
      await tx.unsafe(`CREATE TEMP TABLE ezbase_hot (id text, data jsonb COMPRESSION lz4, created_at bigint, updated_at bigint) ON COMMIT DROP`)
      if (paged.offset === 0) {
        const ids = (page as unknown as { id: string }[]).map((row) => row.id)
        await tx.unsafe(`INSERT INTO ezbase_hot SELECT id, data, created_at, updated_at FROM ${hotTable} WHERE id = ANY($1::text[])`, [ids])
      } else {
        const top = paged.top()
        await tx.unsafe(`INSERT INTO ezbase_hot SELECT id, data::jsonb, created_at, updated_at FROM (${top.query}) top`, top.params as any[])
      }
      const source = `(SELECT id, data, created_at, updated_at FROM pg_temp.ezbase_hot) AS docs`
      const sources = new Map([[main, source]])
      let blocks = 0
      let rows = 0
      let chunk = 1
      while (remaining.length) {
        const take = remaining.slice(0, chunk)
        chunk *= 2
        rows += await loadRows(tx, database, group, take, 'ezbase_hot', budget, hotTable)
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
              boundary: (p) => boundaryPredicate(source, paged.order, last!, p, valueKey),
            })
      }
      return { result: page, cold: info(blocks, rows) }
    }

    if (found.size === 0) {
      const { query, params } = opts.build()
      return { result: await opts.run(tx, query, params, 0), cold: info(0, 0) }
    }
    const sources = new Map<string, string>()
    let blocks = 0
    let rows = 0
    let n = 0
    for (const [collection, list] of found) {
      const name = `ezbase_cold_${n++}`
      rows += await loadBlocks(tx, database, groups.get(collection)!, list, name, budget, qualifiedTableName(database, collection))
      blocks += list.length
      sources.set(collection, unionSource(database, collection, name))
    }
    const loaded = info(blocks, rows)
    const { query, params } = opts.build(sources)
    return { result: await opts.run(tx, query, params, blocks), cold: loaded }
  }
  const end = (statement: string) => tx.unsafe(statement).then(() => conn.release(), () => conn.release())
  try {
    const out = await read()
    end('COMMIT')
    return out
  } catch (error) {
    end('ROLLBACK')
    throw error
  }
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
    const [block] = await tx.unsafe<BlockRef[]>(`SELECT id, rows, checksum, payload FROM ${coldTable(database)} WHERE id = $1`, [id])
    if (!block) continue
    const [lines = []] = await withoutHot(tx, qualifiedTableName(database, collection), [await decode(block)])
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
    return
  }
  activity.set(key, { state: 'archiving', since: Date.now() })
  const [{ rows: hotBefore }] = await sql<{ rows: number }[]>`SELECT greatest(reltuples, 0)::float8 AS rows FROM pg_class WHERE oid = ${hot}::regclass`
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
        // Nine tenths of the time idle: archiving dirties every page it empties, and the WAL it writes
        // brings checkpoints closer, whose fsyncs saves then wait behind.
        await sleep(Math.max(20, 9 * (performance.now() - t0)))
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
  if (moved) {
    console.log(`ezbase: archived ${moved} rows of ${database}.${collection}`)
    // The moved rows' space is vacuumed here, before the next collection starts, at autovacuum's pace.
    // Unthrottled, or overlapping the autovacuums of several
    // freshly archived tables, the write-back held every commit behind it.
    await maintenance(async (conn) => {
      await conn.unsafe(`SET vacuum_cost_delay = '2ms'; SET vacuum_cost_limit = 200`)
      await conn.unsafe(`VACUUM (ANALYZE) ${qualifiedTableName(database, collection)}`)
      await conn.unsafe(`ANALYZE ${coldTable(database)}`)
      if (moved >= hotBefore * REINDEX_FRACTION) await reindex(conn, database, collection)
    })
  }
}

/**
 * Runs long maintenance statements on a connection of their own. Once every pooled connection is
 * busy, postgres.js queues new queries onto busy ones, so on the pool a save could wait out a whole
 * REINDEX: under Aura's post-restart burst single saves waited 18–97 s behind them.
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
 * Rebuilds a collection's indexes after a pass took a large share of its rows. Deleted rows only
 * free their index entries for reuse; REINDEX CONCURRENTLY writes compact copies and returns the
 * space to the disk without blocking reads or writes.
 */
async function reindex(conn: postgres.ReservedSql<{}>, database: string, collection: string) {
  const indexes = await conn<{ name: string; bytes: string }[]>`
    SELECT c.relname AS name, pg_relation_size(c.oid) AS bytes
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_class t ON t.oid = i.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = ${`db_${database}`} AND t.relname = ${`col_${collection}`} AND i.indisvalid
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
      // A failed concurrent rebuild leaves an invalid copy that would only take space.
      await conn.unsafe(`DROP INDEX CONCURRENTLY IF EXISTS ${schemaName(database)}."${name}_ccnew"`).catch(() => {})
    }
  }
  if (before) console.log(`ezbase: rebuilt ${database}.${collection} indexes: ${before} → ${after} bytes`)
}

/** An encoded line back into its parts, with the document left as Postgres' text. */
function splitLine(line: string): Line {
  const idEnd = lineIdEnd(line)
  const afterCreated = line.indexOf(',', idEnd + 1)
  const afterUpdated = line.indexOf(',', afterCreated + 1)
  return { id: JSON.parse(line.slice(1, idEnd)), created_at: line.slice(idEnd + 1, afterCreated), updated_at: line.slice(afterCreated + 1, afterUpdated), data: line.slice(afterUpdated + 1, -1) }
}

/**
 * Brings blocks keyed under an older indexes.json up to the current key spec: keys and bounds
 * from the block's own rows. Rows and payload are untouched.
 */
async function rekey(database: string, collection: string) {
  const key = keyOf(database, collection)
  const marker = keySpec(collection).marker
  const stale = await sql.unsafe<{ id: string }[]>(
    `SELECT id FROM ${coldTable(database)} WHERE collection = $1 AND NOT keys @> ARRAY[$2::bigint] ORDER BY id`, [collection, marker])
  if (!stale.length) {
    freshSpec.set(key, marker)
    return
  }
  freshSpec.delete(key)
  activity.set(key, { state: 'rekeying', since: Date.now() })
  try {
    for (const { id } of stale) {
      const t0 = performance.now()
      await movingBlocks(() => sql.begin(async (tx) => {
        const [block] = await tx.unsafe<BlockRef[]>(`SELECT id, rows, checksum, payload FROM ${coldTable(database)} WHERE id = $1 FOR UPDATE SKIP LOCKED`, [id])
        if (!block) return
        const lines = await decode(block)
        const meta = await blockMeta(collection, lines.map(splitLine))
        let bounds: Record<string, unknown> | null = meta.bounds
        if (!bounds) {
          await createTemp(tx, 'ezbase_rekey')
          await tx.unsafe(`INSERT INTO ezbase_rekey VALUES ($1)`, [lines.join('\n')])
          bounds = await blockBounds(tx, collection, `${tempRows('ezbase_rekey')} rows`, [])
        }
        fileKeys(keyFilters, database, collection, meta.keys)
        await tx.unsafe(`UPDATE ${coldTable(database)} SET keys = $2::bigint[], bounds = $3::jsonb WHERE id = $1`, [id, meta.keys, bounds] as any[])
      }))
      await sleep(Math.max(20, performance.now() - t0))
    }
  } finally {
    activity.delete(key)
  }
  console.log(`ezbase: rekeyed ${stale.length} blocks of ${database}.${collection}`)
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
      const t0 = performance.now()
      const block = await thawBlock(database, collection)
      if (!block) {
        totals.delete(key)
        break
      }
      if (block.conflicts) console.warn(`ezbase: ${block.conflicts} rows of ${database}.${collection} were already hot; kept the hot copy`)
      moved += block.rows
      adjustTotals(database, collection, -1, -block.rows)
      activity.set(key, { state: 'restoring', since: activity.get(key)!.since })
      await sleep(Math.max(20, performance.now() - t0))
    }
  } finally {
    if (activity.get(key)?.state === 'restoring') activity.delete(key)
  }
  if (moved) {
    console.log(`ezbase: restored ${moved} cold rows of ${database}.${collection}`)
    await maintenance((conn) => conn.unsafe(`ANALYZE ${qualifiedTableName(database, collection)}`))
  }
}

async function tick() {
  await refreshTotals()
  if (!present) return
  const now = Date.now()
  for (const key of [...totals.keys()]) {
    const [database, collection] = key.split('/')
    if (!file.collections[collection]) await thaw(database, collection)
  }
  for (const { database, collection } of await collectionTables()) {
    const entry = file.collections[collection]
    if (!entry) continue
    if (now - (declaredSince.get(collection) ?? now) < GRACE_MS) continue
    const key = keyOf(database, collection)
    if (now - (lastPass.get(key) ?? 0) < PASS_EVERY_MS) continue
    await archive(database, collection, entry.afterDays)
  }
}

function kick() {
  lastPass.clear()
  chain = chain.then(tick).catch((error) => console.error('ezbase: cold storage pass failed:', error))
}

export async function initCold() {
  const next = read()
  if (next) setFile(next)
  // Rows declared before this process started have been cold-aware in every earlier process.
  for (const name of declaredSince.keys()) declaredSince.set(name, 0)
  for (const database of await coldDatabases()) await ensureColdTable(database)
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
  hot: { rows: number; bytes: number }
  cold: Totals
  conflicts: Conflicts
  state: Activity['state'] | null
  lastPass: number | null
}

/** Hot and cold rows and bytes for one collection; hot bytes are the table plus its indexes. */
export async function coldStatus(database: string, collection: string): Promise<ColdStatus> {
  const key = keyOf(database, collection)
  const [hot] = await sql<{ rows: string; bytes: string }[]>`
    SELECT greatest(c.reltuples, 0)::bigint AS rows, pg_total_relation_size(c.oid) AS bytes
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ${`db_${database}`} AND c.relname = ${`col_${collection}`}`
  const cold = totals.get(key) ?? { blocks: 0, rows: 0, bytes: 0, rawBytes: 0 }
  return {
    database,
    collection,
    afterDays: present ? file.collections[collection]?.afterDays ?? null : null,
    hot: { rows: Number(hot?.rows ?? 0), bytes: Number(hot?.bytes ?? 0) },
    cold: { ...cold },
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
    out.push(await coldStatus(database, collection))
  }
  return out
}
