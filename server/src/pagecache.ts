import { sql } from './db.js'

const SAVE_EVERY_MS = 5 * 60_000
const LOAD_PAGES = 16_384
const LOAD_PAGES_PER_MS = 32

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Large reads are fast because the operating system keeps the pages they need in memory. A restart on a server
 * that is short of memory loses them, so which pages those were is saved every few minutes and they are read back
 * at start, about 128 MB a second so that requests keep the disk.
 */
export async function initPageCache() {
  const [installed] = await sql`SELECT 1 FROM pg_extension WHERE extname = 'pgfincore'`
  if (!installed) return
  await sql`
    CREATE TABLE IF NOT EXISTS _ezbase_page_cache (
      relation OID NOT NULL,
      segment  INT NOT NULL,
      pages    VARBIT NOT NULL,
      PRIMARY KEY (relation, segment)
    )
  `
  void keepPageCache()
}

async function keepPageCache() {
  await load().catch((error) => console.error('ezbase: reading the saved page cache failed:', error))
  while (true) {
    await sleep(SAVE_EVERY_MS)
    await save().catch((error) => console.error('ezbase: saving the page cache failed:', error))
  }
}

async function load() {
  const started = Date.now()
  let total = 0
  // Newest segments first: recent rows are read most.
  const chunks = await sql<{ relation: number; segment: number; first: number; pages: number }[]>`
    SELECT relation, segment, first, bit_count(substring(pages FROM first + 1 FOR ${LOAD_PAGES}::int))::int AS pages
    FROM _ezbase_page_cache, generate_series(0, length(pages) - 1, ${LOAD_PAGES}::int) AS first
    WHERE segment * 1073741824::bigint < pg_relation_size(relation)
      AND bit_count(substring(pages FROM first + 1 FOR ${LOAD_PAGES}::int)) > 0
    ORDER BY segment DESC, relation, first
  `
  for (const { relation, segment, first, pages } of chunks) {
    await sql`
      SELECT pgfadvise_loader(c.oid::regclass, 'main', segment, true, false,
        repeat('0', ${first}::int)::varbit || substring(pages FROM ${first}::int + 1 FOR ${LOAD_PAGES}::int))
      FROM _ezbase_page_cache JOIN pg_class c ON c.oid = relation
      WHERE relation = ${relation} AND segment = ${segment}
    `
    total += pages
    await sleep(pages / LOAD_PAGES_PER_MS)
  }
  if (total) console.log(`ezbase: page cache of ${Math.round(total / 256)} MB read back in ${Math.round((Date.now() - started) / 1000)} s`)
}

async function save() {
  const relations = await sql<{ oid: number }[]>`
    SELECT oid FROM pg_class WHERE relkind IN ('r', 'i', 't') AND relpersistence = 'p' AND relfilenode <> 0
  `
  for (const { oid } of relations) {
    await sql`
      INSERT INTO _ezbase_page_cache
      SELECT c.oid, segment, databit FROM pg_class c, LATERAL pgfincore(c.oid::regclass, 'main', true)
      WHERE c.oid = ${oid} AND databit IS NOT NULL
      ON CONFLICT (relation, segment) DO UPDATE SET pages = EXCLUDED.pages WHERE _ezbase_page_cache.pages <> EXCLUDED.pages
    `
  }
  await sql`DELETE FROM _ezbase_page_cache WHERE relation NOT IN (SELECT oid FROM pg_class)`
}
