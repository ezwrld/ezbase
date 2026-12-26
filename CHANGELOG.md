# Changelog

Patch notes and upgrade considerations for every ezbase release. **Agents: this is the file to read when you detect a version difference** — compare your instance's version (`GET /api/health` → `{ version }`) against the entries below before upgrading.

**The versioning promise:**

- Image releases use a simple two-part sequence: `v1.8`, `v1.9`, `v1.10`, `v1.11`, and so on. The right-hand number increments for every release; it is not semantic versioning.
- npm still requires three parts, so matching SDK versions use a trailing `.0` when applicable.
- Compatibility or behavior changes are called out in that release's **Upgrade considerations** instead of being encoded in the version number.
- Every entry has an **Upgrade considerations** section — "none" means none — and an **Agent prompt** so consuming apps can be told “update ezbase” without a custom brief.

Pin a release tag (`ghcr.io/ezwrld/ezbase:1.17`) to control when you take upgrades; `:latest` tracks the newest release.

---

## v1.34 — unreleased

Rows that cold storage has packed can move on to an S3-compatible bucket, rented or your own, encrypted before they leave. The same queries return the same rows. About 10 bytes per row stay on ezbase's disk, where 1.33 keeps 105. It is off until an admin sets a destination and a collection in `cold.json` asks for it.

### Added
- **Arctic storage.** `arcticAfterDays` beside `afterDays` in `cold.json` sends a collection's cold blocks to the instance's destination, set once with `PUT /api/cold/destination`. ezbase writes each block, reads it back and compares it before it drops the local copy, so a crash at any point loses no row. A read fetches only the pieces of about 64 rows it needs, by byte range. See `docs/ARCTIC.md`.
- **Encryption.** Every piece is sealed with AES-256-GCM and bound to its object and position, so a changed, swapped or cut object gives a 503 and never a wrong row. The first `PUT /api/cold/destination` returns the key, once.
- **When the destination is down,** a read, `PATCH` or backup that needs it answers 503 with the reason. Every other read goes on, and saves never wait for it.
- **Copies of a volume are safe.** ezbase never deletes or overwrites a block's object, so two instances started from copies of one `/data` can both move, change and bring back rows.
- `GET /api/cold` shows the destination and, per collection, the rows, blocks and bytes that are away. `Server-Timing` adds `arctic;desc="N requests, B bytes"` to a read that used the destination.
- **Documents tab.** The console shows a collection's hot, cold and arctic rows, the disk each takes on this server, the size in the bucket, and "Arctic after N days" beside "Cold after N days". Turning cold storage off counts the arctic rows among those that come back hot. The destination and `arcticAfterDays` are still set through the API or `cold.json`.
- `GET /api/collections/:col/stats` adds `arctic` and `arcticAfterDays`, and its `count` includes rows that are away.

### Changed
- **The document count stays right while rows come back hot.** `/stats` and the Documents tab counted packed rows as they were when the restore began, so rows already back were counted twice until it ended. They now read the block tables on every request. While blocks are being packed or restored the count can still be off by at most one block, 4,096 rows, for as long as that block takes.
- **Recent lists keep their time while blocks are written.** A list that touches no cold row was run a second time when a block happened to be written during it. It now runs once.

### Measured
15.6 million real documents, 7.9 million of them old, on one Mac. The 20 ms network is simulated; a rented bucket has not been measured yet.

| Typical / slowest 5%, ms | Cold | Arctic, no network delay | Arctic, 20 ms simulated |
|---|---|---|---|
| One old row by id | 1.6 / 3.4 | 2.6 / 4.9 | 27 / 35 |
| Old rows by a declared field | 3.5 / 92 | 5.1 / 109 | 35 / 257 |
| Recent rows, replayed production reads | 4.2 / 61 | 4.2 / 62 | 3.9 / 57 |

An old row takes 10.5 bytes on ezbase's disk and 51 at the destination, against 105 cold. While all 1,920 blocks moved out under a production write load, lists of the newest 10,000 rows took 59.4 / 69.8 ms, against 60.6 / 71.3 and 59.5 / 67.7 with nothing moving, and saves took 0.7 / 3.3 ms, against 1.0 / 3.5 and 0.7 / 3.1.

### Upgrade considerations
- Nothing turns arctic storage on. Without a destination and `arcticAfterDays`, cold storage works as in 1.33, and so does an instance without `cold.json`.
- **Save the key.** It is in the first answer to `PUT /api/cold/destination` and in no later one. If the `/data` volume is lost, the rows that are away can only be read with that key or from an ezbase backup.
- **A copy of the `/data` volume does not contain the rows that are away.** An ezbase backup does; it fetches every one of them, so it needs the destination and takes as long as the network needs.
- **ezbase never deletes its objects.** Rows that came back or were deleted stay in the bucket, encrypted, until you delete the instance's folder. If a deleted row must be gone everywhere, bring the collection back, delete the folder and set the destination again for a new key.
- **Restoring a backup needs disk space for every old row.** Rows that were away or cold come back hot, at full size: 1,925 bytes each in the measured collection, where 10.5 stay here while they are away. They shrink again only after the new instance has packed and moved them. `gunzip -c backup.tar.gz | wc -c` is a good estimate: 10.5 GB of documents restored to an 8.9 GB table and 2.3 GB of indexes.
- **1.33 and older cannot read rows that are away.** To go back, bring them back first and wait until `arctic.rows` is 0.
- Reads of rows that are away cost a network round trip or more. A get by id makes 2 requests. A read across many blocks makes hundreds, so keep `arcticAfterDays` past the age the app lists or aggregates.
- After a move ezbase vacuums the table that held the blocks and rebuilds its indexes when they hold more than twice what they need, so that disk comes back. The hot table's file keeps its size, as in 1.33. A restart only delays this work: a row named `_ezbase_cold` in `_ezbase_cold_reclaimed` says it is done.
- Rows that come back from the destination to cold storage start no vacuum or index rebuild of the hot table.
- Code that compares `state` from `GET /api/cold` can now also see `moving to arctic`, `bringing back from arctic`, `waiting for destination`, `destination unreachable` and `destination error`.
- A change to the collection's declared `equals` or `orderedBy` fields makes ezbase read every block that is away once more.

### Agent prompt
```
Update this project to ezbase 1.34 (image ghcr.io/ezwrld/ezbase:1.34). GET {ezbase}/api/health must report "1.34". The SDK is unchanged; nothing to change in the app or rules.json.
Don't go back to an older image while rows are away: bring them back first (UNDO below).

Rows only leave the disk if you do the steps below. Do them only if the person running this project asked for arctic storage and gave you a bucket: on dev first, and on production only with their separate go.
market_quotes, 30 and 90 days are the example; replace them with this project's collection and ages.

TURN ON
1. The collection must already be in cold storage and done packing: GET $EZBASE/api/cold shows its cold.rows and state null. If it isn't, follow the 1.29 prompt first.
2. Take a backup, copy it off the machine, and write down the row count: GET $EZBASE/api/collections/market_quotes/stats -> count.
3. Use a bucket that nothing else writes to, with an access key limited to that bucket. The endpoint must be https unless it is on a private network.
   curl -X PUT -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' \
     $EZBASE/api/cold/destination -d '{"endpoint":"https://…","bucket":"…","region":"…","accessKeyId":"…","secretAccessKey":"…"}'
   The answer contains "key". Give it to the person running this project to keep somewhere safe, before step 4. It is not shown again.
4. Pick arcticAfterDays past the age this app lists or aggregates in one request, because each block such a read touches is a request over the network.
   curl -X PUT -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' \
     $EZBASE/api/cold/collections/market_quotes -d '{"afterDays": 30, "arcticAfterDays": 90}'
   If /data/cold.json is mounted read-only the call returns 409; edit the mounted file instead.

WATCH
- curl -s -H "Authorization: Bearer $ADMIN_KEY" $EZBASE/api/cold
  state shows "moving to arctic", then "vacuuming", "rebuilding indexes" if the indexes shrank enough, then null. arctic.rows rises and cold.rows falls.
  "destination unreachable" or "destination error" means nothing moves until it answers again; the server log has the reason.
- When it finishes, /stats count must equal the count from step 2 plus rows created and minus rows deleted since.
- Compare the app's save and read times with the hour before. Server-Timing shows arctic;desc="N requests, B bytes" on each read that went to the destination.
- Check that the app shows an error it can live with when a read of old rows returns 503.
- Back up with ezbase backups. A snapshot of the /data volume doesn't contain the rows that are away.
- Keep room to restore one. Every row that is away or cold comes back hot: about as many bytes as `gunzip -c backup.tar.gz | wc -c` counts. If the server's disk can't hold that, tell the person running this project.

UNDO
- Back to cold storage on this disk: the same call with -d '{"afterDays": 30, "arcticAfterDays": null}'. All the way hot: -d '{"afterDays": null}'.
  Wait for arctic.rows 0. Reads stay correct throughout.
- Before running an older image: arctic.rows 0 for 1.29 to 1.33, cold.rows 0 as well for anything older.
- Then DELETE $EZBASE/api/cold/destination, and empty the instance's folder in the bucket (destination.folder in GET /api/cold) once no instance made from a copy of this volume needs it.
```

---

## v1.33 — 2026-12-25

A restart near the end of a packing pass no longer skips the vacuum and index rebuild that give the packed rows' space back. `GET /api/cold` and the console now say when packing waits for a vacuum, vacuums or rebuilds indexes. This only affects projects that use cold storage (`cold.json`).

### Fixed
- **A restart late in a pass lost the vacuum and the index rebuild.** They run once at the end of a pass, and what they were owed was kept in memory only. After a restart with no row left that is a week past `afterDays`, there was no pass to finish, so neither ran: the indexes kept their size until a later pass packed at least a tenth of the collection. A restart during the vacuum or the rebuild lost them the same way. ezbase now records in Postgres which packed blocks they have covered. If any are not covered, they run about a minute after the start, and once they have finished they don't run again until more rows are packed.
- **An interrupted rebuild left a half-built index behind** (`..._ccnew` or `..._ccold`), which took space and was never used. The next rebuild drops it first. A rebuild that loses its database connection is tried again within about an hour.
- `state` in `GET /api/cold` said `archiving` while packing stood aside for a vacuum, and `null` during its own vacuum and rebuild. It now says `waiting for vacuum`, `vacuuming` and `rebuilding indexes`, and the Documents tab shows the same.
- The command in the 1.31 entry that lists slow single-document reads found nothing on an instance served under a path (`https://host/some/path/api`). It is corrected there.

### Measured
131,423 real market quotes in a container on one Mac, 110,592 of them packed, the container killed when no row a week past `afterDays` was left.

| | Before the kill | 1.32, after the restart | 1.33, after the restart |
|---|---|---|---|
| Indexes | 59.2 MB | 59.2 MB, nothing ran | 6.9 MB |

The result was the same with a second kill during the vacuum, one during the rebuild, and a rebuild whose connection was cut. Row count and the hash over every row did not change, and the next restart did no work.

### Upgrade considerations
- **Each collection that already has packed rows is vacuumed once after the upgrade, and its indexes are rebuilt if at least a tenth of its rows are packed.** Older versions kept no record, so this happens even if a pass finished normally. It starts about a minute after the start, or at the end of the pass if one is under way. The vacuum runs at autovacuum's pace and reads and writes go on during both. Rebuilding an index needs free disk for the new copy until the old one is dropped.
- Code that compares `state` from `GET /api/cold` can now see the three new values.
- Going back to 1.32 needs nothing: it ignores the new table `_ezbase_cold_reclaimed`.

