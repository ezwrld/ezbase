import type { Context } from 'hono'
import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { keepAlive } from './sse.js'
import { sql, collectionExists, ensureCollection, qualifiedTable, clearDatabaseCaches } from './db.js'
import { generateId } from './id.js'
import {
  summarizePlan,
  formatAggregateRow,
  parseAggregate,
  parseFields,
  parseWhere,
  prepareAggregate,
  prepareDelete,
  prepareQuery,
  truncationError,
  subqueryCollections,
  type SubqueryAccess,
  type WhereClause,
} from './query.js'
import { publishChange, subscribe } from './pubsub.js'
import { canReadCollection, checkCollectionAccess, requirePermission } from './middleware.js'
import { collectionIndexes, declaredIndexStatus, recordUnserved, suggestedIndexes, writeCollectionIndexes, type DeclaredIndex } from './indexes.js'
import { analyzeShapes } from './shapes.js'
import { hasExplicitCollectionRule } from './rules.js'
import type { AppliedFilter } from './rules.js'

// ── Helpers ───────────────────────────────────────────────────
type JsonValue = Parameters<typeof sql.json>[0]

function formatDoc(row: Record<string, unknown>) {
  return {
    id: row.id as string,
    data: row.data as Record<string, unknown>,
    created: Number(row.created_at),
    updated: Number(row.updated_at),
  }
}

export function documentEtag(updated: number): string {
  return `"${updated}"`
}

export function parseDocumentEtag(value?: string): number | null {
  if (value === undefined) return null
  const match = value.match(/^"([1-9][0-9]*)"$/)
  const updated = match ? Number(match[1]) : NaN
  if (!Number.isSafeInteger(updated)) {
    throw new Error('If-Match must contain one document ETag')
  }
  return updated
}

/**
 * Enforce rule filters on incoming document data (create/replace).
 * Single-value filter fields (e.g. owner's userId = auth.id) are auto-stamped
 * when absent — `add({ text })` just works — and rejected on mismatch, so users
 * can't create docs outside their own scope. Array-valued filters (array claims)
 * can't be auto-picked: the field is required and must be one of the allowed values.
 * Returns an error message, or null if `data` is valid (possibly mutated by stamping).
 */
function enforceFiltersOnWrite(data: Record<string, unknown>, filters: AppliedFilter[]): string | null {
  for (const f of filters) {
    if (f.values) {
      if (data[f.field] === undefined) {
        return `Field "${f.field}" is required (must be one of your permitted values)`
      }
      if (!f.values.includes(String(data[f.field]))) {
        return `Field "${f.field}" must be one of your permitted values`
      }
    } else if (f.value !== null) {
      if (data[f.field] === undefined) {
        data[f.field] = f.value
      } else if (String(data[f.field]) !== f.value) {
        return `Field "${f.field}" must be "${f.value}"`
      }
    }
  }
  return null
}

/** PATCH may not move a doc out of the caller's filter scope */
function patchViolatesFilters(patch: Record<string, unknown>, filters: AppliedFilter[]): string | null {
  for (const f of filters) {
    if (patch[f.field] === undefined) continue
    if (f.values) {
      if (!f.values.includes(String(patch[f.field]))) {
        return `Field "${f.field}" must be one of your permitted values`
      }
    } else if (f.value !== null && String(patch[f.field]) !== f.value) {
      return `Field "${f.field}" must be "${f.value}"`
    }
  }
  return null
}

function docMatchesFilters(data: Record<string, unknown>, filters: AppliedFilter[]): boolean {
  for (const f of filters) {
    const docValue = String(data[f.field] ?? '')
    if (f.values) {
      if (!f.values.includes(docValue)) return false
    } else if (f.value !== null) {
      if (docValue !== f.value) return false
    }
  }
  return true
}

type QueryTarget = { database: string; collection: string; index: string; unserved: DeclaredIndex | null }

