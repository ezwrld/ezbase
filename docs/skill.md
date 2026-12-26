# ezbase — SDK & Integration Reference

> The canonical reference for building with ezbase. If you're a coding agent or developer integrating ezbase into a project, this is the only file you need.

## What is ezbase?

A self-hosted document database. One Docker image, one port, no schema boilerplate. Think Firebase but self-hosted.

ezbase is a **DX wrapper**, not a database engine. Under the hood:

- **Postgres** — document storage (JSONB per-collection tables with declared btree indexes), pub/sub (LISTEN/NOTIFY), auth storage
- **BetterAuth** — email/password authentication, session tokens
- **Hono** — REST API framework (runs on Bun)
- **Nginx** — reverse proxy, serves console UI, single port (7003)

No SQL, no migrations, no ORMs. You interact through the SDK or REST API.

## Setup

### 1. Add ezbase to your Docker Compose

```yaml
services:
  ezbase:
    image: ghcr.io/ezwrld/ezbase:latest
    ports:
      - "7003:7003"
    volumes:
      - ezbase-data:/data

volumes:
  ezbase-data:
```

Start it with one service, one port (7003), and one volume (`/data`). Console UI is at `http://localhost:7003/console`. Fresh instances deny client access until you explicitly configure collection and bucket rules in Console → **Rules**; the admin key still works immediately.

For a real deployment, set `ADMIN_KEY` and `EZBASE_URL` (the public URL of **this** ezbase, including `/ez` if you mount it there). OAuth providers: Console → **Auth**.

```yaml
    environment:
      ADMIN_KEY: "your-secret-admin-key"
      EZBASE_URL: "https://myapp.com/ez"
```

```bash
# Get your auto-generated admin key from the logs
docker compose logs ezbase | grep ADMIN_KEY

# Or set your own
environment:
  ADMIN_KEY: "my-secret-key"
```

### 2. Configure client access

Open `http://localhost:7003/console`, enter the admin key, and add explicit
rules for every collection and bucket your client should use. For example:

```json
{
  "default": "admin",
  "collections": {
    "todos": "authenticated",
    "feed": { "read": "public", "write": "authenticated" }
  },
  "buckets": {
    "avatars": "owner"
  }
}
```

Keep `default` set to `admin`. Server-side SDK clients using the admin key can
still create and access any collection; browser/user clients get only the
resources listed here.

These entries are an access whitelist, not schema declarations: they do not
create tables or define fields. A listed collection is still created lazily on
its first permitted frontend write. An admin SDK write can create any collection
without listing it first. Do not use `default: "authenticated"` as a shortcut;
that would let any signed-in account invent unlimited collection names.

### 3. Install the SDK

```bash
npm install @ezwrld/ezbase
```

Zero dependencies. Works in Node 18+, Bun, Deno, and browsers.

## SDK Reference

### Initialize

```typescript
import { EzBase } from '@ezwrld/ezbase'

// Client mode — respects collection permissions
const ez = new EzBase({ url: 'http://localhost:7003' })

// Admin mode — bypasses all permissions
const ez = new EzBase({
  url: 'http://localhost:7003',
  adminKey: 'your-secret-admin-key',
  name: 'production',  // optional label, shows in error messages
})
```

There is one SDK, not a separate server package. Jobs and APIs pass `adminKey` and never send it to a browser. `signUp` / `signIn` send `Origin` so they work from Node and Bun, not only from browsers.

### Documents — CRUD

Collections are created automatically on their first permitted write. Configure only the collection's access rule before accessing it from a client—there is no table definition, field schema, or migration. Reads of missing collections return empty results without creating tables.

```typescript
// Create
const doc = await ez.collection('todos').add({ title: 'Ship it', done: false })
// → { id: 'xk29f...', data: { title: 'Ship it', done: false }, created: 1709..., updated: 1709... }

// Get by ID (returns null if not found)
const doc = await ez.collection('todos').doc('xk29f...').get()

// List all
const docs = await ez.collection('todos').get()

// Update (merge — other fields preserved)
await ez.collection('todos').doc('xk29f...').update({ done: true })

// Replace (overwrite entire data, upsert — creates if missing)
await ez.collection('todos').doc('xk29f...').set({ title: 'New', status: 'replaced' })

// Delete
await ez.collection('todos').doc('xk29f...').delete()
```

### Delete by query (admin)

`.delete()` on a query deletes every matching document in one SQL `DELETE ... WHERE` and returns how many it deleted. It takes the same `where` clauses as `.get()` (operators, nested paths, `created`/`updated`, `in` subqueries), so check the match with a read first. Admin key only: a user token gets 403 whatever `rules.json` allows. At least one `where` clause is required (400 without one).

```typescript
// Trim one UTC day of usage events by their ezbase timestamp
const deleted = await admin.collection('api_usage_events')
  .where('created', '>=', Date.UTC(2026, 8, 29))
  .where('created', '<', Date.UTC(2026, 8, 30))
  .delete()
// → 226277
```

```bash
curl -X DELETE -G "$EZBASE/api/collections/api_usage_events" \
  -H "Authorization: Bearer $ADMIN_KEY" \
  --data-urlencode 'where=[["created",">=",1790640000000],["created","<",1790726400000]]'
# → {"deleted":226277}
```

`created` and `updated` are the document timestamps (the `created_at` / `updated_at` columns). `created_at` inside a `where` means a field of that name in your data. Declare an index for the range (`{ "orderedBy": "created" }`) and the response's `X-Ezbase-Index` names it. There is no statement timeout; 226,277 rows from a 2.7M-row, 5 GB collection took 0.7 s. Realtime: one change event for the whole delete, so every collection, query and document listener on that collection refetches its snapshot once.

### Document Shape

Every document returned by the SDK:

```typescript
{
  id: string       // auto-generated unique ID
  data: T          // your JSON data
  created: number  // Unix timestamp (ms)
  updated: number  // Unix timestamp (ms)
}
```

Your data goes inside `data`. When you call `.add({ title: 'foo' })`, the response is `{ id, data: { title: 'foo' }, created, updated }`.

### Queries

Chain `.where()`, `.orderBy()`, `.limit()` before `.get()`:

```typescript
// Filter
const active = await ez.collection('todos')
  .where('done', '==', false)
  .get()

// Multiple filters (AND)
const urgent = await ez.collection('todos')
  .where('done', '==', false)
  .where('priority', '>', 5)
  .get()

// Sort + limit
const recent = await ez.collection('todos')
  .orderBy('created', 'desc')
  .limit(10)
  .get()

// Full chain
const results = await ez.collection('todos')
  .where('done', '==', false)
  .orderBy('priority', 'desc')
  .limit(20)
  .get()

// Return only these top-level data fields. id, created, and updated remain.
const titles = await ez.collection<Todo>('todos')
  .where('done', '==', false)
  .select('title', 'priority')
  .get()

// One document at a time as it arrives, for results too large to hold at once
for await (const doc of ez.collection('events').where('type', '==', 'click').stream()) {
  await handle(doc)
}
```