### Agent prompt
```
Update this project to ezbase 1.33 (image ghcr.io/ezwrld/ezbase:1.33). GET {ezbase}/api/health must report "1.33". The SDK is unchanged; nothing to change in the app, indexes.json, cold.json or rules.json.
If this instance has no cold.json and no packed rows, that is all.

If it packs rows into cold storage:
1. Before the update, write down the size of each packed collection's indexes (for a database other than default, use db_<database>):
docker exec <ezbase container> psql postgresql://ezbase:ezbase@localhost:5432/ezbase -c "select pg_size_pretty(pg_indexes_size('db_default.\"col_<collection>\"'))"
2. You can update in the middle of a pass. Follow "state" with:
curl -s {ezbase}/api/cold -H "Authorization: Bearer <admin key>"
If rows a week past afterDays are still hot, "state" returns to "archiving" and the vacuum and rebuild follow when the pass ends. Otherwise "state" goes to "vacuuming" about a minute after the start, then to "rebuilding indexes" if at least a tenth of the rows are packed, then to null. On a big collection this can take a long time.
3. When it is done, the log has the index sizes before and after:
docker exec <ezbase container> grep -ah "ezbase: rebuilt" /var/log/supervisor/server.log
and this lists every collection it has covered:
docker exec <ezbase container> psql postgresql://ezbase:ezbase@localhost:5432/ezbase -c "select * from db_default._ezbase_cold_reclaimed"
If the log says "ezbase: rebuilding ... failed" instead, report that line.
```

---

## v1.32 — 2026-12-25

A read of a packed row, a packing pass or its vacuum no longer waits forever for a database connection. This only affects projects that use cold storage (`cold.json`).

### Fixed
- **A request for packed rows could hang for a minute and then fail with a 502, and packing could stop until a restart.** Reading packed rows, running a packing pass and vacuuming after it each take one of ezbase's 50 connections to Postgres for themselves, and wait in line when all 50 are busy. Each connection is replaced after 30 to 60 minutes. When one was replaced while such a request was first in line, the Postgres driver (postgres.js) took the request off the line and forgot it. A read got no answer until the 60-second limit. A packing pass has no such limit: it waited until the container was restarted, and no collection was packed in the meantime. Nothing was logged and no data was lost. It takes all 50 connections busy at the moment one is replaced, so it was rare. Now the request keeps its place and gets the new connection.
- When Postgres refused or dropped connections while such requests were waiting, some were also forgotten, and a connection that had died could be handed to the next one in line. Requests now either get a working connection or fail with an error.
- Both fixes are in the driver patch in `server/patches/`, next to the one from 1.31.

### Measured
1.31 and 1.32 in containers of 1 GiB on one Mac, over HTTP. The pool was cut from 50 connections to 4, each replaced after a second instead of 30 to 60 minutes, so that what is rare happens all the time.

| Three runs of each | 1.31 | 1.32 |
|---|---|---|
| 40 clients reading packed rows for 35 s, 10 reading other rows, a packing pass in the middle: clients left without an answer | 39, 40 and 40 | 0, 0 and 0 |
| Packing passes one after another for a minute, under slower queries | stuck for good in 1 run of 3 | 22 passes, none stuck |

### Upgrade considerations
- None. Data, API, SDK and config files are unchanged, and going back to 1.31 needs nothing either.
- Without `cold.json`, and with no rows still packed, nothing changes.

### Agent prompt
```
Update this project to ezbase 1.32 (image ghcr.io/ezwrld/ezbase:1.32). GET {ezbase}/api/health must report "1.32". The SDK is unchanged; nothing to change in the app, indexes.json, cold.json or rules.json.

This release only matters if the project uses cold storage (a cold.json on the instance). What you could have noticed before: now and then a request that reads packed rows failed with a 502 after 60 seconds, or packing stopped and did not start again until the container was restarted.

To see whether packing is stuck, run this twice, a few minutes apart, before the update:
curl -s {ezbase}/api/cold -H "Authorization: Bearer <admin key>"
Every collection in cold.json is checked about once an hour, and "lastPass" is the time (in milliseconds) its last check finished, or null if none has since the container started. Packing is stuck if the container has been up for hours, no collection's "lastPass" is from the last two hours, and the "hot" and "cold" row counts are the same in both answers.

The update restarts the container, and packing starts again by itself about a minute later. Run the same command an hour or two after the update: every collection should have a "lastPass" from after the update, unless its "state" says it is waiting for an index or a long pass is still moving rows.
```

---

## v1.31 — 2026-12-25

A slow query no longer holds up unrelated requests. While all 50 database connections are busy, a new query waits for the first one that comes free. Before, it could be tied to one particular slow query and wait for that to finish.

### Fixed
- **Reads of one record took as long as the slowest query running.** ezbase keeps 50 connections to Postgres. When all 50 were in use for a moment, its Postgres driver (postgres.js) sent the next query down the connection that had been busy longest, behind whatever ran there. A 7-second `/stats` call could make a read of one record in another collection take 7 seconds, while the other 49 connections came free within milliseconds. A connection that came free also took several waiting queries at once, so one slow query among them held up the rest. Now each waiting query goes to the next free connection, one at a time, in the order they arrived.
- The fix is a small patch to the driver in `server/patches/`, with `postgres` pinned to 3.4.8. Transactions still send their statements without waiting for each reply.

### Measured
1.30 and 1.31 in containers of 1 GiB and 4 CPUs on one Mac, over HTTP. Slow `/stats` calls ran alongside reads of single records in another collection.

| Running alongside the reads | 1.30: reads over 1 s, slowest | 1.31: reads over 1 s, slowest |
|---|---|---|
| 1 slow query, 200 reads at once | 14 of 1,600, 6,050 ms | 0 of 1,600, 28 ms |
| 10 slow queries, 200 reads at once | 176 of 1,600, 6,063 ms | 0 of 1,600, 20 ms |
| 40 slow queries, 40 reads at once | 116 of 320, 6,085 ms | 0 of 320, 9 ms |
| All 50 connections slow, 5 of them freed after about 2 s, 40 reads at once | 242 of 320, 6,080 ms | 120 of 320, 2,068 ms |

With no slow query, each client sending its next request as soon as the last one returned:

| | 1.30 | 1.31 |
|---|---|---|
| Reads, 10 at once | 12,199/s, p99 2.0 ms | 14,428/s, p99 1.9 ms |
| Reads, 50 at once | 12,910/s, p99 6.2 ms | 14,738/s, p99 6.8 ms |
| Reads, 200 at once | 14,306/s, p50 12.8, p99 37 ms | 14,665/s, p50 11.9, **p99 80 ms** |
| Writes, 10 at once | 6,965/s, p99 2.7 ms | 8,707/s, p99 2.4 ms |
| Writes, 50 at once | 7,875/s, p99 10.1 ms | 10,584/s, p99 7.9 ms |
| Writes, 200 at once | 8,219/s, p99 40.8 ms | 10,788/s, p99 29.5 ms |

- **Reads at full speed with 200 clients have a longer tail.** About 1 read in 50 took 50 to 200 ms. The wait is in the image's nginx, which opens a new connection to the API for every request and is now the slowest part at around 14,600 reads/s. Below that limit there is no such tail: in bursts of 200 at 6,000 reads/s, p99 was 12 ms on 1.31 and 32 to 35 ms on 1.30.

### Upgrade considerations
- None. Data, API, SDK and config files are unchanged, and going back to 1.30 needs nothing either.
- A slow query is still slow, and a request still waits when all 50 connections are held by slow queries. It now waits for the first to finish.

### Agent prompt
```
Update this project to ezbase 1.31 (image ghcr.io/ezwrld/ezbase:1.31). GET {ezbase}/api/health must report "1.31". The SDK is unchanged; nothing to change in the app, indexes.json, cold.json or rules.json.

What you would have noticed before: now and then a read of one document took seconds, about as long as a slow request (such as /stats on a big collection) running at the same moment, and the same read was fast when repeated.

To check it, list the single-document reads that took a second or more. Run this before the update, because a new container starts with an empty log, and again after a day of normal traffic on 1.31:
docker exec <ezbase container> sh -c "grep -ahE -- '--> GET [^ ?]*/api/(db/[^/]+/)?collections/[^/ ?]+/[^/ ?]+ ' /var/log/supervisor/server.log* | grep -avE '/(stats|shapes|indexes|permissions|sse) ' | grep -avE '[0-9]ms *$' | sort | uniq -c | sort -rn | head -20"
The last column is the time in whole seconds. The log keeps the newest 500 MB or so.

After the update that list should be empty or nearly so. If slow reads remain, look at what Postgres is doing while one happens:
docker exec <ezbase container> psql postgresql://ezbase:ezbase@localhost:5432/ezbase -c "select state, now() - query_start as running, left(query, 100) from pg_stat_activity where state <> 'idle' order by 2 desc"
About 50 rows means every connection is held by a slow query: make those queries cheaper. Far fewer means the delay is somewhere else; report it with this output.
```

---

## v1.30 — 2026-12-25

Packing old rows no longer slows with every block packed. With caches warm it ran at 827 rows/s with 1,450 blocks packed and 742 with 3,200. After a restart or a vacuum it is slower for a while (see Measured).

### Fixed
- **Packing slowed as cold storage grew.** Before it packs a block, ezbase asks whether any of the rows is already packed. The in-memory filter answers that for all but a few dozen of the 4,096 ids, and those go to Postgres. From about 20 ids, Postgres took the index on the collection name instead of the one on ids, and opened the id list of every block packed so far. It does that on a connection's first five lookups and can then settle on a plan that uses the id index. Requests keep moving the packer to another connection, so on an instance with traffic nearly every block paid for it. The lookup can no longer use the collection index.
- The same lookup runs when documents are deleted by query, when a backup is restored over cold rows, and on every read or write of one cold row. The first two pass many ids and get the same fix.

### Measured
On 15.6M real market quotes in a 4 GiB container on one Mac, with 24 list reads a second alongside. Another server's disk and traffic will give another pace; measure your own.

| Blocks already packed | 1.29: time per block, share in the lookup | 1.29 pace | 1.30: time per block, share in the lookup | 1.30 pace |
|---|---|---|---|---|
| about 1,450 | 315 ms, 47% | 408 rows/s | 157 ms, 0.2% | 827 rows/s |
| about 3,050 on 1.29, 3,200 on 1.30 with caches warm | 609 ms, 76% | 211 rows/s | 165 ms, 0.2% | 742 rows/s |

- With almost nothing packed, and no reads alongside, 1.29 took 154 ms a block (842 rows/s) and 1.30 took 173 ms (787 rows/s).
- The 1.30 figure at 3,200 blocks is with the caches warm. After a restart or a vacuum, the first 30 or so blocks take 200 to 700 ms, until the index on packed ids (474 MB at 3,050 blocks) is back in memory. 1.29 has the same warm-up. A server that can't keep that index in memory will stay at the slower pace.
- **A whole pass is slower than the warm pace.** Over 13 minutes around 3,170 blocks, with one vacuum that stopped packing for 160 s and the slower blocks after it, 1.30 averaged 355 rows/s. A full first pass has not been timed. To estimate one, measure `cold.rows` over a few hours that include a vacuum; don't use the table.
- With 3,206 blocks packed, deleting 6,046 documents by query went from 68.6 s to 0.1 s, and restoring them from a backup from 29.5 s to 0.3 s.

