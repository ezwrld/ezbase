// EZB-8 prototype: rewrite a database's cold row blocks as column blocks (colblock.ts), in place.
// bun colconvert.ts <database> <workers> <worker>  — this worker takes blocks with id % workers = worker.
// Each new block is decoded again and must render the exact lines the stored checksum was taken over.
import postgres from 'postgres'
import { encodeBlock, ColBlock, type Row } from './colblock.js'

const [database = 'default', workers = '1', worker = '0'] = process.argv.slice(2)
const sql = postgres(process.env.DATABASE_URL || 'postgresql://ezbase:ezbase@localhost:5432/ezbase', { max: 2 })
const table = `"db_${database}"."_ezbase_cold"`
const LINE = /^\[("(?:[^"\\]|\\.)*"),(-?\d+),(-?\d+),/

const render = (b: ColBlock) => {
  const docs = b.all()
  const out = new Array<string>(b.n)
  for (let i = 0; i < b.n; i++) out[i] = `[${JSON.stringify(b.ids[i])},${b.created[i]},${b.updated[i]},${docs[i]}]`
  return out.join('\n')
}

let last = 0n, blocks = 0, before = 0, after = 0
const t0 = performance.now()
for (;;) {
  const rows = await sql.unsafe<{ id: string; checksum: string; payload: Buffer }[]>(
    `SELECT id, checksum, payload FROM ${table} WHERE id > $1 AND id % $2 = $3 ORDER BY id LIMIT 16`, [last.toString(), workers, worker])
  if (!rows.length) break
  for (const r of rows) {
    last = BigInt(r.id)
    const raw = Bun.zstdDecompressSync(r.payload)
    if (raw[0] === 0xc5) continue
    const text = raw.toString()
    const lines: Row[] = text.split('\n').map((line) => {
      const m = LINE.exec(line)!
      return { id: JSON.parse(m[1]), created_at: Number(m[2]), updated_at: Number(m[3]), data: line.slice(m[0].length, -1) }
    })
    const packed = Bun.zstdCompressSync(encodeBlock(lines), { level: 9 })
    const back = render(new ColBlock(Bun.zstdDecompressSync(packed)))
    if (BigInt.asIntN(64, BigInt(Bun.hash.xxHash64(Buffer.from(back)))) !== BigInt(r.checksum)) throw new Error(`block ${r.id}: column block does not round-trip`)
    await sql.unsafe(`UPDATE ${table} SET payload = $2 WHERE id = $1`, [r.id, packed])
    blocks++; before += r.payload.length; after += packed.length
  }
}
console.log(JSON.stringify({ worker: Number(worker), blocks, before, after, seconds: Math.round((performance.now() - t0) / 1000) }))
await sql.end()
