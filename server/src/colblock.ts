/**
 * Column-packed block: the same docs as a row block, split by field path.
 *
 * Every JSON value in every doc belongs to a path (`$`, `$.sides`, `$.sides[]`, `$.sides[].price`).
 * Each path keeps its values together, in document order:
 *   - a type per value, written once when the path only ever holds one type
 *   - objects: which key set (shape) each one has, the shapes listed once per block
 *   - arrays: their lengths
 *   - strings: a per-path dictionary of distinct values plus one small id per value; a string
 *     equal to the doc's own id (docs that carry their id inside) is id 0 and costs one byte
 *   - integers: the change from the previous value at that path, or the value itself when the
 *     path's values jump around (whichever is smaller for the block), as zigzag varints
 *   - decimals: mantissa (same choice) plus scale, so 0.505286 stays exactly "0.505286"
 *   - anything else (huge or odd numbers): the literal text
 * Objects whose keys are data (`players: { ID518886: {...}, ID571927: {...} }`) would split into a
 * path per key. A first pass finds them (many distinct keys at the path, few per object) and the
 * second pass stores them like Parquet's MAP: the length, a key column, and one value path.
 * Row ids are stored as is, created_at as deltas, updated_at as its distance from created_at.
 * The raw block is then compressed with zstd. Decoding rebuilds each doc as the exact text
 * Postgres renders for jsonb (`{"a": 1, "b": [2, 3]}`), byte for byte.
 */
export type Row = { id: string; created_at: number; updated_at: number; data: string }

const OBJ = 0, ARR = 1, STR = 2, INT = 3, DEC = 4, RAW = 5, TRUE = 6, FALSE = 7, NULL = 8, MAP = 9

// ── Writer ───────────────────────────────────────────────────────

export class Writer {
  buf = new Uint8Array(1 << 16)
  len = 0
  private grow(n: number) {
    if (this.len + n <= this.buf.length) return
    let size = this.buf.length * 2
    while (size < this.len + n) size *= 2
    const next = new Uint8Array(size)
    next.set(this.buf.subarray(0, this.len))
    this.buf = next
  }
  byte(b: number) {
    this.grow(1)
    this.buf[this.len++] = b
  }
  varint(v: number) {
    this.grow(10)
    while (v >= 128) {
      this.buf[this.len++] = (v % 128) | 128
      v = Math.floor(v / 128)
    }
    this.buf[this.len++] = v
  }
  zigzag(v: number) {
    this.varint(v >= 0 ? v * 2 : -v * 2 - 1)
  }
  bytes(b: Uint8Array) {
    this.grow(b.length)
    this.buf.set(b, this.len)
    this.len += b.length
  }
  /** Strings joined by NUL (never present in jsonb text or ids), length-prefixed. */
  strings(list: string[]) {
    this.varint(list.length)
    if (!list.length) return
    const b = enc.encode(list.join('\0'))
    this.varint(b.length)
    this.bytes(b)
  }
  done() {
    return this.buf.subarray(0, this.len)
  }
}

const enc = new TextEncoder()
const dec = new TextDecoder()

// ── Encoder ──────────────────────────────────────────────────────

class Col {
  tags: number[] = []
  mask = 0
  children = new Map<string, number>()
  elem = -1
  mapKeys = -1
  mapVals = -1
  keyTotal = 0
  shapeIds: number[] = []
  shapeMap = new Map<string, number>()
  shapes: number[][] = []
  lens: number[] = []
  strIds: number[] = []
  strMap = new Map<string, number>()
  strs: string[] = []
  ints: number[] = []
  decM: number[] = []
  decS: number[] = []
  raws: string[] = []
  constructor(public parent: number, public kind: number, public key: string, public path: string) {}
}

/** Kinds of path: the root, an object member, an array element, a map's keys, a map's values. */
const ROOT = 0, MEMBER = 1, ELEM = 2, MAPKEYS = 3, MAPVALS = 4

const INT_RE = /^-?\d+$/
const DEC_RE = /^-?\d+\.\d+$/
const LIMIT = 2 ** 50

