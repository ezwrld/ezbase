import { promisify } from 'node:util'
import { constants, zstdCompress, zstdDecompressSync } from 'node:zlib'
import type { WhereClause } from './query.js'
import type { AppliedFilter } from './rules.js'

/**
 * The contents of one cold block. A block's payload is a compressed dictionary followed by up to 64
 * pieces of about 64 rows, each compressed on its own against that dictionary, so a read
 * unpacks only the pieces it needs. The directory stored beside it says where each piece
 * ends and what it can hold.
 *
 * Blocks written by 1.27 and 1.28 are one compressed run of every row and have no directory;
 * `wholeBlock` describes them as a single piece.
 */

/** One cold row: data is the jsonb text Postgres produced, so it goes back byte for byte. */
export type Line = { id: string; created_at: string | number; updated_at: string | number; data: string }
export type Range = [min: number, max: number]
export type Bound = { min: number | null; max: number | null; nulls: boolean }
export type Directory = {
  /** Compressed length of the dictionary at the start of the payload. */
  dict: number
  /** Where each piece ends in the payload; a piece starts where the one before it ends. */
  ends: number[]
  rows: number[]
  created: Range[]
  updated: Range[]
  /** Per declared order field, each piece's bounds. Only fields holding nothing but whole numbers. */
  orders: Record<string, Bound[]>
  /** Top-level fields whose name never appears deeper in any row, so a text search finds their value. */
  flat: string[]
}

