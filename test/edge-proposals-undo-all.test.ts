import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test';
import { runEdgeProposals } from '../src/commands/edge-proposals.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { DREAM_TIMELINE_SOURCE } from '../src/core/cycle/edge-contradictions.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => {
  await resetPgliteState(engine);
  _resetCliExitVerdictForTests();
});
afterEach(() => { _resetCliExitVerdictForTests(); process.exitCode = 0; });

const subject = 'people/member-example';
const manual = '- **2026-01-01** | manual — Reviewed agreements';
const targets = ['companies/first-example', 'companies/second-example', 'companies/third-example'];
const summary = (slug: string) => `Ended works_at [[${slug}]]`;
const closure = (slug: string) => `- **2026-02-01** | ${DREAM_TIMELINE_SOURCE} — ${summary(slug)}`;

async function seed() {
  const page = await engine.putPage(subject, {
    type: 'person', title: 'Member', compiled_truth: 'Agreements.',
    timeline: [manual, ...targets.slice(0, 2).map(closure)].join('\n'),
  });
  const company = (slug: string) => engine.putPage(slug, { type: 'company', title: slug, compiled_truth: '' });
  const current = await company('companies/current-example');
  const ids: number[] = [];
  for (const slug of targets) {
    const target = await company(slug);
    const status = slug === targets[2] ? 'proposed' : 'applied';
    const [row] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO link_edge_proposals (from_page_id, a_to_page_id, b_to_page_id, source_id, link_type,
         evidence_hash, status, ending_to_page_id, close_date, generated_line)
       VALUES ($1, $2, $3, 'default', 'works_at', 'evidence', $4, $2, '2026-02-01', $5) RETURNING id`,
      [page.id, target.id, current.id, status, summary(slug)],
    );
    ids.push(Number(row.id));
  }
  return ids;
}

async function undo(...args: string[]) {
  const log = spyOn(console, 'log').mockImplementation(() => {});
  const err = spyOn(console, 'error').mockImplementation(() => {});
  try {
    await runEdgeProposals(engine, ['undo', ...args]);
    return { code: currentExitCode(), output: log.mock.calls.flat().join('\n'), error: err.mock.calls.flat().join('\n') };
  } finally {
    log.mockRestore();
    err.mockRestore();
  }
}

for (const json of [false, true]) {
  test(`undo --all-applied removes only applied closures (${json ? 'JSON' : 'text'})`, async () => {
    const ids = await seed();
    const result = await undo('--all-applied', ...(json ? ['--json'] : []));
    expect(result.code).toBe(0);
    if (json) {
      expect(JSON.parse(result.output)).toEqual(ids.slice(0, 2).map(id => ({ id, status: 'undone' })));
    } else {
      expect(result.output).toBe('2 applied proposal(s) undone.');
    }
    const page = await engine.getPage(subject);
    expect(page?.timeline.trim()).toBe(manual);
    const rows = await engine.executeRaw<{ status: string }>('SELECT status FROM link_edge_proposals ORDER BY id');
    expect(rows.map(row => row.status)).toEqual(['undone', 'undone', 'proposed']);
  });
}

test('undo without a selector requires an id', async () => {
  const missing = await undo();
  expect(missing.code).toBe(2);
  expect(missing.error).toContain('A proposal id is required');
});

test('undo with a single id removes only its closure', async () => {
  const [first] = await seed();
  const result = await undo(String(first));
  expect(result.code).toBe(0);
  expect(result.output).toBe(`#${first}: undone`);
  expect((await engine.getPage(subject))?.timeline.trim()).toBe([manual, closure(targets[1])].join('\n'));
});