/**
 * Runs a query, setting X-Ezbase-Index and Server-Timing, and records its time when no
 * declared index served it; an admin's X-Ezbase-Explain adds the real plan.
 */
async function runReported(c: Context, target: QueryTarget, query: string, params: unknown[], run: () => Promise<any[]>) {
  c.header('X-Ezbase-Index', target.index)
  if ((c.get('role') || 'anonymous') === 'admin' && c.req.header('x-ezbase-explain')) {
    const [{ 'QUERY PLAN': plan }] = await sql.unsafe(`EXPLAIN (ANALYZE, FORMAT JSON) ${query}`, params as any[])
    c.header('X-Ezbase-Plan', summarizePlan(plan[0]))
  }
  const t0 = performance.now()
  const rows = await run()
  const ms = performance.now() - t0
  c.header('Server-Timing', `db;dur=${ms.toFixed(1)}`)
  recordUnserved(target.database, target.collection, target.unserved, ms)
  return rows
}

// An open cursor holds its transaction, which blocks vacuum and every concurrent index build,
// so a reader that stops pulling this long loses the stream instead of holding the database.
const STREAM_IDLE_MS = 60_000

/**
 * An uncapped admin read as a JSON array, pulled from a Postgres cursor 1000 rows at a
 * time, so the server holds one batch however many documents match.
 */
function streamJsonArray(query: string, params: unknown[], onDone: (ms: number) => void): ReadableStream<Uint8Array> {
  const t0 = performance.now()
  const encoder = new TextEncoder()
  const batches = (sql.unsafe(query, params as any[]) as any).cursor(1000)[Symbol.asyncIterator]() as AsyncIterator<Record<string, unknown>[]>
  let started = false
  let first = true
  let closed = false
  let idle: ReturnType<typeof setTimeout> | undefined
  let stream: ReadableStreamDefaultController<Uint8Array>
  // postgres.js closes a cursor only between batches, so a close during an in-flight
  // batch is repeated by pull once that batch lands.
  const close = () => {
    closed = true
    clearTimeout(idle)
    void batches.return?.()
  }
  const wait = () => {
    clearTimeout(idle)
    idle = setTimeout(() => {
      close()
      stream.error(new Error('stream reader stopped pulling'))
    }, STREAM_IDLE_MS)
  }
  return new ReadableStream({
    start(controller) {
      stream = controller
      wait()
    },
    async pull(controller) {
      clearTimeout(idle)
      if (!started) {
        started = true
        controller.enqueue(encoder.encode('['))
        wait()
        return
      }
      const { value, done } = await batches.next()
      if (closed) {
        close()
        return
      }
      if (done) {
        controller.enqueue(encoder.encode(']'))
        controller.close()
        onDone(performance.now() - t0)
        return
      }
      let chunk = ''
      for (const row of value) {
        chunk += (first ? '' : ',') + JSON.stringify(formatDoc(row))
        first = false
      }
      controller.enqueue(encoder.encode(chunk))
      wait()
    },
    cancel() {
      close()
    },
  })
}

// Aggregates scan every matching row; cap them so one cannot monopolize the database.
const AGGREGATE_TIMEOUT_MS = 15000

/** Read access for each collection an `in` subquery reads, checked like a direct read. */
async function resolveSubqueries(
  c: Context,
  database: string,
  wheres: WhereClause[]
): Promise<{ ok: true; subqueries: SubqueryAccess } | { ok: false; response: Response }> {
  const subqueries: SubqueryAccess = new Map()
  for (const collection of subqueryCollections(wheres)) {
    const access = checkCollectionAccess(c, collection, 'read')
    if (!access.ok) return { ok: false, response: c.json({ error: access.error }, access.status) }
    subqueries.set(collection, { exists: await collectionExists(database, collection), filters: access.filters })
  }
  return { ok: true, subqueries }
}

// Matches the 16 MB request body limit in the image's nginx.
const MAX_JSON_BYTES = parseInt(process.env.EZBASE_MAX_JSON_BYTES || String(16 * 1024 * 1024), 10)

