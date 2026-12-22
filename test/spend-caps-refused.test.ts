/**
 * #13511: someone who writes decimals with a comma set `dream.synthesize.budget_usd` to `0,50`, read "Set", and every
 * run could still spend the $5 default, because the reader falls back when it cannot read the text.
 *
 * 1. Protects: `gbrain config set` keeps a spending cap only when its reader applies it as written, and a value saved
 *    before that is reported with the amount in force.
 * 2. Fails when: a registered cap accepts text nobody can read, a refused value replaces the good one, a value its
 *    reader does apply is refused, or doctor and `config get` stay silent about a stored bad value.
 * 3. Existing coverage: cycle-synthesize-concepts-budget-config covers one key (#4907).
 * 4. Real seams: runConfig and the doctor entry over PGLite and Postgres, and the readers the caps go through.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { runConfig } from '../src/commands/config.ts';
import { spendCapsEntry } from '../src/commands/doctor/checks/spend-caps.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { SPEND_CAP_KEYS, unappliedSpendCap } from '../src/core/budget/spend-cap-values.ts';
import { KNOWN_CONFIG_KEYS } from '../src/core/config.ts';
import { loadCfg as conversationFactsCfg } from '../src/core/cycle/conversation-facts-backfill.ts';
import { resolveProbeCap } from '../src/core/cycle/nightly-quality-probe.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { exaSettings } from '../src/core/entities/evidence/exa.ts';
import { readEmbedDailyCapUsd } from '../src/core/maintenance/run.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const UNREADABLE = ['0,50', '$0.50', '0.50 USD', 'cheap', '-1'];
/** Registered `*_usd` keys that are not an amount a reader compares spend with. */
const NOT_A_CAP = new Set(['value.hourly_usd']);

