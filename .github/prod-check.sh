#!/usr/bin/env bash
# Runs one image the way Aura prod does: a 4 GiB container, 45k game documents of ~110 KB
# and ~850k player lines with Aura's declared indexes, and Aura's backfill write rate with
# autovacuum ANALYZE firing on the big table. Fails when ANALYZE or the API outgrows its
# budget, the container OOM-kills anything, or a 180-value `in` list stops using its index.
#
#   .github/prod-check.sh [image] [minutes] [pg_dump files...]
#
# Without dump files the documents are generated with Aura's shape. Before an Aura prod
# upgrade, pass dumps of Aura dev's real collections instead:
#   bin/aura dev ssh 'docker exec aura-ezbase pg_dump -U postgres -d ezbase -Fc -t db_default.col_games' > games.dump
#   (same for db_default.col_player_game_stats)
# Samples land in prod-check.csv: epoch, container anon bytes, API anon kB, largest postgres anon kB, its process.
set -Eeuo pipefail

IMAGE=${1:-ezbase:ci}
MINUTES=${2:-10}
NAME=ezbase-prod-check
VOLUME=ezbase-prod-check
PORT=7392
KEY=prod-check
URL=http://127.0.0.1:$PORT/api
H="Authorization: Bearer $KEY"
CSV=$PWD/prod-check.csv
GAMES=45000
ANALYZE_MAX_MB=512
API_MAX_MB=768
LEADERS_MAX_MS=1000

cleanup() {
  if [[ -n ${SAMPLER:-} ]]; then kill "$SAMPLER" 2>/dev/null || true; fi
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker volume rm "$VOLUME" >/dev/null 2>&1 || true
  if [[ -n ${TMP:-} ]]; then rm -rf "$TMP"; fi
}
cleanup
TMP=$(mktemp -d)
trap cleanup EXIT

fail() { printf 'FAIL: %s\n' "$*" >&2; docker exec "$NAME" tail -20 /var/log/supervisor/server.log >&2 2>/dev/null || true; exit 1; }
check() { printf '  ok  %s\n' "$*"; }
psql() { docker exec -i -u postgres "$NAME" psql -q -v ON_ERROR_STOP=1 -At -d ezbase "$@"; }
healthy() { for _ in $(seq 1 120); do curl -sf "$URL/health" >/dev/null && return; sleep 1; done; fail "$IMAGE did not become healthy"; }

docker run -d --name "$NAME" -m 4g --shm-size 1g -p "127.0.0.1:$PORT:7003" -e ADMIN_KEY=$KEY \
  -e EZBASE_URL=http://127.0.0.1:$PORT -v "$VOLUME:/data" "$IMAGE" >/dev/null
healthy
printf 'Seeding %s\n' "$(curl -s "$URL/health" | jq -r '"ezbase " + .version')"

for c in games player_game_stats; do
  curl -sf -X PUT -H "$H" -H 'Content-Type: application/json' -d '{}' "$URL/collections/$c/seed" >/dev/null