`.stream()` takes the same chain as `.get()` and yields the same documents, but holds one network chunk instead of the whole array: 900,000 documents (1 GB) stream in 8 s at 124 MB of client memory. `.get()` reads the same result into an array, so its memory grows with the result (683,347 documents, 1.2 GB: 13 s, 1.6 GB). Use `.stream()` for exports, migrations and backfills with the admin key. `break` cancels the request and frees the server's cursor; a reader that pauses more than 60 s between chunks loses the stream.

**Operators:** `==`, `!=`, `<`, `>`, `<=`, `>=`, `in`

**Nested fields:** filter, sort, group and aggregate on dotted paths into nested
objects — `where('stats.rushingYards', '>', 100)`, `where('conference.abbreviation', '==', 'SEC')`.
`.select()` stays top-level.

**`in`** takes an array (up to 10000 values), or another query on the same
database. A query value matches its documents' ids, or its one selected field.
The subquery runs inside the same SQL statement, so related collections are
filtered without copying their fields onto every document:

```typescript
const games = ez.collection('games')
const teams = ez.collection('teams')

// Stat lines from 2026 games played by SEC teams
const lines = await ez.collection('player_game_stats')
  .where('gameId', 'in', games.where('season', '==', 2026))
  .where('teamId', 'in', teams.where('conference.abbreviation', '==', 'SEC'))
  .limit(500)
  .get()

// A specific field instead of ids
.where('venueId', 'in', games.where('season', '==', 2026).select('venueId'))
```

The caller needs read access to every collection a subquery reads, and that
collection's rule filters apply inside the subquery. Subqueries cannot nest.
Realtime subscriptions refresh on changes to the queried collection only.

### Indexes

`indexes.json` is the only source of indexes. Declare the indexes your queries
need next to `rules.json` and mount it at `/data/indexes.json`. On boot and
whenever the file changes, ezbase builds every declared index in the background
(`CREATE INDEX CONCURRENTLY`, never blocking writes) and then drops every other
index on every collection table, in every database. Primary keys and unique
indexes are never touched. Queries never create indexes.

Without the file, ezbase leaves existing indexes alone and builds none. A
collection then has only its primary key, so declare even
`{ "orderedBy": "created" }` for a large collection read newest-first.

```json
{
  "collections": {
    "player_game_stats": {
      "indexes": [
        { "equals": ["gameId"], "orderedBy": "updated" },
        { "equals": ["canonicalPlayerId"], "orderedBy": "id" }
      ]
    }
  }
}
```

Keys under `collections` are collection names. Each index lists:

| Key | Meaning |
|-----|---------|
| `equals` | Up to 3 fields the query filters with `==` or `in` (dotted paths allowed) |
| `orderedBy` | The one field the index keeps sorted: the query's `orderBy`, or the field it filters with `<` `>` `<=` `>=`. `created` and `updated` are the document timestamps; a list without `orderBy` is ordered by `created`. |

A query uses an index when every `equals` field appears in its `==`/`in`
filters and its `orderBy` (or range field) is the index's `orderedBy`. Field
order in `equals` and sort direction don't matter; extra filters still work and
are applied after the index narrows the rows.

```typescript
// served by { "equals": ["gameId"], "orderedBy": "updated" }
await ez.collection('player_game_stats')
  .where('gameId', '==', gameId)
  .orderBy('updated', 'desc')
  .limit(500)
  .get()
```

**Every query reports its index** in the `X-Ezbase-Index` response header:

```text
X-Ezbase-Index: declared {"equals":["gameId"],"orderedBy":"updated"}
X-Ezbase-Index: undeclared; add {"equals":["sport"],"orderedBy":"observedAt"}
X-Ezbase-Index: full scan
```

`undeclared; add …` is the exact entry to paste into `indexes.json`. ezbase
records every undeclared query under that entry with its count and total
database time (14 days, internal `_ezbase_unserved` table). The console's
Indexes tab lists them slowest first, each with a Declare button.
`Server-Timing: db;dur=…` carries the query time. With the admin key,
`.explain()` (or the `X-Ezbase-Explain: 1` request header) runs EXPLAIN ANALYZE
and reports what Postgres actually did:

```typescript
await ez.collection('player_game_stats')
  .where('sport', '==', 'NFL').orderBy('observedAt', 'desc').limit(25)
  .explain()
// → { index: 'declared {"equals":["sport"],"orderedBy":"observedAt"}',
//     plan: { index: 'idx_default_player_game_stats_c_sport_observedat', read: 25, returned: 25, ms: 0.07 } }
```

`read` far above `returned` means the query scans to find its rows; declare the
suggested entry. `ez.indexes()` (`GET /api/indexes`) lists every declared index
with its state (`ready`, `building`, `queued`), size and reads.

**Starting a file.** `GET /api/indexes/suggested` (admin) returns a complete
`indexes.json`: what is declared, every existing index queries have read (as the
entry that adopts it, so nothing rebuilds), and every recorded undeclared shape,
most used first. Review it, commit it, mount it:

```bash
curl -s -H "Authorization: Bearer $EZBASE_ADMIN_KEY" $EZBASE_URL/api/indexes/suggested > indexes.json
```

Declaring from the console on an instance with no file writes this same
starting file plus the new entry.

**When you write a query, declare its index in the same change.** A new
`where`/`orderBy` shape gets a line in `indexes.json`; run the query once with
`.explain()` to confirm `declared` and `read` ≈ `returned`.

### Cold storage

`cold.json` (at `/data/cold.json`) names collections whose old rows move into
compressed blocks inside Postgres. They stay readable through the same API:
get by id, list/query with `where`/`orderBy`/`limit`/`offset`, aggregates,
realtime. Cold reads are slower; hot reads and writes are not.

```json
{ "collections": { "market_quotes": { "afterDays": 30 } } }
```

- A row goes cold once it was created **and** last updated more than
  `afterDays` ago. It applies to that collection in every database.
- Packing a collection needs a declared `{ "orderedBy": "created" }` index
  (`GET /api/cold` shows `waiting for index` until it exists).
- Rows are packed a few thousand at a time, each block in one transaction
  (insert the block, delete the hot rows). Bringing them back commits 256 rows
  at a time and deletes the block with its last rows. A crash in either
  direction loses nothing, and reads never show a row twice.
  A pass runs once a week of rows is due, and packs them sorted by the
  collection's most-declared `equals` field, so one game's rows share a few
  blocks.
- Packing works about 3% of the time and bringing rows back a tenth of it, and
  both pause while Postgres vacuums the collection (`waiting for vacuum`; an
  `ANALYZE` or an index build on it counts too). A large collection's first
  pass takes hours. Start it away from restarts and bulk writes.
- After a pass the collection is vacuumed (`vacuuming`), and when the pass took
  a tenth of its rows or more, its indexes are rebuilt (`rebuilding indexes`),
  which gives their space back to the disk. A restart before that has finished
  delays it: it runs once, about a minute after the start or at the end of the
  resumed pass.
- Updating, replacing, or deleting a cold row brings it back hot first.
- A row found both hot and cold (left by an interrupted restore on 1.27/1.28)
  reads as its hot copy, the newer one, in every read and backup; deleting it
  removes both copies; a restore to hot keeps the hot copy and counts it in
  `GET /api/cold` → `conflicts: { rows, last }`, which survives restarts.