### Upgrade considerations
- **Rows already packed by 1.29 need nothing.** Only the query changed; blocks are stored as before. A table with 12.5M rows packed by 1.29 gave the same row count, the same hash over every row and the same 898 API responses on 1.30.
- **Upgrading in the middle of a pass is safe.** 1.29 was stopped mid-pass at 3,049 blocks and 1.30 started on the same volume: the pass carried on from block 3,049, with no row lost and none both hot and cold. Killing 1.30 mid-pass gave the same result.
- **A pass starts only when a row is a week past `afterDays`.** This is unchanged from 1.27. If the restart comes when only the last week of old rows is still hot, the pass does not resume at once: those rows stay hot, and are packed with the next pass.
- Going back to 1.29 needs no change to the data either.

### Agent prompt
```
Update this project to ezbase 1.30 (image ghcr.io/ezwrld/ezbase:1.30). GET {ezbase}/api/health must report "1.30". The SDK is unchanged; nothing to change in the app, indexes.json, cold.json or rules.json.
If this instance has no cold.json, that is all.

If it packs rows into cold storage (GET {ezbase}/api/cold lists a collection):
1. Before the update, write down cold.rows from GET $EZBASE/api/cold and the count from GET $EZBASE/api/collections/<collection>/stats.
2. You can update while state is "archiving"; you don't need to wait for the pass or undo anything. Rows packed by 1.29 are used as they are.
3. After the update, /stats count must equal the count from step 1 plus rows created and minus rows deleted since. If a pass was running and rows a week past afterDays are still hot, state returns to "archiving" within a few minutes and cold.rows rises again.
4. Measure the pace over an hour: the rise in cold.rows divided by 3600. Compare hours that had no vacuum or restart: those should stay close as cold.rows grows. While Postgres vacuums the collection cold.rows stands still, and packing is slower for a few minutes after a vacuum or a restart.
```

---

## v1.29 — 2026-12-24

A read of old rows unpacks only the small pieces its rows are in, where 1.27 and 1.28 unpacked whole blocks of 4,096. Packing rows and bringing them back held up no save over 500 ms under a heavy write burst (see Measured). Cold storage is still off until an instance's `cold.json` asks for it.

### Fixed
- **Cold reads unpacked whole blocks.** 1.27 and 1.28 unzipped and parsed all 4,096 rows of every block that might hold a match, so reading one old row cost as much as reading 4,096. A block is now stored as pieces of about 64 rows, each compressed on its own against one 32 KB dictionary the block's pieces share. The block records which pieces hold each declared `equals` value, and each piece's range of `created`, `updated` and declared `orderedBy` values. A read unpacks the pieces its rows are in, starting with the ones that sort first, and stops when no other piece can change the page. A get by id unpacks one piece.
- **Cold list reads went through a temporary table.** A list read that filters and orders on strings, booleans and whole numbers is now merged with the hot rows in the server. Every other read, and every aggregate, still goes through Postgres.
- **Turning cold storage on or off held up saves.** On a copy of Aura's data under the write burst that follows a restart of their database, an early 1.29 build held 10,809 saves for 0.5–3 s in 15 minutes, against none with cold storage off. Each pause was a WAL fsync waiting behind other disk writes, with every save queued behind it. What changed:
  - Packing works about 3% of the time, and bringing rows back a tenth of it.
  - Bringing rows back commits 256 at a time. One commit per block wrote about 9.4 MB of WAL at once and held 1,984 of 722,041 saves for 0.5–1.5 s.
  - Moving rows waits while Postgres vacuums the collection or its blocks.
  - VACUUM, REINDEX and ANALYZE after a pass run on their own connection at autovacuum's pace, one collection at a time. On the shared pool, saves queued 18–97 s behind a REINDEX.
  - The block table's GIN indexes have no pending list (`fastupdate = off`). Cleaning it held up one insert in every few thousand for 2–3 s.
  - A save commits the hot row first, and only a new row then looks for a cold copy. The other order could deadlock with a restore and return a 500.
- **A row both hot and cold.** An interrupted restore on 1.27 or 1.28 could leave a row in a block and in the hot table, and reads returned it twice. Reads, aggregates and backups now use the hot copy, which is the newer one. Deleting the row removes both, and a restore keeps the hot copy and counts it.
- **Reads and saves that touch no old row** run exactly the hot query. The server keeps a filter of every cold row's id and declared values in memory, so it knows without asking that a game was never archived.

### Measured
4,150 of Aura's logged reads on a copy of their data (47.8M rows), median of 10 warm calls each, 1.28 with every row hot → 1.29 with rows older than 30 days cold. Every response held the same rows in the same order, apart from rows that tie on the order field.

| | p50 | p95 | slowest |
|---|---|---|---|
| reads touching no old rows (1,060) | 0.42 → 0.42 ms | 7.8 → 6.8 ms | 61 → 51 ms |
| reads touching old rows (3,090) | 0.46 → 1.27 ms | 7.0 → 6.0 ms | 102 → 66 ms |

Saves while cold storage was turned on and off for the copy's 15.6M `market_quotes`, 7.8M of them old enough to pack, under the write burst that follows a restart of Aura's database. Every save returned 200.

| | saves | over 500 ms | slowest |
|---|---|---|---|
| cold storage never on | 1,076,485 | 0 | 261 ms |
| turning off | 1,706,926 | 0 | 244 ms |
| turning on, from 2.9M rows already packed | 1,610,323 | 0 | 289 ms |

The turning-on run lasted 39 minutes, 29 of them the burst. It started with 2.9M rows already packed so that Postgres's vacuum of the table fell inside the burst: packing ran for about 8 minutes, waited 13 for the vacuum, and ran again for 7 before the burst ended. It packed 778,240 more rows in all, and stopped before the VACUUM and index rebuild that follow a finished pass. Those last ran under load on an earlier 1.29 build, at the steady rate and not in the burst: no save over 500 ms, the slowest 174 ms. The turning-off run was also an earlier build, before bringing rows back paused for a vacuum.

The slowest read of old rows took 1,239 ms while cold storage was being turned on and 532 ms while it was being turned off. With cold storage never on, the slowest took 1,569 ms under the same burst.

| disk per row of `market_quotes` | data | indexes | total |
|---|---|---|---|
| hot | 1,532 bytes | 393 bytes | 1,925 bytes |
| cold | 62 bytes | 42 bytes | 105 bytes |

### Added
- `conflicts: { rows, last }` per collection in `GET /api/cold`: rows a restore found already hot with a different version, and when. It survives restarts.
- `Server-Timing` on a cold list read or aggregate adds the pieces opened: `cold;dur=…;desc="N blocks, M rows, P pieces"`.

### Upgrade considerations
- Nothing turns cold storage on. Without `/data/cold.json` no row moves.
- **Turn it on away from restarts and bulk writes.** Packing adds disk writes of its own to whatever the instance is already writing.
- **Blocks written by 1.27 or 1.28 stay readable.** They have no pieces, so a read unpacks them whole, as before. ezbase repacks them in the background once the collection's `{ "orderedBy": "created" }` index is built (`GET /api/cold` shows `rekeying`), and repacks one at once when a row in it is written.
- **1.27 and 1.28 cannot read blocks written by 1.29.** To go back to one of them, bring every row back hot first and wait for `cold.rows` 0.
- On an instance that already holds cold rows, the first boot adds two columns to `_ezbase_cold`, creates `_ezbase_cold_conflicts`, turns off `fastupdate` on the block table's GIN indexes and flushes their pending lists. That takes seconds.
- **Packing does not shrink the table's file.** Postgres reuses the freed space for new rows, so the file stops growing. The collection's indexes are rebuilt smaller, which does give disk back. On the copy, `market_quotes` kept its 24 GB file and its indexes went from 6.2 GB to 2.7 GB.
- Moving rows is slower than on 1.28, so saves keep going. Packing ran at 440 rows/s under the burst and 580 at the steady rate after it, but it slowed with every block packed, so the 4 to 5 hours first estimated here for the copy's 7.8M old rows was wrong. 1.30 fixes that and has measured paces. Bringing them back took 84 minutes.
- Reads of old rows cost more at the median: a get by id went from 0.3 to 0.6 ms. A block's rows are sorted by the collection's most-declared `equals` field, so reads by another field open more pieces: old quotes by `marketId` went from 5.5 to 9.2 ms, and from 2.7 to 10.9 ms when some of the rows were still hot. An hour of old rows by `created` range went from 15.8 to 27 ms, 66 ms at the slowest.
- While rows are being brought back, `GET /collections/:col/stats` can count up to 4,096 of them twice. Lists and aggregates count each row once.

### Agent prompt
```
Update this project to ezbase 1.29 (image ghcr.io/ezwrld/ezbase:1.29). GET {ezbase}/api/health must report "1.29". The SDK is unchanged; nothing to change in the app or rules.json.
If GET {ezbase}/api/cold shows cold rows from 1.27 or 1.28, they stay readable and are repacked in the background ("rekeying"). Don't go back to an older image once 1.29 has run: bring every row back hot first (UNDO below).

Rows only go cold if you do the steps below. Do them only if the person running this project asked for cold storage: on dev first, and on production only with their separate go.
market_quotes and 30 days are the example; replace them with this project's collection and age.

TURN ON
1. Take a backup, and write down the row count: GET $EZBASE/api/collections/market_quotes/stats -> count.
2. indexes.json must declare {"orderedBy": "created"} for the collection, and GET $EZBASE/api/collections/market_quotes/indexes must show it built.
3. curl -X PUT -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' \
     $EZBASE/api/cold/collections/market_quotes -d '{"afterDays": 30}'
   If /data/cold.json is mounted read-only the call returns 409; edit the mounted file instead.

WATCH
- curl -s -H "Authorization: Bearer $ADMIN_KEY" $EZBASE/api/cold
  state goes to "archiving", then null when the pass is done. cold.rows rises as rows are packed.
  "waiting for index" means step 2 is not done. "paused: disk full" means free some disk.
  Packing is slow on purpose, and on 1.29 it gets slower with every block packed. 1.30 fixes that; its entry has measured paces.
  cold.rows stands still while Postgres vacuums the collection; that is expected. After the pass, a VACUUM and an index rebuild run for a few more minutes. Those two have not been tested during a write burst and might make saves wait in one, so hold off on restarts and bulk loads until they finish.
- Compare save and read times with the hour before. If they are worse than you can accept, undo.
- A restart loses nothing at any point; the pass carries on where it stopped.
- Queries need no change. Server-Timing shows cold;desc="N blocks, M rows, P pieces" when a read opened cold rows.
- When it finishes, /stats count must equal the count from step 1 plus rows created and minus rows deleted since.

UNDO
- curl -X PUT -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' \
    $EZBASE/api/cold/collections/market_quotes -d '{"afterDays": null}'
  state shows "restoring" until cold.rows is 0. On a copy of Aura's data 7.8M rows took 84 minutes.
  Reads stay correct throughout. Before running an older image, wait for cold.rows 0 on every collection.
```

---

## v1.28 — 2026-12-08