for (const backend of testBackends()) {
  describe(`[${backend}] a spending cap is applied as written or refused`, () => {
    let engine: BrainEngine;
    let close: () => Promise<unknown>;
    beforeAll(async () => { ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined)); }, 120_000);
    afterAll(async () => { await close(); }, 60_000);

    async function config(...args: string[]): Promise<{ exit: number; text: string }> {
      const lines: string[] = [];
      const write = ((chunk: unknown) => { lines.push(String(chunk)); return true; }) as never;
      const spies = [
        spyOn(console, 'log').mockImplementation((...a) => { lines.push(a.join(' ')); }),
        spyOn(console, 'error').mockImplementation((...a) => { lines.push(a.join(' ')); }),
        spyOn(process.stdout, 'write').mockImplementation(write), spyOn(process.stderr, 'write').mockImplementation(write),
        spyOn(process, 'exit').mockImplementation(((code?: number) => { throw Object.assign(new Error('EXIT'), { code: code ?? 0 }); }) as never),
      ];
      let exit = 0;
      try { await runConfig(engine, args); }
      catch (error) { if ((error as Error).message !== 'EXIT') throw error; exit = (error as unknown as { code: number }).code; }
      finally { for (const spy of spies) spy.mockRestore(); }
      return { exit, text: lines.join('\n') };
    }

    const doctor = async () => {
      const checks = await spendCapsEntry.run({ engine } as unknown as DoctorContext);
      if (!Array.isArray(checks)) throw new Error('spend_caps returned no checks');
      return checks[0]!;
    };

    test('every registered cap refuses text nobody can read and keeps the cap set before', async () => {
      const registered = KNOWN_CONFIG_KEYS.filter(k => /_usd(_|$)|\.budget$/.test(k) && !NOT_A_CAP.has(k));
      const caps = [...new Set([...registered, ...SPEND_CAP_KEYS])].filter(k => !k.startsWith('consent.'));
      expect(caps.length).toBeGreaterThan(30);
      const wrong: string[] = [];
      for (const key of caps) {
        if ((await config('set', key, '0.75')).exit !== 0) { wrong.push(`${key} refuses 0.75`); continue; }
        for (const value of UNREADABLE) {
          const { exit, text } = await config('set', key, value);
          if (exit === 0 || await engine.getConfig(key) !== '0.75') wrong.push(`${key} takes ${value}`);
          if (text.includes(`Set ${key} = `)) wrong.push(`${key} says Set for ${value}`);
        }
        await engine.unsetConfig(key);
      }
      expect(wrong).toEqual([]);
    }, 240_000);

    test('0 and the words for no cap are taken only where the reader applies them', async () => {
      const taken: Record<string, string[]> = {};
      for (const key of SPEND_CAP_KEYS) for (const value of ['0', 'off', 'unlimited', 'none']) {
        if ((await config('set', key, value)).exit === 0) (taken[value] ??= []).push(key);
        await engine.unsetConfig(key);
      }
      const defaultAtZero = ['cycle.skillopt.brain_wide_cap_usd', 'cycle.skillopt.per_skill_cap_usd', 'derive.max_usd_per_page', 'embed.backfill_max_usd',
        'embed.backfill_max_usd_per_source_24h', 'embed.max_usd_per_page', 'search.image_query.daily_budget_usd_per_client'];
      expect(SPEND_CAP_KEYS.filter(k => !taken['0']!.includes(k)).sort()).toEqual(defaultAtZero);
      const off = ['cycle.enrich_thin.max_cost_usd', 'cycle.enrich_thin.max_daily_cost_usd', 'cycle.enrich_thin.max_total_cost_usd', 'derive.max_usd_per_page',
        'embed.backfill_max_usd', 'embed.backfill_max_usd_per_source_24h', 'embed.max_usd_per_page', 'sync.cost_gate_min_usd'];
      expect(taken.off!.slice().sort()).toEqual(off);
      expect(taken.none!.slice().sort()).toEqual(off);
      expect(taken.unlimited!.slice().sort()).toEqual([...off, 'cycle.calibration_profile.budget_usd', 'cycle.grade_takes.budget_usd', 'cycle.propose_takes.budget_usd',
        'cycle.standing_questions.budget_usd', 'dream.drift.budget', 'dream.edge_contradictions.max_usd', 'dream.synthesize.budget_usd'].sort());
    }, 240_000);

    test('the refusal says what to type and what would have been in force', async () => {
      const comma = await config('set', 'dream.synthesize.budget_usd', '0,50');
      expect(comma.exit).toBe(2);
      expect(comma.text).toContain('a plain amount in US dollars such as 0.50, or unlimited for no cap');
      expect(comma.text).toContain('$5');
      const zero = await config('set', 'embed.backfill_max_usd', '0');
      expect(zero.exit).toBe(2);
      expect(zero.text).toContain('above 0, or off, unlimited or none for no cap');
    }, 60_000);

    test('a value saved before is reported by doctor and config get with the amount in force', async () => {
      expect((await doctor()).status).toBe('ok');
      await engine.setConfig('dream.synthesize.budget_usd', '0,50');
      await engine.setConfig('autopilot.auto_drain.max_usd_per_day', '3,50');
      await engine.setConfig('embed.backfill_max_usd', '4');
      const warned = await doctor();
      expect(warned.status).toBe('warn');
      expect(warned.message).toContain('dream.synthesize.budget_usd (in force: $5;');
      expect(warned.message).toContain('autopilot.auto_drain.max_usd_per_day (in force: $3;');
      expect(warned.message).not.toContain('embed.backfill_max_usd');
      const read = await config('get', 'dream.synthesize.budget_usd');
      expect(read.exit).toBe(0);
      expect(read.text.split('\n')[0]).toBe('0,50');
      expect(read.text).toContain('in force: $5');
      expect((await config('get', 'embed.backfill_max_usd')).text).not.toContain('in force');
      await config('set', 'dream.synthesize.budget_usd', '0.50');
      await config('set', 'autopilot.auto_drain.max_usd_per_day', '3.50');
      expect((await doctor()).status).toBe('ok');
      for (const key of SPEND_CAP_KEYS) await engine.unsetConfig(key);
    }, 60_000);

    test('the amount reported as in force is the one the reader applies', async () => {
      const readers: Record<string, () => Promise<number>> = {
        'maintenance.embed_daily_usd': () => readEmbedDailyCapUsd(engine),
        'dedupe.exa_total_cap_usd': async () => (await exaSettings(engine, {})).totalCapUsd,
        'autopilot.nightly_quality_probe.max_usd': async () => resolveProbeCap(await engine.getConfig('autopilot.nightly_quality_probe.max_usd'), undefined).maxUsd,
        'cycle.conversation_facts_backfill.max_cost_usd': async () => (await conversationFactsCfg(engine)).maxCostUsd,
        'cycle.conversation_facts_backfill.max_total_cost_usd': async () => (await conversationFactsCfg(engine)).maxTotalCostUsd,
      };
      for (const [key, read] of Object.entries(readers)) for (const value of ['0,50', '3,50', '$4', '-1', 'off']) {
        await engine.setConfig(key, value);
        expect([key, value, unappliedSpendCap(key, value)?.in_force]).toEqual([key, value, `$${await read()}`]);
        await engine.unsetConfig(key);
      }
    }, 60_000);
  });
}
