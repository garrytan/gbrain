/**
 * Part 9: the raw statements part 9 touched print master's row order again. Earlier part 9 commits (0cd6877850,
 * 708ec1e451) added `COLLATE "C"` to these ORDER BY clauses, which master sends without a collation, so a Postgres
 * brain with an en_US collation listed their rows in a different order than master did. The caller statements below
 * run through `engine.executeRaw`, which the Rust engine refuses, so no Rust order applies to them; PGLite sorts bytes
 * either way and Postgres sorts by its database collation, as on master (ruling A1, RUST_ENGINE_INTERFACES.md
 * "Text order"). The two access-setup.ts statements are typed members (d5f4180e29) that carry master's caller
 * statements from src/commands/access-serves.ts; the Rust engine answers them in byte order, and
 * test/engine-parity/text-order-pin.test.ts checks each engine against its own order.
 *
 * Each master text below was copied out of origin/master 1cbb948a85, never produced from the callers. Each pin
 * extracts the whole string literal that starts with the anchor from the current file and compares it exactly, so a
 * collation added back to any clause, or a tie-break added after one, fails here.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

/** The one string literal in `src` whose text (quote included) starts with `anchor`, up to its closing quote. */
function literalAt(src: string, anchor: string): string {
  const start = src.indexOf(anchor);
  expect(start, `anchor not found: ${anchor}`).toBeGreaterThan(-1);
  expect(src.indexOf(anchor, start + 1), `anchor occurs twice: ${anchor}`).toBe(-1);
  const quote = anchor[0]!;
  expect(["'", '`', '"']).toContain(quote);
  const end = src.indexOf(quote, start + 1);
  expect(end).toBeGreaterThan(start);
  return src.slice(start, end + 1);
}

interface Pin { file: string; anchor: string; master: string }

/** Master's refusal-breaker caller statement (src/core/persistence/refusal-breaker.ts:69-73 at 1cbb948a85). */
const SUPPRESSED_WRITES_MASTER = '`SELECT slug,error_code,\n'
  + "      count(*)::text AS refusals,(array_agg(request_id::text ORDER BY sequence DESC))[1] AS last_request_id,(array_agg(error_detail->>'origin' ORDER BY sequence DESC))[1] AS cause\n"
  + "    FROM persistence_requests WHERE source_id=$1 AND intent IS NOT NULL AND NOT compacted AND operation='submit_job' AND state IN ('failed','conflict')\n"
  + "      AND error_code IS NOT NULL AND completed_at > now()-($2::double precision*interval '1 hour')\n"
  + '    GROUP BY slug,digest,error_code HAVING count(*) >= $3 ORDER BY slug LIMIT $4`';