- Taking a collection out of the file (or `PUT /api/cold/collections/:col`
  with `{ "afterDays": null }`) brings its rows back hot. `{ "collections": {} }`
  brings every row back hot. Without a `cold.json`, nothing moves.
- Backups include cold rows as ordinary documents; restoring one makes them
  hot again until the restored instance's `cold.json` packs them.
- Blocks list every value of the fields your `indexes.json` queries with
  `equals`, so `where('gameId', '==', x)` reads only blocks that hold `x`, and
  record the min/max of declared `orderedBy` fields, so an ordered read with a
  limit stops at the blocks that can still change its page.
- A block holds about 4,096 rows in pieces of about 64, each compressed on its
  own, and records which pieces hold each value, so a read unpacks only the
  pieces its rows are in; a get by id unpacks one. A read that must see every
  row (an aggregate over the whole collection) unpacks everything.
- Blocks written by 1.27 or 1.28 have no pieces: a read unpacks them whole
  until the background repack, or a write to one of their rows, rewrites them.
- A read whose pinned `equals` values were never archived, and a new row,
  delete or miss whose id was never archived, costs what it costs without
  cold storage: the server keeps a filter of every block's values and ids
  (built at boot, a few seconds and tens of MB for 30M cold rows).
- One read may unpack at most a quarter of the free disk; past that it returns 400 asking for a narrower `where`. Aggregates get 100 ms more timeout per cold block.
- `Server-Timing` on a read of a collection with cold rows adds
  `cold;dur=…;desc="N blocks, M rows, P pieces"`: what it unpacked.

```bash
curl -s -H "Authorization: Bearer $EZBASE_ADMIN_KEY" $EZBASE_URL/api/cold
curl -X PUT -H "Authorization: Bearer $EZBASE_ADMIN_KEY" -H 'Content-Type: application/json' \
  $EZBASE_URL/api/cold/collections/market_quotes -d '{"afterDays": 30}'
```

### Arctic storage

Cold blocks can move on from ezbase's disk to an S3-compatible bucket: a rented
one (R2, B2, S3) or one you run (SeaweedFS, Garage, MinIO). The same queries
return the same rows; the ones that need rows that are away take a network
round trip or more. About 10 bytes per row stay in Postgres.

Set the destination once per instance, then add `arcticAfterDays`:

```bash
curl -X PUT -H "Authorization: Bearer $EZBASE_ADMIN_KEY" -H 'Content-Type: application/json' \
  $EZBASE_URL/api/cold/destination -d '{"endpoint":"https://…","bucket":"ezbase","region":"auto","accessKeyId":"…","secretAccessKey":"…"}'
curl -X PUT -H "Authorization: Bearer $EZBASE_ADMIN_KEY" -H 'Content-Type: application/json' \
  $EZBASE_URL/api/cold/collections/market_quotes -d '{"afterDays": 30, "arcticAfterDays": 90}'
```

- **Save the `key` in the first answer.** ezbase encrypts everything it sends
  with a key it makes at the first `PUT /api/cold/destination`, and returns it
  in that answer only. With the key, the objects can be read without ezbase
  (`docs/ARCTIC.md` has the script). If the `/data` volume is lost, the rows
  that are away can only be read with this key or from an ezbase backup.
- The credentials and the key are stored in the instance's database. The API
  never returns the credentials, and neither is written to a log or a backup.
- The endpoint must be `https`, except on localhost, a private address or a
  Docker host without dots (`http://seaweedfs:8333`).
- `arcticAfterDays` can't be less than `afterDays`. Without a destination,
  nothing moves.
- Moving runs in the background, one block at a time: write the object, read
  it back, compare it, then drop the local copy. A crash at any point loses
  nothing.
- After a move the table that held the blocks is vacuumed (`vacuuming`), and
  its indexes are rebuilt when they hold more than twice what they need
  (`rebuilding indexes`). A restart before that has finished delays it. Blocks
  that come back start no vacuum or rebuild of the hot table.
- `Server-Timing` on a read that used the destination adds
  `arctic;desc="N requests, B bytes"`. A get by id takes 2 requests. A
  read across many blocks takes hundreds; keep `arcticAfterDays` past the age
  your app lists or aggregates.
- When the destination is down, a read, `PATCH` or backup that needs it returns
  503. It never returns part of an answer. Every other request goes on as
  before, saves included.
- An object that was damaged or changed fails its check, and the read returns
  503.
- `PUT` of a row that is away commits at once and brings its original `created`
  back in the background. `DELETE` by id needs no destination.
- Taking out `arcticAfterDays` brings the blocks back to cold storage. Taking
  out the collection brings its rows back hot. `DELETE /api/cold/destination`
  is refused with 409 while rows are away, and drops the key.
- **ezbase never deletes or overwrites an object there**, so two instances
  started from copies of one volume can't damage each other's rows. Objects
  of rows that came back or were deleted stay until you delete them. Each
  instance's objects are under one folder, `destination.folder` in
  `GET /api/cold`; delete it once no row is away and no instance made from a
  copy of the volume still uses it.
- A copy of the `/data` volume doesn't contain the rows that are away. An
  ezbase backup does.
- Restoring a backup writes the rows that were away or cold back hot, so the
  server needs disk space for them at full size. The unpacked backup is a good
  estimate: `gunzip -c backup.tar.gz | wc -c`.
- Changing the collection's declared `equals` or `orderedBy` fields makes ezbase
  read its blocks at the destination again to index them by the new fields. Until
  then, reads by a new field are right but fetch from every block that is away.

Deleting rows does not shrink Postgres' files: the space is reused by new rows,
so the table stops growing. `REINDEX INDEX CONCURRENTLY` shrinks indexes online;
only `VACUUM FULL` (which locks the table while it rewrites it) shrinks the
table file itself.

### Aggregation

`.aggregate()` groups and summarizes matching documents in Postgres and returns
one row per group:

```typescript
const leaders = await ez.collection('player_game_stats')
  .where('gameId', 'in', games.where('season', '==', 2026))
  .aggregate({
    groupBy: ['playerId'],
    select: {
      games: ['count'],
      carries: ['sum', 'stats.rushingAttempts'],
      yards: ['sum', 'stats.rushingYards'],
    },
    having: [['carries', '>=', 40]],
    orderBy: 'yards',
    order: 'desc',
    limit: 10,
  })
// → [{ playerId: '…', games: 7, carries: 139, yards: 837 }, …]
```

| Function | Result |
|----------|--------|
| `['count']` | Matching documents in the group |
| `['count', field]` | Documents where `field` is present |
| `['countDistinct', field]` | Distinct values of `field` |
| `['sum' \| 'avg' \| 'min' \| 'max', field]` | Over JSON numbers only; strings, `null`, and missing values are skipped. `null` when the group has none. |

- `groupBy`: up to 8 fields (dotted paths allowed); each appears in the row under its own name. Omit it for one row of totals.
- `having` compares a `select` output to a number. `orderBy` takes a `select` output or a `groupBy` field; nulls sort last.
- `limit` and `offset` work like lists: the admin key gets every group; other callers get up to 10000 and a 400 beyond that.
- Compute rates from totals (`yards / carries`), never by averaging per-document rates.
- `countDistinct` sorts every matching row; prefer `['count']` when each document is already one entity per group.
- An aggregate is a read: the same rules and filters apply as `.get()`. Each one is limited to 15 seconds; narrow the `where` if it runs out.

