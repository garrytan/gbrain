import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { assessEngines as assessAt, type ExpectedRefusal } from '../../scripts/lib/engine-pregate-outcomes.ts';
import { capabilityMissing } from '../../src/core/rust-engine/errors.ts';
import { RESPONSE_SCHEMAS } from '../../src/core/verbs.ts';
import { CONFORMANCE_CASES } from '../../src/core/verbs/conformance-fixtures.ts';

/** The 32 checks runConformance reports on each surface, from its own sources: tools/list checks, then the cases. */
const CHECKS = [...Object.keys(RESPONSE_SCHEMAS).map(v => `tools/list advertises ${v}`), 'synthesize is marked expensive ([EXPENSIVE prefix)', ...CONFORMANCE_CASES.map(c => c.name)];
const FENCE = CONFORMANCE_CASES.find(c => /never leaks private facts to remote callers/.test(c.name))!.name;
const step = () => ({ status: 'pass', detail: '' });
const m = { p_at_5: 0, r_at_5: 0.5, mrr: 0.5, ndcg_at_5: 0.5 };
const clean = (engine = 'pglite'): any => ({ engine, ran: true, init: step(),
  import_smoke: Object.fromEntries(['import', 'get', 'search', 'list'].map(k => [k, step()])),
  verbs: Object.fromEntries(['cli', 'mcp'].map(k => [k, { seeded: true, cases: CHECKS.map(c => ({ case: c, status: 'pass', detail: '' })) }])),
  lme: { questions: 1, answered: 1, scoreable: 1, scored: 1, all_arms: 1, errors: 0, degraded: {},
    arms: { keyword: { ...m }, vector: { ...m }, hybrid: { ...m } } },
});
/** The checks below run on a one-question sample, the size the clean fixture answers. */
const assessEngines = (engines: unknown, rows: readonly unknown[], requested: readonly string[]) => assessAt(engines, rows, requested, 1);
const row: ExpectedRefusal = { engine: 'rust', surface: 'import_smoke', case: 'import', code: 'engine_capability_missing', member: 'readLedgerSource', capability: 'persistence_journal', reason: 'Named import gap' };
const refused = () => { const e = clean('rust'); e.import_smoke.import = { status: 'refuse', detail: "engine_capability_missing: This brain's engine does not support readLedgerSource yet (it needs the persistence_journal capability), so nothing ran." }; return e; };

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

test('the workflow runs on every pre-gate policy input, the issue job checks them out, and comments say what fails', async () => {
  const { existsSync, readFileSync } = await import('node:fs');
  const { join, posix } = await import('node:path');
  const { load } = await import('js-yaml');
  const { fileURLToPath } = await import('node:url');
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const text = readFileSync(join(root, '.github/workflows/engine-pregate-nightly.yml'), 'utf8');
  const wf: any = load(text);
  // Relative runtime imports inside scripts/, followed through .ts files (type-only imports never run).
  const closure = (start: string) => {
    const seen = new Set<string>(); const todo = [start];
    while (todo.length) {
      const f = todo.pop()!;
      if (seen.has(f)) continue;
      seen.add(f);
      if (!f.endsWith('.ts')) continue;
      for (const m of readFileSync(join(root, f), 'utf8').matchAll(/^import (?!type )[^;]*? from '(\.[^']+)'/gm)) {
        // Repository paths use / on every platform, as the workflow file does.
        const dep = posix.normalize(posix.join(posix.dirname(f), m[1]!));
        if (dep.startsWith('scripts/')) todo.push(dep);
      }
    }
    return [...seen];
  };
  const producer = closure('scripts/engine-pregate.ts'), router = closure('scripts/engine-pregate-issue.ts');
  for (const f of [...producer, ...router]) expect(existsSync(join(root, f))).toBe(true);
  const policy = [...new Set([...producer, ...router])].filter(f => f.includes('engine-pregate'));
  expect(policy).toContain('scripts/engine-pregate-expected-refusals.json');
  expect(policy).toContain('scripts/lib/engine-pregate-outcomes.ts');
  for (const f of policy) expect(wf.on.pull_request.paths).toContain(f);
  const checkout = wf.jobs.issue.steps.find((s: any) => s.uses?.startsWith('actions/checkout@'));
  const sparse = String(checkout.with['sparse-checkout']).split('\n').map((l: string) => l.trim()).filter(Boolean);
  for (const f of router) expect(sparse.some((d: string) => f.startsWith(`${d}/`))).toBe(true);
  expect(text).not.toMatch(/^# Report only/m);
  expect(text).toContain('scripts/engine-pregate-expected-refusals.json');
});

