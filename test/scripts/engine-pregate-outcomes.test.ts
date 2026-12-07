import { expect, test } from 'bun:test';
import { assessEngines, type ExpectedRefusal } from '../../scripts/lib/engine-pregate-outcomes.ts';

const step = () => ({ status: 'pass', detail: '' });
const clean = (engine = 'pglite'): any => ({ engine, ran: true, init: step(),
  import_smoke: Object.fromEntries(['import', 'get', 'search', 'list'].map(k => [k, step()])),
  verbs: Object.fromEntries(['cli', 'mcp'].map(k => [k, { seeded: true, cases: [{ case: 'recall', status: 'pass', detail: '' }] }])),
  lme: { questions: 1, answered: 1, scoreable: 1, scored: 1, all_arms: 1, errors: 0, degraded: {},
    arms: { keyword: {}, vector: {}, hybrid: {} } },
});
const row: ExpectedRefusal = { engine: 'rust', surface: 'import_smoke', case: 'import', code: 'engine_capability_missing', member: 'readLedgerSource', capability: 'persistence_journal', reason: 'Named import gap' };
const refused = () => { const e = clean('rust'); e.import_smoke.import = { status: 'refuse', detail: 'engine_capability_missing: readLedgerSource needs the persistence_journal capability' }; return e; };

test('a complete engine is clean, but every expected-pass failure is red', () => {
  expect(assessEngines([clean()], [], ['pglite']).problems).toEqual([]);
  for (const engine of ['pglite', 'postgres', 'rust']) {
    for (const change of [
      (e: any) => { e.init.status = 'refuse'; },
      (e: any) => { e.import_smoke.search.status = 'refuse'; },
      (e: any) => { e.import_smoke.list.status = 'fail'; },
      (e: any) => { e.verbs.cli.cases[0].status = 'refuse'; },
      (e: any) => { e.verbs.mcp.cases[0].status = 'differ'; },
      (e: any) => { e.verbs.mcp.cases = []; },
      (e: any) => { e.verbs.cli.seeded = false; },
      (e: any) => { e.lme.errors = 1; },
      (e: any) => { e.lme.degraded = { hybrid: 1 }; },
      (e: any) => { delete e.lme.arms.vector; },
      (e: any) => { e.ran = false; },
    ]) {
      const e = clean(engine); change(e);
      expect(assessEngines([e], [], [engine]).problems.length).toBeGreaterThan(0);
    }
  }
});

test('exact refusal identity matches once; wrong member, code, capability and stale rows fail', () => {
  expect(assessEngines([refused()], [row], ['rust'])).toEqual({ problems: [], expected: [row] });
  for (const key of ['case', 'member', 'capability', 'code'] as const) {
    expect(assessEngines([refused()], [{ ...row, [key]: 'other' }], ['rust']).problems.length).toBeGreaterThan(0);
  }
  expect(assessEngines([clean('rust')], [row], ['rust']).problems.join(' ')).toContain('stale');
  expect(assessEngines([refused()], [row, row], ['rust']).problems.join(' ')).toContain('duplicate');
  const e = refused(); e.import_smoke.import.detail = 'internal_error: engine_capability_missing readLedgerSource needs the persistence_journal capability';
  expect(assessEngines([e], [row], ['rust']).problems.length).toBeGreaterThan(0);
});

test('missing/duplicate engines and malformed outcomes fail closed', () => {
  expect(assessEngines([], [], ['pglite']).problems.length).toBeGreaterThan(0);
  expect(assessEngines([clean(), clean()], [], ['pglite']).problems.length).toBeGreaterThan(0);
  const e = clean(); e.lme.answered = null;
  expect(assessEngines([e], [], ['pglite']).problems.length).toBeGreaterThan(0);
});
