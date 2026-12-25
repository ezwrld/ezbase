# Arctic storage (proof, not released)

A collection's packed old rows move from ezbase's disk to an S3-compatible server. The same queries still return them, slower.

## Config

`cold.json`:

```json
{ "collections": { "market_quotes": { "afterDays": 30, "arcticAfterDays": 90 } } }
```

The destination is set once per instance by an admin:

```
PUT /api/cold/destination
{ "endpoint": "https://…", "bucket": "ezbase", "region": "us-east-1", "accessKeyId": "…", "secretAccessKey": "…" }
```

ezbase writes, reads and deletes a trial object before saving it. The credentials are kept in the instance's own database; no answer, log line or backup contains them. Without a destination nothing moves. While rows are at a destination, its endpoint and bucket can't be changed or removed (409).

## What stays and what moves

| Stays in Postgres, per block of up to 4,096 rows | Moves |
|---|---|
| Declared `equals` values, created/updated range, `orderedBy` bounds | The compressed rows |
| Where each ~64-row piece starts, and which pieces hold each value | |
| 6 bytes per row that find a row by id | |
| Ids changed or deleted since the move | |

A read picks its blocks and pieces from what stayed, then fetches only those byte ranges. A filter in memory (3 bytes per row, rebuilt at boot) keeps saves of new rows from looking at any block.

## Moving

One block at a time: write the object, read it back, compare it byte for byte, then swap the local payload for the object's name in one transaction. An interrupted move leaves the block local and at most an unused object, which is deleted later. Taking out `arcticAfterDays` brings the blocks back to cold storage; taking out the collection brings its rows back to the hot table.

## Changing a row that is away

- **PUT** commits at once. The original `created` is restored in the background, so until then the row shows the new one.
- **DELETE** marks the id locally.
- **PATCH** needs the old row, so it fetches it first.

## When the destination is down

A query or PATCH that needs it answers 503 with the reason. Saves, deletes and every other query go on as before. Moves resume by themselves.

## Backups

A backup fetches every row that is away and writes it as an ordinary document, so it is complete without the destination. It holds no credentials. If the destination is down the backup fails and leaves no file. A copy of the `/data` volume does **not** contain the rows that are away: it holds only their index, and the destination has the only copy.

## Measured

15.6 million real documents, 7.9 million of them old and about 2.3 KB of JSON each, on one Mac with SeaweedFS as the destination.

| Per old row | Data | Indexes | Total here | At the destination |
|---|---|---|---|---|
| Hot | 1,532 B | 393 B | 1,925 B | |
| Cold (1.29) | 62 B | 42 B | 105 B | |
| Arctic | 8.3 B | 2.2 B | 10.5 B | 50 B |

| Typical / slowest 5%, ms | Cold | Arctic | Arctic, 20 ms simulated network | Requests, KB |
|---|---|---|---|---|
| One row by id | 1.4 / 3.1 | 2.4 / 3.7 | 28 / 37 | 2, 8 |
| An old group of rows | 3.7 / 92 | 4.7 / 103 | 35 / 276 | 2, 17 |
| Replayed production reads that need old rows | 11 / 57 | 14 / 61 | 74 / 249 | 3, 65 |
| Replayed production reads of recent rows | 3.9 / 60 | 4.1 / 61 | 4.3 / 65 | 0 |
| All rows of one hour, across every group | 43 / 77 | 53 / 82 | 771 / 1,092 | 287, 4,374 |

| 8 minutes at the busiest recorded write rate | Saves | Over 500 ms | p99 | Slowest |
|---|---|---|---|---|
| Nothing moving, two runs | 429,815 each | 0 | 5.8, 5.7 ms | 55, 77 ms |
| All 1,919 blocks moving out during minutes 3 and 4 | 429,813 | 0 | 6.2 ms | 80 ms |

While the blocks moved, lists of 10,000 recent rows took 100 ms, against 67 and 63 ms (21 reads per run).

The filter in memory took 23.6 MB for 7.9 million rows and 0.3 s to build at boot. Packing rows into blocks frees space inside the hot table's file for new rows; the file itself keeps its size, as in 1.29.

## Before release

- Rebuild the local index of blocks that are away when `indexes.json` changes. Reads stay right without it, but a newly declared field can't skip any block that left earlier.
- Rewrite blocks that have lost most of their rows.
- A checksum per piece. Today whole objects are checked, single ranges are not.
- Encrypt objects, for rented buckets.
- Two instances started from copies of one volume share objects, and each would delete what the other still uses. Give each instance its own folder.
- Fetch several blocks at once in backups.
- Console controls.

## Not tested

A rented bucket (R2, B2, S3) or a real network, two API processes on one destination, a destination that runs out of space, and several collections moving at once.