const problems = (engines: unknown[], rows: unknown[] = [], requested = ['pglite']) => assessEngines(engines, rows as ExpectedRefusal[], requested).problems;

test('the checked-in conformance inventory is the 32 checks runConformance reports', () => {
  expect(JSON.parse(readFileSync(new URL('../../scripts/engine-pregate-conformance-checks.json', import.meta.url), 'utf8'))).toEqual(CHECKS);
  expect(CHECKS).toHaveLength(32);
});

test('each surface must report every conformance check exactly once', () => {
  expect(problems([clean()])).toEqual([]);
  for (const surface of ['cli', 'mcp']) {
    const one = clean(); one.verbs[surface].cases = one.verbs[surface].cases.slice(0, 1);
    expect(problems([one]).join(' ')).toContain(`${surface}: missing 31 of 32 checks: ${CHECKS[1]}`);
    const fewer = clean(); fewer.verbs[surface].cases = fewer.verbs[surface].cases.filter((c: any) => c.case !== FENCE);
    expect(problems([fewer]).join(' ')).toContain(`${surface}: missing 1 of 32 checks: ${FENCE}`);
    const dup = clean(); dup.verbs[surface].cases[1] = { ...dup.verbs[surface].cases[0] };
    expect(problems([dup]).join(' ')).toContain(`duplicate check ${CHECKS[0]}`);
    const unknown = clean(); unknown.verbs[surface].cases.push({ case: 'made up', status: 'pass', detail: '' });
    expect(problems([unknown]).join(' ')).toContain('unknown check made up');
  }
});

test('retrieval needs a finite P@5, R@5, MRR and nDCG@5 on every arm; zero is a score', () => {
  const empty = clean(); empty.lme.arms = { keyword: {}, vector: {}, hybrid: {} };
  expect(problems([empty]).length).toBeGreaterThan(0);
  for (const bad of [Number.NaN, null, '0.5', Infinity, undefined]) {
    const e = clean(); e.lme.arms.vector.mrr = bad;
    expect(problems([e]).length).toBeGreaterThan(0);
  }
  const zero = clean(); zero.lme.arms.hybrid = { p_at_5: 0, r_at_5: 0, mrr: 0, ndcg_at_5: 0 };
  expect(problems([zero])).toEqual([]);
});

test('only the CLI fence case with its trusted-caller detail may be an expected difference', () => {
  const trusted = 'CLI transport is trusted: card.open_threads: must not contain "PRIVATE-SENTINEL"';
  const set = (surface: string, name: string, detail: string) => {
    const e = clean(); const c = e.verbs[surface].cases.find((x: any) => x.case === name);
    Object.assign(c, { status: 'expected-difference', detail }); return e;
  };
  expect(problems([set('cli', FENCE, trusted)])).toEqual([]);
  expect(problems([set('cli', CHECKS[10]!, trusted)]).length).toBeGreaterThan(0);
  expect(problems([set('cli', FENCE, 'CLI transport is trusted: recall: wrong answer')]).length).toBeGreaterThan(0);
  expect(problems([set('mcp', FENCE, trusted)]).length).toBeGreaterThan(0);
});

test('a refusal must name its code, member and capability in one terminal error', () => {
  const real = refused(); real.import_smoke.import.detail = "engine_capability_missing: This brain's engine does not support readLedgerSource yet (it needs the persistence_journal capability), so nothing ran.";
  expect(problems([real], [row], ['rust'])).toEqual([]);
  for (const detail of [
    "engine_capability_missing: wrapper requires persistence_journal capability; This brain's engine does not support readLedgerSource yet (it needs the pages capability).",
    'engine_capability_missing: readLedgerSource needs the pages capability (persistence_journal capability missing)',
    'engine_capability_missing: readLedgerSource needs the persistence_journal capability | internal_error: boom',
  ]) {
    const e = refused(); e.import_smoke.import.detail = detail;
    expect({ detail, problems: problems([e], [row], ['rust']).length > 0 }).toEqual({ detail, problems: true });
  }
});

