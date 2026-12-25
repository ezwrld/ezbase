import { S3Client } from 'bun'
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import type { Directory } from './coldblocks.js'
import { sql } from './db.js'

/**
 * Where arctic blocks live: one bucket on any server that speaks S3, set by an admin and kept in this
 * instance's own database. Its credentials go in through PUT /api/cold/destination and never come out
 * again: errors here are written by hand, because a signed URL carries the access key.
 *
 * Nothing here deletes or overwrites a block's object. Two instances started from copies of one volume
 * point at the same objects, and neither can know what the other still needs.
 */
export type Destination = {
  endpoint: string
  bucket: string
  region: string
  accessKeyId: string
  secretAccessKey: string
}
/** `key` encrypts every object: 32 random bytes in base64, made with the first destination. */
type Saved = Destination & { key: string }

/** A read or a move needed the destination and could not get what it asked for. */
export class DestinationUnreachable extends Error {
  constructor(message: string, readonly down = true) {
    super(message)
  }
}

const TIMEOUT = 10_000
/** After a failure every request fails at once for this long, so a dead server costs one wait and not one per read. */
const REST_AFTER_FAILURE = 5_000

let destination: Saved | null = null
let client: S3Client | null = null
let failure: { until: number; message: string } | null = null

function use(next: Saved | null) {
  destination = next
  client = next && connect(next)
  failure = null
}

const connect = ({ endpoint, bucket, region, accessKeyId, secretAccessKey }: Destination) =>
  new S3Client({ endpoint, bucket, region, accessKeyId, secretAccessKey })

/** The folder this instance's objects are in, named after its key so that a key finds its objects. */
const folder = ({ key }: Saved) => createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex').slice(0, 16)

export function destinationSet(): boolean {
  return destination !== null
}

/** What the API may show. */
export function destinationInfo() {
  if (!destination) return null
  const { endpoint, bucket, region } = destination
  return { endpoint, bucket, region, folder: folder(destination), reachable: !failure || failure.until < Date.now() }
}

export async function loadDestination() {
  const [table] = await sql`SELECT to_regclass('public._ezbase_destination') AS name`
  if (!table.name) return
  const [row] = await sql`SELECT data FROM public._ezbase_destination`
  use((row?.data as Saved) ?? null)
}

