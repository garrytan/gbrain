/**
 * The off switch of every paid step that had only a dollar cap, and the old cap at 0 it keeps in step.
 *
 * Protects: with its switch off a step makes no model call of any kind, on the path that really runs it (cycle, drain
 * job, unattended upkeep, a remote caller's System One decision), and with it on the same step on the same brain does;
 * turning a switch off also saves the old 0, so a gbrain version from before the switch keeps the step off; turning it
 * on, or unsetting it, removes that 0; the old amount can't be changed or removed while the switch is off; an older
 * switch only names the zeros beside it. `dream.synthesize.budget_usd 0` still pays for sorting, which its own switch stops.
 * Fails when: a step ignores its switch, a step stays off after `config set <switch> true`, or going back a version starts it.
 * Real seams: `gbrain config` itself, the whole cycle, the real gateway with stub transports; no provider is reachable.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runConfig } from '../src/commands/config.ts';
import { beginBackfillAttempt } from '../src/core/embed-backfill-spend.ts';
import { PAID_STEPS, paidStepBrain, type PaidStep, type PaidStepBrain } from './helpers/paid-step-scenarios.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const SWITCH: Record<PaidStep, string> = {
  'grade_takes': 'cycle.grade_takes.enabled',
  'calibration_profile': 'cycle.calibration_profile.enabled',
  'standing_questions': 'cycle.standing_questions.refresh',
  'extract_atoms': 'cycle.extract_atoms.enabled',
  'extract_atoms drain': 'cycle.extract_atoms.enabled',
  'synthesize_concepts': 'cycle.synthesize_concepts.enabled',
  'dream sorting': 'dream.triage.enabled',
  'dream sorting, System One': 'dream.triage.enabled',
  'upkeep embedding': 'maintenance.embed',
  'System One, remote': 'decide.remote',
};
const OLD_ZERO: Record<string, string> = {
  'cycle.grade_takes.enabled': 'cycle.grade_takes.budget_usd',
  'cycle.calibration_profile.enabled': 'cycle.calibration_profile.budget_usd',
  'cycle.standing_questions.refresh': 'cycle.standing_questions.budget_usd',
  'cycle.extract_atoms.enabled': 'cycle.extract_atoms.budget_usd',
  'maintenance.embed': 'maintenance.embed_daily_usd',
  'decide.remote': 'decide.budget.remote_share',
};

for (const kind of testBackends()) {
  describe(`off switches of the paid steps (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let brain: PaidStepBrain;

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
      brain = await paidStepBrain(engine);
    }, 240_000);
    afterAll(async () => { brain?.close(); await close?.(); }, 60_000);
    afterEach(async () => {
      for (const key of [...Object.values(SWITCH), ...Object.values(OLD_ZERO), 'dream.synthesize.budget_usd', 'cycle.propose_takes.enabled', 'cycle.propose_takes.budget_usd']) await engine.unsetConfig(key);
    });

    /** `gbrain config <args>`: what it printed, and whether it refused. */
    async function config(...args: string[]): Promise<{ out: string; exit: number }> {
      const lines: string[] = [];
      let exit = 0;
      const log = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
      const error = spyOn(console, 'error').mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
      const quit = spyOn(process, 'exit').mockImplementation(((code?: number) => { exit = code ?? 0; throw new Error('exit'); }) as never);
      try { await runConfig(engine, args); }
      catch (e) { if ((e as Error).message !== 'exit') throw e; }
      finally { log.mockRestore(); error.mockRestore(); quit.mockRestore(); }
      return { out: lines.join('\n'), exit };
    }

    test.each([...PAID_STEPS])('%s: on it calls a model, off it calls none, on again it does', async (step) => {
      expect((await brain.run(step)).length).toBeGreaterThan(0);
      expect((await config('set', SWITCH[step], 'false')).exit).toBe(0);
      expect(await brain.run(step)).toEqual([]);
      expect(await brain.run(step)).toEqual([]);
      expect((await config('set', SWITCH[step], 'true')).exit).toBe(0);
      expect((await brain.run(step)).length).toBeGreaterThan(0);
    }, 120_000);

    test.each(PAID_STEPS.filter(step => SWITCH[step] in OLD_ZERO))('%s: the 0 a version before the switch reads stops the step alone, and turning the switch on removes it', async (step) => {
      const old = OLD_ZERO[SWITCH[step]]!;
      await config('set', SWITCH[step], 'false');
      expect(await engine.getConfig(old)).toBe('0');
      await engine.unsetConfig(SWITCH[step]);
      expect(await brain.run(step)).toEqual([]);
      const on = await config('set', SWITCH[step], 'true');
      expect(on.out).toContain(`Also removed ${old} = 0`);
      expect(await engine.getConfig(old)).toBeNull();
      expect((await brain.run(step)).length).toBeGreaterThan(0);
    }, 120_000);

    test.each(['grade_takes', 'calibration_profile'] as const)('%s: --once runs it while its switch is off; a 0 the user set himself still stops it', async (step) => {
      await config('set', SWITCH[step], 'false');
      expect((await brain.run(step, { once: true })).length).toBeGreaterThan(0);
      expect(await engine.getConfig(OLD_ZERO[SWITCH[step]]!)).toBe('0');
      expect(await brain.run(step)).toEqual([]);
      await engine.unsetConfig(SWITCH[step]);
      expect(await brain.run(step, { once: true })).toEqual([]);
    }, 120_000);

    test.each(Object.entries(OLD_ZERO))('%s off: %s stays 0 until the switch goes', async (name, old) => {
      await engine.setConfig(old, '0.5');
      const off = await config('set', name, 'off');
      expect(off.exit).toBe(0);
      expect(off.out).toContain(`Also set ${old} = 0`);
      expect(off.out).toContain('It was 0.5');
      for (const args of [['set', old, '0.75'], ['unset', old]]) {
        const refused = await config(...args);
        expect(refused.exit).toBe(1);
        expect(refused.out).toContain(`gbrain config set ${name} true`);
        expect(await engine.getConfig(old)).toBe('0');
      }
      for (const unread of ['0,00', '-1', 'zero']) {
        expect((await config('set', old, unread)).exit).toBe(1);
        expect(await engine.getConfig(old)).toBe('0');
      }
      expect((await config('set', old, '0')).exit).toBe(0);
      expect((await config('unset', name)).out).toContain(`Also removed ${old} = 0`);
      expect([await engine.getConfig(name), await engine.getConfig(old)]).toEqual([null, null]);
      expect((await config('set', old, '0')).out).toContain(`gbrain config set ${name} false`);
      expect((await config('set', old, '0.75')).exit).toBe(0);
      await config('set', name, 'true');
      expect(await engine.getConfig(old)).toBe('0.75');
    });

    test('a pattern that removes the old amount but not the switch leaves the 0; one that removes both leaves nothing', async () => {
      await config('set', 'cycle.grade_takes.enabled', 'false');
      await config('unset', '--pattern', 'cycle.grade_takes.budget');
      expect(await engine.getConfig('cycle.grade_takes.budget_usd')).toBe('0');
      expect(await brain.run('grade_takes')).toEqual([]);
      await config('unset', '--pattern', 'cycle.grade_takes.');
      expect(await engine.getConfig('cycle.grade_takes.budget_usd')).toBeNull();
      expect((await brain.run('grade_takes')).length).toBeGreaterThan(0);
    }, 60_000);

    test('#13159: the $0 a restarted embed-backfill computes for itself is not a switched-off step; upkeep still embeds', async () => {
      const [row] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO minion_jobs (submission_authority,name,queue,status,data) VALUES ('{"version":1,"kind":"application"}'::jsonb,'embed-backfill','default','active','{"sourceId":"default"}'::jsonb) RETURNING id`);
      const job = { id: row!.id, attempts_made: 1, data: { sourceId: 'default' }, isActive: async () => true } as never;
      await beginBackfillAttempt(engine, job, 'default', undefined, 25, 10);
      expect((await beginBackfillAttempt(engine, job, 'default', undefined, 25, 10)).capUsd).toBe(0);
      expect(await engine.getConfig('maintenance.embed')).toBeNull();
      expect(await engine.getConfig('maintenance.embed_daily_usd')).toBeNull();
      expect((await brain.run('upkeep embedding')).length).toBeGreaterThan(0);
      await engine.executeRaw('DELETE FROM minion_jobs WHERE id=$1', [row!.id]);
    }, 60_000);

    test('a switch from before this rule names the zero beside it and changes nothing; a switch without an old 0 says so', async () => {
      await engine.setConfig('cycle.propose_takes.budget_usd', '0');
      expect((await config('set', 'cycle.propose_takes.enabled', 'true')).out).toContain('Still off: cycle.propose_takes.budget_usd is 0');
      expect(await engine.getConfig('cycle.propose_takes.budget_usd')).toBe('0');
      expect((await config('set', 'dream.triage.enabled', 'false')).out).toContain("An older gbrain version doesn't know dream.triage.enabled");
    });

    test('decide.remote off with an llm: provider names what an older version needs, because its 0 does not stop that one', async () => {
      for (const key of ['decide.provider', 'decide.egress_fallback', 'decide.slots.intent.provider']) {
        await engine.setConfig(key, 'llm:anthropic:claude-sonnet-4-6');
        try { expect((await config('set', 'decide.remote', 'false')).out).toContain(`Before you go back a version, run: gbrain config set ${key} none`); }
        finally { await engine.unsetConfig(key); }
      }
      await config('unset', 'decide.remote');
      expect((await config('set', 'decide.remote', 'false')).out).not.toContain('go back a version, run');
      await config('unset', 'decide.remote');
    });

    test('dream.synthesize.budget_usd 0 pays for one sorting call per conversation and nothing else; sorting off leaves none, and a stored verdict still counts', async () => {
      await engine.setConfig('dream.synthesize.budget_usd', '0');
      await brain.run('dream sorting');
      expect(brain.asked()).toEqual(['You triage a conversatio']);
      await config('set', 'dream.triage.enabled', 'false');
      await engine.unsetConfig('dream.synthesize.budget_usd');
      await brain.sortAgain();
      expect(brain.asked()).toEqual(['You are a knowledge-synt']);
      await engine.setConfig('dream.synthesize.budget_usd', '0');
      expect(await brain.run('dream sorting')).toEqual([]);
    }, 120_000);
  });
}
