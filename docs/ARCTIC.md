# Arctic storage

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

ezbase writes, reads and deletes a trial object before saving it. The credentials are kept in the instance's own database; no answer, log line or backup contains them. Without a destination nothing moves. While rows are at a destination, its endpoint and bucket can't be changed or removed (409); its credentials can.

The endpoint must be https. http is accepted for localhost, private addresses and Docker hosts without dots, because a signed URL works for ten minutes for anyone who sees it.

## The encryption key

The first `PUT /api/cold/destination` makes a 32-byte key, saves it in the instance's database and returns it as `key`. No later answer contains it, so save it then. If that answer is lost before anything has moved, `DELETE /api/cold/destination` and set it again to get a new key.

Every object is encrypted with AES-256-GCM. Each piece of about 64 rows, the dictionary they share, and the object's own index are sealed separately, each with a new random nonce, and each is bound to its object's name and its position in it. Every range read is therefore checked: a changed byte, a piece from another object, a piece in the wrong place or a cut object gives a 503 and never a wrong row. Someone with access to the bucket sees the folder name, object names, sizes and times.

With the key, the rows can be read without ezbase and without its disk. Without the key they can only come from an ezbase backup, which holds them as ordinary documents and doesn't hold the key.

An object is `<folder>/<uuid>`. The folder is the first 16 hex characters of the key's SHA-256. This prints every row in a downloaded folder, given `EZBASE_KEY`, Python's `cryptography` and the `zstd` command:

```python
import json, os, subprocess, sys, tempfile
from base64 import b64decode
from pathlib import Path
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

aes = AESGCM(b64decode(os.environ["EZBASE_KEY"]))
folder = Path(sys.argv[1])  # one instance's folder, downloaded from the bucket
for path in sorted(folder.iterdir()):
    name, sealed = f"{folder.name}/{path.name}", path.read_bytes()

    def frame(at, end, number):
        return aes.decrypt(sealed[at:at + 12], sealed[at + 12:end], f"{name}#{number}".encode())

    end = len(sealed) - 4
    index = json.loads(frame(end - int.from_bytes(sealed[end:]), end, "index"))
    edges = [0, index["dict"], *index["ends"]]
    parts = [frame(edges[n] + 28 * n, edges[n + 1] + 28 * (n + 1), n) for n in range(len(edges) - 1)]
    with tempfile.TemporaryDirectory() as tmp:
        zstd = ["zstd", "-dcq"]
        if parts[0]:
            Path(tmp, "dict").write_bytes(subprocess.run(zstd, input=parts[0], capture_output=True, check=True).stdout)
            zstd += ["-D", f"{tmp}/dict"]
        for piece in parts[1:]:
            lines = subprocess.run(zstd, input=piece, capture_output=True, check=True).stdout
            for id, created, updated, data in map(json.loads, lines.decode().split("\n")):
                print(json.dumps({"collection": index["collection"], "id": id, "created": created, "updated": updated, "data": data}, ensure_ascii=False))
```

Those rows are as they were when they left. The ids changed or deleted since are known only to the instance.

## What stays and what moves

| Stays in Postgres, per block of up to 4,096 rows | Moves |
|---|---|
| Declared `equals` values, created/updated range, `orderedBy` bounds | The compressed rows |
| Where each ~64-row piece starts, and which pieces hold each value | |
| 6 bytes per row that find a row by id | |
| Ids changed or deleted since the move | |

A read picks its blocks and pieces from what stayed, then fetches only those byte ranges. A filter in memory (3 bytes per row, rebuilt at boot) keeps saves of new rows from looking at any block.

When the collection's declared `equals` or `orderedBy` fields change in `indexes.json`, ezbase reads the blocks that are away once more and rebuilds what stays from them. The objects don't change. Until a block is rebuilt, a read by a new field fetches from it whether or not it holds a match.

## Moving

One block at a time: write the object, read it back, compare it byte for byte, then swap the local payload for the object's name in one transaction. An interrupted move leaves the block local and at most one unused object. ezbase moves blocks a fifth of the time and rests for the other four fifths, so recent reads keep their speed. Changing `arcticAfterDays` during a move stops it after the current block; the next pass uses the new age.