Raw REST: `POST /api/collections/:col/aggregate` with the same object plus
`where` as a JSON body.

`.select()` also works directly on a collection and with `.onSnapshot()`. In
TypeScript, selected document data is inferred as `Pick<T, K>`. Selection is
top-level in this release. Realtime subscriptions return projected snapshots,
but still refresh after any matching collection change.

Raw REST reads use plain comma-separated field names. The document envelope
(`id`, `created`, `updated`) is always included:

```text
GET /api/collections/todos?where=[["done","==",false]]&fields=title,priority
```

You get what you ask for, never a silently cut result. **Admin key:** no `limit` returns every match (streamed from a database cursor, so size is not a server problem); a `limit` returns at most that many, with no cap; read large results with `.stream()`. **Users and anonymous clients:** at most 10000 (`EZBASE_MAX_LIMIT`) — no `limit` returns every match up to that and a 400 (`More than 10000 documents match. Pass limit …`) beyond it; a `limit` above 10000 is a 400. **`onSnapshot`/SSE** re-sends its whole result on every change, so it is capped at 10000 for everyone, the same way. Page with `offset`. `limit=0` is an error. Documents may be up to 16 MB (`EZBASE_MAX_JSON_BYTES`).

`X-Ezbase-Index` names what served a list or aggregate: `declared {...}`, or `undeclared; add {...}` when no declared index did — declare that entry (console → Indexes, or `PUT /api/indexes/collections/:col`).

**What the data looks like:** `GET /api/collections/:col/shapes` (admin) reads a repeatable random sample sized to answer in about a second (up to 25,000 documents, fewer when they are large or wide; `sampled` says how many) and returns every field path (three levels, arrays as `path[]` from their first 10 elements) with the JSON types it holds and in how many documents, the values of enum-like fields, distinct document shapes (split by the field that best explains them, or `?by=`), issues — `type-conflict` (a field stored as two types) and `null-and-missing` — each with a cleanup script that uses this SDK, and the TypeScript interface the data implies. The console's Shapes tab draws it.

**Sortable/filterable fields:** Any field in your data (dotted paths included), plus `created` and `updated` (document timestamps, real columns). Only declared indexes exist (see Indexes above), so `where status == 'pending' orderBy observedAt limit 25` stays an index scan as the collection grows once `{ "equals": ["status"], "orderedBy": "observedAt" }` is declared.

### Real-Time (SSE)

Subscribe to changes. Callback fires immediately with current state, then on every change.

```typescript
// Collection — callback receives full array of docs
const unsub = ez.collection('todos').onSnapshot((docs) => {
  console.log('all todos:', docs)
})

// Single document — callback receives doc or null (if deleted)
const unsub = ez.collection('todos').doc('xk29f...').onSnapshot((doc) => {
  console.log('todo:', doc)
})

// Query — same as collection but filtered
const unsub = ez.collection('todos')
  .where('done', '==', false)
  .orderBy('created', 'desc')
  .onSnapshot((docs) => {
    console.log('active todos:', docs)
  })

// Stop listening
unsub()
```

Optional error handler as second argument:

```typescript
const unsub = ez.collection('todos').onSnapshot(
  (docs) => { /* data */ },
  (err) => { console.error('SSE error:', err) }
)
```

### Multiple Databases

One ezbase instance can have multiple databases. Each database is an isolated set of collections. Auth is shared across all databases.

Named databases are created on an admin's first write. Once created, clients can use collections allowed by the instance rules:

```typescript
// Default database — most projects only ever use this
await ez.collection('todos').add({ title: 'Ship it' })
// ↑ shorthand for ez.database('default').collection('todos')

// Named databases — isolated document stores, shared auth
const admin = new EzBase({ url: '...', adminKey: '...' })
const auburn = admin.database('auburn')
const oxford = admin.database('oxford')

await auburn.collection('orders').add({ customer: 'Alice', total: 250 })
await oxford.collection('orders').add({ customer: 'Bob', total: 180 })
// These are completely separate tables — no cross-contamination
```

Database names follow the same rules as collection names: `[a-zA-Z][a-zA-Z0-9_]{0,62}`.

### Admin Methods

Require admin key in the constructor:

```typescript
const ez = new EzBase({ url: '...', adminKey: '...' })

// List all databases
const dbs = await ez.listDatabases()  // ['default', 'auburn']

// List collections in a database
const cols = await ez.listCollections()  // default db
const cols2 = await ez.database('auburn').listCollections()

// Permission management
await ez.setPermission('todos', 'authenticated')             // default db
await ez.database('auburn').setPermission('orders', 'admin')  // named db
const perm = await ez.getPermission('todos')
// → { database: 'default', collection: 'todos', level: 'authenticated' }
```

### Auth

ezbase uses BetterAuth for authentication. Email/password works out of the box.

```typescript
// Sign up
const { token, user } = await ez.auth.signUp({
  email: 'alice@example.com',
  password: 'min8chars',
})

// Sign in
const { token, user } = await ez.auth.signIn({
  email: 'alice@example.com',
  password: 'min8chars',
})

// Current user — { id, email, role, claims } or null
const user = ez.auth.currentUser
// user.role    → "user" (default), "admin", "mover", etc.
// user.claims  → { orgId: "auburn", region: "southeast" }

// Sign out
await ez.auth.signOut()

// Watch auth state
const unsub = ez.auth.onAuthStateChanged((user) => {
  if (user) console.log('signed in as', user.email)
  else console.log('signed out')
})

// Restore from storage (e.g. on page load)
ez.auth.restoreSession(savedToken, savedUser)
```

After `signUp` or `signIn`, the SDK auto-attaches the session token to all requests. No manual header management.

### Passwords — reset & change

```typescript
// Forgot password: emails a reset link (requires SMTP_* env on the server;
// without SMTP the link is printed to server logs — `ez logs server`).
// redirectTo = the page in YOUR app that receives ?token=...
await ez.auth.requestPasswordReset('alice@example.com', 'https://myapp.com/reset')

// On your reset page, complete it with the token from the URL:
await ez.auth.resetPassword('newPassword123', tokenFromUrl)

// Signed-in user changing their own password:
await ez.auth.changePassword('oldPassword', 'newPassword123')  // revokes other sessions by default

// Admin: set any user's password directly (no SMTP needed, revokes their sessions).
// Also grants email/password sign-in to OAuth-only users.
await admin.auth.setPassword(userId, 'newPassword123')
```

**Frontends on a different host than ezbase** (app on Vercel, ezbase on a VPS): add that origin in Console → Auth → “Need another website origin?”. Same-host `/ez` mounts (Aura) do not need this.

### OAuth Providers

Open **Console → Auth**. Set the public URL (the ezbase URL, including `/ez` if you mount there). Toggle a provider, paste client ID + secret, copy the callback URL into Google/GitHub/etc.

Step-by-step credential screens: [docs/OAUTH-PROVIDERS.md](OAUTH-PROVIDERS.md).

**SDK usage:**

