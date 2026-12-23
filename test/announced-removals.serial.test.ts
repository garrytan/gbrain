/**
 * SkillOpt and extract_entities go away on or after 2027-01-12. Protects: every way into them (the CLI command, the
 * background job, the nightly step when it runs, `run_skillopt`, `extract_entities`) emits the `feature_going_away`
 * coaching notice exactly once and still does its work; the nightly step stays quiet while it is off; and each
 * deprecations.d record of the two names that date.
 *
 * Serial lane (isolation rule R2): runSkillOpt and repo-root are mocked with mock.module so no path launches a real run.
 */
import { test, expect, beforeAll, afterAll, beforeEach, afterEach, mock } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const SKILL = 'demo-skill';
const skillsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'announced-removals-'));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'announced-removals-home-'));
fs.mkdirSync(path.join(skillsDir, SKILL), { recursive: true });
fs.writeFileSync(path.join(skillsDir, SKILL, 'skillopt-benchmark.jsonl'), '{}\n');

let runs = 0;
mock.module('../src/core/skillopt/orchestrator.ts', () => ({
  runSkillOpt: async () => {
    runs += 1;
    return { outcome: 'no_improvement', receipt: { run_id: 'r', skill: SKILL, final_cost_usd: 0, best_sel_score: 0, models_plan: [], models_strict: { enabled: false, ok: true, violations: [] } }, finalText: '', mutatedSkillFile: false };
  },
  parseSplit: (s: string) => s.split(':').map(Number),
}));
mock.module('../src/core/repo-root.ts', () => ({ autoDetectSkillsDirReadOnly: () => ({ dir: skillsDir }) }));

import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';
import { runSkillOptCommand } from '../src/commands/skillopt.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { runPhaseSkillopt } from '../src/core/skillopt/cycle-phase.ts';
import { runSkillOptJob } from '../src/core/skillopt/job.ts';
import { NOTICE_CODES } from '../src/core/error-registry.ts';
import { REMOVAL_DATE } from '../src/core/announced-removals.ts';
import type { Notice } from '../src/core/agent-output.ts';

const ENV = { GBRAIN_HOME: home, ANTHROPIC_API_KEY: 'sk-ant-test', OPENAI_API_KEY: undefined, GBRAIN_MODEL: undefined, GBRAIN_MODEL_DISCOVERY: 'off' };
const LINE = /\[gbrain notice feature_going_away\] SkillOpt .*2027-01-12/g;

let engine: PGLiteEngine;
let stderr = '';
const real = { out: process.stdout.write, err: process.stderr.write, exit: process.exit };
class ExitSignal extends Error {}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);
afterAll(async () => {
  await engine.disconnect();
  fs.rmSync(skillsDir, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});
beforeEach(async () => {
  await resetPgliteState(engine);
  runs = 0;
  stderr = '';
  process.stdout.write = (() => true) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { stderr += String(c); return true; }) as typeof process.stderr.write;
  process.exit = (() => { throw new ExitSignal(); }) as typeof process.exit;
});
afterEach(() => {
  process.stdout.write = real.out;
  process.stderr.write = real.err;
  process.exit = real.exit;
});

async function viaOp(name: string, params: Record<string, unknown>): Promise<{ notices: Notice[]; result: unknown }> {
  const notices: Notice[] = [];
  const ctx = { engine, config: {}, logger: console, dryRun: false, remote: false, sourceId: 'default', emitNotice: (n: Notice) => { notices.push(n); } } as unknown as OperationContext;
  const result = await operations.find(o => o.name === name)!.handler(ctx, params);
  return { notices: notices.filter(n => n.code === 'feature_going_away'), result };
}

test('gbrain skillopt says once that it goes away, and still runs', async () => {
  await withEnv(ENV, () => runSkillOptCommand(engine, [SKILL, '--skills-dir', skillsDir, '--json']).catch(err => { if (!(err instanceof ExitSignal)) throw err; }));
  expect(stderr.match(LINE)).toHaveLength(1);
  expect(runs).toBe(1);
});

test('a queued skillopt job says it once, and still runs', async () => {
  await withEnv(ENV, () => runSkillOptJob(engine, { skills_dir: skillsDir, skill_name: SKILL, benchmark_path: path.join(skillsDir, SKILL, 'skillopt-benchmark.jsonl'), optimizer_mode: 'one-shot-rewrite', split: [4, 1, 5] }));
  expect(stderr.match(LINE)).toHaveLength(1);
  expect(runs).toBe(1);
});

test('the nightly step is quiet while off, and says it once when it is on or forced', async () => {
  await withEnv(ENV, () => runPhaseSkillopt({ engine }));
  expect(stderr).not.toContain('feature_going_away');
  expect(runs).toBe(0);
  await withEnv(ENV, () => runPhaseSkillopt({ engine, once: true }));
  expect(stderr.match(LINE)).toHaveLength(1);
  stderr = '';
  await engine.setConfig('cycle.skillopt.enabled', 'true');
  await withEnv(ENV, () => runPhaseSkillopt({ engine }));
  expect(stderr.match(LINE)).toHaveLength(1);
  expect(runs).toBeGreaterThan(0);
});

test('run_skillopt and extract_entities send the notice once and still do their work', async () => {
  const skillopt = await withEnv(ENV, () => viaOp('run_skillopt', { skill_name: SKILL }));
  expect(skillopt.notices).toHaveLength(1);
  expect(skillopt.notices[0]).toMatchObject({ kind: 'coaching', why: expect.stringContaining(REMOVAL_DATE) });
  expect(runs).toBe(1);
  const entities = await withEnv(ENV, () => viaOp('extract_entities', { text: 'Alice Example met Bob Example.', source_slug: 'notes/today' }));
  expect(entities.notices).toHaveLength(1);
  expect(entities.notices[0]!.why).toContain('find_pages');
  expect(entities.result).toMatchObject({ status: 'ok' });
  expect(NOTICE_CODES.feature_going_away).toMatchObject({ kind: 'coaching' });
});

test('every record of the two names the same date as the notice', () => {
  const dir = path.join(import.meta.dir, '..', 'deprecations.d');
  const records = fs.readdirSync(dir).filter(f => /^(skillopt|extract_entities)_/.test(f));
  expect(records.length).toBeGreaterThan(30);
  for (const f of records) expect(fs.readFileSync(path.join(dir, f), 'utf8')).toContain(`remove_after: ${REMOVAL_DATE}`);
});
