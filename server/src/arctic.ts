import { S3Client } from 'bun'
import { sql } from './db.js'

/**
 * Where arctic blocks live: one bucket on any server that speaks S3, set by an admin and kept in this
 * instance's own database. Keys go in through PUT /api/cold/destination and never come out again:
 * errors here are written by hand, because a signed URL carries the access key.
 */
export type Destination = {
  endpoint: string
  bucket: string
  region: string
  accessKeyId: string
  secretAccessKey: string
}

/** A read or a move needed the destination and could not get what it asked for. */
export class DestinationUnreachable extends Error {
  constructor(message: string, readonly down = true) {
    super(message)
  }
}

const TIMEOUT = 10_000
/** After a failure every request fails at once for this long, so a dead server costs one wait and not one per read. */
const REST_AFTER_FAILURE = 5_000

let destination: Destination | null = null
let client: S3Client | null = null
let failure: { until: number; message: string } | null = null

function use(next: Destination | null) {
  destination = next
  client = next && connect(next)
  failure = null
}

const connect = (to: Destination) => new S3Client({ ...to })

export function destinationSet(): boolean {
  return destination !== null
}

/** What the API may show. */
export function destinationInfo() {
  if (!destination) return null
  const { endpoint, bucket, region } = destination
  return { endpoint, bucket, region, reachable: !failure || failure.until < Date.now() }
}

export async function loadDestination() {
  const [table] = await sql`SELECT to_regclass('public._ezbase_destination') AS name`
  if (!table.name) return
  const [row] = await sql`SELECT data FROM public._ezbase_destination`
  use((row?.data as Destination) ?? null)
}

export function parseDestination(body: unknown): Destination {
  const given = (body ?? {}) as Record<string, unknown>
  const text = (name: string, fallback?: string) => {
    const value = given[name] ?? fallback
    if (typeof value !== 'string' || !value) throw new Error(`${name} is required`)
    return value
  }
  const endpoint = text('endpoint').replace(/\/+$/, '')
  if (!/^https?:\/\/[^/@\s]+$/.test(endpoint)) throw new Error('endpoint must look like https://s3.example.com')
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

/** Proves the destination writes, reads part of an object and deletes, then saves it. */
export async function saveDestination(next: Destination) {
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
  await sql`INSERT INTO public._ezbase_destination (data) VALUES (${sql.json(next)}) ON CONFLICT (one) DO UPDATE SET data = EXCLUDED.data`
  use(next)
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

async function request(method: 'GET' | 'PUT' | 'DELETE', key: string, sent?: Sent): Promise<Uint8Array> {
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

export const putObject = (key: string, body: Uint8Array<ArrayBuffer>) => request('PUT', key, { body })
export const getObject = (key: string) => request('GET', key)
export const getRange = (key: string, from: number, to: number) => request('GET', key, { from, to })
export const deleteObject = (key: string) => request('DELETE', key)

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