ANALYZE on a collection of big documents stays under 200 MB, where 1.22 through 1.27 needed 3.5 GB and got Aura prod's ezbase OOM-killed twice, and list reads hold a third to half of the API memory they did.

### Fixed
- **ANALYZE memory on big documents.** 1.22 added one `CREATE STATISTICS` object per declared equality field so long `in` lists use their index. Postgres builds each object from every row ANALYZE samples and holds all of them detoasted until it finishes (`make_build_data`), and it samples 300 rows per point of statistics target: 30,000 rows at the default of 100. On Aura's games (45k rows of ~114 KB) that is 3.4 GB per object, nine objects in a row; autovacuum ran it about every 40 minutes and the 4 GiB container's OOM killer ended it at 22:25 and 23:20 UTC on Dec 7. A table with statistics objects now gets the statistics target that keeps one object's sample under 128 MB, measured from its average document size: 3 for Aura's games (900 sampled rows), the default for collections of small documents like player_game_stats. It is set on the table's columns, its index expressions and its statistics objects, because the sample is as large as the largest of them, so autovacuum and manual ANALYZE both stay inside it. ezbase re-measures every hour as documents grow, and right after a restore fills a collection. Tables whose default 30,000-row sample already fits in 128 MB keep the default. On a 4 GiB copy of Aura dev's real games, a manual ANALYZE went from 3,552 MB peak and 125 s to 171 MB and 3.5 s, and autovacuum's ANALYZE under Aura's backfill traffic from 3,414 MB in one process to 75 MB. Replaying that traffic for 20 minutes on 1.26 reproduced the prod incident: the OOM killer ended the autovacuum ANALYZE and the API, Postgres restarted every connection, and 555 requests failed. This release ran the same 20 minutes with no OOM kill and no failed request.
- **Plans unchanged.** The statistics objects stay; with a 900-row sample the leaders aggregate (180-game `gameId in`) keeps its index scan, 15 ms, and `id in` 180 games reads 180 rows by index in 14 ms. Dropping the games `id` statistics object turns that read into a 2.3 s full scan, so the objects are still doing the work.
- **API memory on list reads.** A list read parsed every document into objects and then serialized the whole array again, holding about seven times the response in the API at once. Aura's slowest prod read (`games` where sport == COLLEGE_BASKETBALL, 7,500 rows, `fields=startsAtMs,teams`, 13.5 MB) added 103 MB to the API, and 3,000 full games (270 MB) took it from 91 MB to 1.5 GB. Postgres now returns each document as JSON text, which goes into the response unparsed, about 1 MB at a time: the same reads add 46 MB and 444 MB, and the slow read takes 0.4 s instead of 2.7 s. Streams and realtime snapshots use the same text. Aura prod's API was killed at 2.88 GB and 2.77 GB; the API process running there since 23:20 shows a 3.87 GB peak RSS while it holds 136 MB, so its memory comes in spikes like these rather than a slow leak. The backfill's PUTs alone, at prod rate, keep the API flat around 60 MB on 1.26 and on this release.
- After building indexes or statistics objects, ezbase analyzes the table once instead of once per index.

### Added
- **`.github/prod-check.sh`**, run in the Release gate on every PR: the image in a 4 GiB container with 45k games of ~110 KB and 850k player lines under Aura's declared indexes, a forced ANALYZE, the leaders aggregate, and 10 minutes of Aura's backfill writes with autovacuum analyzing the games table. It fails on an ANALYZE over 512 MB, the API or a postgres process over budget, any OOM kill, or the leaders aggregate leaving its index. Releases headed for Aura prod also run it against Aura dev's real collections (dump commands at the top of the script).

### Upgrade considerations
- On boot, ezbase sets statistics targets on every collection table that has field statistics, and resets the rest to the default. This is `ALTER TABLE/INDEX/STATISTICS ... SET STATISTICS`: catalog metadata, no rows or indexes change, no table rewrite. It takes a `SHARE UPDATE EXCLUSIVE` lock per table for milliseconds, which does not block reads or writes; an autovacuum running on that table at that moment is cancelled and restarts later with the new target.
- Existing statistics keep their values until the table is next analyzed; the next autovacuum ANALYZE uses the new sample.
- List, stream and realtime snapshot responses parse to the same values, but their bytes follow Postgres' JSON text: a space after each `:` and `,` (about 8% larger), and numbers written as stored (`1.50` stays `1.50`). Only a client comparing raw response bytes would notice.

### Agent prompt
```
Update this project to ezbase 1.28 (image ghcr.io/ezwrld/ezbase:1.28). GET {ezbase}/api/health must report "1.28". The SDK is unchanged; nothing to change in the app, indexes.json or rules.json.
Do not restart ezbase during a SportsX window: 3:00–3:30 AM, 5:01 AM or 5:01 PM US Central.
After it is healthy, confirm the statistics targets (read-only; an empty result means it is fixed):
  docker exec <ezbase container> psql -U postgres -d ezbase -c "
    SELECT c.relname, s.stxname, s.stxstattarget FROM pg_statistic_ext s JOIN pg_class c ON c.oid = s.stxrelid
    WHERE c.relname = 'col_games' AND s.stxstattarget NOT BETWEEN 1 AND 99;"
  and that the table's columns follow (expect the same small number, 3 for Aura's games, on all four):
  docker exec <ezbase container> psql -U postgres -d ezbase -c "
    SELECT attname, attstattarget FROM pg_attribute WHERE attrelid = 'db_default.col_games'::regclass AND attnum > 0;"
Then: ANALYZE db_default.col_games must finish in seconds, not minutes, and a query or aggregate with a long `in` list on a declared field must still return X-Ezbase-Index: declared {...} and a Server-Timing db duration in milliseconds.
Watch the API's memory for an hour after the upgrade (expect it to stay well under 1 GB):
  docker exec <ezbase container> sh -c 'for p in /proc/[0-9]*; do [ "$(cat $p/comm)" = bun ] && grep -E "VmHWM|RssAnon" $p/status; done'
```

---

## v1.27 — 2026-12-07

Cold storage: old rows move into compressed blocks and stay readable through the same API. Off unless an instance's `cold.json` asks for it.

### Added
- **Cold storage.** `/data/cold.json` names collections whose old rows go cold: `{ "collections": { "market_quotes": { "afterDays": 30 } } }`. A row goes cold once it was created and last updated more than `afterDays` ago. ezbase packs those rows, about 4,096 at a time, into zstd blocks in a `_ezbase_cold` table inside the same database schema. Each block is one transaction (insert the block, delete the hot rows), so a crash can't lose or duplicate a row. On real Aura data, a cold market_quotes row takes 118 bytes (49 bytes of compressed document plus its id and value indexes). The same row takes 1,898 bytes hot, counting table and indexes.
- **Same API, same results.** Get by id, list/query with `where`/`orderBy`/`limit`/`offset`, `fields`, `in` subqueries, aggregates, realtime and backups all include cold rows. Postgres still does all filtering, sorting and grouping, so results match. Tested on 3.27M real Aura rows: 1,461 queries across 41 query shapes returned identical results archived and hot. Blocks list every value of the fields `indexes.json` declares as `equals`, every combination for a multi-field `equals` set (gameId + marketType), and the min/max of each `orderedBy` field, per value too for a single low-cardinality `equals` field (marketType = "runline"). So `where('gameId','==',x)` reads only blocks holding `x`, and an ordered page stops reading once no remaining block can change it. When `indexes.json` changes, blocks are rekeyed in the background; until a block is rekeyed it is simply read when it might match. Cold reads are slower. A read that must see every row (an aggregate over the whole collection) unpacks every block.
- **Writes bring rows back hot.** PATCH, PUT and DELETE on a cold row move it back hot inside the same transaction, keeping its `created`. Delete by query removes matching cold rows too.
- **One call brings everything back hot.** Remove a collection from `cold.json`, or `PUT /api/cold/collections/:col {"afterDays": null}`, or `PUT /api/cold {"collections": {}}`.
- **Disk.** On Aura dev, cold storage on its six growing collections (market_quotes, market_resolutions, market_snapshots, market_source_snapshots, market_consensus, api_usage_events) packed 29.4M rows into 3.5 GB of blocks (including their indexes) and took Postgres' data dir from 160.88 GB to 145.17 GB, from online index rebuilds (the six collections' indexes 28.0 GB → 7.2 GB). The six table files then stayed byte-identical for 86 minutes while Aura kept writing into the freed space. Archiving runs at about 2,000–4,000 rows a second on that VPS. After a pass that archives at least 10% of a table, ezbase runs `VACUUM` and rebuilds that table's indexes with `REINDEX INDEX CONCURRENTLY`, which returns their space to the disk without blocking reads or writes. The table file itself keeps its size: Postgres reuses the freed space for new rows, so growth stops. Only `VACUUM FULL`, which locks the table while it rewrites it, shrinks the file.
- `GET /api/cold` (admin): `cold.json` plus every declared or cold-holding collection with hot/cold rows and bytes and its state (`archiving`, `restoring`, `rekeying`, `waiting for index`, `paused: disk full`). `GET /collections/:col/stats` adds `hot` and `cold`, and its `count` includes cold rows.
- The console's Documents tab shows hot and cold rows and disk as two bars for any collection with cold storage, with the setting and an Edit button.

### Upgrade considerations
- Nothing changes without a `cold.json`. No table is created, and reads and writes take the same path as in 1.26. The release gate's upgrade check and a 3.27M-row Aura copy both upgraded with byte-identical rows and query results.
- To pack a collection, it needs a declared `{ "orderedBy": "created" }` index in `indexes.json`. Until then, `GET /api/cold` shows `waiting for index`.
- Reads and writes on a collection that holds cold rows add about 0.3 ms: one repeatable-read transaction and one index lookup on the block table. Other collections are unchanged.
- A read that must unpack cold blocks costs about 50 ms per 4,096-row block. The aggregate timeout grows by 100 ms per block it reads, so an aggregate over a whole cold collection completes where 1.26 returned "Aggregate exceeded 15s". A single read may unpack at most a quarter of the free disk (as lz4-compressed temp text, about a tenth of that on disk); past that it returns 400 asking for a narrower `where`.
- Once an instance holds cold rows, don't run an older image on it: 1.26 and earlier can't see cold rows. Bring everything back hot first (`PUT /api/cold {"collections": {}}`, then wait until `GET /api/cold` shows no cold rows).
- Backups write cold rows as ordinary documents. Restoring one makes them hot until the restored instance's `cold.json` packs them again; `cold.json` itself is not in backups.

### Agent prompt
```
Update this project to ezbase 1.27 (image ghcr.io/ezwrld/ezbase:1.27). GET {ezbase}/api/health must report "1.27". The SDK is unchanged.
Nothing changes unless you add /data/cold.json. Do not add one unless the person running this project asked for cold storage.
If they did:
- Make sure indexes.json declares {"orderedBy": "created"} for each collection you will make cold.
- Write /data/cold.json, or call the API (admin key):
    curl -X PUT -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' \
      $EZBASE/api/cold/collections/<collection> -d '{"afterDays": 30}'
  If /data is mounted read-only, mount cold.json the same way you mount rules.json.
- Watch GET $EZBASE/api/cold until the collection's state is null and cold.rows is set.
- Queries need no change. Server-Timing shows cold;dur=…;desc="N blocks" when a read opened cold blocks.
- To undo: PUT /api/cold/collections/<collection> {"afterDays": null}, then wait until GET /api/cold shows cold.rows 0 before running an older image.
```