When the last due block has moved, ezbase vacuums the table that held them (`vacuuming` in `GET /api/cold`) and rebuilds its indexes if they hold more than twice what they need (`rebuilding indexes`). Before the first block moves it deletes the row `_ezbase_cold` from `_ezbase_cold_reclaimed`, and it writes the row again once this work has finished. A restart in between only delays the work: it runs about a minute after the start.

A block keeps the time it was packed when it leaves and when it comes back. The vacuum and index rebuild that a packing pass owes the hot table are counted from those times, so they still run if the blocks leave first, and blocks that come back don't start them again.

Taking out `arcticAfterDays` (`null` in the `PUT`; leaving it out of the body keeps it) brings the blocks back to cold storage; taking out the collection brings its rows back to the hot table.

## Objects are never deleted

ezbase never deletes or overwrites a block's object. Two instances started from copies of one volume point at the same objects, and neither can know what the other still needs, or whether a third copy exists that isn't running. New objects always get a new name, so both instances can go on moving rows out, changing them and bringing them back.

The cost is space at the destination. The object of a block stays there after its rows came back, after its last row was deleted and after a move that was interrupted, at about 200 KB per block. A deleted row's bytes stay there too, encrypted. To free the space, bring every row back or start with a new destination, check that no instance made from the volume still needs the folder (`destination.folder` in `GET /api/cold`), and delete the folder.

## Changing a row that is away

- **PUT** commits at once. The original `created` is restored in the background, so until then the row shows the new one.
- **DELETE** marks the id locally.
- **PATCH** needs the old row, so it fetches it first.

## When the destination is down

A query or PATCH that needs it answers 503 with the reason. Saves, deletes by id and every other query go on as before. `GET /api/cold` shows `destination unreachable`, or `destination error` when it answered but refused. Moves resume by themselves.

A damaged object stops the come-back at its block, and the state says `destination error`. The rest of the collection stays readable. Put the object back if the destination keeps versions, or restore the old rows from an ezbase backup in replace mode (`"timeField": "created"` with `before` and `after` limits it to a range). The restored rows are written hot, the damaged block is dropped, and the come-back goes on.

## Backups

A backup fetches every row that is away and writes it as an ordinary document, so it is complete without the destination. It holds neither credentials nor key. If the destination is down the backup fails and leaves no file. A copy of the `/data` volume does **not** contain the rows that are away: it holds their index and the key, and the destination has the only copy.

Restoring a backup writes every row hot, including those that were away or cold, so the server needs disk space for all of them at full size. In the collection measured below a hot row takes 1,925 bytes and a row that is away 10.5: the 7.9 million old rows need 15 GB after a restore and 83 MB while they are away. The restored instance packs and moves them again once its `cold.json` and destination say so. To estimate the space, unpack the backup and count its bytes (`gunzip -c backup.tar.gz | wc -c`): 10.5 GB of this collection's rows restored to an 8.9 GB table and 2.3 GB of indexes. More declared indexes need more.

## Measured

15.6 million real documents, 7.9 million of them old and about 2.3 KB of JSON each, on one Mac with SeaweedFS as the destination.

| Per old row | Data | Indexes | Total here | At the destination |
|---|---|---|---|---|
| Hot | 1,532 B | 393 B | 1,925 B | |
| Cold | 62 B | 42 B | 105 B | |
| Arctic | 8.3 B | 2.2 B | 10.5 B | 51 B |

| Typical / slowest 5%, ms | Cold | Arctic | Arctic, 20 ms simulated network | Requests, KB |
|---|---|---|---|---|
| One row by id | 1.6 / 3.4 | 2.6 / 4.9 | 27 / 35 | 2, 8 |
| An old group of rows | 3.5 / 92 | 5.1 / 109 | 35 / 257 | 2, 17 |
| Replayed production reads that need old rows | 11 / 57 | 14 / 61 | 75 / 238 | 2, 66 |
| Replayed production reads of recent rows | 4.2 / 61 | 4.2 / 62 | 3.9 / 57 | 0 |
| All rows of one hour, across every group | 51 / 73 | 57 / 89 | 805 / 1,086 | 288, 4,358 |

