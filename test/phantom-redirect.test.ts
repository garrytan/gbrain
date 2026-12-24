/**
 * The duplicate check of `extract_facts` (src/core/cycle/duplicate-pages.ts) on
 * hermetic PGLite: which top-level pages are stubs, which pages each may
 * duplicate, and the audit log. That nothing changes, on both engines:
 * test/duplicate-pages-13156.test.ts.
 */

import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';
import { duplicateSummary, listDuplicatePages, stripFenceAndFrontmatterAndLeadingH1 } from '../src/core/cycle/duplicate-pages.ts';
import { findLikelyDuplicates, findPrefixCandidates } from '../src/core/entities/resolve.ts';
import {
  readRecentPhantomEvents,
  computePhantomAuditFilename,
} from '../src/core/facts/phantom-audit.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
});

// ─── Test helpers ──────────────────────────────────────────────────

async function putPage(
  slug: string,
  body: string,
  opts: { type?: string; title?: string; frontmatter?: Record<string, unknown> } = {},
): Promise<void> {
  await engine.putPage(slug, {
    title: opts.title ?? slug,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    type: (opts.type ?? 'person') as any,
    compiled_truth: body,
    frontmatter: opts.frontmatter ?? {},
    timeline: '',
  });
}

const FACT_FENCE = (rows: string): string => `# alice

## Facts

<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
${rows}
<!--- gbrain:facts:end -->
`;

const STUB_BODY = `# alice
`;

function withAuditDir<T>(fn: () => Promise<T>): Promise<T> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'duplicate-pages-'));
  return withEnv({ GBRAIN_AUDIT_DIR: root }, fn).finally(() => fs.rmSync(root, { recursive: true, force: true }));
}

// ─── stripFenceAndFrontmatterAndLeadingH1 unit tests ───────────────

describe('stripFenceAndFrontmatterAndLeadingH1 (A3 + codex #2 body-shape gate)', () => {
  test('empty body → empty residue', () => {
    expect(stripFenceAndFrontmatterAndLeadingH1('')).toBe('');
  });

  test('only an H1 → empty residue (stub shape)', () => {
    expect(stripFenceAndFrontmatterAndLeadingH1('# alice\n')).toBe('');
  });

  test('only an H1 + facts fence → empty residue (phantom with facts)', () => {
    // FACT_FENCE itself already starts with `# alice\n\n## Facts...`, so
    // we use it directly. Don't double-prepend STUB_BODY.
    const body = FACT_FENCE(
      `| 1 | A | fact | 1.0 | world | medium | 2026-01-01 |  | s |  |`,
    );
    expect(stripFenceAndFrontmatterAndLeadingH1(body)).toBe('');
  });

  test('real top-level page with prose → non-empty residue', () => {
    const body = `# World View

I believe in shipping fast and breaking things.

Subsequent paragraph with thoughts.
`;
    const residue = stripFenceAndFrontmatterAndLeadingH1(body);
    expect(residue.length).toBeGreaterThan(0);
    expect(residue).toContain('shipping fast');
  });

  test('codex #2: prose AND facts together → non-empty residue', () => {
    const body = `# World View

I have opinions about the world.

` + FACT_FENCE(`| 1 | I prefer async | preference | 1.0 | private | medium | 2026-01-01 |  | OH |  |`);
    const residue = stripFenceAndFrontmatterAndLeadingH1(body);
    // The residue MUST be non-empty: real pages with prose+facts must not be classified as phantom
    expect(residue.length).toBeGreaterThan(0);
    expect(residue).toContain('opinions about the world');
  });

  test('whitespace-only after strip → empty residue', () => {
    const body = '# alice\n\n\n   \n\n';
    expect(stripFenceAndFrontmatterAndLeadingH1(body)).toBe('');
  });
});