export function fmtDec(m: number, s: number): string {
  const neg = m < 0
  let d = String(neg ? -m : m)
  if (d.length <= s) d = '0'.repeat(s - d.length + 1) + d
  return (neg ? '-' : '') + d.slice(0, d.length - s) + '.' + d.slice(d.length - s)
}

export class Encoder {
  cols: Col[] = [new Col(-1, ROOT, '', '$')]
  s = ''
  i = 0
  self = ''
  constructor(public maps = new Set<string>()) {}

  /** Paths holding objects keyed by data: over 64 distinct keys, under half of them in an average object. */
  mapPaths(): string[] {
    return this.cols
      .filter((c) => c.shapeIds.length && c.children.size > 64 && c.children.size > (2 * c.keyTotal) / c.shapeIds.length)
      .map((c) => c.path)
  }

  child(ci: number, key: string): number {
    const c = this.cols[ci]
    let k = c.children.get(key)
    if (k === undefined) {
      k = this.cols.length
      this.cols.push(new Col(ci, MEMBER, key, `${c.path}\x00${key}`))
      c.children.set(key, k)
    }
    return k
  }
  elem(ci: number): number {
    const c = this.cols[ci]
    if (c.elem < 0) {
      c.elem = this.cols.length
      this.cols.push(new Col(ci, ELEM, '', `${c.path}\x01`))
    }
    return c.elem
  }
  mapCols(ci: number): [number, number] {
    const c = this.cols[ci]
    if (c.mapKeys < 0) {
      c.mapKeys = this.cols.length
      this.cols.push(new Col(ci, MAPKEYS, '', `${c.path}\x02`))
      c.mapVals = this.cols.length
      this.cols.push(new Col(ci, MAPVALS, '', `${c.path}\x03`))
    }
    return [c.mapKeys, c.mapVals]
  }
  /** A string value into a column's dictionary. */
  addStr(c: Col, v: string) {
    this.tag(c, STR)
    if (v === this.self) {
      c.strIds.push(0)
      return
    }
    let id = c.strMap.get(v)
    if (id === undefined) {
      id = c.strs.length
      c.strs.push(v)
      c.strMap.set(v, id)
    }
    c.strIds.push(id + 1)
  }
  ws() {
    const s = this.s
    while (this.i < s.length) {
      const ch = s.charCodeAt(this.i)
      if (ch === 32 || ch === 10 || ch === 13 || ch === 9) this.i++
      else break
    }
  }
  /** Raw content of the string starting at i (escapes kept as written). */
  str(): string {
    const s = this.s
    const start = ++this.i
    for (;;) {
      const ch = s.charCodeAt(this.i)
      if (ch === 92) this.i += 2
      else if (ch === 34) break
      else this.i++
    }
    const out = s.slice(start, this.i)
    this.i++
    return out
  }
  tag(c: Col, t: number) {
    c.tags.push(t)
    c.mask |= 1 << t
  }
  value(ci: number) {
    this.ws()
    const s = this.s
    const c = this.cols[ci]
    const ch = s.charCodeAt(this.i)
    if (ch === 123 && this.maps.has(c.path)) {
      this.tag(c, MAP)
      this.i++
      this.ws()
      let n = 0
      if (s.charCodeAt(this.i) === 125) this.i++
      else {
        const [kc, vc] = this.mapCols(ci)
        for (;;) {
          this.ws()
          this.addStr(this.cols[kc], this.str())
          this.ws()
          this.i++ // :
          this.value(vc)
          n++
          this.ws()
          if (s.charCodeAt(this.i++) === 125) break
        }
      }
      c.lens.push(n)
    } else if (ch === 123) {
      this.tag(c, OBJ)
      this.i++
      this.ws()
      const kids: number[] = []
      if (s.charCodeAt(this.i) === 125) this.i++
      else
        for (;;) {
          this.ws()
          const key = this.str()
          this.ws()
          this.i++ // :
          const k = this.child(ci, key)
          kids.push(k)
          this.value(k)
          this.ws()
          if (s.charCodeAt(this.i++) === 125) break
        }
      c.keyTotal += kids.length
      const sig = kids.join(',')
      let id = c.shapeMap.get(sig)
      if (id === undefined) {
        id = c.shapes.length
        c.shapes.push(kids)
        c.shapeMap.set(sig, id)
      }
      c.shapeIds.push(id)
    } else if (ch === 91) {
      this.tag(c, ARR)
      this.i++
      this.ws()
      let n = 0
      if (s.charCodeAt(this.i) === 93) this.i++
      else {
        const e = this.elem(ci)
        for (;;) {
          this.value(e)
          n++
          this.ws()
          if (s.charCodeAt(this.i++) === 93) break
        }
      }
      c.lens.push(n)
    } else if (ch === 34) {
      this.addStr(c, this.str())
    } else if (ch === 116) {
      this.tag(c, TRUE)
      this.i += 4
    } else if (ch === 102) {
      this.tag(c, FALSE)
      this.i += 5
    } else if (ch === 110) {
      this.tag(c, NULL)
      this.i += 4
    } else {
      const start = this.i
      while (this.i < s.length) {
        const d = s.charCodeAt(this.i)
        if ((d >= 48 && d <= 57) || d === 45 || d === 43 || d === 46 || d === 101 || d === 69) this.i++
        else break
      }
      const lex = s.slice(start, this.i)
      if (INT_RE.test(lex)) {
        const n = Number(lex)
        if (Math.abs(n) < LIMIT && String(n) === lex) {
          this.tag(c, INT)
          c.ints.push(n)
          return
        }
      } else if (DEC_RE.test(lex)) {
        const dot = lex.indexOf('.')
        const scale = lex.length - dot - 1
        const m = Number(lex.slice(0, dot) + lex.slice(dot + 1))
        if (scale < 256 && Math.abs(m) < LIMIT && fmtDec(m, scale) === lex) {
          this.tag(c, DEC)
          c.decM.push(m)
          c.decS.push(scale)
          return
        }
      }
      this.tag(c, RAW)
      c.raws.push(lex)
    }
  }
}

