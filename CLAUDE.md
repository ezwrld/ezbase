# ezbase

Self-hosted document database — Firebase-level DX without vendor lock-in.

## Philosophy

ezbase is a **DX wrapper**, not a database engine. The hard problems (storage, indexing, search, auth) are solved by battle-tested tools — Postgres, Meilisearch, BetterAuth. ezbase's job is to glue them together behind a dead-simple SDK and API so you never think about infrastructure. If a good open-source library exists for something, use it. Don't reimplement.

## Docs

Detailed specs and plans live in `docs/`:

| Doc | What's in it |
|-----|-------------|
| `docs/VISION.md` | Full product vision, feature specs, SDK API surface, console pages, security model |
| `docs/STORAGE.md` | File storage plan — filesystem + metadata in Postgres, SDK surface, backup strategy |
| `docs/DISTRIBUTION.md` | Packaging, versioning, GitHub Actions, how to use ezbase in other projects |
| `docs/RULES.md` | **Rules & security** — permission levels, filters, Firebase translations, multi-tenancy, write enforcement |
| `docs/AUTH.md` | BetterAuth integration details |
| `docs/OAUTH-PROVIDERS.md` | Acquiring OAuth credentials per provider (Google, GitHub, Microsoft, Apple) |
| `docs/CI-CD.md` | GitHub Actions workflows (OIDC publishing, Docker builds) |
| `docs/skill.md` | **Canonical SDK & integration reference** — the one file for building with ezbase |
| `docs/ROADMAP.md` | Architecture decisions and roadmap |
| `docs/ARCTIC.md` | **Arctic storage** — old rows at an S3-compatible destination: object format, key, failures, measurements |
| `docs/PLAN.md` | **Master plan** — order of work, scaling stages, ezbase Cloud |

## What's built