Counting every document per type and source, with all old rows away, took 102 s: 1,924 requests and 394 MB. An aggregate over old rows costs that much each time it runs. The 15 s limit on aggregates grows by 100 ms per old block read. Once every row was hot again the same request reached the plain 15 s limit and was refused, and the same count in Postgres gave the same 55 groups.

### Saves and recent reads while blocks move

8 minutes at the busiest recorded write rate, with the recorded reads of recent rows and a list of the newest 10,000 rows twice a second. In the third run all 1,920 blocks moved out between seconds 120 and 275. Each run made 429,800 saves; all succeeded, none over 500 ms.

| Seconds 120 to 280, typical / slowest 5% / slowest, ms | Nothing moving | Nothing moving, again | Blocks moving |
|---|---|---|---|
| 142,000 saves | 1.0 / 3.5 / 45 | 0.7 / 3.1 / 38 | 0.7 / 3.3 / 101 |
| 320 lists of 10,000 rows | 60.6 / 71.3 / 78 | 59.5 / 67.7 / 73 | 59.4 / 69.8 / 79 |
| 256 lists of one recent group | 5.5 / 222 / 606 | 9.1 / 217 / 510 | 11.2 / 221 / 620 |

The lists of one recent group are either in memory (about 20 ms at most) or read from disk (250 ms and more), so they depend on what the machine had cached. The two runs with nothing moving differ from each other as much as from the run with blocks moving: over the six minutes from second 120, 17 and 59 of 413 such lists took more than 100 ms with nothing moving, and 48 with blocks moving.

An earlier version did slow the large recent lists: their slowest 5% took 109 ms in the same run, and 295 ms against 72 and 75 ms in a shorter one with 21 lists. A list that had already finished was thrown away and run again when a block was written during it. Now it is kept when it touched no cold row.

The filter in memory took 23.6 MB for 7.9 million rows and 0.3 s to build at boot. A backup of all 15.6 million rows took 679 s before the move, and 695 s with every old row away and no network delay. Packing rows into blocks frees space inside the hot table's file for new rows; the file itself keeps its size.

### The same answers

Every row was hashed before the move, while its block was away and after it came back: all 15,632,619 rows gave the same combined hash each time. 595 queries and 1,744 replayed production reads were also compared, answer by answer.

- While rows were away, 594 of the 595 queries gave the same rows in the same order. One gave the same rows with those of equal time in another order. All 1,744 replayed reads gave the same bytes.
- After every row was back in the hot table, 410 queries gave the same bytes and 153 the same rows with those of equal time in another order. The other 32 differ only in rows that share the time of the page's first or last row. Of the replayed reads, 1,361 gave the same bytes, 287 the same rows with those of equal time in another order, and 96 differ only at such a page cut. A list has no fixed order for rows with the same time, so when the first or last row of a page shares its time with rows outside the page, another of those rows can take its place. A hot table that was filled again returns them in another order than cold blocks do.
- A smaller run on 1.4 million rows also had the same hash after every row came back, and a byte comparison of 150 of its queries counted 7 as different. Comparing all 596 row by row gave 410 with the same bytes, 157 with rows of equal time in another order, and 29 that differ only at a page cut, those 7 among them.

### A changed `indexes.json`

A query by a high-cardinality field that was not declared when the blocks left, on 185 blocks with no network delay, first reads after a restart:

| | Requests | Fetched | Time |
|---|---|---|---|
| Not declared | 603 | 28.0 MB | about 1,500 ms |
| Declared, blocks not yet read again | 603 | 28.0 MB | 713 to 743 ms |
| Declared, blocks read again, 33 matching rows | 4 | 247 KB | 47 ms |
| Declared, blocks read again, 10 matching rows | 1 | 198 KB | 41 ms |
| Declared, blocks read again, no matching row | 0 | 0 | 15 ms |

Reading the 185 blocks again took 72 s and grew what stays here from 7.86 to 8.59 MB. The collection's hourly pass starts it.

## Not built

- Rewriting blocks that have lost most of their rows.
- Fetching several blocks at once in backups.
- Setting the destination or `arcticAfterDays` from the console. The Documents tab shows where rows are.

## Not tested

A rented bucket (R2, B2, S3) or a real network, two API processes on one destination, a destination that runs out of space, and several collections moving at once.