const varintLen = (v: number) => (v < 128 ? 1 : v < 16384 ? 2 : v < 2097152 ? 3 : Math.ceil(Math.log2(v + 1) / 7))
const zz = (v: number) => (v >= 0 ? v * 2 : -v * 2 - 1)

/** Numbers as deltas or as themselves, whichever the block's values make smaller. */
function writeNums(w: Writer, values: number[]) {
  w.varint(values.length)
  let plain = 0, delta = 0, prev = 0
  for (const v of values) {
    plain += varintLen(zz(v))
    delta += varintLen(zz(v - prev))
    prev = v
  }
  const useDelta = delta < plain
  w.byte(useDelta ? 1 : 0)
  prev = 0
  for (const v of values) {
    w.zigzag(useDelta ? v - prev : v)
    if (useDelta) prev = v
  }
}

function shred(rows: Row[], maps: Set<string>): Encoder {
  const e = new Encoder(maps)
  for (const r of rows) {
    e.s = r.data
    e.i = 0
    e.self = JSON.stringify(r.id).slice(1, -1)
    e.value(0)
  }
  return e
}

export function encodeBlock(rows: Row[]): Uint8Array {
  // Maps nested under maps only show up once the outer one is collapsed, so repeat until none are new.
  const maps = new Set<string>()
  let e = shred(rows, maps)
  for (let pass = 0; pass < 4; pass++) {
    const found = e.mapPaths().filter((p) => !maps.has(p))
    if (!found.length) break
    for (const p of found) maps.add(p)
    e = shred(rows, maps)
  }
  const w = new Writer()
  w.byte(0xc5)
  w.varint(rows.length)
  w.strings(rows.map((r) => r.id))
  writeNums(w, rows.map((r) => r.created_at))
  w.varint(rows.length)
  for (const r of rows) w.zigzag(r.updated_at - r.created_at)
  w.varint(e.cols.length)
  for (const c of e.cols) {
    w.varint(c.parent + 1)
    w.byte(c.kind)
    w.strings(c.kind === MEMBER ? [c.key] : [])
  }
  for (const c of e.cols) {
    w.varint(c.mask)
    const single = (c.mask & (c.mask - 1)) === 0
    if (!single) {
      w.varint(c.tags.length)
      w.bytes(Uint8Array.from(c.tags))
    } else w.varint(c.tags.length)
    if (c.mask & (1 << OBJ)) {
      w.varint(c.shapes.length)
      for (const kids of c.shapes) {
        w.varint(kids.length)
        for (const k of kids) w.varint(k)
      }
      if (c.shapes.length > 1) for (const id of c.shapeIds) w.varint(id)
    }
    if (c.mask & ((1 << ARR) | (1 << MAP))) for (const n of c.lens) w.varint(n)
    if (c.mask & (1 << STR)) {
      w.strings(c.strs)
      const sequential = c.strs.length === c.strIds.length && !c.strIds.includes(0)
      w.byte(sequential ? 1 : 0)
      if (!sequential) for (const id of c.strIds) w.varint(id)
    }
    if (c.mask & (1 << INT)) writeNums(w, c.ints)
    if (c.mask & (1 << DEC)) {
      w.bytes(Uint8Array.from(c.decS))
      writeNums(w, c.decM)
    }
    if (c.mask & (1 << RAW)) w.strings(c.raws)
  }
  return w.done()
}