describe('findLikelyDuplicates', () => {
  test('names the page whose name starts the same, and says so', async () => {
    await putPage('people/alice-example', '# alice-example\n');
    await putPage('alice', STUB_BODY);
    expect(await findLikelyDuplicates(engine, 'default', 'alice')).toEqual([{ slug: 'people/alice-example', reason: 'longer_name' }]);
  });

  test('a page alone is no duplicate of anything, itself included', async () => {
    await putPage('alice', STUB_BODY);
    expect(await findLikelyDuplicates(engine, 'default', 'alice')).toEqual([]);
  });

  test('the same name comes with that reason, and a close spelling is only similar', async () => {
    await putPage('people/alice-example', '# alice-example\n', { title: 'Alice Example' });
    await putPage('projects/northwind-traders', '# Northwind\n', { type: 'project', title: 'Northwind Traders' });
    expect(await findLikelyDuplicates(engine, 'default', 'alice-example')).toEqual([{ slug: 'people/alice-example', reason: 'same_name' }]);
    expect(await findLikelyDuplicates(engine, 'default', 'northwind-trader')).toEqual([{ slug: 'projects/northwind-traders', reason: 'similar_name' }]);
  });

  test('a name with letters outside a-z is not cut down to the ones inside it (#13156)', async () => {
    await putPage('people/wei-chen', '# Wei Chen\n', { title: 'Wei Chen' });
    expect(await findLikelyDuplicates(engine, 'default', 'wei-李伟')).toEqual([]);
  });
});

// ─── findPrefixCandidates (codex #11) ──────────────────────────────

describe('findPrefixCandidates (codex #11 — surfaces ambiguity)', () => {
  test('single candidate', async () => {
    await putPage('people/alice-example', '# alice-example\n', { type: 'person' });
    const cands = await findPrefixCandidates(engine, 'default', 'alice');
    expect(cands.length).toBe(1);
    expect(cands[0].slug).toBe('people/alice-example');
  });

  test('multiple candidates across same dir (ambiguity case)', async () => {
    await putPage('people/alice-example', '# alice-example\n', { type: 'person' });
    await putPage('people/alice-other', '# alice-other\n', { type: 'person' });
    const cands = await findPrefixCandidates(engine, 'default', 'alice');
    expect(cands.length).toBe(2);
    const slugs = cands.map((c) => c.slug).sort();
    expect(slugs).toEqual(['people/alice-example', 'people/alice-other']);
  });

  test('candidates across MULTIPLE dirs (codex #11 — not per-dir top-1)', async () => {
    await putPage('people/alice-example', '# alice-example\n', { type: 'person' });
    await putPage('companies/alice-startup', '# alice-startup\n', { type: 'company' });
    const cands = await findPrefixCandidates(engine, 'default', 'alice');
    // Both must surface — the per-dir top-1 suppression in tryPrefixExpansion
    // would hide companies/alice-startup; this query must NOT have that bug.
    expect(cands.length).toBe(2);
    const slugs = cands.map((c) => c.slug).sort();
    expect(slugs).toEqual(['companies/alice-startup', 'people/alice-example']);
  });

  test('bare prefix without hyphen suffix matches (e.g. people/alice)', async () => {
    await putPage('people/alice', '# alice\n', { type: 'person' });
    const cands = await findPrefixCandidates(engine, 'default', 'alice');
    expect(cands.length).toBe(1);
    expect(cands[0].slug).toBe('people/alice');
  });

  test('false-positive guard: people/aliceberg does NOT match token=alice', async () => {
    await putPage('people/aliceberg-example', '# aliceberg\n', { type: 'person' });
    const cands = await findPrefixCandidates(engine, 'default', 'alice');
    expect(cands).toEqual([]);
  });

  test('source-scoped: candidates in another source not surfaced', async () => {
    // Insert a candidate manually in non-default source. sources schema:
    // (id, name, local_path, last_commit, last_sync_at, ...). Name is UNIQUE.
    await engine.executeRaw(
      `INSERT INTO sources (id, name) VALUES ('other', 'other-source') ON CONFLICT (id) DO NOTHING`,
    );
    await engine.executeRaw(
      `INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline, content_hash, frontmatter)
       VALUES ('people/alice-x', 'other', 'person', 'alice-x', '# x', '', 'h', '{}'::jsonb)`,
    );
    const cands = await findPrefixCandidates(engine, 'default', 'alice');
    expect(cands).toEqual([]);
  });
});