const PINS: Pin[] = [
  {
    file: 'src/commands/diag.ts',
    anchor: "'SELECT id, local_path, last_commit, last_sync_at FROM sources",
    master: "'SELECT id, local_path, last_commit, last_sync_at FROM sources WHERE archived IS NOT TRUE ORDER BY id'",
  },
  {
    file: 'src/commands/diag.ts',
    anchor: "`SELECT s.id AS source_id, h.completed_keys->0->>'code' AS code",
    master: "`SELECT s.id AS source_id, h.completed_keys->0->>'code' AS code, count(*) AS n FROM op_checkpoints h\n"
      + "       JOIN sources s ON s.id=h.completed_keys->0->>'source_id' AND s.incarnation::text=h.completed_keys->0->>'incarnation'\n"
      + '      WHERE h.op=$1 GROUP BY 1, 2 ORDER BY 1, 2`',
  },
  {
    file: 'src/commands/integrity.ts',
    anchor: '`\n    SELECT id, source_id, slug, compiled_truth, body_storage\n',
    master: '`\n    SELECT id, source_id, slug, compiled_truth, body_storage\n    FROM pages\n'
      + '    WHERE deleted_at IS NULL ${typeCondition} ${validateCondition}\n    ORDER BY source_id, slug\n    LIMIT $1\n  `',
  },
  {
    file: 'src/commands/serve-http-webhooks.ts',
    anchor: '`SELECT id, local_path, config FROM sources\n',
    master: '`SELECT id, local_path, config FROM sources\n         WHERE archived = false\n'
      + "           AND ((config->>'github_repo' = $1)\n"
      + "             OR (config->>'kind' = 'github' AND config->>'webhook_secret' IS NOT NULL))\n         ORDER BY id`",
  },
  {
    file: 'src/core/people/synthesize.ts',
    anchor: '`SELECT id, incarnation::text AS incarnation, archived,\n',
    master: '`SELECT id, incarnation::text AS incarnation, archived,\n'
      + "    COALESCE(config->>'guest', '') = 'true' OR EXISTS (SELECT 1 FROM guest_sources g WHERE g.source_id = s.id) AS guest FROM sources s ORDER BY id`",
  },
  {
    file: 'src/core/persistence/refusal-breaker.ts',
    anchor: '`SELECT count(*)::text AS count,error_code,\n',
    master: '`SELECT count(*)::text AS count,error_code,\n'
      + "      (array_agg(request_id::text ORDER BY sequence DESC))[1] AS request_id,(array_agg(error_detail->>'origin' ORDER BY sequence DESC))[1] AS detail_origin\n"
      + '    FROM persistence_requests WHERE source_id=$1 AND slug=$2 AND intent IS NOT NULL AND NOT compacted AND digest=$3\n'
      + "      AND principal_kind=$4 AND principal_id=$5 AND state IN ('failed','conflict') AND error_code IS NOT NULL\n"
      + "      AND completed_at > now()-($6::double precision*interval '1 hour')\n"
      + '    GROUP BY error_code ORDER BY count(*) DESC LIMIT 1`',
  },
  {
    file: 'src/core/storage-manifest/adopt.ts',
    anchor: '`\n    SELECT ${INTERIM_COLUMNS}, p.deleted_at IS NOT NULL AS deleted,\n',
    master: '`\n    SELECT ${INTERIM_COLUMNS}, p.deleted_at IS NOT NULL AS deleted,\n'
      + '      EXISTS (SELECT 1 FROM tags t WHERE t.page_id = p.id AND t.tag = $4) AS tagged\n    FROM pages p\n'
      + "    WHERE p.source_id = $1 AND p.type = $2 AND left(p.slug, length($3)) = $3 AND p.slug <> $3 || 'index'${includeDeleted ? '' : ' AND p.deleted_at IS NULL'}\n"
      + '    ORDER BY p.slug`',
  },
  {
    // The typed member's statement is master's caller statement (src/commands/access-serves.ts keysStillReading).
    file: 'src/core/engine-sql/access-setup.ts',
    anchor: '"SELECT name, member_id, federated_read FROM access_tokens',
    master: '"SELECT name, member_id, federated_read FROM access_tokens WHERE revoked_at IS NULL AND member_id IS NOT NULL'
      + " AND source_grant = 'federated' AND source_id <> $1 AND $1 = ANY(federated_read) ORDER BY name\"",
  },
  {
    file: 'src/core/engine-sql/access-setup.ts',
    anchor: "'SELECT client_id FROM oauth_clients",
    master: "'SELECT client_id FROM oauth_clients WHERE deleted_at IS NULL AND member_id IS NULL ORDER BY client_id'",
  },
  {
    // Master's caller statement for the token names of `gbrain access serves` (src/commands/access-serves.ts:145 at 1cbb948a85).
    file: 'src/core/engine-sql/access-setup.ts',
    anchor: "'SELECT DISTINCT name FROM access_tokens",
    master: "'SELECT DISTINCT name FROM access_tokens WHERE revoked_at IS NULL AND member_id IS NULL ORDER BY name'",
  },
  {
    // Master's caller statement for the sources holding a slug in `gbrain quarantine clear` (src/commands/quarantine.ts:215 at 1cbb948a85, quoted there in backticks).
    file: 'src/core/engine-sql/part7b-71b.ts',
    anchor: "'SELECT source_id FROM pages WHERE slug = $1 AND deleted_at IS NULL",
    master: "'SELECT source_id FROM pages WHERE slug = $1 AND deleted_at IS NULL ORDER BY source_id'",
  },
  {
    // Master's caller statement for the slugs the refusal breaker holds back (src/core/persistence/refusal-breaker.ts:69 at 1cbb948a85).
    file: 'src/core/engine-sql/doctor-persistence.ts',
    // The member listRefusalBreakerRows (master's own, COLLATE "C") shares every line but the last, so the anchor runs to it.
    anchor: SUPPRESSED_WRITES_MASTER.slice(0, -1),
    master: SUPPRESSED_WRITES_MASTER,
  },
];

describe('part 9 raw statements keep master text and order', () => {
  expect(PINS.length).toBe(12);
  for (const pin of PINS) {
    test(`${pin.file}: ${pin.master.slice(1, 48).replace(/\s+/g, ' ')}`, () => {
      expect(literalAt(read(pin.file), pin.anchor)).toBe(pin.master);
    });
  }

  test('no raw-statement file above sorts by a collation master does not send', () => {
    for (const file of new Set(PINS.map(p => p.file).filter(f => !f.includes('/engine-sql/')))) {
      expect({ file, collations: read(file).split('COLLATE "C"').length - 1 }).toEqual({ file, collations: 0 });
    }
  });

  test('integrity keeps master\'s in-memory order (slug, then source id, by localeCompare) on both scan paths', () => {
    const src = read('src/commands/integrity.ts');
    const sort = '.sort((a, b) =>\n    a.slug.localeCompare(b.slug) || a.source_id.localeCompare(b.source_id)\n  );';
    const indented = '.sort((a, b) =>\n      a.slug.localeCompare(b.slug) || a.source_id.localeCompare(b.source_id)\n    );';
    expect(src.split(`const allRefs = (await engine.listAllPageRefs())${sort}`).length).toBe(2);
    expect(src.split(`const allRefs = (await engine.listAllPageRefs())${indented}`).length).toBe(2);
    expect(src).not.toContain('byteRefOrder');
    expect(src).not.toContain('byteCompare');
  });
});