// ── Decoder ──────────────────────────────────────────────────────

class Reader {
  p = 0
  constructor(public b: Uint8Array) {}
  byte() {
    return this.b[this.p++]
  }
  varint(): number {
    const b = this.b
    let v = 0, mul = 1, x
    do {
      x = b[this.p++]
      v += (x & 127) * mul
      mul *= 128
    } while (x & 128)
    return v
  }
  zigzag(): number {
    const v = this.varint()
    return v % 2 === 0 ? v / 2 : -(v + 1) / 2
  }
  nums(): Float64Array {
    const n = this.varint()
    const delta = this.byte() === 1
    const out = new Float64Array(n)
    let prev = 0
    if (delta) for (let i = 0; i < n; i++) out[i] = prev += this.zigzag()
    else for (let i = 0; i < n; i++) out[i] = this.zigzag()
    return out
  }
  strings(): string[] {
    const n = this.varint()
    if (!n) return []
    const len = this.varint()
    const s = dec.decode(this.b.subarray(this.p, this.p + len))
    this.p += len
    return s.split('\0')
  }
}

const SELF = '\0self'

type DCol = {
  parent: number
  key: string
  children: Map<string, number>
  elem: number
  mapKeys: number
  mapVals: number
  single: number
  n: number
  tags: Uint8Array | null
  shapeKids: number[][]
  shapeKeys: string[][]
  shapeIds: Uint32Array | null
  lens: Uint32Array | null
  dict: string[]
  strIds: Uint32Array | null
  ints: Float64Array | null
  decS: Uint8Array | null
  decM: Float64Array | null
  raws: string[]
  tp: number; sp: number; lp: number; xp: number; ip: number; dp: number; rp: number
}

export class ColBlock {
  n: number
  ids: string[]
  created: Float64Array
  updated: Float64Array
  cols: DCol[] = []
  /** The current row's id as a JSON string, for strings stored as "the doc's own id". */
  private self = ''