---

## v1.26 — 2026-12-05

Admins delete every document matching a query in one call.

### Added
- **Delete by query.** `DELETE /api/collections/:col?where=[...]` (and `/api/db/:database/collections/:col?where=[...]`) deletes every document matching `where` in one SQL `DELETE ... WHERE` and returns `{ "deleted": n }`. It uses the read query's `where` (operators, nested paths, `created`/`updated`, `in` subqueries), so a filter that works on a GET deletes exactly what that GET returns. Before this the only delete was by id, one HTTP call per document. On a real 226,277-row day of Aura's `api_usage_events` in a 2.7M-row, 5 GB collection, the delete took 0.7 s through the declared `created` index.
- Admin key only: a user token gets 403 whatever `rules.json` allows, no token gets 401. A missing or empty `where` is a 400.
- No statement timeout applies, and the request keeps its connection past the server's 60 s idle limit (a delete held 73 s behind a table lock still returned its count).
- Realtime: one change event per bulk delete. Every collection, query and document listener on the collection refetches its snapshot once. Restores now refresh document listeners too.
- SDK `@ezwrld/ezbase` 1.11.0: `query.delete()` returns the count: `admin.collection('x').where('created', '<', cutoff).delete()`.

### Upgrade considerations
None.

### Agent prompt
```
Update this project to ezbase 1.26 (image ghcr.io/ezwrld/ezbase:1.26, SDK @ezwrld/ezbase 1.11.0). GET {ezbase}/api/health must report "1.26". Nothing else changes.
New: delete by query, admin key only. It deletes every document the same where would read, in one statement, and returns the count:
  const deleted = await admin.collection('api_usage_events')
    .where('created', '>=', from).where('created', '<', to).delete()
  or: curl -X DELETE -G "$EZBASE/api/collections/api_usage_events" -H "Authorization: Bearer $ADMIN_KEY" \
        --data-urlencode 'where=[["created",">=",FROM_MS],["created","<",TO_MS]]'   → {"deleted":226277}
- At least one where clause is required (400 otherwise). User tokens get 403.
- `created` / `updated` are the document timestamps (the created_at / updated_at columns, epoch ms). A where on "created_at" filters a data field of that name instead, which usually matches nothing.
- Run the same where as a count first (POST .../aggregate {"where": [...], "select": {"n": ["count"]}}) and compare it with `deleted`.
- Keep a declared index on the range field ({"orderedBy": "created"}); the response's X-Ezbase-Index header names the index used.
```

---

## v1.25 — 2026-12-05

Postgres shuts down cleanly on every stop, nginx keeps no access log, and Shapes answers on large collections.

