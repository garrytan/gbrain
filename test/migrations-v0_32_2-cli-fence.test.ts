/**
 * v0.32.2 verify: a live fenced row whose provenance starts with `cli:` is
 * indexed, not "not indexed". Fails when phaseCVerify drops cli: rows from the
 * index side but compares against every fence row. A genuinely absent row and
 * an expired row still behave as before.
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { __testing } from '../src/commands/migrations/v0_32_2.ts';
import { renderFactsTable, replaceOrInsertFactsFence, type ParsedFact } from '../src/core/facts-fence.ts';

let engine: PGLiteEngine;
let brainDir: string;
const SLUG = 'people/alice-example';
const OPTS = { yes: true, dryRun: false, noAutopilotInstall: true };

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});
afterAll(async () => { await engine.disconnect(); });

const row = (rowNum: number, claim: string): ParsedFact => ({
  rowNum, claim, kind: 'fact', confidence: 1, visibility: 'private', notability: 'medium',
  validFrom: '2026-01-01', source: 'manual', active: true,
});

async function seed(rows: ParsedFact[], indexed: Array<{ n: number; source: string; expired?: boolean }>) {
  const body = replaceOrInsertFactsFence('# Alice Example\n', renderFactsTable(rows));
  mkdirSync(join(brainDir, 'people'), { recursive: true });
  writeFileSync(join(brainDir, `${SLUG}.md`), `---\ntype: person\ntitle: Alice Example\n---\n\n${body}`);
  await engine.putPage(SLUG, { type: 'person', title: 'Alice Example', compiled_truth: body, frontmatter: {} });
  for (const r of indexed) {
    await engine.executeRaw(
      `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, notability, valid_from, source, confidence,
                          row_num, source_markdown_slug, expired_at)
       VALUES ('default', $1, $2, 'fact', 'private', 'medium', now(), $3, 1.0, $4, $1,
               CASE WHEN $5::boolean THEN now() ELSE NULL END)`,
      [SLUG, `Claim ${r.n}`, r.source, r.n, r.expired ?? false]);
  }
}

beforeEach(async () => {
  brainDir = mkdtempSync(join(tmpdir(), 'mig-v0_32_2-cli-'));
  await engine.executeRaw('DELETE FROM facts');
  await engine.executeRaw('DELETE FROM pages');
  await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = 'default'`, [brainDir]);
});

describe('phaseCVerify cli: provenance', () => {
  test('mixed ordinary and cli: live rows are in sync', async () => {
    await seed([row(1, 'Claim 1'), row(2, 'Claim 2')], [
      { n: 1, source: 'manual' }, { n: 2, source: 'cli:extract-conversation-facts' },
    ]);
    const r = await __testing.phaseCVerify(engine, OPTS);
    expect(r.status).toBe('complete');
  });

  test('a fence row absent from the index still fails', async () => {
    await seed([row(1, 'Claim 1'), row(2, 'Claim 2')], [{ n: 1, source: 'manual' }]);
    const r = await __testing.phaseCVerify(engine, OPTS);
    expect(r.status).toBe('failed');
    expect(r.detail).toContain('not indexed: 2');
  });

  test('a cli: row missing from the fence is not counted as indexed drift', async () => {
    await seed([row(1, 'Claim 1')], [
      { n: 1, source: 'manual' }, { n: 7, source: 'cli:extract-conversation-facts', expired: true },
    ]);
    const r = await __testing.phaseCVerify(engine, OPTS);
    expect(r.status).toBe('complete');
  });
});