  constructor(buf: Uint8Array) {
    const r = new Reader(buf)
    if (r.byte() !== 0xc5) throw new Error('not a column block')
    this.n = r.varint()
    this.ids = r.strings()
    this.created = r.nums()
    const nu = r.varint()
    this.updated = new Float64Array(nu)
    for (let i = 0; i < nu; i++) this.updated[i] = this.created[i] + r.zigzag()
    const ncols = r.varint()
    for (let i = 0; i < ncols; i++) {
      const parent = r.varint() - 1
      const kind = r.byte()
      const key = r.strings()[0] ?? ''
      const col: DCol = {
        parent, key, children: new Map(), elem: -1, mapKeys: -1, mapVals: -1, single: -1, n: 0, tags: null, shapeKids: [], shapeKeys: [], shapeIds: null,
        lens: null, dict: [], strIds: null, ints: null, decS: null, decM: null, raws: [], tp: 0, sp: 0, lp: 0, xp: 0, ip: 0, dp: 0, rp: 0,
      }
      this.cols.push(col)
      if (kind === MEMBER) this.cols[parent].children.set(key, i)
      else if (kind === ELEM) this.cols[parent].elem = i
      else if (kind === MAPKEYS) this.cols[parent].mapKeys = i
      else if (kind === MAPVALS) this.cols[parent].mapVals = i
    }
    for (const c of this.cols) {
      const mask = r.varint()
      const single = (mask & (mask - 1)) === 0
      if (!single) {
        c.n = r.varint()
        c.tags = buf.subarray(r.p, r.p + c.n)
        r.p += c.n
      } else {
        c.n = r.varint()
        c.single = 31 - Math.clz32(mask)
      }
      const count = (t: number) => {
        if (c.single >= 0) return c.single === t ? c.n : 0
        let k = 0
        for (let i = 0; i < c.n; i++) if (c.tags![i] === t) k++
        return k
      }
      if (mask & (1 << OBJ)) {
        const ns = r.varint()
        for (let s = 0; s < ns; s++) {
          const nk = r.varint()
          const kids: number[] = []
          for (let k = 0; k < nk; k++) kids.push(r.varint())
          c.shapeKids.push(kids)
          c.shapeKeys.push(kids.map((k) => `"${this.cols[k].key}": `))
        }
        if (ns > 1) {
          const no = count(OBJ)
          c.shapeIds = new Uint32Array(no)
          for (let i = 0; i < no; i++) c.shapeIds[i] = r.varint()
        }
      }
      if (mask & ((1 << ARR) | (1 << MAP))) {
        const na = count(ARR) + count(MAP)
        c.lens = new Uint32Array(na)
        for (let i = 0; i < na; i++) c.lens[i] = r.varint()
      }
      if (mask & (1 << STR)) {
        c.dict = r.strings().map((s) => `"${s}"`)
        if (r.byte() === 0) {
          const ns = count(STR)
          c.strIds = new Uint32Array(ns)
          for (let i = 0; i < ns; i++) c.strIds[i] = r.varint()
        }
      }
      if (mask & (1 << INT)) c.ints = r.nums()
      if (mask & (1 << DEC)) {
        const nd = count(DEC)
        c.decS = buf.subarray(r.p, r.p + nd)
        r.p += nd
        c.decM = r.nums()
      }
      if (mask & (1 << RAW)) c.raws = r.strings()
    }
  }

  private reset() {
    for (const c of this.cols) c.tp = c.sp = c.lp = c.xp = c.ip = c.dp = c.rp = 0
  }

  private render(ci: number): string {
    const c = this.cols[ci]
    const t = c.single >= 0 ? c.single : c.tags![c.tp++]
    switch (t) {
      case OBJ: {
        const s = c.shapeIds ? c.shapeIds[c.sp++] : 0
        const kids = c.shapeKids[s]
        if (!kids.length) return '{}'
        const keys = c.shapeKeys[s]
        let out = '{' + keys[0] + this.render(kids[0])
        for (let i = 1; i < kids.length; i++) out += ', ' + keys[i] + this.render(kids[i])
        return out + '}'
      }
      case ARR: {
        const n = c.lens![c.lp++]
        if (!n) return '[]'
        let out = '[' + this.render(c.elem)
        for (let i = 1; i < n; i++) out += ', ' + this.render(c.elem)
        return out + ']'
      }
      case MAP: {
        const n = c.lens![c.lp++]
        if (!n) return '{}'
        let out = '{' + this.render(c.mapKeys) + ': ' + this.render(c.mapVals)
        for (let i = 1; i < n; i++) out += ', ' + this.render(c.mapKeys) + ': ' + this.render(c.mapVals)
        return out + '}'
      }
      case STR: {
        const id = c.strIds ? c.strIds[c.xp++] : ++c.xp
        return id === 0 ? this.self : c.dict[id - 1]
      }
      case INT:
        return String(c.ints![c.ip++])
      case DEC: {
        const i = c.dp++
        return fmtDec(c.decM![i], c.decS![i])
      }
      case RAW:
        return c.raws[c.rp++]
      case TRUE:
        return 'true'
      case FALSE:
        return 'false'
      default:
        return 'null'
    }
  }