async function readJsonBody(c: Context): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; response: Response }> {
  const declared = parseInt(c.req.header('content-length') || '0', 10)
  if (declared > MAX_JSON_BYTES) {
    return { ok: false, response: c.json({ error: 'Payload too large' }, 413) }
  }
  const body = await c.req.json() as Record<string, unknown>
  if (Buffer.byteLength(JSON.stringify(body), 'utf8') > MAX_JSON_BYTES) {
    return { ok: false, response: c.json({ error: 'Payload too large' }, 413) }
  }
  return { ok: true, body }
}

// ── Collection routes factory ────────────────────────────────
function collectionRoutes(getDatabase: (c: Context) => string) {
  const app = new Hono()

  const perm = requirePermission(getDatabase)

  async function mayCreateCollection(c: Context, database: string, collection: string) {
    if ((c.get('role') || 'anonymous') === 'admin') return true
    if (await collectionExists(database, collection)) return true
    return hasExplicitCollectionRule(collection)
  }

  // Permission middleware — GET and aggregate = read, everything else = write
  app.use('/collections/:collection', async (c, next) => {
    const action = c.req.method === 'GET' ? 'read' : 'write'
    return perm(action)(c, next)
  })
  app.use('/collections/:collection/*', async (c, next) => {
    const aggregate = c.req.method === 'POST' && c.req.path.endsWith('/aggregate')
    const action = c.req.method === 'GET' || aggregate ? 'read' : 'write'
    return perm(action)(c, next)
  })

  // ── SSE: document-level subscription ──────────────────────────
  app.get('/collections/:collection/:id/sse', async (c) => {
    const collection = c.req.param('collection')
    const id = c.req.param('id')
    const database = getDatabase(c)
    const docFilters = c.get('docFilters') as AppliedFilter[] | undefined
    const table = qualifiedTable(database, collection)

    return streamSSE(c, async (stream) => {
      const sendSnapshot = async () => {
        if (!(await collectionExists(database, collection))) {
          await stream.writeSSE({ event: 'snapshot', data: 'null' })
          return
        }
        const rows = await sql`
          SELECT * FROM ${table} WHERE id = ${id}
        `
        let doc = rows.length > 0 ? formatDoc(rows[0]) : null
        if (doc && docFilters && !docMatchesFilters(doc.data as Record<string, unknown>, docFilters)) {
          doc = null
        }
        await stream.writeSSE({ event: 'snapshot', data: JSON.stringify(doc) })
      }

      await sendSnapshot()

      const unsub = await subscribe(database, collection, async (event) => {
        if (event.id !== id && event.id !== '*') return
        try {
          await sendSnapshot()
        } catch {}
      })

      try {
        await keepAlive(stream)
      } finally {
        unsub()
      }
    })
  })

  // ── SSE: collection / query subscription ──────────────────────
  app.get('/collections/:collection/sse', async (c) => {
    const collection = c.req.param('collection')
    const database = getDatabase(c)
    const whereParam = c.req.query('where')
    const orderBy = c.req.query('orderBy')
    const order = c.req.query('order')
    const limitParam = c.req.query('limit')
    const offsetParam = c.req.query('offset')
    let fields: string[] | undefined
    try {
      fields = parseFields(c.req.query('fields'))
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'Invalid fields' }, 400)
    }
    const docFilters = c.get('docFilters') as AppliedFilter[] | undefined
    let subqueries: SubqueryAccess
    try {
      const resolved = await resolveSubqueries(c, database, parseWhere(whereParam))
      if (!resolved.ok) return resolved.response
      subqueries = resolved.subqueries
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'Invalid query' }, 400)
    }

    const snapshot = async (): Promise<{ docs: ReturnType<typeof formatDoc>[] } | { error: string }> => {
      if (!(await collectionExists(database, collection))) return { docs: [] }
      const { query, params, cap, unserved } = prepareQuery(
        database,
        collection,
        whereParam,
        orderBy,
        order,
        limitParam,
        docFilters,
        offsetParam,
        fields,
        subqueries
      )
      const t0 = performance.now()
      const rows = await sql.unsafe(query, params as any[])
      recordUnserved(database, collection, unserved, performance.now() - t0)
      const truncated = truncationError(rows.length, cap)
      return truncated ? { error: truncated } : { docs: rows.map(formatDoc) }
    }

    const first = await snapshot()
    if ('error' in first) return c.json({ error: first.error }, 400)

    return streamSSE(c, async (stream) => {
      let closed = false
      const send = async (result: Awaited<ReturnType<typeof snapshot>>) => {
        if ('error' in result) {
          closed = true
          await stream.writeSSE({ event: 'error', data: JSON.stringify({ error: result.error }) })
          await stream.close()
          return
        }
        await stream.writeSSE({ event: 'snapshot', data: JSON.stringify(result.docs) })
      }

      await send(first)

      const unsub = await subscribe(database, collection, async () => {
        if (closed) return
        try {
          await send(await snapshot())
        } catch {}
      })

      try {
        await keepAlive(stream)
      } finally {
        unsub()
      }
    })
  })

  // ── Stats (admin-only, used by console dashboard) ─────────
  // ── Indexes on one collection (admin) ──
  app.get('/collections/:collection/indexes', async (c) => {
    if ((c.get('role') || 'anonymous') !== 'admin') return c.json({ error: 'Forbidden' }, c.get('role') ? 403 : 401)
    const collection = c.req.param('collection')
    const database = getDatabase(c)
    if (!(await collectionExists(database, collection))) return c.json({ error: 'Collection not found' }, 404)
    return c.json(await collectionIndexes(database, collection))
  })

  // ── Shapes (admin): fields, types, values, issues, derived TypeScript ──
  app.get('/collections/:collection/shapes', async (c) => {
    if ((c.get('role') || 'anonymous') !== 'admin') {
      return c.json({ error: 'Forbidden' }, c.get('role') ? 403 : 401)
    }
    const collection = c.req.param('collection')
    const database = getDatabase(c)
    if (!(await collectionExists(database, collection))) return c.json({ error: 'Collection not found' }, 404)
    try {
      return c.json(await analyzeShapes(database, collection, c.req.query('by') || undefined))
    } catch (error) {
      if ((error as { code?: string }).code === '57014') return c.json({ error: 'Shape analysis exceeded 20s' }, 400)
      if (error instanceof Error && /field/i.test(error.message)) return c.json({ error: error.message }, 400)
      throw error
    }
  })

  app.get('/collections/:collection/stats', async (c) => {
    const role = c.get('role') || 'anonymous'
    if (role !== 'admin') {
      return c.json({ error: role === 'anonymous' ? 'Unauthorized' : 'Forbidden' }, role === 'anonymous' ? 401 : 403)
    }

    const collection = c.req.param('collection')
    const database = getDatabase(c)
    if (!(await collectionExists(database, collection))) {
      return c.json({ error: 'Collection not found' }, 404)
    }
    const table = qualifiedTable(database, collection)

    const rows = await sql`
      SELECT COUNT(*)::int AS count,
             COALESCE(SUM(pg_column_size(data)), 0)::bigint AS size
      FROM ${table}
    `
    return c.json({ count: rows[0].count, size: Number(rows[0].size) })
  })

  // ── List collections ─────────────────────────────────────────
  app.get('/collections', async (c) => {
    const database = getDatabase(c)
    const schema = `db_${database}`
    const role = c.get('role') || 'anonymous'
    const rows = await sql`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = ${schema} AND table_name LIKE 'col_%'
      ORDER BY table_name
    `
    const names = rows.map((r) => (r.table_name as string).slice(4))
    return c.json(names.filter((name) => canReadCollection(role, name)))
  })

  // ── CRUD ──────────────────────────────────────────────────────
  app.post('/collections/:collection', async (c) => {
    const collection = c.req.param('collection')
    const database = getDatabase(c)
    if (!(await mayCreateCollection(c, database, collection))) {
      return c.json({ error: 'Collection must have an explicit rule before a client can create it' }, 403)
    }
    await ensureCollection(database, collection)
    const table = qualifiedTable(database, collection)

    const parsed = await readJsonBody(c)
    if (!parsed.ok) return parsed.response
    const body = parsed.body

    const createFilters = c.get('docFilters') as AppliedFilter[] | undefined
    if (createFilters) {
      const err = enforceFiltersOnWrite(body, createFilters)
      if (err) return c.json({ error: err }, 403)
    }

    const id = generateId()
    const now = Date.now()

    const rows = await sql`
      INSERT INTO ${table} (id, data, created_at, updated_at)
      VALUES (${id}, ${sql.json(body as JsonValue)}, ${now}, ${now})
      RETURNING *
    `

    const doc = formatDoc(rows[0])
    await publishChange({ type: 'added', id: doc.id, collection, database })
    return c.json(doc, 201)
  })

  app.get('/collections/:collection', async (c) => {
    const collection = c.req.param('collection')
    const database = getDatabase(c)
    if (!(await collectionExists(database, collection))) return c.json([])

    const docFilters = c.get('docFilters') as AppliedFilter[] | undefined
    const isAdmin = (c.get('role') || 'anonymous') === 'admin'
    let query: string
    let params: unknown[]
    let index: string
    let unserved: DeclaredIndex | null
    let cap: number | null
    let stream: boolean
    try {
      const resolved = await resolveSubqueries(c, database, parseWhere(c.req.query('where')))
      if (!resolved.ok) return resolved.response
      ;({ query, params, index, unserved, cap, stream } = prepareQuery(
        database,
        collection,
        c.req.query('where'),
        c.req.query('orderBy'),
        c.req.query('order'),
        c.req.query('limit'),
        docFilters,
        c.req.query('offset'),
        parseFields(c.req.query('fields')),
        resolved.subqueries,
        isAdmin
      ))
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'Invalid query' }, 400)
    }
    if (stream) {
      c.header('X-Ezbase-Index', index)
      c.header('Content-Type', 'application/json; charset=utf-8')
      return c.body(streamJsonArray(query, params, (ms) => recordUnserved(database, collection, unserved, ms)))
    }
    const rows = await runReported(c, { database, collection, index, unserved }, query, params, () => sql.unsafe(query, params as any[]))
    const truncated = truncationError(rows.length, cap)
    if (truncated) return c.json({ error: truncated }, 400)
    return c.json(rows.map(formatDoc))
  })

  app.post('/collections/:collection/aggregate', async (c) => {
    const collection = c.req.param('collection')
    const database = getDatabase(c)
    const parsed = await readJsonBody(c)
    if (!parsed.ok) return parsed.response
    if (!(await collectionExists(database, collection))) return c.json([])

    const docFilters = c.get('docFilters') as AppliedFilter[] | undefined
    let query: string
    let params: unknown[]
    let groupBy: string[]
    let index: string
    let unserved: DeclaredIndex | null
    let cap: number | null
    try {
      const req = parseAggregate(parsed.body)
      groupBy = req.groupBy ?? []
      const resolved = await resolveSubqueries(c, database, req.where ?? [])
      if (!resolved.ok) return resolved.response
      ;({ query, params, index, unserved, cap } = prepareAggregate(
        database,
        collection,
        req,
        docFilters,
        (c.get('role') || 'anonymous') === 'admin',
        resolved.subqueries
      ))
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'Invalid aggregate' }, 400)
    }
    try {
      const rows = await runReported(c, { database, collection, index, unserved }, query, params, () => sql.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL statement_timeout = ${AGGREGATE_TIMEOUT_MS}`)
        return tx.unsafe(query, params as any[])
      }))
      const truncated = truncationError(rows.length, cap)
      if (truncated) return c.json({ error: truncated.replace('documents match', 'groups match') }, 400)
      return c.json(rows.map((row) => formatAggregateRow(row, groupBy)))
    } catch (error) {
      if ((error as { code?: string }).code === '57014') {
        return c.json({ error: `Aggregate exceeded ${AGGREGATE_TIMEOUT_MS / 1000}s; narrow the where clause` }, 400)
      }
      throw error
    }
  })

  app.get('/collections/:collection/:id', async (c) => {
    const collection = c.req.param('collection')
    const id = c.req.param('id')
    const database = getDatabase(c)
    if (!(await collectionExists(database, collection))) {
      return c.json({ error: 'Document not found' }, 404)
    }
    const table = qualifiedTable(database, collection)

    const rows = await sql`
      SELECT * FROM ${table} WHERE id = ${id}
    `
    if (rows.length === 0) {
      return c.json({ error: 'Document not found' }, 404)
    }
    // Filter check — return 404 (not 403) to avoid leaking existence
    const singleFilters = c.get('docFilters') as AppliedFilter[] | undefined
    if (singleFilters) {
      const data = rows[0].data as Record<string, unknown>
      if (!docMatchesFilters(data, singleFilters)) {
        return c.json({ error: 'Document not found' }, 404)
      }
    }
    const doc = formatDoc(rows[0])
    c.header('ETag', documentEtag(doc.updated))
    return c.json(doc)
  })

  app.put('/collections/:collection/:id', async (c) => {
    const collection = c.req.param('collection')
    const id = c.req.param('id')
    const database = getDatabase(c)
    if (!(await mayCreateCollection(c, database, collection))) {
      return c.json({ error: 'Collection must have an explicit rule before a client can create it' }, 403)
    }
    await ensureCollection(database, collection)
    const table = qualifiedTable(database, collection)

    // Filter check on existing doc before overwrite
    const putFilters = c.get('docFilters') as AppliedFilter[] | undefined
    if (putFilters) {
      const existing = await sql`SELECT data FROM ${table} WHERE id = ${id}`
      if (existing.length > 0) {
        const data = existing[0].data as Record<string, unknown>
        if (!docMatchesFilters(data, putFilters)) {
          return c.json({ error: 'Document not found' }, 404)
        }
      }
    }

    const parsed = await readJsonBody(c)
    if (!parsed.ok) return parsed.response
    const body = parsed.body

    // Replacement data must also stay inside the caller's filter scope
    if (putFilters) {
      const err = enforceFiltersOnWrite(body, putFilters)
      if (err) return c.json({ error: err }, 403)
    }

    const now = Date.now()

    const rows = await sql`
      INSERT INTO ${table} (id, data, created_at, updated_at)
      VALUES (${id}, ${sql.json(body as JsonValue)}, ${now}, ${now})
      ON CONFLICT (id)
      DO UPDATE SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at
      RETURNING *, (xmax = 0) AS is_new
    `

    const doc = formatDoc(rows[0])
    const type = rows[0].is_new ? 'added' : 'modified'
    await publishChange({ type, id: doc.id, collection, database })
    return c.json(doc)
  })

  app.patch('/collections/:collection/:id', async (c) => {
    const collection = c.req.param('collection')
    const id = c.req.param('id')
    const database = getDatabase(c)
    if (!(await collectionExists(database, collection))) {
      return c.json({ error: 'Document not found' }, 404)
    }
    const table = qualifiedTable(database, collection)

    // Filter check before update
    const patchFilters = c.get('docFilters') as AppliedFilter[] | undefined
    if (patchFilters) {
      const existing = await sql`SELECT data FROM ${table} WHERE id = ${id}`
      if (existing.length === 0) return c.json({ error: 'Document not found' }, 404)
      const data = existing[0].data as Record<string, unknown>
      if (!docMatchesFilters(data, patchFilters)) {
        return c.json({ error: 'Document not found' }, 404)
      }
    }

    const parsed = await readJsonBody(c)
    if (!parsed.ok) return parsed.response
    const body = parsed.body

    // A patch may not move the doc out of the caller's filter scope
    if (patchFilters) {
      const err = patchViolatesFilters(body, patchFilters)
      if (err) return c.json({ error: err }, 403)
    }

    let expectedUpdated: number | null
    try {
      expectedUpdated = parseDocumentEtag(c.req.header('If-Match'))
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'Invalid If-Match' }, 400)
    }

    const now = Date.now()
    const rows = expectedUpdated === null
      ? await sql`
          UPDATE ${table}
          SET data = data || ${sql.json(body as JsonValue)}, updated_at = GREATEST(${now}, updated_at + 1)
          WHERE id = ${id}
          RETURNING *
        `
      : await sql`
          UPDATE ${table}
          SET data = data || ${sql.json(body as JsonValue)}, updated_at = GREATEST(${now}, updated_at + 1)
          WHERE id = ${id} AND updated_at = ${expectedUpdated}
          RETURNING *
        `

    if (rows.length === 0) {
      if (expectedUpdated !== null) {
        const existing = await sql`SELECT 1 FROM ${table} WHERE id = ${id}`
        if (existing.length > 0) {
          return c.json({ error: 'Document changed; fetch it and retry' }, 412)
        }
      }
      return c.json({ error: 'Document not found' }, 404)
    }

    const doc = formatDoc(rows[0])
    await publishChange({ type: 'modified', id: doc.id, collection, database })
    c.header('ETag', documentEtag(doc.updated))
    return c.json(doc)
  })

  // ── Delete by query (admin): one DELETE with the read query's WHERE ──
  app.delete('/collections/:collection', async (c) => {
    const role = c.get('role') || 'anonymous'
    if (role !== 'admin') {
      return c.json({ error: role === 'anonymous' ? 'Unauthorized' : 'Forbidden' }, role === 'anonymous' ? 401 : 403)
    }
    const collection = c.req.param('collection')
    const database = getDatabase(c)
    let prepared: ReturnType<typeof prepareDelete>
    try {
      const wheres = parseWhere(c.req.query('where'))
      if (wheres.length === 0) {
        return c.json({ error: 'where is required to delete by query' }, 400)
      }
      const resolved = await resolveSubqueries(c, database, wheres)
      if (!resolved.ok) return resolved.response
      if (!(await collectionExists(database, collection))) return c.json({ deleted: 0 })
      prepared = prepareDelete(database, collection, wheres, resolved.subqueries)
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'Invalid query' }, 400)
    }

    // A large delete can run past Bun's idle timeout before the response starts.
    ;(c.env as { timeout?: (req: Request, seconds: number) => void } | undefined)?.timeout?.(c.req.raw, 0)
    c.header('X-Ezbase-Index', prepared.index)
    const t0 = performance.now()
    const result = await sql.unsafe(prepared.query, prepared.params as any[])
    const ms = performance.now() - t0
    c.header('Server-Timing', `db;dur=${ms.toFixed(1)}`)
    recordUnserved(database, collection, prepared.unserved, ms)

    if (result.count > 0) await publishChange({ type: 'removed', id: '*', collection, database })
    return c.json({ deleted: result.count })
  })

  app.delete('/collections/:collection/:id', async (c) => {
    const collection = c.req.param('collection')
    const id = c.req.param('id')
    const database = getDatabase(c)
    if (!(await collectionExists(database, collection))) {
      return c.json({ error: 'Document not found' }, 404)
    }
    const table = qualifiedTable(database, collection)

    // Filter check before delete
    const deleteFilters = c.get('docFilters') as AppliedFilter[] | undefined
    if (deleteFilters) {
      const existing = await sql`SELECT data FROM ${table} WHERE id = ${id}`
      if (existing.length === 0) return c.json({ error: 'Document not found' }, 404)
      const data = existing[0].data as Record<string, unknown>
      if (!docMatchesFilters(data, deleteFilters)) {
        return c.json({ error: 'Document not found' }, 404)
      }
    }

    const rows = await sql`
      DELETE FROM ${table} WHERE id = ${id}
      RETURNING *
    `

    if (rows.length === 0) {
      return c.json({ error: 'Document not found' }, 404)
    }

    await publishChange({ type: 'removed', id: rows[0].id as string, collection, database })
    return c.json({ success: true })
  })

  return app
}

// ── Admin routes (database management) ──────────────────────
const adminRoutes = new Hono()

adminRoutes.get('/health', (c) => c.json({ status: 'ok', version: process.env.EZBASE_VERSION || 'dev' }))

// Declared indexes (indexes.json) and their build state
adminRoutes.get('/indexes', async (c) => {
  const role = c.get('role') || 'anonymous'
  if (role !== 'admin') {
    return c.json({ error: role === 'anonymous' ? 'Unauthorized' : 'Forbidden' }, role === 'anonymous' ? 401 : 403)
  }
  return c.json(await declaredIndexStatus())
})

// A complete indexes.json to start from: declared entries, existing indexes queries read, unserved shapes
adminRoutes.get('/indexes/suggested', async (c) => {
  const role = c.get('role') || 'anonymous'
  if (role !== 'admin') return c.json({ error: role === 'anonymous' ? 'Unauthorized' : 'Forbidden' }, role === 'anonymous' ? 401 : 403)
  return c.json(await suggestedIndexes())
})

// Replace one collection's declared indexes in indexes.json (409 when the file is mounted read-only)
adminRoutes.put('/indexes/collections/:collection', async (c) => {
  const role = c.get('role') || 'anonymous'
  if (role !== 'admin') return c.json({ error: role === 'anonymous' ? 'Unauthorized' : 'Forbidden' }, role === 'anonymous' ? 401 : 403)
  const body = await c.req.json().catch(() => null) as { indexes?: unknown } | null
  if (!body || !Array.isArray(body.indexes)) return c.json({ error: 'Body must be { "indexes": [...] }' }, 400)
  try {
    return c.json(await writeCollectionIndexes(c.req.param('collection'), body.indexes as any))
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Write failed'
    return c.json({ error: message }, /read-only/.test(message) ? 409 : 400)
  }
})

adminRoutes.get('/databases', async (c) => {
  const role = c.get('role') || 'anonymous'
  if (role !== 'admin') {
    return c.json({ error: role === 'anonymous' ? 'Unauthorized' : 'Forbidden' }, role === 'anonymous' ? 401 : 403)
  }

  const rows = await sql`
    SELECT schema_name FROM information_schema.schemata
    WHERE schema_name LIKE 'db_%'
    ORDER BY schema_name
  `
  return c.json(rows.map((r) => (r.schema_name as string).slice(3)))
})

// Delete database — admin only
adminRoutes.delete('/db/:database', async (c) => {
  const role = c.get('role') || 'anonymous'
  if (role !== 'admin') {
    return c.json({ error: role === 'anonymous' ? 'Unauthorized' : 'Forbidden' }, role === 'anonymous' ? 401 : 403)
  }

  const database = c.req.param('database')

  if (database === 'default') {
    return c.json({ error: 'Cannot delete the default database' }, 400)
  }

  const schema = sql(`db_${database}`)
  await sql`DROP SCHEMA IF EXISTS ${schema} CASCADE`
  clearDatabaseCaches(database)

  return c.json({ success: true })
})

// Legacy routes (default database)
const legacyRoutes = collectionRoutes(() => 'default')

// Database-aware routes
const dbRoutes = collectionRoutes((c) => c.req.param('database')!)

export { legacyRoutes, dbRoutes, adminRoutes }