```typescript
// Redirect to OAuth provider (browser-only)
ez.auth.signInWithProvider('google', {
  callbackURL: '/dashboard',           // where to redirect after sign-in
  errorCallbackURL: '/login?error=1',  // optional: where to redirect on error
})
// → browser redirects to Google → user approves → redirects back to callbackURL

// After redirect, restore session on page load
const session = await ez.auth.getSession()
if (session) {
  console.log('Welcome', session.user.email)
  // session.token and session.user are set — SDK auto-attaches token to requests
}

// Check which providers are available
const { providers, emailPassword } = await ez.auth.listProviders()
// → { providers: ['google', 'github'], emailPassword: true }
```

**Account linking:** If a user signs up with email and later signs in with Google using the same email, BetterAuth auto-links the accounts — same user, two auth methods. Google, GitHub, Microsoft, and Apple are trusted providers (they verify emails).

**Supported providers:** `google`, `github`, `microsoft`, `apple` — enable them in Console → Auth.

### Custom Claims & Role Management

Users have a `role` (string, default `"user"`) and `claims` (arbitrary JSON metadata). Admin key required for all management methods.

```typescript
const admin = new EzBase({ url: '...', adminKey: '...' })

// Set user roles
await admin.auth.setRole('user-123', 'admin')
await admin.auth.setRole('user-456', 'mover')

// Replace all claims
await admin.auth.setClaims('user-456', { orgId: 'auburn', region: 'southeast' })

// Merge claims (null deletes a key)
await admin.auth.mergeClaims('user-456', { tier: 'pro', region: null })

// List users (paginated)
const users = await admin.auth.listUsers({ limit: 50, offset: 0 })
// { id, email, providers: ['password'], created, lastLogin, role, claims }

// Get a single user
const user = await admin.auth.getUser('user-456')

// Delete a user (removes sessions + accounts too)
await admin.auth.deleteUser('user-789')
```

After sign-in, the SDK automatically parses claims:

```typescript
const ez = new EzBase({ url: '...' })
await ez.auth.signIn({ email, password })
console.log(ez.auth.currentUser.role)    // "mover"
console.log(ez.auth.currentUser.claims)  // { orgId: "auburn", tier: "pro" }
```

### TypeScript Generics

```typescript
interface Todo {
  title: string
  done: boolean
  priority?: number
}

const todos = ez.collection<Todo>('todos')
const doc = await todos.add({ title: 'Buy milk', done: false })
// doc.data is typed as Todo
```

### File Storage

Upload, download, list, and delete files. Files are stored on disk; metadata in Postgres. Bucket permissions controlled via `rules.json`.

```typescript
// Upload a file (auto-generated path)
const meta = await ez.storage('avatars').upload(file)
// → { path: 'avatars/m5x8k2j_photo.png', url: '/api/storage/avatars/m5x8k2j_photo.png', size: 48210, ... }

// Upload to specific path
const meta = await ez.storage('avatars').upload('profile.jpg', file)
// → { path: 'avatars/profile.jpg', ... }

// Get URL (no network call)
const url = ez.storage('avatars').file('profile.jpg').url

// Download
const blob = await ez.storage('avatars').file('profile.jpg').download()

// List files in a bucket
const files = await ez.storage('avatars').list()

// Delete
await ez.storage('avatars').file('profile.jpg').delete()
```

`FileMeta` shape returned by upload and list:

```typescript
{
  path: string         // 'avatars/profile.jpg'
  bucket: string       // 'avatars'
  filename: string     // 'profile.jpg'
  size: number         // bytes
  mimeType: string     // 'image/jpeg'
  uploadedBy: string | null  // user ID or null
  created: number      // Unix timestamp (ms)
  updated: number      // Unix timestamp (ms)
  url: string          // '/api/storage/avatars/profile.jpg'
}
```

#### Browser upload (React example)

```typescript
const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
  const file = e.target.files?.[0]
  if (!file) return

  try {
    // Upload with user-specific path — uploadedBy is set automatically from auth
    const meta = await ez.storage('avatars').upload(
      `${ez.auth.currentUser!.id}.jpg`,
      file
    )
    console.log('Uploaded:', meta.url)  // '/api/storage/avatars/user123.jpg'
  } catch (err: any) {
    if (err.message.includes('413')) console.error('File too large (max 100MB)')
    if (err.message.includes('401')) console.error('Not signed in')
    if (err.message.includes('403')) console.error('Permission denied')
  }
}
```

#### Owner buckets — users only see their files

```typescript
// rules.json: { "buckets": { "documents": "owner" } }

// User A uploads
await ez.storage('documents').upload('receipt.pdf', pdfFile)
// → uploadedBy automatically set to User A's ID

// User A lists files — sees only their uploads
const myFiles = await ez.storage('documents').list()

// User B can't access User A's files — gets 403
```

#### Path rules

- Must start with alphanumeric character
- Allowed characters: `a-z A-Z 0-9 _ - . /`
- No `..` (directory traversal blocked)
- No leading or trailing `/`
- Bucket = first path segment (`avatars/photo.jpg` → bucket `avatars`)
- Max file size: 100MB (configurable via `EZBASE_MAX_FILE_SIZE` env var)

#### Error responses

| Status | When |
|--------|------|
| 201 | Upload success |
| 400 | Invalid path (bad characters, `..`, etc.) or no file provided |
| 401 | Anonymous user, bucket requires authentication |
| 403 | User lacks permission (wrong role, not owner) |
| 404 | File not found |
| 413 | File exceeds max size |

#### Bucket permissions in rules.json

Buckets accept a single level or a read/write split (`{ "read": "public", "write": "authenticated" }` — delete counts as write; missing side falls back to `default`).

```json
{
  "default": "admin",
  "collections": { ... },
  "buckets": {
    "avatars": "authenticated",
    "documents": "owner",
    "public_assets": "public"
  }
}
```

- Same access levels as collections: `public`, `authenticated`, `admin`, `owner`, `role:<name>`
- `owner` on a bucket = only the uploader can read/delete their files
- Unlisted buckets fall back to `default`
- No claim-based filters for buckets — strings only

### Exports

```typescript
import { EzBase, DatabaseRef, CollectionRef, DocRef, QueryRef, AuthClient, StorageBucket, FileHandle } from '@ezwrld/ezbase'
import type { Document, WhereOp, OrderDir, EzBaseOptions, AuthUser, FileMeta, RulesFile, CollectionRule, FilterMap, RulesResponse, ReadWriteRule } from '@ezwrld/ezbase'
```

## Rules & Permissions

> **Deep dive with Firebase-rule translations, multi-tenancy recipes, and enforcement details: [docs/RULES.md](RULES.md)**

Permissions are defined in `rules.json` — a single file per ezbase instance. Two ways to manage it:

1. **Console editor** — open the console, click "Rules", edit and save. Rules persist in `/data/rules.json`.
2. **Mounted file** — keep `rules.json` in your repo, mount into the container. Console shows read-only mode.

### rules.json format

```json
{
  "default": "admin",
  "collections": {
    "feed": { "read": "public", "write": "authenticated" },
    "profiles": { "read": "public", "write": "owner" },
    "move_orders": {
      "read": { "access": "role:mover", "filter": { "orgId": "claims.orgIds" } },
      "write": "admin"
    },
    "user_notes": "owner",
    "admin_dashboard": "admin"
  }
}
```