  private skip(ci: number) {
    const c = this.cols[ci]
    const t = c.single >= 0 ? c.single : c.tags![c.tp++]
    switch (t) {
      case OBJ: {
        const kids = c.shapeKids[c.shapeIds ? c.shapeIds[c.sp++] : 0]
        for (let i = 0; i < kids.length; i++) this.skip(kids[i])
        return
      }
      case ARR: {
        const n = c.lens![c.lp++]
        for (let i = 0; i < n; i++) this.skip(c.elem)
        return
      }
      case MAP: {
        const n = c.lens![c.lp++]
        for (let i = 0; i < n; i++) {
          this.skip(c.mapKeys)
          this.skip(c.mapVals)
        }
        return
      }
      case STR: c.xp++; return
      case INT: c.ip++; return
      case DEC: c.dp++; return
      case RAW: c.rp++; return
    }
  }

  /** Data text of the given rows (ascending row numbers). */
  docs(rows: number[]): string[] {
    this.reset()
    const out: string[] = []
    let next = 0
    for (const r of rows) {
      for (; next < r; next++) this.skip(0)
      this.self = JSON.stringify(this.ids[r])
      out.push(this.render(0))
      next = r + 1
    }
    return out
  }

  all(): string[] {
    this.reset()
    const out = new Array<string>(this.n)
    for (let i = 0; i < this.n; i++) {
      this.self = JSON.stringify(this.ids[i])
      out[i] = this.render(0)
    }
    return out
  }

  /**
   * The value at a dotted object path for every row, as JSON text (`"NBA"`, `2026`, `null`),
   * undefined where absent. Reads only the columns along the path.
   */
  field(path: string): (string | undefined)[] {
    let ci = 0
    let occ: Int32Array = Int32Array.from({ length: this.n }, (_, i) => i)
    for (const key of path.split('.')) {
      const c = this.cols[ci]
      if (c.mapKeys >= 0) return this.parsed(path)
      const child = c.children.get(key)
      if (child === undefined) return new Array(this.n).fill(undefined)
      const map = new Int32Array(c.n).fill(-1)
      let k = 0, sp = 0
      for (let j = 0; j < c.n; j++) {
        const t = c.single >= 0 ? c.single : c.tags![j]
        if (t !== OBJ) continue
        if (c.shapeKids[c.shapeIds ? c.shapeIds[sp++] : 0].includes(child)) map[j] = k++
      }
      occ = occ.map((o) => (o < 0 ? -1 : map[o]))
      ci = child
    }
    const c = this.cols[ci]
    c.tp = c.xp = c.ip = c.dp = c.rp = 0
    const vals: (string | undefined)[] = new Array(c.n)
    for (let j = 0; j < c.n; j++) {
      const t = c.single >= 0 ? c.single : c.tags![j]
      if (c.tags) c.tp++
      if (t === STR) {
        const id = c.strIds ? c.strIds[c.xp++] : ++c.xp
        vals[j] = id === 0 ? SELF : c.dict[id - 1]
      }
      else if (t === INT) vals[j] = String(c.ints![c.ip++])
      else if (t === DEC) { vals[j] = fmtDec(c.decM![c.dp], c.decS![c.dp]); c.dp++ }
      else if (t === RAW) vals[j] = c.raws[c.rp++]
      else if (t === TRUE) vals[j] = 'true'
      else if (t === FALSE) vals[j] = 'false'
      else if (t === NULL) vals[j] = 'null'
      else vals[j] = undefined
    }
    return Array.from(occ, (o, r) => (o < 0 ? undefined : vals[o] === SELF ? JSON.stringify(this.ids[r]) : vals[o]))
  }

  /** field() for a path that runs through a map: parse every doc. */
  private parsed(path: string): (string | undefined)[] {
    return this.all().map((text) => {
      let v: any = JSON.parse(text)
      for (const key of path.split('.')) v = v !== null && typeof v === 'object' && !Array.isArray(v) ? v[key] : undefined
      return v === undefined || (typeof v === 'object' && v !== null) ? undefined : JSON.stringify(v)
    })
  }
}