done
if (($# > 2)); then
  psql -c 'DROP TABLE db_default.col_games, db_default.col_player_game_stats'
  for dump in "${@:3}"; do
    docker cp "$dump" "$NAME:/tmp/seed.dump"
    docker exec -u postgres "$NAME" pg_restore --no-owner --role=ezbase -d ezbase /tmp/seed.dump
    docker exec "$NAME" rm /tmp/seed.dump
  done
  # Prod holds 45k games; relabeled copies of the real ones make up the difference.
  psql <<SQL
INSERT INTO db_default.col_games (id, data, created_at, updated_at)
  SELECT id || ':' || n, jsonb_set(data, '{id}', to_jsonb(id || ':' || n)), created_at, updated_at
  FROM db_default.col_games, generate_series(1, 3) n
  LIMIT greatest(0, $GAMES - (SELECT count(*) FROM db_default.col_games));
SQL
else
  psql <<SQL
DELETE FROM db_default.col_games; DELETE FROM db_default.col_player_game_stats;
INSERT INTO db_default.col_games (id, data, created_at, updated_at)
SELECT 'game:' || g, jsonb_build_object(
  'id', 'game:' || g, 'sport', sport, 'league', sport, 'season', 2021 + g % 6, 'seasonType', 'regular-season',
  'phase', CASE WHEN g % 10 < 8 THEN 'final' ELSE 'scheduled' END,
  'startsAtMs', 1700000000000 + g::bigint * 3600000,
  'round', jsonb_build_object('id', 'round:' || g / 16, 'competition', 'competition:' || g % 40),
  'teams', jsonb_build_object(
    'home', jsonb_build_object('canonicalId', 'team:' || g % 400, 'displayName', 'Team ' || g % 400, 'score', g % 50),
    'away', jsonb_build_object('canonicalId', 'team:' || g * 7 % 400, 'displayName', 'Team ' || g * 7 % 400, 'score', g % 37)),
  'winProbability', (SELECT jsonb_agg(jsonb_build_object('playId', (g::bigint * 1000 + i)::text,
    'homeWinPercentage', (g * i % 1000) / 1000.0, 'tiePercentage', 0)) FROM generate_series(1, 650) i),
  'recentPlays', (SELECT jsonb_agg(jsonb_build_object('id', (g::bigint * 1000 + i)::text,
    'type', (ARRAY['Pass Reception', 'Rush', 'Sack', 'Punt', 'Field Goal Good'])[1 + i % 5],
    'text', 'Player ' || (g + i) % 90 || ' pass complete to Player ' || g * i % 90 || ' for ' || i % 25 || ' yards to the TEAM ' || i % 50,
    'clock', (i % 15) || ':' || lpad((i % 60)::text, 2, '0'), 'period', 1 + i % 4, 'homeScore', i / 20, 'awayScore', i / 25))
    FROM generate_series(1, 200) i),
  'boxscore', (SELECT jsonb_agg(jsonb_build_object('athlete', jsonb_build_object('id', (g + i)::text, 'displayName', 'Player ' || (g + i) % 900),
    'stats', jsonb_build_array(i % 30, i % 7, (i % 13) || '-' || (i % 9), i % 4))) FROM generate_series(1, 240) i)
), 1700000000000 + g, 1700000000000 + g
FROM generate_series(1, $GAMES) g, LATERAL (SELECT (ARRAY['NFL', 'NBA', 'MLB', 'NHL', 'COLLEGE_FOOTBALL', 'COLLEGE_BASKETBALL'])[1 + g % 6] AS sport) s;
INSERT INTO db_default.col_player_game_stats (id, data, created_at, updated_at)
SELECT 'game:' || g || ':player:' || p, jsonb_build_object(
  'id', 'game:' || g || ':player:' || p, 'gameId', 'game:' || g, 'sport', 'NFL', 'group', 'passing',
  'canonicalPlayerId', 'player:' || (g * 31 + p) % 20000, 'canonicalTeamId', 'team:' || CASE WHEN p % 2 = 0 THEN g % 400 ELSE g * 7 % 400 END,
  'playerName', 'Player ' || (g * 31 + p) % 20000, 'source', 'espn', 'observedAt', 1700000000000 + g::bigint * 3600000,
  'stats', jsonb_build_object('passingYards', g * p % 400, 'completions', p % 30, 'attempts', p % 45, 'touchdowns', p % 4, 'interceptions', p % 2)
), 1700000000000 + g, 1700000000000 + g
FROM generate_series(1, 34000) g, generate_series(1, 25) p;
SQL
fi
read -r GAME_ROWS GAME_KB LINE_ROWS <<<"$(psql -F' ' -c "SELECT (SELECT count(*) FROM db_default.col_games),
  (SELECT avg(octet_length(data::text))::int / 1024 FROM (SELECT data FROM db_default.col_games LIMIT 500) s),
  (SELECT count(*) FROM db_default.col_player_game_stats)")"
check "$GAME_ROWS games of ~$GAME_KB KB, $LINE_ROWS player lines"

# Aura's declared indexes on these collections.
cat > "$TMP/indexes.json" <<'JSON'
{ "collections": {
  "games": { "indexes": [
    { "equals": ["phase", "sport"], "orderedBy": "startsAtMs" }, { "equals": ["phase"], "orderedBy": "updated" },
    { "equals": ["startsAtMs"] }, { "equals": ["sport", "season"], "orderedBy": "created" }, { "orderedBy": "updated" },
    { "equals": ["sport"], "orderedBy": "startsAtMs" }, { "equals": ["id"], "orderedBy": "created" },
    { "equals": ["sport", "season", "teams.home.canonicalId"], "orderedBy": "created" },
    { "equals": ["sport", "season", "teams.away.canonicalId"], "orderedBy": "created" },
    { "equals": ["sport", "round.competition"], "orderedBy": "startsAtMs" }, { "equals": ["sport", "round.id"], "orderedBy": "startsAtMs" } ] },
  "player_game_stats": { "indexes": [
    { "equals": ["canonicalPlayerId"], "orderedBy": "id" }, { "equals": ["gameId"], "orderedBy": "updated" },
    { "equals": ["gameId"], "orderedBy": "created" }, { "equals": ["gameId", "canonicalTeamId"], "orderedBy": "created" },
    { "equals": ["gameId", "canonicalPlayerId"], "orderedBy": "created" }, { "equals": ["sport"] } ] } } }
JSON
psql -c 'ALTER TABLE db_default.col_games SET (autovacuum_enabled = false)'
docker cp "$TMP/indexes.json" "$NAME:/data/indexes.json"
for _ in $(seq 1 900); do
  pending=$(curl -s -H "$H" "$URL/collections/games/indexes" "$URL/collections/player_game_stats/indexes" \
    | jq -s '[.[].declared[]? | select(.built != true)] | length' 2>/dev/null || echo 1)
  stats=$(psql -c "SELECT count(*) FROM pg_statistic_ext")
  [[ $pending == 0 && $stats -ge 13 ]] && ! psql -c "SELECT 1 FROM pg_stat_activity WHERE query ILIKE 'ANALYZE%' AND state = 'active'" | grep -q 1 && break
  sleep 2
done
check "declared indexes and field statistics in place ($stats statistics objects)"

# A forced ANALYZE in a fresh backend, measured by that backend's own peak RSS.
read -r ANALYZE_MS ANALYZE_MB <<<"$(psql -F' ' <<'SQL'
SELECT extract(epoch FROM clock_timestamp())::numeric * 1000 AS t0 \gset
ANALYZE db_default.col_games;
SELECT round(extract(epoch FROM clock_timestamp())::numeric * 1000 - :t0), (regexp_match(pg_read_file('/proc/self/status'), 'VmHWM:\s+(\d+)'))[1]::bigint / 1024;
SQL
)"
((ANALYZE_MB <= ANALYZE_MAX_MB)) || fail "ANALYZE of games peaked at $ANALYZE_MB MB (limit $ANALYZE_MAX_MB MB)"
check "ANALYZE of games: $ANALYZE_MB MB peak, $ANALYZE_MS ms"

# The leaders aggregate: one sport's player lines over 180 games.
IDS=$(psql -c "SELECT json_agg(id) FROM (SELECT data->>'gameId' AS id FROM db_default.col_player_game_stats
  WHERE data->>'sport' = 'NFL' GROUP BY 1 ORDER BY 1 LIMIT 180) s")
LEADERS=$(jq -nc --argjson ids "$IDS" '{where: [["gameId", "in", $ids]], groupBy: ["canonicalPlayerId"],
  select: {games: ["count"], yards: ["sum", "stats.passingYards"]}, orderBy: "yards", order: "desc", limit: 10}')
leaders() { curl -s -D - -o /dev/null -X POST -H "$H" -H 'X-Ezbase-Explain: 1' -H 'Content-Type: application/json' -d "$LEADERS" "$URL/collections/player_game_stats/aggregate"; }
leaders >/dev/null
HEADERS=$(leaders)
PLAN=$(grep -i '^x-ezbase-plan:' <<<"$HEADERS" | cut -d' ' -f2- | tr -d '\r')
LEADERS_MS=$(grep -io 'db;dur=[0-9.]*' <<<"$HEADERS" | cut -d= -f2)
[[ $PLAN == index=* ]] || fail "leaders aggregate over 180 games did not use an index: $PLAN"
awk "BEGIN { exit !($LEADERS_MS <= $LEADERS_MAX_MS) }" || fail "leaders aggregate took $LEADERS_MS ms (limit $LEADERS_MAX_MS ms)"
check "leaders aggregate over 180 games: $LEADERS_MS ms, $PLAN"

# Aura's backfill: 67k player lines and 2.4k games per 8 minutes, each game read, patched
# with its box score and replaced, under Aura's heaviest list reads. Autovacuum analyzes
# games after every ~1% of it changes.
psql -c "SELECT json_build_object('id', id, 'data', data) FROM db_default.col_games TABLESAMPLE SYSTEM (5) LIMIT 1200" > "$TMP/games.jsonl"
psql -c "SELECT json_build_object('id', id, 'data', data) FROM db_default.col_player_game_stats TABLESAMPLE SYSTEM (2) LIMIT 15000" > "$TMP/player_game_stats.jsonl"
psql -c 'ALTER TABLE db_default.col_games SET (autovacuum_enabled = true, autovacuum_analyze_scale_factor = 0.01, autovacuum_analyze_threshold = 50)'

docker exec -i "$NAME" tee /tmp/sample.sh >/dev/null <<'SH'
while true; do
  bun=0; top=0; title=""
  for p in /proc/[0-9]*; do
    read -r comm < $p/comm 2>/dev/null || continue
    [ "$comm" = bun ] || [ "$comm" = postgres ] || continue
    while read -r k v _; do [ "$k" = RssAnon: ] && a=$v && break; done < $p/status
    if [ "$comm" = bun ]; then bun=$((bun + a))
    elif [ "$a" -gt "$top" ]; then top=$a; title=$(tr '\0' ' ' < $p/cmdline | cut -c1-80); fi
  done
  while read -r k v; do [ "$k" = anon ] && anon=$v && break; done < /sys/fs/cgroup/memory.stat
  echo "$(date +%s),$anon,$bun,$top,\"$title\""
  sleep 2
done
SH
docker exec "$NAME" bash /tmp/sample.sh > "$CSV" &
SAMPLER=$!

cat > "$TMP/replay.mjs" <<'JS'
import fs from 'node:fs'
const [base, key, minutes, dir] = process.argv.slice(2)
const load = (f) => fs.readFileSync(`${dir}/${f}`, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
const lines = load('player_game_stats.jsonl'), games = load('games.jsonl')
const headers = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }
const end = Date.now() + Number(minutes) * 60_000
let sent = 0, failed = 0, inflight = 0
async function call(method, col, id, body) {
  const r = await fetch(`${base}/collections/${col}/${encodeURIComponent(id)}`, { method, headers, body: body && JSON.stringify(body) })
  await r.arrayBuffer()
  sent++
  if (!r.ok) failed++
}
async function write(col, doc) {
  inflight++
  try {
    if (col === 'games') {
      await call('GET', col, doc.id)
      await call('PATCH', col, doc.id, { boxscore: doc.data.boxscore ?? null, teams: doc.data.teams ?? null })
    }
    await call('PUT', col, doc.id, { ...doc.data, backfilledAt: Date.now() })
  } catch { failed++ } finally { inflight-- }
}
const stream = (col, docs, perSecond) => new Promise((done) => {
  const start = Date.now()
  let i = 0
  const step = () => {
    if (Date.now() > end) return done()
    for (const due = Math.floor((Date.now() - start) * perSecond / 1000); i < due; i++) if (inflight < 256) write(col, docs[i % docs.length])
    setTimeout(step, 20)
  }
  step()
})
// Aura's API reads alongside: its slowest list on prod every 5 s for two sports, and 1,000 full games every 30 s.
const reads = []
const list = (where, extra) => reads.push(fetch(`${base}/collections/games?where=${encodeURIComponent(JSON.stringify(where))}&${extra}`, { headers })
  .then(async (r) => { await r.arrayBuffer(); sent++; if (!r.ok) failed++ }, () => failed++))
const slow = setInterval(() => { for (const sport of ['COLLEGE_BASKETBALL', 'COLLEGE_FOOTBALL']) list([['sport', '==', sport]], 'limit=7500&fields=startsAtMs,teams') }, 5000)
const page = setInterval(() => list([['sport', '==', 'NBA']], 'limit=1000&orderBy=startsAtMs'), 30000)
await Promise.all([stream('player_game_stats', lines, 67000 / 480), stream('games', games, 2400 / 480)])
clearInterval(slow)
clearInterval(page)
await Promise.all(reads)
while (inflight) await new Promise((r) => setTimeout(r, 100))
console.log(`${sent} ${failed}`)
JS
printf 'Replaying the backfill for %s minutes\n' "$MINUTES"
read -r SENT FAILED <<<"$(node "$TMP/replay.mjs" "$URL" "$KEY" "$MINUTES" "$TMP")"
kill "$SAMPLER" 2>/dev/null || true
SAMPLER=

ANALYZES=$(psql -c "SELECT autoanalyze_count FROM pg_stat_user_tables WHERE relid = 'db_default.col_games'::regclass")
OOM=$(docker exec "$NAME" sh -c "grep '^oom_kill ' /sys/fs/cgroup/memory.events | cut -d' ' -f2")
# The API's own peak RSS since boot: its spikes last under a second, shorter than the samples.
API_PEAK=$(docker exec "$NAME" bash -c 'for p in /proc/[0-9]*; do if [ "$(cat $p/comm)" = bun ]; then awk "/^VmHWM/ {print int(\$2 / 1024)}" $p/status; fi; done')
read -r PG_MAX API_START API_END <<<"$(awk -F, -v n="$(wc -l < "$CSV")" '
  { if ($4 > pg) pg = $4 }
  NR <= 30 { s += $3; sn++ } NR > n - 30 { e += $3; en++ }
  END { printf "%d %d %d", pg / 1024, s / sn / 1024, e / en / 1024 }' "$CSV")"
((OOM == 0)) || fail "the container OOM-killed $OOM processes"
((FAILED == 0)) || fail "$FAILED of $SENT backfill requests failed"
((ANALYZES > 0)) || fail "autovacuum never analyzed games during the backfill"
((PG_MAX <= ANALYZE_MAX_MB)) || fail "a postgres process reached $PG_MAX MB during the backfill (limit $ANALYZE_MAX_MB MB)"
((API_PEAK <= API_MAX_MB)) || fail "the API peaked at $API_PEAK MB during the backfill (limit $API_MAX_MB MB)"
check "backfill: $SENT requests, autovacuum analyzed games $ANALYZES times, largest postgres process $PG_MAX MB"
check "API memory: $API_START MB in the first minute, $API_END MB in the last, $API_PEAK MB peak"
printf 'Prod-shaped check passed (samples in %s)\n' "$CSV"
