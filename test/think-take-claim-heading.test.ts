/**
 * `think --take` appends the synthesis as a take row on the anchor page, with the answer's first substantive line as
 * its claim. think's system prompt asks the model for an answer in sections ("Sections: Answer, Conflicts"), so a
 * typical answer starts with the line `## Answer`.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Contract: the claim is the first line that states something; a heading line or a horizontal rule is skipped,
 *     and an answer made only of them yields no take (TAKE_SKIPPED_EMPTY_ANSWER).
 *  2. Regression: claimFromAnswer stripped the `## ` marker and kept the heading text, so the take row appended to the
 *     person's page (file and database) read `Answer`. Fails on master.
 *  3. Existing coverage: think-persist-take pinned `## Verdict` → `Verdict` and `## Answer` → `Answer` (updated with
 *     this change); no test used think's own answer shape.
 *  4. Seam: `claimFromAnswer`, and `persistTakeFromSynthesis` on PGLite with a temporary brain repo.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { claimFromAnswer, persistTakeFromSynthesis } from '../src/core/think/persist-take.ts';
import { writePageThrough } from '../src/core/write-through.ts';

const THINK_SHAPED = '## Answer\n\nAlice Example leads the Halvorsen account and owns its renewal [people/alice-example].\n\n## Conflicts\n\nNone found.';

describe('claimFromAnswer skips the lines that label the answer', () => {
  test('think\'s own answer shape: the line under "## Answer" is the claim', () => {
    expect(claimFromAnswer(THINK_SHAPED)).toBe('Alice Example leads the Halvorsen account and owns its renewal [people/alice-example].');
  });

  test('any heading level, a heading with no text, and horizontal rules are skipped', () => {
    expect(claimFromAnswer('### Answer\n---\nThe renewal closes in March.')).toBe('The renewal closes in March.');
    expect(claimFromAnswer('#\n\n* * *\n\n- The renewal closes in March.')).toBe('The renewal closes in March.');
    expect(claimFromAnswer('# Summary\n___\n> The renewal closes in March.')).toBe('The renewal closes in March.');
  });

  test('a line that only starts with # is not a heading', () => {
    expect(claimFromAnswer('## Answer\n#1 priority is the Halvorsen renewal.')).toBe('#1 priority is the Halvorsen renewal.');
  });

  test('an answer made only of headings and rules has no claim', () => {
    expect(claimFromAnswer('## Answer\n\n---\n\n## Conflicts')).toBeNull();
  });
});

describe('think --take writes the claim, not the section title', () => {
  let engine: PGLiteEngine;
  let brainDir: string;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    brainDir = mkdtempSync(join(tmpdir(), 'gbrain-take-claim-'));
    await engine.setConfig('sync.repo_path', brainDir);
    await engine.putPage('people/alice-example', { type: 'person' as never, title: 'Alice Example', compiled_truth: 'Alice Example leads the Halvorsen account.' });
    expect((await writePageThrough(engine, 'people/alice-example', { sourceId: 'default' })).written).toBe(true);
  }, 60_000);
  afterAll(async () => {
    await engine.disconnect();
    rmSync(brainDir, { recursive: true, force: true });
  }, 60_000);

  test('the take row on the anchor page states the answer', async () => {
    const r = await persistTakeFromSynthesis(engine, { answer: THINK_SHAPED, synthesisOk: true }, { anchor: 'people/alice-example' });
    expect(r.warnings.filter((w) => w.startsWith('TAKE_'))).toEqual([]);
    expect(r.take_row).toBe(1);
    const rows = await engine.executeRaw<{ claim: string }>(
      `SELECT t.claim FROM takes t JOIN pages p ON p.id = t.page_id WHERE p.slug = 'people/alice-example' AND p.source_id = 'default'`);
    expect(rows.map((row) => row.claim)).toEqual(['Alice Example leads the Halvorsen account and owns its renewal [people/alice-example].']);
    expect(readFileSync(r.path!, 'utf-8')).not.toMatch(/\|\s*1\s*\|\s*Answer\s*\|/);
  }, 60_000);

  test('an answer with no substantive line appends nothing', async () => {
    const r = await persistTakeFromSynthesis(engine, { answer: '## Answer\n\n## Conflicts', synthesisOk: true }, { anchor: 'people/alice-example' });
    expect(r.take_row).toBeNull();
    expect(r.warnings).toContain('TAKE_SKIPPED_EMPTY_ANSWER');
  });
});