const PIECE_ROWS = 64
const PIECE_RAW_BYTES = 128 * 1024
const MAX_PIECES = 64
const DICT_BYTES = 32 * 1024
const ZSTD_LEVEL = 9
const zstd = promisify(zstdCompress) as (raw: Buffer, options: object) => Promise<Buffer>
const params = { [constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL, [constants.ZSTD_c_checksumFlag]: 1 }

export const encodeLine = (row: Line) => `[${JSON.stringify(row.id)},${row.created_at},${row.updated_at},${row.data}]`

/** Index just past the closing quote of the id that starts an encoded line. */
export function lineIdEnd(line: string): number {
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
export const lineId = (line: string): string => JSON.parse(line.slice(1, lineIdEnd(line)))

/** An encoded line back into its parts, with the document left as Postgres' text. */
export function splitLine(line: string): Line & { created_at: string; updated_at: string } {
  const idEnd = lineIdEnd(line)
  const afterCreated = line.indexOf(',', idEnd + 1)
  const afterUpdated = line.indexOf(',', afterCreated + 1)
  return {
    id: JSON.parse(line.slice(1, idEnd)),
    created_at: line.slice(idEnd + 1, afterCreated),
    updated_at: line.slice(afterCreated + 1, afterUpdated),
    data: line.slice(afterUpdated + 1, -1),
  }
}

/** Compresses one run of lines and checks that it unpacks to the same bytes. */
async function pack(raw: Buffer, dictionary: Buffer | null): Promise<Buffer> {
  const frame = await zstd(raw, dictionary ? { params, dictionary } : { params })
  if (!unpack(frame, dictionary).equals(raw)) throw new Error('cold block failed its round trip')
  return frame
}

const unpack = (frame: Buffer, dictionary: Buffer | null): Buffer => zstdDecompressSync(frame, dictionary ? { dictionary } : {}) as Buffer

export const openDictionary = (frame: Buffer): Buffer => unpack(frame, null)

/** One piece's lines. zstd checks the piece against the checksum inside it. */
export function openPiece(frame: Buffer, dictionary: Buffer | null, rows: number): string[] {
  const lines = unpack(frame, dictionary).toString('utf8').split('\n')
  if (lines.length !== rows) throw new Error(`a cold piece holds ${lines.length} rows, expected ${rows}`)
  return lines
}

/** A whole 1.27 or 1.28 block as one piece that could hold anything. */
export function wholeBlock(rows: number, bytes: number): Directory {
  const any: Range = [-Infinity, Infinity]
  return { dict: 0, ends: [bytes], rows: [rows], created: [any], updated: [any], orders: {}, flat: [] }
}

/** Every line of a 1.27 or 1.28 block, whose checksum is over its unpacked text. */
export function openWhole(payload: Buffer, rows: number, checksum: string): string[] {
  const raw = unpack(payload, null)
  if (checksumOf(raw) !== String(checksum)) throw new Error('checksum mismatch')
  const lines = raw.toString('utf8').split('\n')
  if (lines.length !== rows) throw new Error(`holds ${lines.length} rows, expected ${rows}`)
  return lines
}

export const checksumOf = (bytes: Buffer): string => BigInt.asIntN(64, BigInt(Bun.hash.xxHash64(bytes))).toString()

/** How many rows go in each piece of a block. */
function pieceRows(rows: number, rawBytes: number): number[] {
  const pieces = Math.min(MAX_PIECES, rows, Math.max(Math.ceil(rows / PIECE_ROWS), Math.ceil(rawBytes / PIECE_RAW_BYTES)))
  return Array.from({ length: pieces }, (_, i) => Math.floor(((i + 1) * rows) / pieces) - Math.floor((i * rows) / pieces))
}

/** Packs lines, in their order, into a payload and where its pieces lie. */
export async function packLines(lines: string[]): Promise<{ payload: Buffer; rawBytes: number; dict: number; ends: number[]; rows: number[] }> {
  const rawBytes = lines.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, -1)
  const rows = pieceRows(lines.length, rawBytes)
  const frames: Buffer[] = []
  let dictionary: Buffer | null = null
  if (rows.length > 1) {
    const sample: string[] = []
    const wanted = Math.min(lines.length, Math.ceil((DICT_BYTES * lines.length) / rawBytes))
    for (let i = 0; i < wanted; i++) sample.push(lines[Math.floor((i * lines.length) / wanted)])
    dictionary = Buffer.from(sample.join('\n')).subarray(0, 4 * DICT_BYTES)
    frames.push(await pack(dictionary, null))
  }
  const dict = frames[0]?.length ?? 0
  const ends: number[] = []
  let end = dict
  let row = 0
  for (const n of rows) {
    const frame = await pack(Buffer.from(lines.slice(row, row + n).join('\n')), dictionary)
    frames.push(frame)
    row += n
    ends.push((end += frame.length))
  }
  return { payload: Buffer.concat(frames), rawBytes, dict, ends, rows }
}

/** The payload and directory without the rows at `positions` (from 0) that `drop` picks. Pieces holding none of them keep their bytes. */
export async function dropRows(
  payload: Buffer,
  dir: Directory,
  positions: number[],
  drop: (line: string) => boolean
): Promise<{ payload: Buffer; dir: Directory; dropped: string[]; positions: number[] }> {
  const dictionary = dir.dict ? openDictionary(payload.subarray(0, dir.dict)) : null
  const frames = [payload.subarray(0, dir.dict)]
  const ends: number[] = []
  const rows = [...dir.rows]
  const dropped: string[] = []
  const gone: number[] = []
  let end = dir.dict
  let first = 0
  for (let i = 0; i < dir.rows.length; i++) {
    let frame = payload.subarray(pieceStart(dir, i), dir.ends[i])
    const here = positions.filter((position) => position >= first && position < first + dir.rows[i])
    if (here.length) {
      const lines = openPiece(frame, dictionary, dir.rows[i])
      const out = new Set(here.filter((position) => drop(lines[position - first])).map((position) => position - first))
      for (const row of out) {
        dropped.push(lines[row])
        gone.push(first + row)
      }
      const keep = lines.filter((_, row) => !out.has(row))
      if (out.size) frame = keep.length ? await pack(Buffer.from(keep.join('\n')), dictionary) : Buffer.alloc(0)
      rows[i] = keep.length
    }
    first += dir.rows[i]
    frames.push(frame)
    ends.push((end += frame.length))
  }
  return { payload: Buffer.concat(frames), dir: { ...dir, ends, rows }, dropped, positions: gone }
}

export const pieceStart = (dir: Directory, piece: number) => (piece ? dir.ends[piece - 1] : dir.dict)

/** The piece holding the row at `position` in the block, from 0. */
export function pieceAt(dir: Directory, position: number): number {
  let piece = 0
  for (let end = dir.rows[0]; end <= position; end += dir.rows[++piece]);
  return piece
}

// ── Reading values out of a document's text ──────────────────────

/** Thrown when only Postgres can compare a value the way the query asks; the read then runs there. */
export class NotExact extends Error {}

/** Index just past the string starting at `i`. */
function stringEnd(doc: string, i: number): number {
  for (i++; ; i++) {
    i = doc.indexOf('"', i)
    if (i < 0) throw new NotExact()
    let back = i - 1
    while (doc.charCodeAt(back) === 92) back--
    if ((i - back) % 2 === 1) return i + 1
  }
}

/** Where a top-level field's value starts in jsonb text, or -1 when the document has no such field. */
function valueStart(doc: string, field: string, flat: boolean): number {
  if (doc.charCodeAt(0) !== 123) return -1
  const key = `"${field}": `
  if (flat) {
    for (let i = doc.indexOf(key); i >= 0; i = doc.indexOf(key, i + 1)) if (doc.charCodeAt(i - 1) !== 92) return i + key.length
    return -1
  }
  let i = 1
  while (doc.charCodeAt(i) === 34) {
    if (doc.startsWith(key, i)) return i + key.length
    i = stringEnd(doc, i) + 2
    let depth = 0
    for (; i < doc.length; i++) {
      const ch = doc.charCodeAt(i)
      if (ch === 34) i = stringEnd(doc, i) - 1
      else if (ch === 123 || ch === 91) depth++
      else if (ch === 125 || ch === 93) {
        if (depth === 0) return -1
        depth--
      } else if (ch === 44 && depth === 0) break
    }
    i += 2
  }
  return -1
}

/** A field compared by equality: the string, whole number or boolean, null for JSON null or anything nested, undefined when missing. */
function equalValue(doc: string, field: string, flat: boolean): string | number | boolean | null | undefined {
  const start = valueStart(doc, field, flat)
  if (start < 0) return undefined
  const ch = doc.charCodeAt(start)
  if (ch === 34) {
    const text = doc.slice(start, stringEnd(doc, start))
    return text.includes('\\') ? JSON.parse(text) : text.slice(1, -1)
  }
  if (ch === 116) return true
  if (ch === 102) return false
  if (ch === 110 || ch === 123 || ch === 91) return null
  return wholeNumber(doc, start)
}

function wholeNumber(doc: string, start: number): number {
  let end = start
  while (end < doc.length && doc.charCodeAt(end) !== 44 && doc.charCodeAt(end) !== 125) end++
  const text = doc.slice(start, end)
  if (!/^-?\d{1,15}$/.test(text)) throw new NotExact()
  return Number(text)
}

/** A field compared by order: a whole number, or null when missing. Anything else is Postgres' to order. */
function orderValue(doc: string, field: string, flat: boolean): number | null {
  const start = valueStart(doc, field, flat)
  return start < 0 ? null : wholeNumber(doc, start)
}

// ── Answering a list without Postgres ────────────────────────────

const FIELD_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/
export type Order = { field: string; desc: boolean }
export type Comparison = { field: string; op: string; value: number }
type Test = (row: Line, flat: Set<string>) => boolean

export const isTime = (field: string) => field === 'created' || field === 'updated'

function holds(op: string, value: number, bound: number): boolean {
  if (op === '<') return value < bound
  if (op === '<=') return value <= bound
  if (op === '>') return value > bound
  if (op === '>=') return value >= bound
  return value === bound
}

/** A `created`/`updated` bound as a number, or null when it isn't a whole one. */
export function timeValue(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : NaN
  return Number.isSafeInteger(n) ? n : null
}

/** The scope's comparisons against whole numbers, which piece ranges can rule out. */
export function comparisons(wheres: WhereClause[]): Comparison[] {
  const found: Comparison[] = []
  for (const [field, op, value] of wheres) {
    if (!['<', '<=', '>', '>=', '=='].includes(op)) continue
    const n = isTime(field) ? timeValue(value) : typeof value === 'number' && Number.isSafeInteger(value) ? value : null
    if (n !== null) found.push({ field, op, value: n })
  }
  return found
}

/** Whether a piece can hold a row passing every comparison. */
export function pieceCanHold(dir: Directory, piece: number, compared: Comparison[]): boolean {
  if (!dir.rows[piece]) return false
  return compared.every(({ field, op, value }) => {
    let min: number | null
    let max: number | null
    if (isTime(field)) [min, max] = dir[field as 'created' | 'updated'][piece]
    else {
      const bound = dir.orders[field]?.[piece]
      if (!bound) return true
      min = bound.min
      max = bound.max
    }
    if (min === null || max === null) return false
    if (op === '<' || op === '<=') return holds(op, min, value)
    if (op === '>' || op === '>=') return holds(op, max, value)
    return min <= value && max >= value
  })
}

/**
 * The scope's conditions as a test on a row's text, or null when Postgres has to run them. Covers
 * equality with strings, whole numbers and booleans, `in` lists of them, and comparisons with whole
 * numbers; the test throws NotExact on a stored value those can't decide.
 */
export function rowTest(wheres: WhereClause[], filters: AppliedFilter[] | undefined): Test | null {
  const tests: Test[] = []
  const comparable = (value: unknown) => typeof value === 'string' || typeof value === 'boolean' || Number.isSafeInteger(value)
  const oneOf = (field: string, values: unknown[]): boolean => {
    if (!FIELD_RE.test(field) || !values.every(comparable)) return false
    const wanted = new Set(values)
    tests.push((row, flat) => wanted.has(equalValue(row.data, field, flat.has(field))))
    return true
  }
  for (const [field, op, value] of wheres) {
    if (isTime(field)) {
      const n = timeValue(value)
      if (n === null || !['<', '<=', '>', '>=', '=='].includes(op)) return null
      const column = field === 'created' ? 'created_at' : 'updated_at'
      tests.push((row) => holds(op, Number(row[column]), n))
    } else if (op === '==') {
      if (!oneOf(field, [value])) return null
    } else if (op === 'in') {
      if (!Array.isArray(value) || !oneOf(field, value)) return null
    } else if (['<', '<=', '>', '>='].includes(op) && Number.isSafeInteger(value) && FIELD_RE.test(field)) {
      tests.push((row, flat) => {
        const n = orderValue(row.data, field, flat.has(field))
        return n !== null && holds(op, n, value as number)
      })
    } else return null
  }
  for (const f of filters ?? []) {
    if (f.values ? !oneOf(f.field, f.values) : f.value !== null && !oneOf(f.field, [f.value])) return null
  }
  return (row, flat) => tests.every((test) => test(row, flat))
}

/** Position of an order value in the results, smaller first: Postgres puts missing values first descending and last ascending. */
export function rankOf(order: Order, value: number | null): number {
  if (order.desc) return value === null ? -Infinity : -value
  return value === null ? Infinity : value
}

const NONE = new Set<string>()

export function rowRank(order: Order, row: Line, flat: Set<string> = NONE): number {
  if (order.field === 'created') return rankOf(order, Number(row.created_at))
  if (order.field === 'updated') return rankOf(order, Number(row.updated_at))
  return rankOf(order, orderValue(row.data, order.field, flat.has(order.field)))
}

/** The best rank a row within these bounds can have; unknown bounds could hold anything. */
export function bestRank(order: Order, bound: Bound | null | undefined): number {
  if (!bound) return -Infinity
  if (order.desc) return bound.nulls ? -Infinity : rankOf(order, bound.max)
  return rankOf(order, bound.min)
}

export function pieceRank(order: Order, dir: Directory, piece: number): number {
  if (!isTime(order.field)) return bestRank(order, dir.orders[order.field]?.[piece])
  const [min, max] = dir[order.field as 'created' | 'updated'][piece]
  return bestRank(order, { min, max, nulls: false })
}