### Fixed
- **Clean Postgres shutdown.** Supervisor stopped Postgres with TERM, its "smart" shutdown, which waits for every session to end. Once the API stops, its in-flight statements keep running in orphaned sessions (an aggregate runs up to its 15 s timeout), and supervisor SIGKILLed Postgres after 10 s no matter how long Docker allowed. Aura prod's 1.24 upgrade booted with "database system was not properly shut down; automatic recovery in progress", which reset every `pg_stat` counter. Reproduced on 1.24 with Aura's own `stop_grace_period: 60s`: SIGKILL at 10.8 s. Postgres now gets INT (fast shutdown: end sessions, checkpoint) and 60 s. The same stop finishes in 0.5–2.2 s under load, inside Docker's default 10 s, and the next boot logs "database system was shut down at …". The API still stops first.
- **No nginx access log** (#27). The bundled nginx appended every request to `/var/log/nginx/access.log` until the container was recreated: 5.3 GB filled Aura's disk and stopped Postgres in November, and crew's grew 71 MB a day. ezbase's own request analytics (Console → Activity) already record traffic, so `access_log off;` is now in the image. nginx errors still go to `/var/log/supervisor/nginx.log` (rotated, 50 MB × 10).
- **Shapes on large collections.** Analysis copied up to 25,000 whole documents into a temp table first, so a collection under 25,000 rows was copied in full, TOAST included. Aura's `games` (19,848 documents, 437 MB) hit the 20 s limit every time (31 s on dev, 44 s on prod), and `market_consensus` took 6.6–18 s. Shapes now samples document ids without reading documents, reads each sampled document once, walks the first 10 elements of each array, and sizes the sample to about 100,000 values and at most 64 MB of stored documents. Collections over 1M rows use Postgres' row estimate instead of counting every row. On the same real data, `games` takes 0.8–1.0 s (was 23–24 s) and `market_consensus` 0.5–0.9 s.
- **Shapes samples the whole table.** The old sample took the first documents in storage order and skipped the newest part of large tables. On `games` it reported a field present in 15.9% of documents that is present in 50.3%, and on `market_consensus` it missed 9 of 36 fields. The new sample is within 3.4 points of a full count on every top-level field.
- Shapes names the TypeScript interface for `market_consensus` `MarketConsensus` (was `MarketConsensu`), and the console shows the collection's exact document count above it.

### Upgrade considerations
- The first stop of a container still running 1.24 or older uses the old shutdown. From the first 1.25 container on, a plain `docker stop` or `docker compose up -d` stops cleanly. No compose changes are needed; an existing `stop_grace_period` can stay.
- `GET .../shapes` reports `total` for a collection over 1M rows as Postgres' row estimate rounded to three significant digits (`1930000`). `/stats` still counts exactly.
- `/var/log/nginx/access.log` stays 0 bytes. If you mount your own `nginx.conf` only to turn the access log off, you can remove that mount.

### Agent prompt
```
Update this project to ezbase 1.25 (image ghcr.io/ezwrld/ezbase:1.25). GET {ezbase}/api/health must report "1.25". SDK unchanged. Nothing to change in the app or compose file.
Optional: if you mount a custom nginx.conf at /etc/nginx/nginx.conf only for `access_log off;`, 1.25 does that itself and the mount can go.
Verify after the upgrade: restart the ezbase container once (docker restart <container>), then run
  docker exec <container> sh -c 'grep -E "shut down at|not properly shut down" /tmp/pg-init.log | tail -1'
It must print "database system was shut down at <the restart time>". (The boot right after the upgrade reflects the old image's stop; judge by this restart.)
```

---

## v1.24 — 2026-12-04

Aggregates read each top-level field of a document once.

### Fixed
- **Wide aggregates no longer re-read the document per output.** Every `data->'stats'->'x'` in an aggregate detoasted and decompressed the whole document again, so cost grew with the number of outputs. Aura's 107-output football season aggregate over 155k rows took 8.4–16.6 s in production, against the 15 s aggregate timeout. Aggregates now project each top-level field once in an innermost subquery and compute outputs from it: 3.4 s on the same rows, identical results.

### Upgrade considerations
None.

### Agent prompt
```
Update this project to ezbase 1.24 (image ghcr.io/ezwrld/ezbase:1.24). GET {ezbase}/api/health must report "1.24". SDK unchanged. Nothing to change in the app.
```

---

## v1.23 — 2026-12-04

An aggregate can return up to 128 outputs (was 32).

### Changed
- **`select` takes up to 128 outputs.** Summing and counting every stat in a 53-stat catalog in one pass needs 107 outputs; at 32 it took four scans of the same rows.

### Upgrade considerations
None.

### Agent prompt
```
Update this project to ezbase 1.23 (image ghcr.io/ezwrld/ezbase:1.23). GET {ezbase}/api/health must report "1.23". SDK unchanged. Aggregates may now select up to 128 outputs.
```

---

## v1.22 — 2026-12-04

Queries with long `in` lists use their index, and aggregates group small values instead of whole documents.

### Fixed
- **Planner statistics for declared fields.** Declared indexes are partial (`WHERE data->'field' IS NOT NULL`), and Postgres ignores a partial index's statistics, so it had no idea how values were distributed and guessed 0.5% of the table per `in` value. A 180-value `gameId in [...]` was estimated at 90% of the table and read with a full scan: Aura's NFL leaders aggregate took 17.4 s on 838k rows and hit the 15 s timeout. ezbase now keeps one `CREATE STATISTICS` object per declared equality field (`stx_*`, one per field, dropped when no declared index names the field) and analyzes the table when it adds one. The same query is an index scan in 68 ms.
- **Aggregates project before grouping.** The aggregate SQL computes the grouped fields and aggregate inputs in a subquery, so the sort or hash carries those values instead of each full document. Grouping 155k rows went from 1.15 s (134 MB spilled to disk) to 273 ms. Results are unchanged.

### Upgrade considerations
- On first boot ezbase creates statistics objects for every declared equality field and runs `ANALYZE` once on each affected table, in the background after index sync. No rows or indexes change.
- Hand-made statistics objects on `col_*` tables are dropped, like hand-made indexes.

### Agent prompt
```
Update this project to ezbase 1.22 (image ghcr.io/ezwrld/ezbase:1.22). GET {ezbase}/api/health must report "1.22". SDK unchanged. Nothing to change in the app or indexes.json.
Verify: a query or aggregate with a long `in` list on a declared field returns X-Ezbase-Index: declared {...} and a Server-Timing db duration in milliseconds, not seconds.
```

---

## v1.21 — 2026-11-21

`indexes.json` is the only source of indexes. Queries never create one.

### Changed
- **Queries never run DDL.** Admin queries used to build an index for every new filter/sort shape and keep it forever. In Aura prod that left 297 indexes using 86 GB, 229 of them unread, and `market_quotes` carried 169 GB of indexes on 93 GB of data.
- **`indexes.json` owns every index on collection tables.** When `/data/indexes.json` exists, ezbase builds each declared index (`CREATE INDEX CONCURRENTLY`, one at a time, invalid leftovers rebuilt) and then drops every other non-unique index on every `col_*` table in every database, including hand-made ones. Primary keys and unique indexes are never touched. Runs on boot and on every change to the file. Without the file, existing indexes are left alone.
- **Collections get only a primary key.** The automatic `created_at`/`updated_at` indexes are gone; declare `{ "orderedBy": "created" }` (or `"updated"`) where a large collection is read by time. Declaring it adopts the existing index by name, as does declaring any shape an earlier version built.
- **One query mode.** `EZBASE_AUTO_INDEX` and its `@>` containment / GIN mode are removed. Every filter compiles to `data->'field'` expressions, which declared indexes match exactly.

### Added
- **Undeclared queries are recorded.** Every list, aggregate, stream and live snapshot that no declared index serves is counted under the entry that would serve it, with total database time (internal `_ezbase_unserved` table, 14 days). Console → Indexes lists them slowest first with a Declare button; undeclared indexes have one too.
- **`GET /api/indexes/suggested`** returns a complete `indexes.json`: declared entries, every existing btree index that queries have read (as the entry that adopts it), and every recorded undeclared shape, most used first. Declaring from the console on an instance with no file writes this file plus the new entry, so one click does not drop the indexes other collections use.

### Removed
- `DELETE /api/collections/:col/indexes/:name` (dropping a legacy GIN). Sync drops it.
- `X-Ezbase-Index` values `built-in …` and `automatic …`. It reports `declared {...}`, `undeclared; add {...}` or `full scan`.

### Upgrade considerations
- Without `indexes.json`, nothing is dropped and nothing new is built: query shapes that relied on a not-yet-built automatic index run unindexed. Generate the file before or right after upgrading.
- With `indexes.json`, every undeclared non-unique index on collection tables is dropped, including hand-made SQL indexes and the old timestamp indexes. Stop applying hand-made index SQL; declare those shapes instead.
- Instances that ran with `EZBASE_AUTO_INDEX=false` lose their GIN indexes once the file exists. Queries no longer read them.
- Full backups stream in table order instead of sorting by `created_at`.

### Agent prompt
```
Update this project to ezbase 1.21 (image ghcr.io/ezwrld/ezbase:1.21). GET {ezbase}/api/health must report "1.21". SDK unchanged.

ezbase no longer creates indexes from queries; a checked-in indexes.json is the only source of indexes, and once it is mounted every undeclared index on collection tables is dropped.
1. After the upgrade, let normal traffic run, then fetch a starting file: curl -s -H "Authorization: Bearer $ADMIN_KEY" {ezbase}/api/indexes/suggested > ops/ezbase/indexes.json
2. Review it against the code's real query shapes: every .where/.orderBy shape the app runs needs an entry ({ "equals": [up to 3 fields], "orderedBy": field | "created" | "updated" }). Drop entries for shapes the code no longer runs.
3. Mount it read-only at /data/indexes.json next to rules.json, remove EZBASE_AUTO_INDEX and any hand-written CREATE INDEX SQL for ezbase tables, deploy.
4. Verify: GET {ezbase}/api/indexes shows every entry "ready"; hot queries return X-Ezbase-Index: declared {...}; console → Indexes → "Queries without a declared index" is empty for hot shapes.
```

---

## v1.20 — 2026-11-21

`.get()` reads results of any size, and images built from now on open existing data.

### Fixed
- **Image builds.** Debian's packages now create `systemd-network` before Postgres, so a fresh build gave the `postgres` user uid 997 instead of 100. Every existing volume's data is owned by uid 100, so that image could not start on it (`pg_ctl: could not open PID file "/data/postgres/postmaster.pid": Permission denied`). The Dockerfile now pins `postgres` to uid 100 / gid 102. Published images up to 1.19 were not affected.
- **SDK `@ezwrld/ezbase` 1.10.0: `.get()`** parsed the response with `res.json()`, which decodes the whole body into one string first. JavaScript strings top out at 512 MB, so a larger result failed with `ERR_STRING_TOO_LONG` (683,347 real documents, 1.2 GB). `.get()` now collects from the same incremental parser as `.stream()`: that read returns every document in 13 s. Results and errors are otherwise unchanged.

### Upgrade considerations
None.

### Agent prompt
```
Update this project to ezbase 1.20 (image ghcr.io/ezwrld/ezbase:1.20, SDK @ezwrld/ezbase 1.10.0). GET {ezbase}/api/health must report "1.20". No code changes.
```

---

## v1.19 — 2026-11-02

Read results of any size from the SDK, and a disconnected reader always frees its cursor.

### Added
- SDK `@ezwrld/ezbase` 1.9.0: `.stream()` on collections and queries yields documents one at a time as they arrive: `for await (const doc of ez.collection('x').where(...).stream())`. 900,000 documents (1 GB) read in 8 s at 124 MB of client memory; `.get()` on the same result fails with `ERR_STRING_TOO_LONG`. Breaking out of the loop cancels the request.

### Fixed
- A client that disconnected while the server was fetching the next batch of a streamed read left the Postgres cursor open for good (`active | ClientRead`, cleared only by a restart), past the 1.18 idle timeout. The server now closes it as soon as that batch lands.

### Upgrade considerations
None.

### Agent prompt
```
Update this project to ezbase 1.19 (image ghcr.io/ezwrld/ezbase:1.19, SDK @ezwrld/ezbase 1.9.0). GET {ezbase}/api/health must report "1.19". Anywhere this project reads a large result with .get() and then loops over it (exports, migrations, backfills), use `for await (const doc of query.stream())` instead.
```

---

## v1.18 — 2026-11-02

A stalled streamed read no longer holds the database.

### Fixed
- Admin reads over the row cap stream from a Postgres cursor. A client that stopped reading but kept its connection open held the cursor's transaction indefinitely, which blocked vacuum and every concurrent index build (an Aura deploy waited 30 minutes on one). The stream now closes its cursor when the reader has not pulled for 60 seconds, and the response ends with an error.

### Upgrade considerations
- A reader that pauses more than 60 seconds between chunks of a streamed read (over 10,000 rows, or no limit) loses the stream. Read it continuously or page with `offset`.

### Agent prompt
```
Update this project to ezbase 1.18 (image ghcr.io/ezwrld/ezbase:1.18). GET {ezbase}/api/health must report "1.18". No code changes.
```

---

## v1.17 — 2026-10-27

A Firebase-style console, data shapes, and index management.

### Added
- **Console redesign.** Collections sidebar with counts; a path bar of clickable segments that also takes typed paths (`games/mlb_stats:823031`, `otherdb/users/abc`); per-collection tabs in the URL:
  - **Documents** — live table of the newest documents and a document panel (field tree, copy, edit as JSON, delete).
  - **Query** — where / order by / limit builder with the equivalent SDK call, results with document count, query time, rows read vs returned, the index that served it, and **Add index** when none did.
  - **Indexes** — every index with kind (primary, built-in, declared, automatic, legacy), fields, size, and reads; declare and remove entries in `indexes.json`; drop legacy GIN indexes; suggestions from queries that ran without an index.
  - **Shapes** — every field's JSON types and presence as stacked bars, values of enum-like fields, nested fields, flagged inconsistencies, shapes per discriminating field, the derived TypeScript interface, and cleanup scripts.
  - The overview is a sortable, searchable collections table with document counts and data size.
- `GET /api/collections/:col/shapes` (admin): sampled shape analysis in Postgres — about 1 s on a 1.7M-document collection. Cleanup scripts use the SDK and handle nested fields and named databases.
- `GET /api/collections/:col/indexes`, `DELETE /api/collections/:col/indexes/:name` (legacy GIN only), `PUT /api/indexes/collections/:col` (writes `indexes.json`; 409 when it is mounted read-only).

### Changed
- `X-Ezbase-Index` reports `automatic <index>` when an index ezbase built for the query shape serves it, instead of `undeclared; add …`.

### Upgrade considerations
- None. To declare indexes from the console, `indexes.json` must be writable (not mounted `:ro`); mounted read-only, the Indexes tab shows them without the add button.

### Agent prompt
```
Update this project to ezbase 1.17 (image ghcr.io/ezwrld/ezbase:1.17). GET {ezbase}/api/health must report "1.17". No code changes.
```

---

## v1.16 — 2026-10-26

No automatic backup on upgrade.

### Removed
- The restore point written on a release's first boot (added in 1.13). Upgrades are protected by the release gate instead: every image must boot the previous release's data — a capitalized collection, 12,500 rows, a 2.2 MB document, a user with claims, a stored file, and an old backup — with every count, read, sign-in, file, and restore intact before it ships. Writing a database-sized archive on boot cost disk on hosts with multi-GB collections for no added protection. Existing `backup-…-upgrade-….tar.gz` files and `.backups/.version` are left in place and can be deleted.

### Upgrade considerations
- None.

### Agent prompt
```
Update this project to ezbase 1.16 (image ghcr.io/ezwrld/ezbase:1.16). GET {ezbase}/api/health must report "1.16". No code or settings changes.
```

---

## v1.15 — 2026-10-26

Upgrade restore points skip stored file bytes.

### Changed
- The restore point written on a release's first boot keeps documents, auth, rules, and file metadata, but not the bytes of stored files: an upgrade changes the database and never touches the file tree. On a production instance with 958 stored files it dropped from 518,734,437 bytes / 21 s to 63,497,756 bytes / 5.8 s; an instance holding 35 GB of video no longer writes a 35 GB archive per upgrade. Manual and API backups are unchanged and include file bytes.

### Upgrade considerations
- None.

### Agent prompt
```
Update this project to ezbase 1.15 (image ghcr.io/ezwrld/ezbase:1.15). GET {ezbase}/api/health must report "1.15". No code changes.
```

---

## v1.14 — 2026-10-26

The admin key reads everything it asks for; documents up to 16 MB.

### Changed
- **Admin reads are uncapped.** With the admin key, a list without `limit` returns every match and a `limit` returns exactly that many, at any size. Results larger than 10000 rows stream from a Postgres cursor 1000 rows at a time, so the server holds one batch: 716,622 documents (495 MB) streamed in 2.6 s with the container at 441 MB. Aggregates with the admin key return every group.
- **Other callers get up to 10000 (`EZBASE_MAX_LIMIT`), never a cut result.** Without `limit`, every match up to 10000, then a 400 (`More than 10000 documents match. Pass limit …`). A `limit` above 10000 is a 400 (`limit must be at most 10000`).
- **Realtime (`onSnapshot`/SSE)** re-sends its whole result on every change, so it stays capped at 10000 for everyone, with the same 400.
- **Documents may be up to 16 MB** (was 1 MB), matching the image's nginx request limit. `EZBASE_MAX_JSON_BYTES` still overrides.
- `EZBASE_DEFAULT_LIMIT` is removed; there is no separate default page size.

### Upgrade considerations
- From 1.13: an admin list without `limit` that used to 400 above 100 matches now returns everything. A browser/user list without `limit` returns up to 10000 instead of a 400 above 100.
- Remove `EZBASE_DEFAULT_LIMIT` and any `EZBASE_MAX_LIMIT` / `EZBASE_MAX_JSON_BYTES` raised to work around the old caps; they are no longer needed.

### Agent prompt
```
Update this project to ezbase 1.14 (image ghcr.io/ezwrld/ezbase:1.14). GET {ezbase}/api/health must report "1.14".

1. Remove EZBASE_DEFAULT_LIMIT, and EZBASE_MAX_LIMIT / EZBASE_MAX_JSON_BYTES if they were raised to get around ezbase's caps.
2. Server code using the admin key can drop paging loops and huge limits that only existed to read a whole result; a read without limit now returns every match.
3. Browser/user reads and onSnapshot: if one can match more than 10000 documents, pass a limit and page with offset — it returns a 400 otherwise.
4. Deploy. The first boot writes `restore point backup-…-upgrade-1.14.tar.gz` (server log); copy it off the host.
```

---

## v1.13 — 2026-10-26

No silent partial results, and a restore point on every upgrade.

### Changed
- **A query never returns a silently cut result.** Without a `limit`, a list, `onSnapshot`, or aggregate returns every match when there are at most 100 (`EZBASE_DEFAULT_LIMIT`) and a **400** when there are more: `More than 100 documents match. Pass limit (at most 10000) and page with offset, or narrow the where clause.` A `limit` above 10000 (`EZBASE_MAX_LIMIT`) is a 400 when more than 10000 match, instead of quietly returning 10000. An explicit `limit` up to the max behaves as before. Since 1.7 these cases returned the first 100 / 10000 rows with no signal: on one production app, a 44,355-row ledger read would have come back as 100 rows.
- A realtime subscription checks its first snapshot before streaming, so the 400 carries the message. If a live subscription later grows past its cap, it receives an `error` event and closes; the SDK passes the message to `onSnapshot`'s error callback.
- `GET` of a document that does not exist (404) no longer counts as an error in analytics; it is an answer.
- Console: the document table asks for the newest 100 explicitly, and the header shows the collection's real document count (it showed the loaded row count, e.g. "100 documents" for 716,622).

### Added
- **Restore point on upgrade.** The first boot of a new release on a volume with data writes a full backup `backup-<timestamp>-upgrade-<version>.tar.gz` in the background (2.67M documents: 143 MB in 108 s while serving) and records the version in `.backups/.version`. Reboots of the same release do nothing; the newest three upgrade backups are kept. A failed attempt retries on the next boot.

SDK `@ezwrld/ezbase` 1.8.0: realtime connection errors carry the server's message.

### Upgrade considerations
- Code that lists, subscribes to, or aggregates more than 100 matches **without** `limit` now gets a 400 where it used to get the first 100 silently. Pass the `limit` you mean (up to 10000) and page with `offset`. Instances that set `EZBASE_DEFAULT_LIMIT` higher keep returning up to that many without error.
- Booting 1.13 the first time writes a full backup to the data volume. Allow disk for one archive (roughly the compressed size of your data plus files).

### Agent prompt
```
Update this project to ezbase 1.13 (image ghcr.io/ezwrld/ezbase:1.13, SDK @ezwrld/ezbase 1.8.0). GET {ezbase}/api/health must report "1.13".

1. Before deploying, find every list/query `.get()`, `onSnapshot`, `.aggregate()`, and raw `GET /collections/:col` or `/sse` call without a `limit`, and every `limit` above 10000. For each, check the collection's real size (GET /api/collections/:col/stats with the admin key). If it can match more than 100 (or 10000) documents, pass the limit you actually want and page with offset — or keep reading everything by setting EZBASE_DEFAULT_LIMIT / EZBASE_MAX_LIMIT on the ezbase container. Do not leave a call that relied on the silent cut.
2. Confirm the data volume has free space for one full backup.
3. Pin the image and deploy. The server log shows `restore point backup-…-upgrade-1.13.tar.gz` within a few minutes; copy that file off the host.
4. Watch for 400s mentioning "documents match" in the app's logs for a day and fix each call site.
```

---

## v1.12 — 2026-10-25

Collections with capital letters in their names work everywhere.

### Fixed
- **Listing, querying, aggregating, and restoring a collection whose name has capitals (`bookingFormVisits`) failed** with `relation "db_default.col_bookingformvisits" does not exist`. Hand-built SQL used the name unquoted, so Postgres lowercased it while the table had been created with its real case. Writes and single-document reads were unaffected, so data kept accumulating; backups contained it but could not be restored. Lists have failed since 1.7; restore since backups shipped.
- Automatic and declared index builds on such collections failed the same way; they now build.
- A failed automatic index build now drops its invalid index (the drop named the index without its schema and never matched).

### Upgrade considerations
- None. No data changes; tables created by any earlier version are read as-is.
- Backups taken by earlier versions restore on 1.12, including their capitalized collections.

### Agent prompt
```
Update this project to ezbase 1.12 (image ghcr.io/ezwrld/ezbase:1.12). GET {ezbase}/api/health must report "1.12".

1. Take a backup first (POST /api/backups with the admin key) and copy it off the host.
2. Pin the image and redeploy.
3. If any collection name has capital letters, list it once with the admin key; it must return documents instead of a 500.
```

---

## v1.11 — 2026-10-21

Declared indexes and a query-by-query index report.

### Added
- **`/data/indexes.json`** (`INDEXES_PATH`): `{ "collections": { "<name>": { "indexes": [{ "equals": [...], "orderedBy": "..." }] } } }`. ezbase builds each declared index with `CREATE INDEX CONCURRENTLY` in the background, one at a time, then `ANALYZE`. It reloads when the file changes and drops an index whose entry is removed. A collection created later gets its declared indexes on creation. A declared shape the auto-indexer already built is adopted (same name and definition), not rebuilt.
- **`X-Ezbase-Index`** on every list and aggregate response: `declared {...}`, `built-in created|updated`, `undeclared; add {...}` with the exact entry to declare, or `full scan`. **`Server-Timing: db;dur=…`** carries the query time. Both are exposed to browsers via CORS.
- **Explain**: with the admin key, `X-Ezbase-Explain: 1` (SDK `query.explain()`) runs EXPLAIN ANALYZE and returns `X-Ezbase-Plan: index=…; read=…; returned=…; ms=…`.
- **`GET /api/indexes`** (SDK `ez.indexes()`): every declared index in every database with state (`ready`, `building`, `queued`, `no collection`), size and reads.

### Changed
- Admin queries whose shape a declared index already serves no longer trigger automatic index creation.
- Automatic and declared indexes share one definition builder (`indexDefinition`), so their names and SQL match.

### Upgrade considerations
- None. Without `indexes.json` everything behaves as in 1.10, plus the new response headers.
- Mount `indexes.json` read-only next to `rules.json` (`./indexes.json:/data/indexes.json:ro`). To migrate, declare the shapes your app actually runs; entries matching existing automatic indexes are adopted in place.

### Agent prompt
```
Update this project to ezbase 1.11 (image ghcr.io/ezwrld/ezbase:1.11, SDK @ezwrld/ezbase 1.7.0). GET {ezbase}/api/health must report "1.11".

1. Create indexes.json next to rules.json and mount it at /data/indexes.json (read-only).
2. For each query shape the app runs (where ==/in fields + orderBy or range field), add { "equals": [...], "orderedBy": "..." } under its collection.
3. Run each important query once with .explain() (admin key): it must say `declared {...}` and plan.read should be close to plan.returned. Add any `undeclared; add {...}` entry it suggests.
4. GET /api/indexes: every entry should reach state "ready".
```

---

## v1.10 — 2026-10-19

Aggregation, `in`, and nested fields — querying that uses Postgres instead of fighting jsonb.

### Added
- **`POST /collections/:col/aggregate`** and SDK `.aggregate()`: `groupBy` (up to 8 fields), `count`, `countDistinct`, `sum`, `avg`, `min`, `max`, `having`, `orderBy` an output or group field (nulls last), `limit`/`offset`. Numeric functions read JSON numbers and skip strings/nulls. Same read rules and filters as a list; 15s statement timeout per aggregate.
- **`in` operator**: an array of up to 10000 values, or a subquery on another collection in the same database (`where('gameId', 'in', games.where('season', '==', 2026))`) that runs inside the same statement. Subqueries need read access to their collection and apply its rule filters.
- **Dotted paths** in `where`, `orderBy`, `groupBy`, and aggregate fields (`stats.rushingYards`, `conference.abbreviation`). Automatic indexes match nested expressions.

### Changed
- **Automatic indexes build with `CREATE INDEX CONCURRENTLY` in the background**, then `ANALYZE` the table. A new query shape no longer blocks writes to a live table while its index builds, and the triggering query no longer waits for it. A failed build drops its invalid index instead of leaving it for `IF NOT EXISTS` to skip forever; the next server start retries it.
- **One automatic index per query shape.** Fields covered by a composite index no longer also get their own single-field index. Unordered reads (aggregates, subqueries) with two or more equality filters get an equality-only composite. Existing indexes are untouched.
- **No GIN index on new collections while auto-indexing is on (the default).** Those queries compare `data->'field'` expressions against btrees and never used the GIN. `EZBASE_GIN_EXCLUDE` is removed. With `EZBASE_AUTO_INDEX=false`, every collection still gets its GIN for `@>` containment.
- Unknown `where` operators return 400. They were silently treated as `==`.

### Upgrade considerations
- Clients sending an operator other than `== != < > <= >= in` now get a 400 instead of an equality match. Fix the operator.
- `.` in a `where`/`orderBy` field now means a nested path; such fields were rejected before. `?fields=`/`.select()` stay top-level.
- Indexes from earlier versions are left in place, including each collection's `idx_<db>_<col>_data` GIN. Every write maintains them. With auto-indexing on, review `pg_stat_user_indexes` for `idx_scan = 0` (GINs especially) and drop unused ones with `DROP INDEX CONCURRENTLY`.
- `EZBASE_GIN_EXCLUDE` no longer does anything; remove it from your environment.

### Agent prompt
```
Update this project to ezbase 1.10 after the image is published.

1. Pin ghcr.io/ezwrld/ezbase:1.10 (and @ezwrld/ezbase SDK 1.6.0). GET {ezbase}/api/health must report "1.10".
2. Search for where clauses using operators other than == != < > <= >= and fix them; they now return 400.
3. Replace client-side reductions over fetched documents (sums, counts, leaderboards, group-bys) with .aggregate(), and replace fetch-ids-then-filter round trips with an `in` subquery.
4. Run important query and aggregate shapes once with an admin client; their indexes now build concurrently in the background.
5. Remove EZBASE_GIN_EXCLUDE from the environment. Do not drop existing indexes without the owner's approval; list `idx_scan = 0` indexes for them instead.
```

---

## v1.9 — 2026-09-05

Secure-by-default lazy collection creation.

### Changed
- **Fresh instances deny by default.** New `/data/rules.json` files contain `{ "default": "admin" }`. Rules whitelist client-visible names but do not define tables or fields.
- The first permitted `POST`/`PUT` still creates a collection automatically. Reads, subscriptions, PATCH, DELETE, and stats requests never create missing tables.
- A non-admin first write requires an explicit collection rule, even if the fallback permits writes.
- Only an admin write may create a named database, and only admin queries may create automatic JSON field/composite indexes.

### Fixed
- The all-in-one image no longer overwrites the server's secure default with the legacy `{ "default": "public" }` on first boot.
- Anonymous or ordinary authenticated callers can no longer manufacture unbounded schemas, tables, and indexes through guessed route/query names.

### Upgrade considerations
- Existing `/data/rules.json` files are preserved. Audit them manually; upgrading does not replace an existing public/authenticated fallback. Keep `default: "admin"` and add exact entries for client-visible collections and buckets.
- Collection auto-creation remains. If a user client relied on a broad fallback to create a previously unseen collection, add an explicit rule for that name; do not pre-create its table.
- If a user client created named databases, seed each database once with an admin write. User writes continue normally after the database exists.
- Reading a missing collection now returns empty/null without creating it. Run important query shapes once through an admin client to warm automatic indexes.

### Agent prompt
```
Update this project to ezbase 1.9 after the image is published.

1. Back up the instance and pin ghcr.io/ezwrld/ezbase:1.9. GET {ezbase}/api/health must report "1.9".
2. Audit rules.json: keep default "admin" and explicitly list client-visible collections/buckets. These rules are only an access whitelist; permitted writes still create collection tables automatically.
3. If user clients previously created named databases, seed each with one admin-key write.
4. Warm important where/orderBy shapes with an admin client so their automatic indexes exist.
```

---

## v1.8 — 2026-08-25

Auth setup in the console.

### Added
- **Console → Auth.** Set the public URL and turn on Google / GitHub / Microsoft / Apple by pasting client ID + secret. Callback URL is shown to copy. Saved to `/data/auth.json`. Takes effect without a restart.
- **Console → Auth users table.** Email, UID, providers, created, last signed in, role. `GET /api/auth/users` includes `providers` (`password` / `google` / …) and `lastLogin`.
- **Auth origin** field — host only (`https://app.whatever.com`), for when the app is on a different host than ezbase. Same host as the public URL is already allowed.
- Console pages have URLs (`/console/auth`, `/activity`, …) so a refresh stays on that page.

### Changed
- OAuth providers are configured in the console, not `GOOGLE_*` env vars.
- `EZBASE_URL` is only “how this process is mounted” (including `/ez`). It is not a second copy of trusted origins.
- Full backups include `auth.json`.
- `listUsers` / `getUser` include optional `providers` and `lastLogin`.

### Fixed
- Vite HMR uses the page’s port instead of hardcoding 7003.
- Console collection routes pass the strict production TypeScript build.

### Upgrade considerations
- None if you already use Console → Auth. If you had `GOOGLE_*` in compose, paste those into Console → Auth once and delete the env vars.
- If the public URL includes a path (`/ez`) that you change, restart once so the process mount matches.
- Aura: keep `EZBASE_URL=https://aura.tl/ez` (or local equivalent) so the container serves `/ez`. Do not set `EZBASE_TRUSTED_ORIGINS`. Add Google in the console.

### Agent prompt
```
Update this project to ezbase 1.8.

1. Pin ghcr.io/ezwrld/ezbase:1.7 → 1.8 after the image is published. GET {ezbase}/api/health must report "1.8".
2. SDK: optional `providers` and `lastLogin` on listUsers/getUser. Pin if the workflow published a new @ezwrld/ezbase.
3. OAuth: open {ezbase}/console → Auth. Public URL is the ezbase URL including /ez if you mount there (Aura: https://aura.tl/ez). Paste provider credentials, copy the callback into Google/GitHub. Do not set GOOGLE_* or EZBASE_TRUSTED_ORIGINS. Same-host /ez does not need extra origins. The users table is on that page.
```

---

## v1.7 — 2026-08-25

Query performance.

### Added
- Automatic btree indexes for JSON `where` / `orderBy` fields (and composites of up to three equality filters + the sort). First request of a new shape builds the index; later requests are index scans. `EZBASE_AUTO_INDEX=false` keeps the old GIN containment predicates.
- btree on `updated_at` for every collection (same as `created_at`).

### Fixed
- List/query/SSE always apply a limit. Default 100, max 10000 (`EZBASE_DEFAULT_LIMIT` / `EZBASE_MAX_LIMIT`), **including admin-key callers**. `limit=0` or negative is `400`.
- Numeric ranges (`startsAtMs >= x`) and JSON equality use jsonb compare so the new indexes are actually chosen.

SDK unchanged (still `@ezwrld/ezbase@1.4.0` unless we bump).

### Upgrade considerations
- **Always pass `limit` on list/query/SSE.** Admin key no longer returns an entire collection. If you needed more than 10000 rows in one call, raise `EZBASE_MAX_LIMIT` or page with `offset`.
- First query of each new filter/sort shape on a large collection will stall while Postgres builds the index (seconds at ~500k docs; minutes possible at millions). After that it stays fast. You can warm indexes by running your real queries once after deploy.
- No query API change. `where` + `orderBy` + `limit` is the fast path. Nested fields (`game.sport`) are still rejected.
- `EZBASE_GIN_EXCLUDE` still skips the full-document GIN on fat collections. Field btrees still apply.

### Agent prompt
Paste this to the app that consumes ezbase (Aura, etc.):

```
Update this project to ezbase 1.7.

1. Read https://raw.githubusercontent.com/ezwrld/ezbase/master/CHANGELOG.md — the v1.7 entry.
2. Pin the image to ghcr.io/ezwrld/ezbase:1.7 (compose / fly / whatever runs ezbase). Restart. GET {ezbase}/api/health must report "1.7".
3. SDK: stay on @ezwrld/ezbase@1.4.0 unless the changelog says otherwise. No client API change.
4. Every list/query/onSnapshot must pass limit (you probably already do). Admin key is no longer unlimited — a missing limit returns 100 docs, max 10000.
5. After deploy, hit your real queries once (pending jobs, date-range games, orderBy updated) so indexes build. Expect a one-time delay on big collections.
6. Do not dump whole collections. Do not mix an unbounded audit log and a job queue in the same collection if both are huge — that is an app data-model issue, not an ezbase query rewrite.
```

## v1.6 — 2026-08-25

### Fixed
- **Collection listing is permission-aware.** `GET /api/collections` (and the named-db equivalent) only returns collections the caller can read. Admin-only collections no longer leak their names to anonymous clients.
- **`GET /api/databases` is admin-only.**
- **File downloads cannot execute in the ezbase origin.** Downloads send `Content-Disposition: attachment` and `X-Content-Type-Options: nosniff`.
- **`orderBy` on JSON numbers is numeric.** Previously `data->>'field'` sorted as text (`99` before `199`). Sorts now use jsonb comparison so numbers compare as numbers.
- **SDK auth from Node/Bun.** `@ezwrld/ezbase` sends `Origin` on auth POSTs. BetterAuth CSRF was rejecting sign-up/sign-in without it (`MISSING_OR_NULL_ORIGIN`). Browsers already send Origin; this is the same SDK with `adminKey` for servers — there is no separate server package.

### Added
- Non-admin list/query/SSE requests default to `limit=100` and are capped at `10000` (`EZBASE_DEFAULT_LIMIT` / `EZBASE_MAX_LIMIT`). Admin-key requests stay unlimited unless `limit` is set.
- Document JSON bodies are capped at 1 MB (`EZBASE_MAX_JSON_BYTES`). Backup restore is unchanged.
- Fresh Postgres clusters initialize as UTF-8 (`C.UTF-8`). Existing volumes are not rewritten.

SDK `@ezwrld/ezbase@1.4.0`.

### Upgrade considerations
- Anonymous `GET /api/collections` no longer returns every table name — only collections whose **read** rule allows the caller. Aura-style `{ "default": "admin" }` instances will return `[]` without the admin key. `listCollections()` with `adminKey` is unchanged.
- `GET /api/databases` returns 401/403 without the admin key. The console already sends it.
- Non-admin clients that listed an entire collection with no `limit` now receive at most 100 docs. Pass `limit` (max 10000) or use the admin key.
- Image downloads still work in `<img src>` in Chromium; navigating to a stored HTML file downloads instead of executing.
- Existing Postgres volumes keep their current encoding. Only new `initdb` runs are UTF-8.

## v1.5 — 2026-08-22

### Added
- Strong `ETag` headers on document reads and conditional PATCH through
  `If-Match`. A stale writer receives `412 Precondition Failed`.

### Upgrade considerations
- None. PATCH remains unconditional when `If-Match` is omitted.

## v1.4 — 2026-08-19

### Fixed
- Realtime SSE streams (collection, document, analytics live feed) survive quiet periods. The server now writes a keep-alive comment every 15 seconds and raises Bun's idle timeout to 60 seconds; previously Bun's default 10-second idle kill severed every stream between events, forcing clients into a permanent reconnect loop.
- Closed SSE connections release their handler state. The keep-alive loop now exits on disconnect and unsubscribes in `finally`; previously every connection ever opened was retained until the process was OOM-killed (observed in production: ~20 KB leaked per connection, 2.6 GB RSS at death under reconnect churn).

### Upgrade considerations
- None. Keep-alive comments are part of the SSE protocol and invisible to all SDK versions.

## SDK v1.3.0 — 2026-08-18

### Fixed
- A realtime response that ends cleanly now calls the subscription error handler instead of silently freezing the listener.

### Upgrade considerations
- None.

## SDK v1.2.0 — 2026-08-18

### Fixed
- Realtime subscriptions now send session and admin credentials only in the authorization header. Tokens no longer appear in SSE URLs or proxy logs.

### Upgrade considerations
- None.

## v1.3 — 2026-08-17

### Added
- Collection and query reads support typed SDK `.select('name', 'status')` and REST `fields=name,status` projection. EzBase projects top-level document data in Postgres before returning it. The document envelope is always included, and reads without selection are unchanged.

### Upgrade considerations
- None.

## v1.2 — 2026-08-16

### Added
- `EZBASE_GIN_EXCLUDE` skips the automatic full-document GIN index for named, comma-separated collections whose write cost outweighs filtered reads.

### Upgrade considerations
- None. The default remains unchanged.

## v1.1 — 2026-08-16

### Fixed
- Request analytics now classify collections correctly when ezbase is mounted below a public base path.
- Health and analytics requests below a public base path are no longer recorded as admin traffic.

### Upgrade considerations
- None.

## v1.0 — 2026-08-06

The 1.0 launch. SDK `@ezwrld/ezbase@1.0.0`.

### Added
- **Backups & restore** — streaming tar.gz backups (JSONL per collection + manifest + auth + storage + rules), granular restore (per database/collection/part), query-filtered restore, conflict modes, `ez backup [dest]` / `ez restore <target> [collections]` CLI with auto pipe detection. See `docs/BACKUPS.md`.
- **Password management** — reset via emailed link (SMTP through `SMTP_*` env; without SMTP, links print to server logs), change-password, admin set-password (`PUT /api/auth/users/:id/password`), optional email verification (`EZBASE_REQUIRE_EMAIL_VERIFICATION`).
- **Analytics** — every API request aggregated into per-minute buckets (internal `_ezbase_metrics` table, 14-day retention). Admin endpoints `/api/analytics/{summary,timeseries,live}` + console **Activity** page with live request feed.
- **Write-scope rule enforcement** — rule filters now govern writes: creates auto-stamp missing filter fields (owner's `userId` set from the session), mismatched values are rejected, PATCH cannot move docs across filter scopes.
- **Bucket read/write splits** — `"avatars": { "read": "public", "write": "authenticated" }`.
- `EZBASE_TRUSTED_ORIGINS` for browser auth from other domains; `/api/health` now reports `version`; `docs/RULES.md` + `docs/OAUTH-PROVIDERS.md`.

### Changed
- **Fresh instances now default to `{ "read": "public", "write": "authenticated" }`** for collections *and* buckets. Existing `rules.json` files are respected unchanged.
- **Auth rate limiting is always on** (3 attempts/10s per IP on sign-in/sign-up/change-password). `EZBASE_RATE_LIMIT=false` disables it for test stacks.
- nginx overwrites `X-Forwarded-For` with the real client address (rate-limit buckets can't be spoofed).
- Large restore uploads no longer hit body-size caps (nginx + runtime limits raised for streaming archives).

### Upgrade considerations
- **Existing instances keep their current behavior** — your existing `rules.json` is respected as-is. If its default allows public writes, the server now logs a boot warning; for instances used purely as admin-key server stores, consider setting `{ "default": "admin" }`.
- If any of your **server code signs in with email/password programmatically** at more than 3 attempts per 10s from one IP, it will hit 429s — authenticate once and reuse the session token, or use the admin key.
- If you run ezbase **behind another proxy** (Cloudflare, Caddy), all auth traffic now shares one rate-limit bucket per upstream proxy IP. Set `EZBASE_RATE_LIMIT=false` if that bites, and file an issue for trusted-proxy support.
- Collections using **filter rules** (owner, claims): user creates that previously wrote mismatched filter-field values (e.g. a `userId` that isn't the caller's) are now rejected with 403. Admin-key writes are unaffected.
- No schema migrations. No SDK breaking changes (new methods only).

## v0.0.11 — 2026-08-06

### Added
- Backups & restore v1 (initial merge — see v1.0 notes above for the full feature).

### Upgrade considerations
- None.

## v0.0.10 and earlier — 2026

Document CRUD + queries, real-time SSE, BetterAuth (email/password, OAuth, roles/claims), rules.json permissions, file storage, multi-database support, admin console, SDK, all-in-one image. Pre-changelog era — see commit history.