describe('listDuplicatePages', () => {
  test('no top-level pages: nothing listed', async () => {
    expect(await listDuplicatePages(engine, 'default', false)).toEqual({ scanned: 0, duplicates: [], more_pending: false, failures: [] });
  });

  test('lists the stub with another page, not the one without or a page with text of its own; the audit log has the pair', () => withAuditDir(async () => {
    await putPage('people/alice-example', '# alice-example\n');
    await putPage('alice', FACT_FENCE('| 1 | Founded Acme | fact | 1.0 | world | high | 2017-01-01 |  | linkedin |  |'));
    await putPage('people/manifesto-example', '# manifesto-example\n');
    await putPage('manifesto', '# manifesto\n\nReal prose here.\n');
    await putPage('zeta', '# zeta\n');
    const result = await listDuplicatePages(engine, 'default', false);
    expect({ scanned: result.scanned, duplicates: result.duplicates }).toEqual({ scanned: 3, duplicates: [{ page: 'alice', duplicate_of: 'people/alice-example', reason: 'longer_name' }] });
    expect(readRecentPhantomEvents().map(e => [e.outcome, e.phantom_slug, e.canonical_slug])).toEqual([['likely_duplicate', 'alice', 'people/alice-example']]);
  }));

  test('a dry run lists the same pairs and writes neither the audit log nor its position', () => withAuditDir(async () => {
    await putPage('people/alice-example', '# alice-example\n');
    await putPage('alice', STUB_BODY);
    await putPage('zeta', '# zeta\n');
    await withEnv({ GBRAIN_PHANTOM_REDIRECT_LIMIT: '1' }, async () => {
      for (let i = 0; i < 2; i++) {
        const result = await listDuplicatePages(engine, 'default', true);
        expect({ pages: result.duplicates.map(d => d.page), more_pending: result.more_pending }).toEqual({ pages: ['alice'], more_pending: true });
      }
    });
    expect(readRecentPhantomEvents()).toEqual([]);
  }));

  test('the summary names five pairs and counts the rest', () => {
    const pairs = Array.from({ length: 7 }, (_, i) => ({ page: `p${i}`, duplicate_of: `people/p${i}-example`, reason: 'longer_name' as const }));
    expect(duplicateSummary([])).toBe('');
    expect(duplicateSummary(pairs)).toBe('; 7 likely duplicate pair(s) to review, nothing merged: '
      + pairs.slice(0, 5).map(p => `${p.page} and ${p.duplicate_of} (its name starts the same)`).join(', ') + ', +2 more in details');
  });
});

// ─── Phantom audit module (idempotent rotation + read) ─────────────

describe('phantom-audit module', () => {
  test('computePhantomAuditFilename emits ISO-week shape', () => {
    // Pick a known date: 2026-05-17 is in ISO week 20
    const name = computePhantomAuditFilename(new Date(Date.UTC(2026, 4, 17)));
    expect(name).toMatch(/^phantoms-\d{4}-W\d{2}\.jsonl$/);
  });

  test('logPhantomEvent writes JSONL line; readRecent surfaces it', async () => {
    await withAuditDir(async () => {
      const { logPhantomEvent } = await import('../src/core/facts/phantom-audit.ts');
      logPhantomEvent({ outcome: 'redirected', phantom_slug: 'alice', canonical_slug: 'people/alice-example', fact_count: 3, source_id: 'default' });
      const events = readRecentPhantomEvents();
      const found = events.find((e) => e.phantom_slug === 'alice');
      expect(found).toBeDefined();
      expect(found?.outcome).toBe('redirected');
      expect(found?.fact_count).toBe(3);
    });
  });

  test('write failure does not throw (best-effort)', async () => {
    await withEnv({ GBRAIN_AUDIT_DIR: '/dev/null/cannot-mkdir/this-path' }, async () => {
      const { logPhantomEvent } = await import('../src/core/facts/phantom-audit.ts');
      // Should not throw — failure is logged to stderr
      expect(() => logPhantomEvent({ outcome: 'redirected', source_id: 'default' })).not.toThrow();
    });
  });
});
