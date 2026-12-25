import { Hono } from 'hono'
import type { Context, Next } from 'hono'
import { cors } from 'hono/cors'
import { loadIndexes, watchIndexes } from './indexes.js'
import { logger } from 'hono/logger'
import { databaseExists, init, migrateToSchemas, validateDatabaseName } from './db.js'
import { initPubSub } from './pubsub.js'
import { initConfig, getPublicUrl } from './config.js'
import { extractAuth } from './middleware.js'
import { legacyRoutes, dbRoutes, adminRoutes } from './routes.js'
import { auth, initAuth, rebuildAuth } from './auth.js'
import { loadRules, watchRules, rulesRoutes, legacyPermissionRoutes, dbLegacyPermissionRoutes } from './rules.js'
import { watchAuthSettings } from './auth-settings.js'
import { storageRoutes } from './storage.js'
import { backupRoutes } from './backups.js'
import { analyticsMiddleware, analyticsRoutes, initAnalytics } from './analytics.js'
import { DestinationUnreachable } from './arctic.js'
import { ColdReadTooLarge, initCold, watchCold } from './cold.js'

const { basePath } = getPublicUrl()
const app = basePath ? new Hono().basePath(basePath) : new Hono()

app.use('*', logger())
app.use('*', cors({ origin: '*', exposeHeaders: ['X-Ezbase-Index', 'X-Ezbase-Plan', 'Server-Timing', 'ETag'] }))
app.use('*', extractAuth)
app.use('*', analyticsMiddleware())

// Auth routes
app.route('/api/auth', auth)

// Named databases are created by an admin's first write. Other callers may use
// an existing database, but cannot manufacture schemas by guessing names.
async function guardNamedDatabase(c: Context, next: Next) {
  const database = c.req.param('database')!
  const err = validateDatabaseName(database)
  if (err) return c.json({ error: err }, 400)
  const role = c.get('role') || 'anonymous'
  if (role !== 'admin' && !(await databaseExists(database))) {
    return c.json({ error: 'Database not found' }, 404)
  }
  return next()
}

app.use('/api/db/:database/*', guardNamedDatabase)
app.use('/api/db/:database', guardNamedDatabase)

// Storage routes (file uploads/downloads)
app.route('/api', storageRoutes)

// Backup/restore routes (admin-only)
app.route('/api', backupRoutes)

// Analytics routes (admin-only)
app.route('/api', analyticsRoutes)

// Rules API routes (admin-only)
app.route('/api', rulesRoutes)

// Legacy permission routes (SDK compat)
app.route('/api', legacyPermissionRoutes)
app.route('/api/db/:database', dbLegacyPermissionRoutes)

// Collection routes (legacy default db + database-aware)
app.route('/api', legacyRoutes)
app.route('/api/db/:database', dbRoutes)

// Admin routes (health, databases list, database delete)
app.route('/api', adminRoutes)

app.onError((err, c) => {
  if (err instanceof ColdReadTooLarge) return c.json({ error: err.message }, 400)
  if (err instanceof DestinationUnreachable) return c.json({ error: err.message }, 503)
  console.error(err)
  return c.json({ error: 'Internal server error' }, 500)
})

const port = parseInt(process.env.PORT || '8080')

initConfig()

// Migration must run before init (which creates db_default)
await migrateToSchemas()
await loadRules()
watchRules()
await loadIndexes()
watchIndexes()
watchAuthSettings(() => rebuildAuth())
await Promise.all([init(), initPubSub(), initAuth(), initAnalytics()])
await initCold()
watchCold()

console.log(`ezbase running on :${port}`)

export default {
  port,
  fetch: app.fetch,
  // Bun defaults to ~128MB request bodies — backup restores stream far larger
  // archives. App-level limits still apply (e.g. EZBASE_MAX_FILE_SIZE on storage).
  maxRequestBodySize: 1024 * 1024 * 1024 * 1024,
  // Bun's default 10s idle kill severs SSE streams between events. Streams
  // write a keep-alive comment every 15s; 60s reaps genuinely dead sockets.
  idleTimeout: 60,
}