/** Whether a host is this machine, a private address or a Docker service. Anyone who sees a signed URL can use it for ten minutes. */
function nearby(host: string): boolean {
  if (host.startsWith('[')) return host === '[::1]' || /^\[(f[cd]|fe[89ab])/.test(host)
  return !host.includes('.') || /^(127|10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(host) && /^[\d.]+$/.test(host)
}

export function parseDestination(body: unknown): Destination {
  const given = (body ?? {}) as Record<string, unknown>
  const text = (name: string, fallback?: string) => {
    const value = given[name] ?? fallback
    if (typeof value !== 'string' || !value) throw new Error(`${name} is required`)
    return value
  }
  const endpoint = text('endpoint').replace(/\/+$/, '')
  if (!/^https?:\/\/[^/@?#\s]+$/.test(endpoint) || !URL.canParse(endpoint)) throw new Error('endpoint must look like https://s3.example.com')
  if (endpoint.startsWith('http:') && !nearby(new URL(endpoint).hostname)) {
    throw new Error('endpoint must be https; http is only for localhost, private addresses and Docker hosts')
  }
  return {
    endpoint,
    bucket: text('bucket'),
    region: text('region', 'us-east-1'),
    accessKeyId: text('accessKeyId'),
    secretAccessKey: text('secretAccessKey'),
  }
}

/** Whether both name the same place, so blocks already there are still found. */
export function samePlace(next: Destination): boolean {
  return destination !== null && destination.endpoint === next.endpoint && destination.bucket === next.bucket
}

/**
 * Proves the destination writes and reads part of an object, then saves it. Returns the encryption key
 * when this call made it, and null for a destination that replaces one: that keeps its key.
 */
export async function saveDestination(next: Destination): Promise<string | null> {
  const trial = connect(next)
  const key = `ezbase-check/${crypto.randomUUID()}`
  const body = crypto.getRandomValues(new Uint8Array(1000))
  await send(next, trial, 'PUT', key, { body })
  const part = await send(next, trial, 'GET', key, { from: 100, to: 300 })
  if (!Buffer.from(part).equals(Buffer.from(body.subarray(100, 300)))) {
    throw new DestinationUnreachable(`${next.endpoint} did not return the bytes that were written`)
  }
  await send(next, trial, 'DELETE', key)
  await sql`CREATE TABLE IF NOT EXISTS public._ezbase_destination (one BOOLEAN PRIMARY KEY DEFAULT true CHECK (one), data JSONB NOT NULL)`
  const made = randomBytes(32).toString('base64')
  const [{ data }] = await sql`
    INSERT INTO public._ezbase_destination AS saved (data) VALUES (${sql.json({ ...next, key: made })})
    ON CONFLICT (one) DO UPDATE SET data = EXCLUDED.data || jsonb_build_object('key', saved.data->'key') RETURNING data`
  use(data as Saved)
  return data.key === made ? made : null
}

export async function removeDestination() {
  if (destination) await sql`DELETE FROM public._ezbase_destination`
  use(null)
}

type Sent = { body?: Uint8Array<ArrayBuffer>; from?: number; to?: number }

async function send(to: Destination, through: S3Client, method: 'GET' | 'PUT' | 'DELETE', key: string, { body, from, to: end }: Sent = {}): Promise<Uint8Array> {
  const ranged = from !== undefined && end !== undefined
  let response: Response
  let bytes: Uint8Array
  try {
    response = await fetch(through.presign(key, { method, expiresIn: 600 }), {
      method,
      body,
      headers: ranged ? { Range: `bytes=${from}-${end - 1}` } : {},
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT),
    })
    bytes = new Uint8Array(await response.arrayBuffer())
  } catch (error) {
    const { name, code } = error as { name?: string; code?: string }
    const reason = name === 'TimeoutError' ? `no answer in ${TIMEOUT / 1000} seconds` : (code ?? name ?? 'request failed')
    throw new DestinationUnreachable(`Could not reach the destination at ${to.endpoint}: ${reason}`)
  }
  if (!response.ok && !(method === 'DELETE' && response.status === 404)) {
    const code = /<Code>(\w+)<\/Code>/.exec(new TextDecoder().decode(bytes))?.[1]
    throw new DestinationUnreachable(`The destination at ${to.endpoint} answered ${response.status}${code ? ` ${code}` : ''} to ${method} ${key}`, response.status >= 500)
  }
  if (!ranged) return bytes
  const part = response.status === 206 ? bytes : bytes.subarray(from, end)
  if (part.length !== end - from) throw new DestinationUnreachable(`The destination at ${to.endpoint} returned part of ${key}`)
  return part
}

async function request(method: 'GET' | 'PUT', key: string, sent?: Sent): Promise<Uint8Array> {
  if (!destination || !client) throw new DestinationUnreachable('No destination is set for arctic storage')
  if (failure && failure.until > Date.now()) throw new DestinationUnreachable(failure.message)
  const used = destination
  try {
    const bytes = await send(used, client, method, key, sent)
    if (used === destination) failure = null
    return bytes
  } catch (error) {
    if (used === destination && (error as DestinationUnreachable).down) failure = { until: Date.now() + REST_AFTER_FAILURE, message: (error as Error).message }
    throw error
  }
}

// ── Objects ──────────────────────────────────────────────────────

const NONCE = 12
const SEAL = NONCE + 16

/**
 * A block's object is its dictionary, its pieces and an index of them, each a frame of its own:
 * nonce, AES-256-GCM ciphertext, tag. A frame opens only as the same frame of the same object, so a
 * changed, moved or swapped one is an error. The last four bytes are the length of the index frame:
 * with the key alone, an object can be read from its end.
 */
function seal(object: string, frame: number | 'index', plain: Uint8Array): Buffer {
  const nonce = randomBytes(NONCE)
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(destination!.key, 'base64'), nonce).setAAD(Buffer.from(`${object}#${frame}`))
  return Buffer.concat([nonce, cipher.update(plain), cipher.final(), cipher.getAuthTag()])
}

export function openFrame(object: string, frame: number, sealed: Uint8Array): Buffer {
  if (!destination) throw new DestinationUnreachable('No destination is set for arctic storage')
  try {
    const decipher = createDecipheriv('aes-256-gcm', Buffer.from(destination.key, 'base64'), sealed.subarray(0, NONCE), { authTagLength: SEAL - NONCE })
    decipher.setAAD(Buffer.from(`${object}#${frame}`)).setAuthTag(sealed.subarray(sealed.length - (SEAL - NONCE)))
    return Buffer.concat([decipher.update(sealed.subarray(NONCE, sealed.length - (SEAL - NONCE))), decipher.final()])
  } catch {
    throw new DestinationUnreachable(`The destination returned other bytes than were written for ${object}`, false)
  }
}

/** Where a frame is in its object: frame 0 is the dictionary, frame n the block's nth piece. */
export function frameRange(dir: Directory, frame: number): { at: number; end: number } {
  const edges = [0, dir.dict, ...dir.ends]
  return { at: edges[frame] + frame * SEAL, end: edges[frame + 1] + (frame + 1) * SEAL }
}

function openObject(object: string, dir: Directory, sealed: Uint8Array): Buffer {
  const frames = dir.ends.length + 1
  return Buffer.concat(Array.from({ length: frames }, (_, frame) => {
    const { at, end } = frameRange(dir, frame)
    return openFrame(object, frame, sealed.subarray(at, end))
  }))
}

/** Writes a block's payload to a new object and returns its name once the destination has given the same bytes back. */
export async function writeObject(payload: Buffer, dir: Directory, of: { database: string; collection: string }): Promise<string> {
  if (!destination) throw new DestinationUnreachable('No destination is set for arctic storage')
  const object = `${folder(destination)}/${crypto.randomUUID()}`
  const edges = [0, dir.dict, ...dir.ends]
  const index = seal(object, 'index', Buffer.from(JSON.stringify({ ...of, dict: dir.dict, ends: dir.ends, rows: dir.rows })))
  const length = Buffer.alloc(4)
  length.writeUInt32BE(index.length)
  const sealed = Buffer.concat([...edges.slice(1).map((end, frame) => seal(object, frame, payload.subarray(edges[frame], end))), index, length])
  await request('PUT', object, { body: sealed })
  const back = await request('GET', object)
  if (!sealed.equals(back) || !payload.equals(openObject(object, dir, back))) {
    throw new DestinationUnreachable(`The destination returned other bytes than were written for ${object}`)
  }
  return object
}

/** A block's whole payload. */
export async function readObject(object: string, dir: Directory): Promise<Buffer> {
  return openObject(object, dir, await request('GET', object))
}

export const readRange = (object: string, from: number, to: number) => request('GET', object, { from, to })

/** Bytes of a row id's hash kept per arctic row, in this process and in the block's `prints`. */
export const PRINT = 6

const GROUP_BLOCKS = 32
const GROUP_WORDS = 98_304
const HASHES = 12

/**
 * Which arctic blocks may hold a row id: a Bloom filter per block, 32 of them sliced into the bits of
 * one array, so one lookup tests 32 blocks. 393 KB per 32 blocks, 3 bytes a row.
 */
export class BlockFilter {
  private groups: Uint32Array[] = []
  private blocks: string[] = []
  private slots = new Map<string, number>()

  get bytes() {
    return this.groups.length * GROUP_WORDS * 4
  }

  /** Adding a block again after its rows changed only ever adds bits, which is safe. */
  add(block: string, prints: Uint8Array) {
    let slot = this.slots.get(block)
    if (slot === undefined) {
      slot = this.blocks.push(block) - 1
      this.slots.set(block, slot)
      if (slot % GROUP_BLOCKS === 0) this.groups.push(new Uint32Array(GROUP_WORDS))
    }
    const group = this.groups[Math.floor(slot / GROUP_BLOCKS)]
    const bit = 1 << slot % GROUP_BLOCKS
    const view = new DataView(prints.buffer, prints.byteOffset, prints.byteLength)
    for (let at = 0; at < prints.length; at += PRINT) {
      let word = view.getUint32(at)
      const step = stepOf(word, view.getUint16(at + 4))
      for (let i = 0; i < HASHES; i++) {
        group[word % GROUP_WORDS] |= bit
        word = (word + step) >>> 0
      }
    }
  }

  candidates(print: Uint8Array): string[] {
    const view = new DataView(print.buffer, print.byteOffset, print.byteLength)
    const first = view.getUint32(0)
    const step = stepOf(first, view.getUint16(4))
    const found: string[] = []
    this.groups.forEach((group, g) => {
      let bits = -1
      let word = first
      for (let i = 0; i < HASHES && bits !== 0; i++) {
        bits &= group[word % GROUP_WORDS]
        word = (word + step) >>> 0
      }
      for (let b = 0; bits !== 0 && b < GROUP_BLOCKS; b++) {
        if (bits & (1 << b)) found.push(this.blocks[g * GROUP_BLOCKS + b])
      }
    })
    return found
  }
}

function stepOf(first: number, rest: number): number {
  return (Math.imul(first ^ (rest * 65_537), 0x9e3779b1) >>> 0) | 1
}
