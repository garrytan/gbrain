import { isDeepStrictEqual } from 'node:util';
import type { Adapter, Brain, Check, Scenario } from './types.ts';

export interface Broken { step: string; detail: string }

/** Bugs with an open issue: exactly these steps of this scenario break on this engine. */
export interface KnownFailure { scenario: string; engine: string; steps: readonly string[]; issues: readonly number[] }

export type Outcome = Verdict & { notes?: string[] };
type Verdict =
  | { status: 'pass' }
  | { status: 'incomplete'; gaps: string[] }
  | { status: 'fail'; broken: Broken[]; fixed: { step: string; issues: readonly number[] }[] }
  | { status: 'known failure'; issues: number[]; broken: Broken[] }
  | { status: 'unsupported'; missing: string[] }
  | { status: 'could not run'; error: string };

const show = (value: unknown) => (typeof value === 'string' ? JSON.stringify(value) : JSON.stringify(value) ?? String(value)).slice(0, 600);

/** For texts of several lines, only the lines that differ. */
function compared(actual: unknown, expected: unknown): string {
  if (typeof actual !== 'string' || typeof expected !== 'string' || !expected.includes('\n')) return `got ${show(actual)}, expected ${show(expected)}`;
  const [now, then] = [actual.split('\n'), expected.split('\n')];
  const only = (sign: string, lines: string[], other: string[]) => lines.filter(line => !other.includes(line)).map(line => `${sign} ${JSON.stringify(line)}`);
  const lines = [...only('-', then, now), ...only('+', now, then)];
  return (lines.length ? lines : ['the same lines in another order or number']).slice(0, 40).join('\n').slice(0, 3000);
}

export async function runScenario(adapter: Adapter, scenario: Scenario, known: readonly KnownFailure[] = []): Promise<Outcome> {
  const missing = scenario.needs.filter(need => !adapter.capabilities.has(need));
  if (missing.length) return { status: 'unsupported', missing };

  const broken: Broken[] = [];
  const notes: string[] = [];
  const gaps: string[] = [];
  let checks = 0;
  const check: Check = {
    that(step, holds, detail = '') { checks++; if (!holds) broken.push({ step, detail }); },
    same(step, actual, expected) {
      const equal = isDeepStrictEqual(actual, expected);
      this.that(step, equal, equal ? '' : compared(actual, expected));
    },
    note(text) { if (!notes.includes(text)) notes.push(text); },
    gap(text) { if (!gaps.includes(text)) gaps.push(text); },
  };
  try {
    const opened: Brain[] = [];
    const open = async () => { const brain = await adapter.open(); opened.push(brain); return brain; };
    try { await scenario.run(await open(), check, open); } finally { for (const brain of opened) await brain.close(); }
  } catch (error) {
    return { status: 'could not run', error: String((error as Error)?.stack ?? error) };
  }
  if (!checks) return { status: 'could not run', error: 'the scenario checked nothing' };
  const verdict = judge(adapter.engine, scenario.id, broken, known);
  return { ...(verdict.status === 'pass' && gaps.length ? { status: 'incomplete' as const, gaps } : verdict), ...(notes.length ? { notes } : {}) };
}

/** A known failure excuses only its own steps, and only while all of them still break. */
export function judge(engine: string, scenario: string, broken: Broken[], known: readonly KnownFailure[]): Verdict {
  const mine = known.filter(k => k.engine === engine && k.scenario === scenario);
  const steps = new Set(broken.map(b => b.step));
  const excused = new Set(mine.flatMap(k => k.steps));
  const fixed = mine.flatMap(k => k.steps.filter(step => !steps.has(step)).map(step => ({ step, issues: k.issues })));
  const surprises = broken.filter(b => !excused.has(b.step));
  if (surprises.length || fixed.length) return { status: 'fail', broken: surprises, fixed };
  if (broken.length) return { status: 'known failure', issues: [...new Set(mine.flatMap(k => k.issues))], broken };
  return { status: 'pass' };
}