test('a malformed engine error is reported, not thrown', () => {
  const e = clean(); e.error = { toString: null }; e.ran = false; e.not_run_reason = { toString: null };
  expect(() => problems([e])).not.toThrow();
  expect(problems([e]).join(' ')).toContain('did not complete');
});

test('policy rows need every field as text and a known engine and surface', () => {
  for (const key of ['engine', 'surface', 'case', 'code', 'member', 'capability', 'reason'] as const) {
    const { [key]: _, ...partial } = row;
    expect({ key, p: problems([refused()], [partial], ['rust']).join(' ') }).toEqual({ key, p: expect.stringContaining('invalid or duplicate expected refusal') });
  }
  expect(problems([refused()], [{ ...row, engine: 'rusty' }], ['rust']).join(' ')).toContain('invalid or duplicate expected refusal');
  expect(problems([refused()], [{ ...row, surface: 'importsmoke' }], ['rust']).join(' ')).toContain('invalid or duplicate expected refusal');
  expect(() => problems([refused()], [null, 7, 'x'], ['rust'])).not.toThrow();
  expect(problems([clean()], [null], ['pglite']).join(' ')).toContain('invalid or duplicate expected refusal');
});

test('an empty engine selection is refused', async () => {
  expect(problems([clean()], [], [])).toEqual(['no engine was requested']);
  const { parseArgs } = await import('../../scripts/engine-pregate.ts');
  for (const engines of [',', ' , ', '']) expect(() => parseArgs(['--evals', '.', '--engines', engines], {})).toThrow(/no engine/);
});

test('a refusal is the listed gap only when its text says nothing ran', () => {
  const detail = (outcome?: 'none' | 'partial' | 'unknown') => { const e = capabilityMissing('persistence_journal', 'readLedgerSource', outcome); return `${e.code}: ${e.message}`; };
  // The exact engine wording (src/core/rust-engine/errors.ts), pinned so a wording change is seen here first.
  expect(detail()).toBe("engine_capability_missing: This brain's engine does not support readLedgerSource yet (it needs the persistence_journal capability), so nothing ran.");
  expect(detail('partial')).toBe("engine_capability_missing: This brain's engine does not support readLedgerSource yet (it needs the persistence_journal capability).");
  const at = (text: string) => { const e = refused(); e.import_smoke.import.detail = text; return problems([e], [row], ['rust']); };
  expect(at(detail())).toEqual([]);
  for (const text of [detail('partial'), detail('unknown'), 'engine_capability_missing: readLedgerSource needs the persistence_journal capability']) {
    expect({ text, red: at(text).length > 0 }).toEqual({ text, red: true });
  }
});

test('retrieval must cover the run\'s own sample, with no more scoreable questions than questions', () => {
  expect(assessAt([clean()], [], ['pglite'], 1).problems).toEqual([]);
  // An engine that ran 1 of 1 questions does not cover a 48-question sample.
  expect(assessAt([clean()], [], ['pglite'], 48).problems.join(' ')).toContain('retrieval incomplete');
  for (const size of [undefined, null, 0, '1', 1.5]) expect({ size, red: assessAt([clean()], [], ['pglite'], size).problems.length > 0 }).toEqual({ size, red: true });
  const over = clean(); Object.assign(over.lme, { scoreable: 2, scored: 2, all_arms: 2 });
  expect(assessAt([over], [], ['pglite'], 1).problems.join(' ')).toContain('retrieval incomplete');
});

test('an option given with no value is refused, not read as absent', async () => {
  const { parseArgs } = await import('../../scripts/engine-pregate.ts');
  expect(() => parseArgs(['--evals', '.', '--engines'], {})).toThrow(/--engines needs a value/);
  expect(() => parseArgs(['--evals', '.', '--engines', '--write-baseline'], {})).toThrow(/--engines needs a value/);
  expect(() => parseArgs(['--evals', '.', '--per-type'], {})).toThrow(/--per-type needs a value/);
  expect(parseArgs(['--evals', '.', '--engines', 'pglite', '--write-baseline'], {}).engines).toEqual(['pglite']);
});