- **Document CRUD** — create, read, update (full + partial), delete via REST; admin delete by query (`DELETE /collections/:col?where=`, one SQL DELETE)
- **Real-time** — SSE subscriptions at collection, document, and query level
- **Query filtering** — `where` (`== != < > <= >= in`, dotted nested paths, `in` arrays or same-database subqueries), `orderBy`, `order`, `limit`
- **Declared indexes** — `/data/indexes.json` (`collections.<name>.indexes: [{ equals, orderedBy }]`) is the only source of indexes: when present, ezbase builds declared ones concurrently and drops every other non-unique index on `col_*` tables; without it, existing indexes are left alone. Queries never run DDL. Every list/aggregate response carries `X-Ezbase-Index` (declared entry or the one to add) and `Server-Timing`; undeclared queries are recorded with count + total ms in `_ezbase_unserved` (14 days); admin `X-Ezbase-Explain: 1` / SDK `.explain()` adds the real plan; `GET /api/indexes` status; `GET /api/indexes/suggested` a complete starting file. Each declared equality field gets a `CREATE STATISTICS` object (`stx_*`) so long `in` lists are estimated right; a table holding them gets the ANALYZE statistics target that keeps one object's sample under 128 MB (Postgres holds every sampled row detoasted while it builds one), re-measured hourly from the average document size
- **Cold storage** — `/data/cold.json` (`collections.<name>.afterDays`) packs rows created and last updated more than N days ago into blocks (~4,096 rows) in `db_*._ezbase_cold`, one transaction per block. Undoing it restores a block 256 rows per commit and deletes the block with its last rows; until then those rows are both hot and cold. A block is zstd pieces of ~64 rows compressed against one 32 KB dictionary; `pieces` says where each ends and what it can hold, `masks` which pieces hold each key, so a read unpacks only the pieces it needs. 1.27/1.28 blocks have no `pieces`: read whole, repacked in the background or when a row in them is written. Reads stay exact through the same API: one repeatable-read snapshot, blocks pruned by created/updated range, listed string values of declared `equals` fields, and declared `orderedBy` bounds. A plain list whose filters and order JavaScript decides exactly as Postgres does is merged with the hot page in the server; everything else loads as text into a temp table unioned with the hot table. Writes to a cold row bring it back hot first. Undeclared collections are brought back hot; without the file nothing moves. A row both hot and cold reads as its hot copy; a restore to hot keeps it and counts it in `_ezbase_cold_conflicts` (`conflicts` in `GET /api/cold`). Saves commit the hot row first; only a new row then takes a cold copy, keeping its `created`. Block GIN indexes have no pending list. A pass runs once a week of rows is due and packs them in windows of up to 1M rows sorted by the most-declared `equals` field (one game's rows share a few blocks). Archiving runs about 3% of the time, repacking and restoring a tenth, and all three stand aside while Postgres vacuums the collection; a pass's own VACUUM and index rebuild run at autovacuum's pace on a reserved connection, one collection's heavy work at a time, and are owed until `_ezbase_cold_reclaimed` records the newest block they covered, so a restart only delays them. In-memory Bloom filters of every block's keys and row ids (built at boot) let a list whose pinned values were never archived run as the plain hot query, and new-row saves, deletes and misses skip the block lookup; otherwise a read's block lookup, prepared, goes out in the same write as its hot page. Needs a declared `{ orderedBy: "created" }`. Backups write cold rows as ordinary documents. Console shows hot/cold/arctic rows, disk and bucket size on the Documents tab
- **Arctic storage** — `collections.<name>.arcticAfterDays` in cold.json moves cold blocks on to an S3-compatible destination (`PUT /cold/destination`, one per instance, kept in `public._ezbase_destination`). `_ezbase_arctic` inherits from `_ezbase_cold` in each database and keeps everything but the payload: listed values, bounds, piece ends, 6-byte id prints, ids removed since. A move writes the object, reads it back, compares it, then swaps the row in one transaction. Reads fetch only the pieces they need by byte range on their own pool (`arcticPool`), and answer 503 when the destination fails; saves never wait on it. Objects are AES-256-GCM frames (dictionary, each piece, index) bound to object name and position, under `<sha256(key)[:16]>/<uuid>`. The key is returned once, by the first PUT. ezbase never deletes or overwrites a block's object, because another instance from a copy of the volume may need it. What the block table owes after a move (vacuum, index rebuild: `shrink`) is recorded as the row `_ezbase_cold` in `_ezbase_cold_reclaimed`, so a restart only delays it. A block that comes back keeps the `archived_at` it left with, so the hot table owes nothing new. An indexes.json change re-reads blocks that are away and rebuilds their local index (`rekeyArctic`). See `docs/ARCTIC.md`
- **Aggregation** — `POST .../aggregate`: `groupBy` + `count`/`countDistinct`/`sum`/`avg`/`min`/`max`, `having`, ordering; runs in Postgres under a 15s statement timeout
- **Multi-database** — multiple isolated databases per instance, each a Postgres schema (`db_*`), created on an admin's first write
- **Per-collection tables** — each collection gets its own `col_<name>` Postgres table with only a primary key; declared indexes are btrees on its JSON expressions
- **Auth** — BetterAuth (email/password, OAuth). Console → Auth for public URL + providers (`/data/auth.json`) and a users table (email, UID, provider, created, last signed in). Per-collection permissions, claims, user management. Password reset (SMTP optional), rate limiting.
- **Rules** — Declarative `rules.json` for per-collection access control + claim-based document filters (replaces `_ezbase_config` Postgres table)
- **File Storage** — upload/download/delete files via REST, stored on disk (Docker volume), metadata in Postgres (`_ezbase_files`), bucket permissions via `rules.json`
- **Backups** — streaming tar.gz backups (JSONL per collection + manifest + auth + storage + rules), granular restore (per database/collection/part), query-filtered restore (`where` + time bounds), conflict modes (replace/skip/error), `ez backup --stdout` piping for off-site — see `docs/BACKUPS.md`
- **Analytics** — built-in request analytics: every API call classified + aggregated into per-minute buckets (internal `_ezbase_metrics` table, 14-day retention), admin endpoints for summary/timeseries/live SSE feed, Activity page in console
- **Console** — React + Vite + Tailwind SPA: collections sidebar, Firebase-style path bar (click segments or type `collection/doc`), per-collection tabs — Documents (live table + document panel with edit/delete), Query (builder, SDK line, timing, rows read, index used, one-click declare), Indexes (declared/undeclared, size/reads, declare/remove, undeclared queries ranked by total time), Shapes (field types and presence, values, mixed-type issues with cleanup scripts, derived TypeScript) — plus Auth, Activity, Rules, Storage
- **SDK** — zero-dependency TypeScript client, works in Node/Bun/Deno/browsers
- **CLI** — `ez up`, `ez down`, `ez down --nuke`, `ez logs`, `ez backup`, `ez restore`, `ez fleet`
- **Fleet** — `fleet/`: one local page for every ezbase instance (Docker-discovered + `~/.ezbase/fleet.json`), health/version drift/traffic/errors/size/backups, per-instance console proxy with the admin key added server-side
- **Distribution setup** — Dockerfile (all-in-one image), GitHub Actions for npm + GHCR publishing

## What's not built yet

Meilisearch integration, gradual type system, relations, backup scheduling/console UI/S3 push (see `docs/BACKUPS.md` future phases), declarative rules (ezbase.json).

## Architecture

Monorepo: `server/`, `sdk/`, `console/`. Runs as a Docker Compose stack in development, single all-in-one Docker image for distribution.

| Component | Status |
|-----------|--------|
| **Runtime** | Bun + Hono |
| **Storage** | Per-collection tables (`col_*`) in per-database schemas (`db_*`) with JSONB + per-query-shape btree indexes |
| **Databases** | Multiple databases per instance, each a Postgres schema, created on an admin's first write |
| **Pub/sub** | Postgres LISTEN/NOTIFY |
| **Auth** | BetterAuth (sessions, email/password, OAuth providers) — shared across databases |
| **Files** | On-disk storage (Docker volume) + metadata in Postgres (`_ezbase_files`), bucket permissions via `rules.json` |
| **Search** | Not built (plan: Meilisearch) |

## Dev workflow

```bash
source setup.sh          # first time — adds `ez` to PATH
ez up                    # start the stack
ez down                  # stop (keep data)
ez down --nuke           # stop + wipe volumes
ez logs [service]        # tail logs
```

Verify: `curl http://localhost:7003/api/health`

## Key files

| File | Purpose |
|------|---------|
| `server/src/index.ts` | Entry point, mounts API at `/api` |
| `server/src/storage.ts` | File storage routes: upload, download, list, delete, head |
| `server/src/backups.ts` | Backup/restore engine: streaming tar.gz create, list/download/delete, filtered restore |
| `server/src/analytics.ts` | Request analytics: classification middleware, minute-bucket aggregation, summary/timeseries/live endpoints |
| `server/src/routes.ts` | CRUD, SSE |
| `server/src/indexes.ts` | indexes.json load/watch/sync (build declared, drop the rest), query-shape matching for `X-Ezbase-Index`, unserved-query recording, `/api/indexes` status + suggested file |
| `server/src/query.ts` | Query + aggregate SQL, `in` subqueries |
| `server/src/cold.ts` | Cold storage: cold.json load/watch, archiver and restorer, cold-aware reads (`coldQuery`, `mergePage`, `readDoc`), cold rows in writes, backups, status |
| `server/src/arctic.ts` | The arctic destination: settings, encryption, object writes and range reads |
| `server/src/coldblocks.ts` | Cold block format: packing rows into pieces with a dictionary, unpacking, and the exact filter/order rules `mergePage` uses |
| `server/src/shapes.ts` | Collection shape analysis: sampled field walk in Postgres, issues, cleanup scripts, derived TypeScript |
| `server/src/auth.ts` | BetterAuth instance + `/me` + user management + auth settings |
| `server/src/auth-settings.ts` | `/data/auth.json` — public URL + OAuth providers (console) |
| `server/src/middleware.ts` | Auth extraction (BetterAuth sessions + claims), permission checks via rules |
| `server/src/rules.ts` | Rules engine: load/watch/validate rules.json, resolve filters, API routes, legacy compat |
| `server/src/db.ts` | Postgres connection, `ensureCollection()`, schema init |
| `server/patches/` | Two fixes to postgres.js 3.4.8, applied by `bun install`: a query waits for the first free connection, never behind another request's query; and a `sql.reserve()` waiting in line keeps its place when a connection closes, instead of being lost. Changing the `postgres` version drops both |
| `server/src/pubsub.ts` | Postgres LISTEN/NOTIFY for real-time |
| `sdk/src/index.ts` | Client SDK |
| `console/` | React + Vite admin dashboard |
| `Dockerfile` | All-in-one production image |
| `docker-compose.yml` | Dev stack (postgres, server, console, nginx) |
| `fleet/` | Local control panel for every instance (`ez fleet` → http://ezbase.localhost:7490); remote instances in `~/.ezbase/fleet.json` |

## API (all under `/api`)

Legacy routes (`/api/collections/...`) target the `default` database. Named database routes use `/api/db/:database/collections/...`.

| Method | Path | Description |
|--------|------|-------------|
| GET | `/health` | Health check |
| GET | `/databases` | List database names (admin) |
| DELETE | `/db/:database` | Delete database (admin, cannot delete `default`) |
| GET | `/collections` | List collection names the caller can read (default db) |
| POST | `/collections/:col` | Create document (default db) |
| GET | `/collections/:col` | List/query documents (default db; `?fields=name,status`) |
| POST | `/collections/:col/aggregate` | Group + summarize documents (read permission, default db) |
| GET | `/collections/:col/shapes` | Fields, types, values, distinct shapes, issues + cleanup scripts, derived TypeScript (admin, `?by=field`) |
| GET | `/collections/:col/indexes` | Every index on the collection: kind, fields, size, reads; declared entries; undeclared query shapes by total time (admin) |
| GET | `/cold` | cold.json + every declared or cold-holding collection: hot/cold rows and bytes, conflicts, state (admin) |
| PUT | `/cold` | Replace cold.json; `{ "collections": {} }` brings every row back hot (admin, 409 if read-only) |
| PUT | `/cold/collections/:col` | `{ "afterDays": n, "arcticAfterDays"?: m }` (`null` takes it out, absent keeps it) or `{ "afterDays": null }` (back hot) (admin) |
| PUT | `/cold/destination` | Test and save the arctic destination; the first answer holds the encryption key (admin, 409 if rows are away and it names another place) |
| DELETE | `/cold/destination` | Forget the destination and its key (admin, 409 while rows are away) |
| GET | `/indexes/suggested` | A complete indexes.json to start from (admin) |
| PUT | `/indexes/collections/:col` | Replace one collection's declared indexes in indexes.json (admin, 409 if read-only) |
| GET | `/collections/:col/:id` | Get document (default db) |
| PUT | `/collections/:col/:id` | Replace document (upsert, default db) |
| PATCH | `/collections/:col/:id` | Partial update (default db) |
| DELETE | `/collections/:col/:id` | Delete document (default db) |
| DELETE | `/collections/:col` | Delete every document matching `?where=` (admin, where required) → `{ deleted }` |
| GET | `/collections/:col/sse` | SSE (collection/query, default db) |
| GET | `/collections/:col/:id/sse` | SSE (document, default db) |
| GET | `/collections/:col/permissions` | Get permission level (legacy compat, admin) |
| PUT | `/collections/:col/permissions` | Set permission level (legacy compat, admin) |
| GET | `/storage` | List bucket names (admin) |
| POST | `/storage/:bucket` | Upload file, auto-generated path |
| POST | `/storage/:bucket/*path` | Upload file to specific path |
| GET | `/storage/:bucket` | List files in bucket |
| GET | `/storage/:bucket/*path` | Download file |
| DELETE | `/storage/:bucket/*path` | Delete file |
| HEAD | `/storage/:bucket/*path` | File metadata headers |
| POST | `/backups` | Create backup (admin; `{type?, database?, collection?}`) |
| GET | `/backups` | List backups with manifests (admin) |
| GET | `/backups/:name` | Download backup archive (admin, `latest` alias) |
| DELETE | `/backups/:name` | Delete backup (admin) |
| POST | `/backups/:name/restore` | Restore from server backup (admin, RestoreOptions body) |
| POST | `/restore` | Restore from uploaded tar.gz (admin, `?options=<json>`) |
| GET | `/analytics/summary` | Activity totals, per-op breakdown, top collections (admin, `?hours=`) |
| GET | `/analytics/timeseries` | Per-minute request buckets (admin, `?minutes=&database=&collection=`) |
| GET | `/analytics/live` | Live request feed via SSE (admin) |
| GET | `/rules` | Get rules.json + readonly flag (admin) |
| PUT | `/rules` | Replace entire rules.json (admin, 409 if readonly) |
| PUT | `/rules/collections/:col` | Update single collection rule (admin, 409 if readonly) |
| * | `/db/:database/collections/...` | All collection routes for named database |
| POST | `/auth/sign-up/email` | Register (BetterAuth) |
| POST | `/auth/sign-in/email` | Login (BetterAuth) |
| POST | `/auth/sign-out` | Logout (BetterAuth) |
| GET | `/auth/me` | Current user (includes role + claims) |
| GET | `/auth/providers` | List enabled OAuth providers |
| GET | `/auth/settings` | Auth config for console (admin) |
| PUT | `/auth/settings` | Save public URL + providers (admin) |
| GET | `/auth/users` | List users (admin, `?limit=&offset=`; includes `providers`, `lastLogin`) |
| GET | `/auth/users/:id` | Get user by ID (admin) |
| PUT | `/auth/users/:id/role` | Set user role (admin) |
| PUT | `/auth/users/:id/claims` | Replace user claims (admin) |
| PATCH | `/auth/users/:id/claims` | Merge user claims (admin, null deletes key) |
| PUT | `/auth/users/:id/password` | Set user password (admin, revokes sessions) |
| POST | `/auth/request-password-reset` | Email reset link (or log it if no SMTP) |
| POST | `/auth/reset-password` | Complete reset with token |
| POST | `/auth/change-password` | Change own password (authenticated) |
| DELETE | `/auth/users/:id` | Delete user + sessions (admin) |
| POST | `/auth/sign-in/social` | OAuth redirect (BetterAuth) |
| GET | `/auth/callback/:provider` | OAuth callback (BetterAuth) |

## Database

Collection and database names keep their case (`bookingFormVisits`). Hand-built SQL must name tables and schemas through `qualifiedTableName` / `schemaName` (quoted) or `qualifiedTable` (postgres.js helper); never interpolate `db_${database}.col_${collection}` yourself. CI fails on that pattern.


Each database is a Postgres schema (`db_<name>`), holding `_ezbase_cold`, `_ezbase_cold_conflicts` and `_ezbase_cold_reclaimed` once a collection in it has cold rows, and `_ezbase_arctic` once rows have gone to the arctic destination. Per-collection tables within each schema: `db_<name>.col_<col>(id TEXT PK, data JSONB, created_at BIGINT, updated_at BIGINT)` with only a primary key; every other index comes from `indexes.json` (btrees on `data->'field'` expressions, or `created_at`/`updated_at`). Auth managed by BetterAuth in the `public` schema (`user`, `session`, `account`, `verification` tables), shared across all databases. Users have `role` (TEXT, default `"user"`) and `claims` (TEXT, default `"{}"` — serialized JSON) columns.

Collection permissions are defined in `/data/rules.json` (one file per instance, covers all databases). Format:

Fresh instances default to `{"default":"admin"}`: every client-visible collection and bucket must be explicitly configured. Reads never create schemas, tables, or indexes; named databases are created only by an admin write. Rule filters are enforced on writes too: creates auto-stamp missing single-value filter fields (owner's `userId` etc.) and reject mismatches; PATCH cannot move a doc out of the caller's filter scope.

Collection rules are an access whitelist, not schema declarations. They create no table and define no fields. The first permitted POST/PUT still creates a collection automatically; admin SDK writes can create any collection without a rule. Avoid a broad `default: "authenticated"`, which would let one signed-in caller manufacture unlimited collection names.

```json
{
  "default": "admin",
  "collections": {
    "feed": { "read": "public", "write": "authenticated" },
    "profiles": { "read": "public", "write": "owner" },
    "reports": {
      "read": { "access": "role:mover", "filter": { "orgId": "claims.orgIds" } },
      "write": "admin"
    },
    "user_notes": { "access": "authenticated", "filter": { "userId": "auth.id" } },
    "admin_dashboard": "admin",
    "public_feed": "public"
  },
  "buckets": {
    "avatars": { "read": "public", "write": "authenticated" },
    "documents": "owner",
    "public_assets": "public"
  }
}
```

Collections support **separate read/write permissions**. `read` and `write` each accept a string level or `{ access, filter? }` object. Write covers create, update, and delete. A plain string (e.g. `"authenticated"`) is shorthand that applies to both read and write. If only `read` or `write` is specified, the other falls back to `default`. `default` also supports `{ "read": "public", "write": "authenticated" }`.

Permission levels: `public`, `authenticated`, `admin`, `owner` (sugar for `{ access: "authenticated", filter: { userId: "auth.id" } }`), `role:<name>` (requires matching role). Filter maps doc fields to auth context (`auth.id` = user ID, `claims.*` = claim values). Array claims use SQL `ANY()`, multiple filter keys are AND'd.

## Releasing

Automatic on merge to master, using a simple two-part release sequence (`1.8` → `1.9` → `1.10`). GitHub Actions detect what changed:
- `sdk/**` changed → increments the middle component of npm's latest `@ezwrld/ezbase`, publishes it, tags `sdk-vX.Y.0` (npm requires three-part semver; patch stays 0). The bump is not committed back (master is protected), so `sdk/package.json` can trail npm.
- `server/**`, `console/**`, `nginx/**`, `docker/**`, `Dockerfile` changed → increments the image tag's right-hand number, pushes to GHCR as `ghcr.io/ezwrld/ezbase`, tags `vX.Y`

**Every PR runs `.github/upgrade-check.sh`** in the Release gate: it seeds the latest published image (capitalized collection, 12,500 rows, 2.2 MB document, a user with claims, a stored file, a backup), boots the PR's image on the same volume, and fails unless every count, read, sign-in, file, and old-backup restore survives. Run it locally with `docker build -t ezbase:ci . && .github/upgrade-check.sh`.

**Every PR runs `.github/prod-check.sh`** in the Release gate: the PR's image in a 4 GiB container (Aura prod's `mem_limit`) with 45k games of ~110 KB and 850k player lines under Aura's declared indexes, a forced ANALYZE, the leaders aggregate over 180 games, then 10 minutes of Aura's backfill write rate under its heaviest list reads, with autovacuum analyzing the games table. It fails on an ANALYZE over 512 MB, a postgres process or the API over its budget, any OOM kill, or the leaders query leaving its index. **A release headed for Aura prod also runs it locally against Aura dev's real games and player lines** (dump commands at the top of the script) before Aura upgrades: `docker build -t ezbase:ci . && .github/prod-check.sh ezbase:ci 30 games.dump player_game_stats.dump`.

**Every release PR must add a `CHANGELOG.md` entry** — `## vX.Y — date` matching the version the workflow will mint (increment the right-hand integer: `1.9` → `1.10`). Required sections: **Upgrade considerations** ("None." if none) and **Agent prompt** (copy-paste for consuming apps: pin the new image, health check, SDK pin, anything they must change). Compatibility changes are explained there; they do not change the two-part numbering scheme.

The image workflow (`publish-image.yml`) increments the right-hand version number, pushes `ghcr.io/ezwrld/ezbase:X.Y`, tags `vX.Y`, and creates the GitHub Release from that CHANGELOG section. `/api/health` reports the version baked in at image build.

**Do not tell consuming apps to upgrade until that workflow is green** and `gh release view vX.Y` exists. Then they only need: “update ezbase” + the Agent prompt.

Controlling versions explicitly:
- **Image**: run the "Publish Docker image" workflow manually (workflow_dispatch) with an exact `version` input (e.g. `1.0`) — it builds, tags `v1.0`, and future merges auto-bump from there.
- **SDK**: set `sdk/package.json` to any unpublished version and the workflow publishes it as-is; otherwise it bumps minor from npm's latest.