- **Read/write split:** `{ "read": "public", "write": "authenticated" }` — separate permissions for reads vs writes. Write covers create, update, and delete.
- **Simple rules:** just a string — `"admin"`, `"public"`, `"authenticated"`, `"owner"`, `"role:mover"` — applies to both read and write.
- **Complex rules:** `read` and `write` each accept a string level or `{ "access": "...", "filter": { ... } }` object.
- **Filter** maps doc fields to auth context: `"auth.id"` = user ID, `"claims.foo"` = user's claim value
- If claim is an array → SQL `ANY()` (IN); if string → `=`
- Multiple filter keys → AND logic
- `"owner"` is sugar for `{ "access": "authenticated", "filter": { "userId": "auth.id" } }`
- `default` is the fallback for unlisted collections and buckets. Keep it `"admin"` and explicitly list client-visible resources.
- If only `read` or `write` is specified, the other falls back to `default`

**Fresh instances default to `"admin"`.** Unconfigured collections and buckets cannot be read or written by clients. Add an explicit rule before client use; set `"public"` only when anonymous reads and writes are genuinely intended. Even if a fallback permits writes, a non-admin cannot create a previously unseen collection name unless that name has an explicit collection rule. Once the table exists, the fallback applies normally.

**Filters are enforced on writes, not just reads:**
- **Create**: missing filter fields are **auto-stamped** (in an `owner` collection, `add({ title })` gets `userId` set to the caller automatically); a mismatching value is rejected with 403 — users can't create docs outside their own scope.
- **Update (PATCH)**: changing a filter field to a value outside the caller's scope is rejected — docs can't be moved between users/orgs.
- **Replace (PUT) / delete**: only allowed on docs already matching the caller's filters, and replacement data must stay in scope.

### Permission levels

| Level | Anonymous | Authenticated | Matching role | Admin key / admin role |
|-------|-----------|---------------|---------------|----------------------|
| `public` | Full access | Full access | Full access | Full access |
| `authenticated` | 401 | Full access | Full access | Full access |
| `role:<name>` | 401 | 403 | Full access | Full access |
| `owner` | 401 | Own docs only | Own docs only | Full access |
| `admin` | 401 | 403 | 403 | Full access |

### Managing rules via SDK

```typescript
const admin = new EzBase({ url: '...', adminKey: '...' })

// Get current rules
const { rules, readonly } = await admin.getRules()

// Replace entire rules file
await admin.setRules({
  default: 'authenticated',
  collections: {
    move_orders: { access: 'role:mover', filter: { orgId: 'claims.orgIds' } },
    public_feed: 'public',
  },
})

// Simple permission (legacy compat — writes to rules.json)
await admin.setPermission('notes', 'authenticated')

// Permission with filter (new)
await admin.setPermission('orders', { access: 'role:mover', filter: { orgId: 'claims.orgIds' } })

// Get permission level
const perm = await admin.getPermission('todos')
// → { database: 'default', collection: 'todos', level: 'authenticated' }
```

### End-to-end: claims + rules + auto-filtered queries

```typescript
// Admin setup
const admin = new EzBase({ url: '...', adminKey: '...' })
await admin.auth.setRole('user-456', 'mover')
await admin.auth.setClaims('user-456', { orgIds: ['auburn', 'oxford'] })
await admin.setRules({
  default: 'admin',
  collections: {
    move_orders: { access: 'role:mover', filter: { orgId: 'claims.orgIds' } },
  },
})

// Client — mover signs in, .get() auto-filters by their orgIds
const ez = new EzBase({ url: '...' })
await ez.auth.signIn({ email, password })
const orders = await ez.collection('move_orders').get()
// → only docs where data.orgId is "auburn" or "oxford"
```

### Mounted (read-only) rules

```yaml
# docker-compose.yml
services:
  ezbase:
    image: ghcr.io/ezwrld/ezbase:latest
    volumes:
      - ./rules.json:/data/rules.json:ro  # read-only mount
      - ./indexes.json:/data/indexes.json:ro
```

Console shows rules as read-only. `PUT /api/rules` returns 409.

### Pattern A: "I don't use ezbase auth"

Set collections to `admin`. Your backend talks to ezbase with the admin key. Frontend never touches ezbase directly.

```typescript
// Your backend
const ez = new EzBase({
  url: 'http://ezbase:7003',  // internal Docker network
  adminKey: process.env.EZBASE_ADMIN_KEY,
})

app.get('/api/items', async (req, res) => {
  const userId = req.user.id  // your own auth
  const items = await ez.collection('items')
    .where('userId', '==', userId)
    .get()
  res.json(items)
})
```

### Pattern B: "I use ezbase auth"

Set collections to `authenticated`. SDK handles tokens automatically after sign-in.

```typescript
// Frontend
const ez = new EzBase({ url: 'http://localhost:7003' })
await ez.auth.signIn({ email, password })
// All subsequent calls include the session token
const docs = await ez.collection('notes').get()
```

### Pattern C: "Role-based access with claim filters"

Different users see different collections, and within collections they only see docs matching their claims.

```typescript
// Admin setup — roles + claims + rules
const admin = new EzBase({ url: '...', adminKey: '...' })
await admin.auth.setRole('user-456', 'mover')
await admin.auth.setClaims('user-456', { orgIds: ['auburn', 'oxford'] })
await admin.setRules({
  default: 'admin',
  collections: {
    move_orders: { access: 'role:mover', filter: { orgId: 'claims.orgIds' } },
    user_notes: 'owner',  // sugar for { access: 'authenticated', filter: { userId: 'auth.id' } }
  },
})

// Client — mover signs in, queries auto-filter
const ez = new EzBase({ url: '...' })
await ez.auth.signIn({ email, password })
const orders = await ez.collection('move_orders').get()  // only docs where orgId in ['auburn', 'oxford']
const notes = await ez.collection('user_notes').get()     // only user's own docs
```

## REST API

All endpoints under `/api` on port 7003. Auth via `Authorization: Bearer <token>` header (session token or admin key). SSE endpoints use `?token=<token>` query param.

### Documents

| Method | Path | Description |
|--------|------|-------------|
| POST | `/collections/:col` | Create document (201) |
| GET | `/collections/:col` | List / query docs (`?where=...&orderBy=...&order=...&limit=...`) |
| POST | `/collections/:col/aggregate` | Group + summarize (read permission). Body: `{ where?, groupBy?, select, having?, orderBy?, order?, limit?, offset? }` |
| GET | `/collections/:col/shapes` | Fields, types, values, distinct shapes, issues + cleanup scripts, derived TypeScript (admin, `?by=field`) |
| GET | `/collections/:col/indexes` | Every index on the collection: kind, fields, size, reads; declared entries; suggested shapes (admin) |
| PUT | `/indexes/collections/:col` | Replace one collection's declared indexes in indexes.json (admin, 409 if read-only) |
| GET | `/indexes` | Declared indexes with state, size, reads (admin) |
| GET | `/indexes/suggested` | A complete indexes.json: declared, existing indexes with reads, undeclared query shapes (admin) |
| GET | `/collections/:col/:id` | Get doc (404 if missing) |
| PUT | `/collections/:col/:id` | Replace doc (upsert) |
| PATCH | `/collections/:col/:id` | Partial update (merge); send the GET `ETag` as `If-Match` for an atomic conditional update |
| DELETE | `/collections/:col/:id` | Delete doc |
| DELETE | `/collections/:col?where=[...]` | Delete every doc matching `where` (admin, `where` required) → `{ deleted }` |

