import { afterAll, describe, expect, test } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rederiveHiddenSql } from '../src/core/eligibility/sql.ts';
import { quarantineFilterFragment } from '../src/core/quarantine.ts';
import { CHRONICLE_BACKFILL_BATCH_SQL, readChronicleBackfillBatch } from '../src/core/engine-sql/chronicle-reads.ts';
import { listLinkPageMetadataForSlugs } from '../src/core/engine-sql/cli-reads-import.ts';

const MASTER_CHRONICLE_RETIREMENT = `AND NOT (lower(COALESCE(p.frontmatter->>'canonical', '')) IN ('false', 'no')
    OR btrim(COALESCE(p.frontmatter->>'superseded_by', '')) <> ''
    OR btrim(COALESCE(p.frontmatter->>'merged_into', '')) <> ''
    OR lower(COALESCE(p.frontmatter->>'status', '')) ~ '(^|[^a-z])(alias|redirect|redirected)([^a-z]|$)')`;
const MASTER_CHRONICLE_DONE = `AND c.extractor_version=$3 AND (
                  (c.state='extracted' AND NOT EXISTS (SELECT 1 FROM chronicle_page_state newer
                    WHERE newer.source_id=c.source_id AND newer.page_id=c.page_id AND newer.content_hash<>c.content_hash
                      AND (newer.state='extracted' OR (newer.state='skipped' AND newer.next_attempt_at IS NULL AND newer.reason IN ('not_chronicle_shaped','dream_generated','too_short','retired_page'))) AND newer.updated_at > c.updated_at))
                  OR (c.state IN ('pending','failed') AND c.trigger='backfill' AND c.attempts < 5)
                )) AS done`;
const root = mkdtempSync(join(tmpdir(), 'part7-meta-guard-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const guard = (file: string) => {
  const fixture = join(root, file);
  mkdirSync(join(fixture, 'src/core/engine-sql'), { recursive: true });
  copyFileSync(join(import.meta.dir, '../src/core/engine-sql', file), join(fixture, 'src/core/engine-sql', file));
  const p = Bun.spawnSync(['bun', 'scripts/check-engine-sql-dynamic.ts'], {
    cwd: join(import.meta.dir, '..'), env: { ...process.env, GBRAIN_GUARD_ROOT: fixture },
  });
  return new TextDecoder().decode(p.stdout) + new TextDecoder().decode(p.stderr);
};

describe('part7 metadata and chronicle representation', () => {
  test('chronicle positional SQL passes the unchanged dynamic guard', () => {
    expect(guard('chronicle-reads.ts')).not.toContain('FAIL:');
  });
  test('metadata scoped-slug positional SQL passes the unchanged dynamic guard', () => {
    const failures = guard('cli-reads-import.ts').split('\n').filter(line => line.startsWith('FAIL:'));
    // The unchanged prerequisite guestPredicateSql remains held; this fix cannot hide another diagnostic.
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("trustedSql(guestPredicateSql(tableGuest, 's.config', 'pages.source_id'))");
  });
  const scopes = [
    ['all', {}, ' AND p.id > $4', []],
    ['allSince', { since: '2026-01-01' }, ' AND p.updated_at >= $4::date AND p.id > $5', ['2026-01-01']],
    ['sources', { sourceIds: ['one'], sourceId: 'ignored' }, ' AND p.source_id = ANY($4::text[]) AND p.id > $5', [['one']]],
    ['sourcesSince', { sourceIds: ['one'], since: '2026-01-01' }, ' AND p.source_id = ANY($4::text[]) AND p.updated_at >= $5::date AND p.id > $6', [['one'], '2026-01-01']],
    ['source', { sourceId: 'one' }, ' AND p.source_id = $4 AND p.id > $5', ['one']],
    ['sourceSince', { sourceId: 'one', since: '2026-01-01' }, ' AND p.source_id = $4 AND p.updated_at >= $5::date AND p.id > $6', ['one', '2026-01-01']],
  ] as const;
  for (const [key, scope, suffix, extra] of scopes) {
    test(`${key} preserves canonical helpers, exact SQL and binds`, async () => {
      const expected = `SELECT p.id, p.source_id, p.slug, p.type, coalesce(p.compiled_truth, p.truth_lead) AS compiled_truth, p.frontmatter, p.effective_date, p.effective_date_source, p.content_hash,
              EXISTS (SELECT 1 FROM chronicle_page_state c WHERE c.page_id=p.id AND c.content_hash=p.content_hash
                ${MASTER_CHRONICLE_DONE}
         FROM pages p
        WHERE p.deleted_at IS NULL
          ${MASTER_CHRONICLE_RETIREMENT}
          AND ${rederiveHiddenSql('pages', 'p')} AND ${quarantineFilterFragment('p')}
          AND NOT EXISTS (SELECT 1 FROM sources s WHERE s.id = p.source_id AND s.archived = true)
          AND (p.type = ANY($1::text[]) OR p.slug LIKE ANY($2::text[]))${suffix}
        ORDER BY p.id LIMIT 500`;
      expect<string>(CHRONICLE_BACKFILL_BATCH_SQL[key]).toBe(expected);
      const calls: unknown[] = [];
      await readChronicleBackfillBatch({ executeRaw: async (text, params) => { calls.push({ text, params }); return []; } },
        { types: ['meeting'], slugPatterns: ['meetings/%'], extractorVersion: 2, afterId: 19, ...scope } as never);
      expect(calls).toEqual([{ text: expected, params: [['meeting'], ['meetings/%'], 2, ...extra, 19] }]);
    });
  }
  test('explicit empty sources avoid SQL even with sourceId', async () => {
    let calls = 0;
    expect(await readChronicleBackfillBatch({ executeRaw: async () => { calls++; return []; } },
      { types: [], slugPatterns: [], extractorVersion: 2, afterId: 0, sourceIds: [], sourceId: 'ignored' })).toEqual([]);
    expect(calls).toBe(0);
  });
  test('metadata keeps two bind slots and caller order', async () => {
    const calls: unknown[] = [];
    await listLinkPageMetadataForSlugs({ executeRaw: async (text: string, params: unknown[]) => { calls.push({ text, params }); return []; } } as never, 'one', ['z', 'a']);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ params: ['one', ['z', 'a']] });
  });
});