### Real-time

| Method | Path | Description |
|--------|------|-------------|
| GET | `/collections/:col/sse` | SSE stream (collection/query) |
| GET | `/collections/:col/:id/sse` | SSE stream (single doc) |

### Auth (BetterAuth)

| Method | Path | Body |
|--------|------|------|
| POST | `/auth/sign-up/email` | `{ email, password, name }` |
| POST | `/auth/sign-in/email` | `{ email, password }` |
| POST | `/auth/sign-out` | — |
| GET | `/auth/me` | — (returns `{ id, email, role, claims }`) |
| GET | `/auth/providers` | — (returns `{ providers, emailPassword }`) |
| GET | `/auth/settings` | Admin. Console Auth page payload. |
| PUT | `/auth/settings` | Admin. `{ publicUrl, extraOrigins, providers }` — saves `/data/auth.json`, reloads BetterAuth. |
| POST | `/auth/sign-in/social` | `{ provider, callbackURL }` (OAuth redirect) |
| GET | `/auth/callback/:provider` | OAuth callback (handled by BetterAuth) |

### User Management (admin only)

| Method | Path | Body |
|--------|------|------|
| GET | `/auth/users` | — (`?limit=&offset=`; includes `providers`, `lastLogin`) |
| GET | `/auth/users/:id` | — |
| PUT | `/auth/users/:id/role` | `{ role: "mover" }` |
| PUT | `/auth/users/:id/claims` | `{ orgId: "123" }` (replaces all claims) |
| PATCH | `/auth/users/:id/claims` | `{ tier: "pro" }` (merges, `null` deletes key) |
| PUT | `/auth/users/:id/password` | `{ password: "..." }` (min 8 chars; revokes user's sessions) |
| DELETE | `/auth/users/:id` | — (deletes user + sessions + accounts) |

Password flows (BetterAuth, no admin key needed): `POST /auth/request-password-reset` `{ email, redirectTo? }` (emails a link, or logs it server-side without SMTP), `POST /auth/reset-password` `{ newPassword, token }`, `POST /auth/change-password` `{ currentPassword, newPassword, revokeOtherSessions? }` (bearer token required).

### Databases

All document/collection/permission/SSE routes also work under `/api/db/:database/...` for named databases. The legacy `/api/collections/...` routes map to the `default` database.

| Method | Path | Description |
|--------|------|-------------|
| GET | `/databases` | List all database names (admin) |
| DELETE | `/db/:database` | Delete a database (admin, cannot delete `default`) |
| POST | `/db/:db/collections/:col` | Create document in named db |
| GET | `/db/:db/collections/:col` | List/query docs in named db |
| GET | `/db/:db/collections/:col/:id` | Get doc in named db |
| PUT | `/db/:db/collections/:col/:id` | Replace doc in named db |
| PATCH | `/db/:db/collections/:col/:id` | Partial update in named db |
| DELETE | `/db/:db/collections/:col/:id` | Delete doc in named db |
| DELETE | `/db/:db/collections/:col?where=[...]` | Delete by query in named db (admin) |
| GET | `/db/:db/collections/:col/sse` | SSE stream in named db |
| GET | `/db/:db/collections/:col/:id/sse` | SSE stream (single doc) in named db |
| GET | `/db/:db/collections` | List collections the caller can read in named db |
| GET | `/db/:db/collections/:col/permissions` | Get permission level in named db (admin) |
| PUT | `/db/:db/collections/:col/permissions` | Set permission level in named db (admin) |

### File Storage

| Method | Path | Description |
|--------|------|-------------|
| GET | `/storage` | List bucket names (admin only) |
| POST | `/storage/:bucket` | Upload file, auto-generated path (multipart/form-data) |
| POST | `/storage/:bucket/*path` | Upload file to specific path |
| GET | `/storage/:bucket` | List files in bucket |
| GET | `/storage/:bucket/*path` | Download file (streams with Content-Type) |
| DELETE | `/storage/:bucket/*path` | Delete file (disk + metadata) |
| HEAD | `/storage/:bucket/*path` | File metadata (Content-Type, Content-Length headers) |

Upload request: `POST` with `multipart/form-data`, field name `file`. Returns `FileMeta` JSON (201).

### Rules (admin only)

| Method | Path | Description |
|--------|------|-------------|
| GET | `/rules` | Get rules.json + readonly flag |
| PUT | `/rules` | Replace entire rules.json (409 if readonly) |
| PUT | `/rules/collections/:col` | Update single collection rule (409 if readonly) |

### Cold storage (admin only)

| Method | Path | Description |
|--------|------|-------------|
| GET | `/cold` | `cold.json`, writable flag, and every declared or cold-holding collection: hot rows/bytes, cold rows/blocks/bytes, `conflicts` (rows a restore to hot found already hot, and when), state (`archiving`, `restoring`, `rekeying`, `waiting for vacuum`, `vacuuming`, `rebuilding indexes`, `waiting for index`, `paused: disk full`, `moving to arctic`, `bringing back from arctic`, `waiting for destination`, `destination unreachable`, `destination error`); with arctic storage also `destination` and each collection's `arctic` rows, blocks and bytes |
| PUT | `/cold` | Replace `cold.json` (409 if read-only); `{ "collections": {} }` brings every row back hot |
| PUT | `/cold/collections/:col` | `{ "afterDays": n, "arcticAfterDays"?: m }` (`null` takes it out, absent keeps it) or `{ "afterDays": null }` (back hot) |
| PUT | `/cold/destination` | `{ endpoint, bucket, region, accessKeyId, secretAccessKey }`: tested with a trial object, then saved. The first answer holds the encryption `key`, once. 409 if rows are away and the endpoint or bucket changes |
| DELETE | `/cold/destination` | Forget the destination and its key (409 while rows are away) |

`GET /collections/:col/stats` on a collection with cold rows adds `hot`, `cold`, `arctic`, `afterDays`, `arcticAfterDays`, `state`; `count` is all three.

### Backups (admin only)

| Method | Path | Description |
|--------|------|-------------|
| POST | `/backups` | Create backup. Body `{ type?, database?, collection? }` — type: `full` (default) \| `documents` \| `auth` \| `storage`. Returns `{ name, size, manifest }`. |
| GET | `/backups` | List backups with manifests (doc counts + sizes per collection) |
| GET | `/backups/:name` | Download tar.gz archive. `latest` resolves to newest. |
| DELETE | `/backups/:name` | Delete backup |
| POST | `/backups/:name/restore` | Restore. Body: `{ databases?, collections? ("db/col"), auth?, storage?, rules?, conflict? ("replace"\|"skip"\|"error"), where? ([[field,op,value]]), before?, after?, timeField? }`. Empty body restores everything. |
| POST | `/restore` | Same, from an uploaded tar.gz body; options via `?options=<json>` |

One-liner off-site backup: `curl -H "Authorization: Bearer $ADMIN_KEY" https://your-host/api/backups/latest -o backup.tar.gz` (create one first with `POST /backups`). Roll back one collection by one day: `POST /backups/latest/restore` with `{ "collections": ["default/teams"], "before": <ms>, "conflict": "replace" }`. See `docs/BACKUPS.md` for the full format.

### Analytics (admin only)

Built-in request analytics — every API call is aggregated into per-minute buckets (internal table, 14-day retention). The console's Activity page is built on these:

| Method | Path | Description |
|--------|------|-------------|
| GET | `/analytics/summary` | Totals + per-op breakdown + top collections. `?hours=24` |
| GET | `/analytics/timeseries` | Per-minute `{ts, requests, errors, avgMs}` buckets. `?minutes=60&database=&collection=` |
| GET | `/analytics/live` | SSE stream of requests as they happen (`?token=<admin-key>` for EventSource) |

### Other

| Method | Path | Description |
|--------|------|-------------|
| GET | `/health` | `{ status: "ok" }` |
| GET | `/collections` | List collection names the caller can read (default db) |
| GET | `/collections/:col/permissions` | Get permission level (legacy compat, admin) |
| PUT | `/collections/:col/permissions` | Set permission level (legacy compat, admin) |

### Query Parameters (GET `/collections/:col`)

| Param | Example | Description |
|-------|---------|-------------|
| `where` | `[["status","==","active"]]` | JSON array of `[field, op, value]`. Ops: `== != < > <= >= in`. `in` takes an array or `{"collection","where"?,"field"?}` subquery. Fields may be dotted paths. |
| `orderBy` | `created` | Field to sort by |
| `order` | `desc` | `asc` or `desc` |
| `limit` | `20` | Max docs. Omitted: every match (admin key, streamed) or up to 10000 then 400 (other callers, and all SSE). Above 10000: allowed for the admin key, 400 otherwise. `0` / negative → 400. |

## Upgrading ezbase

For agents maintaining an ezbase deployment:

1. **Find the running version**: `GET /api/health` → `{ "status": "ok", "version": "1.11" }` (`"dev"` = non-release build). SDK version is in your `package.json` (`@ezwrld/ezbase`).
2. **Read the changelog before upgrading**: https://raw.githubusercontent.com/ezwrld/ezbase/master/CHANGELOG.md — every release has an **Upgrade considerations** section.
3. **Version sequence**: image releases advance the right-hand number (`1.8` → `1.9` → `1.10`). This is a simple release sequence, not semantic major/minor signaling; read every intervening entry's **Upgrade considerations**.
4. **Pinning**: use a pinned tag (`ghcr.io/ezwrld/ezbase:1.9`) to control when upgrades happen; `:latest` tracks the newest release. Take a backup before upgrades that affect persisted behavior: `ez backup` (or `POST /api/backups`).
5. After a **new ezbase release**, the GitHub Release / CHANGELOG **Agent prompt** is what to paste into the consuming repo (Aura, etc.). Pin the new image tag, confirm `GET /api/health` matches, keep the SDK version the changelog names.

## Shipping an ezbase release (this repo)

For agents working **on ezbase**, not in an app that uses it:

1. Put the next version in `CHANGELOG.md` as `## vX.Y — date` **before merge**. Increment the right-hand integer (`1.9` → `1.10`) for every release; do not choose a semantic major version. The heading must match exactly — the workflow copies that section into the GitHub Release.
2. Include **Upgrade considerations** and an **Agent prompt** (pin image, health check, SDK pin, behavior apps must change). That is how existing users stay current: they tell their app agent “update ezbase.”
3. Merge to `master`. `server/**` / `console/**` / `nginx/**` / `docker/**` / `Dockerfile` → image workflow bumps minor, pushes GHCR, tags `vX.Y`. `sdk/**` → npm. Docs-only changes do **not** publish.
4. Wait until the workflow is green and https://github.com/ezwrld/ezbase/releases/tag/vX.Y exists. Do not tell apps to upgrade on a still-building image. `/api/health` on the new container must report `X.Y`, not `"dev"`.

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `ADMIN_KEY` | No | Admin password. Auto-generated if not set (printed to logs). To rotate: change this and restart. |
| `EZBASE_URL` | If not on localhost:7003 | Public URL of this process, including `/ez` if you mount there. Console → Auth should match. |
| `SMTP_HOST` | For reset/verification emails | SMTP server (Resend, Postmark, SES, Mailgun, ...). Unset = links print to server logs. |
| `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` / `SMTP_FROM` | No | SMTP details. Port default 587 (465 = implicit TLS). |
| `EZBASE_REQUIRE_EMAIL_VERIFICATION` | No | `true` = users must verify email before signing in. Needs SMTP. |
| `EZBASE_RATE_LIMIT` | No | Auth brute-force limiting (3 attempts/10s per IP on sign-in/sign-up/change-password). **Always on**; `false` disables — only for test stacks that hammer auth endpoints. |
| `DATABASE_URL` | No | Only if using external Postgres. |
| `RULES_PATH` | No | Path to rules.json. Default: `/data/rules.json`. |
| `INDEXES_PATH` | No | Path to indexes.json. Default: `/data/indexes.json`. |
| `STORAGE_PATH` | No | File storage directory. Default: `/data/files`. |
| `BACKUP_PATH` | No | Backup directory. Default: `{STORAGE_PATH}/.backups`. |
| `EZBASE_MAX_FILE_SIZE` | No | Max upload size in bytes. Default: 100MB. |

## Collection Name Rules

- Must start with a letter
- Only `[a-zA-Z0-9_]`, max 63 characters
- Cannot start with `_ezbase_` (reserved)
- Cannot be `user`, `session`, `account`, `verification` (BetterAuth tables)

## Common Patterns

### User-owned data

With `"notes": "owner"` in rules.json, ownership is fully automatic for signed-in users:

```typescript
// userId is auto-stamped from the session — no need to set it
await ez.collection('notes').add({ title: 'My note', content: '...' })

// Reads/updates/deletes are automatically scoped to the caller's own docs
const myNotes = await ez.collection('notes').get()

// On your backend (admin key bypasses rules), query any user's docs:
const userNotes = await adminEz.collection('notes')
  .where('userId', '==', requestUserId)
  .get()
```

### Config / key-value store

```typescript
// Use known doc IDs for config
await ez.collection('config').doc('site-settings').set({
  siteName: 'My App',
  maintenanceMode: false,
})

const config = await ez.collection('config').doc('site-settings').get()
```

### Real-time dashboard

```typescript
ez.collection('metrics')
  .where('type', '==', 'pageview')
  .orderBy('created', 'desc')
  .limit(100)
  .onSnapshot((docs) => updateChart(docs))
```

### Session persistence (browser)

```typescript
// Save after sign in
const { token, user } = await ez.auth.signIn({ email, password })
localStorage.setItem('ez_token', token)
localStorage.setItem('ez_user', JSON.stringify(user))

// Restore on page load
const savedToken = localStorage.getItem('ez_token')
const savedUser = JSON.parse(localStorage.getItem('ez_user') || 'null')
if (savedToken && savedUser) {
  ez.auth.restoreSession(savedToken, savedUser)
}
```
