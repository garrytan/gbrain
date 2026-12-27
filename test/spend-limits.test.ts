/**
 * The example program for `spend.hook` (examples/spend-limits/), and the copy of a user's own limits into it.
 *
 * Protects: an amount a user set in GBrain keeps stopping the same work once GBrain's own limits are gone, he is told
 * once what was copied where, and nothing is installed on a brain without limits or over a program he chose himself.
 * Fails when: a setting or a guest's budget is left out, a feature name no longer matches what GBrain sends, the copy
 * runs again after he removed it, or a failed copy goes unmentioned.
 * #14665: the installed example never stops a call none of its limits covers, doesn't wait for the disk to flush, and a slow
 * answer of it doesn't stop a search; a copy the user changed keeps its say.
 * Real seams: the program itself run by Bun, `invokeAI`, the settings and guest rows of both engines, config.json.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as childProcess from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import { invokeAI, withAIAttribution, type AIInvocation, type AIInvocationUsage } from '../src/core/ai/invocation-guard.ts';
import { ALL_PHASES } from '../src/core/cycle.ts';
import { operations } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isSpendHookStop, readSpendHook, withSpendRun } from '../src/core/spend-hook/setting.ts';
import { SHIPPED_EXAMPLES } from '../src/core/spend-hook/example.ts';
import { editLimits, MOVED_CAPS, moveUserCaps, refreshExampleProgram, syncMovedCap, type SpendLimit } from '../src/core/spend-hook/move-caps.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { installSpendHook } from './helpers/spend-hook.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const hook = installSpendHook();
const EXAMPLE_PROGRAM = readFileSync(join(import.meta.dir, '../examples/spend-limits/spend-limits.mjs'), 'utf8');
const at = (name: string) => join(hook.home, '.gbrain', name);
const limits = (): SpendLimit[] => JSON.parse(readFileSync(at('spend-limits.json'), 'utf8')).limits;
const here = <T>(fn: () => T) => withEnv({ GBRAIN_HOME: hook.home }, fn);
afterAll(() => hook.dispose());

const CHAT: AIInvocation = { kind: 'chat', operation: 'chat', model: 'anthropic:claude-sonnet-4-6', estimatedInputTokens: 100_000, maxOutputTokens: 0, estimatedCostUsd: 0.4 } as AIInvocation;
const USED: AIInvocationUsage = { inputTokens: 100_000, outputTokens: 0 } as AIInvocationUsage;
/** One paid call of `feature`; true when it was made. */
const pay = (feature: string, call: Partial<AIInvocation> = {}) => withAIAttribution({ effect: feature }, () => invokeAI({ ...CHAT, ...call }, async () => 'answer', () => USED))
  .then(() => true, error => { if (!isSpendHookStop(error)) throw error; return false; });
const inRun = <T>(fn: () => Promise<T>, run: Partial<Parameters<typeof withSpendRun>[0]> = {}) => here(() => withSpendRun({ id: randomUUID(), ...run }, fn));

describe('the example program', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gb-spend-limits-'));
  const program = join(dir, 'spend-limits.mjs');
  copyFileSync(join(import.meta.dir, '../examples/spend-limits/spend-limits.mjs'), program);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  beforeEach(() => { hook.reset(); hook.set([process.execPath, program]); rmSync(join(dir, 'spend-limits.sqlite'), { force: true }); });
  const set = (...entries: SpendLimit[]) => writeFileSync(join(dir, 'spend-limits.json'), JSON.stringify({ limits: entries }));

  test('counts per call, run, day, source, guest and kind, and the amount typed for a command', async () => {
    set({ usd: 1, per: 'run', feature: 'synthesize' });
    // Two calls of $0.40 fit into $1, a third doesn't; other work and the next run go on.
    expect(await inRun(async () => [await pay('synthesize'), await pay('synthesize'), await pay('synthesize'), await pay('drift')])).toEqual([true, true, false, true]);
    expect(await inRun(() => pay('synthesize'))).toBe(true);

    set({ usd: 0.3, per: 'call', feature: 'drift' });
    expect(await inRun(() => pay('drift'))).toBe(false);

    set({ usd: 0.5, per: 'day', feature: 'embed-backfill', each: 'source' });
    expect(await inRun(() => pay('embed-backfill'), { source: 'a' })).toBe(true);
    expect(await inRun(() => pay('embed-backfill'), { source: 'a' })).toBe(false);
    expect(await inRun(() => pay('embed-backfill'), { source: 'b' })).toBe(true);

    set({ usd: 0.5, per: 'day', feature: 'subagent', client: 'guest-1' }, { usd: 0.5, per: 'day', feature: 'search_by_image', client: '*' });
    const guest = (client: string | null, feature: string) => inRun(() => pay(feature), { remote: client !== null, client });
    expect([await guest('guest-1', 'subagent'), await guest('guest-1', 'subagent'), await guest('guest-2', 'subagent'), await guest('guest-2', 'subagent')]).toEqual([true, false, true, true]);
    expect([await guest('guest-1', 'search_by_image'), await guest('guest-1', 'search_by_image'), await guest('guest-2', 'search_by_image'), await guest(null, 'search_by_image'), await guest(null, 'search_by_image')]).toEqual([true, false, true, true, true]);

    set({ usd: 0.5, per: 'run', feature: 'skillopt', job: 'cycle' });
    expect(await inRun(async () => [await pay('skillopt'), await pay('skillopt')], { job: 'cycle' })).toEqual([true, false]);
    expect(await inRun(async () => [await pay('skillopt'), await pay('skillopt')], { command: 'skillopt' })).toEqual([true, true]);

    set();
    expect(await inRun(async () => [await pay('enrich'), await pay('enrich')], { command: 'enrich', limitUsd: 0.5 })).toEqual([true, false]);
  });

  test('counts what a call really cost, and the estimate for one that never reports back', async () => {
    set({ usd: 1, per: 'run' });
    const answer = async (event: object) => {
      const child = Bun.spawn([process.execPath, program], { stdin: new Blob([JSON.stringify(event)]), stdout: 'pipe' });
      expect(await child.exited).toBe(0);
      return await new Response(child.stdout).text();
    };
    const event = { v: 1, id: 'x', feature: 'f', kind: 'chat', model: 'm', input_tokens: 1_000_000, max_output_tokens: 0, estimate_usd: 0.9, run: { id: 'r', command: null, job: null, source: null, limit_usd: null }, caller: { remote: false, client: null } };
    expect(await answer({ ...event, event: 'before' })).toBe('');
    expect(await answer({ ...event, event: 'after', cost_usd: 0.05, usage: null })).toBe('');
    expect(await answer({ ...event, event: 'before' })).toBe('');
    expect(JSON.parse(await answer({ ...event, event: 'before' }))).toMatchObject({ stop: true, reason: expect.stringContaining('$0.95 so far') });
    expect(await answer({ ...event, event: 'test' })).toBe('');

    // A model without a price: free by default, stopped, or counted at a price the user names.
    const unpriced = { ...event, estimate_usd: null, event: 'before', run: { ...event.run, id: 'r2' } };
    expect(await answer(unpriced)).toBe('');
    set({ usd: 1, per: 'run', unknown: 'stop' });
    expect(JSON.parse(await answer(unpriced)).stop).toBe(true);
    set({ usd: 5, per: 'run', unknown: { input: 3, output: 15 } });
    expect(await answer(unpriced)).toBe('');
    expect(JSON.parse(await answer(unpriced)).stop).toBe(true);
  });
});

describe('the installed example on a slow disk (#14665)', () => {
  const QUERY: Partial<AIInvocation> = { kind: 'embedding', operation: 'gateway.embed', forSearch: true, model: 'voyage:voyage-4-large', estimatedInputTokens: 12, estimatedCostUsd: 0.0001 };
  const DRIFT: SpendLimit = { usd: 0.5, per: 'run', feature: 'drift' };
  const install = (text: string, ...entries: SpendLimit[]) => { writeFileSync(at('spend-limits.mjs'), text); writeFileSync(at('spend-limits.json'), JSON.stringify({ limits: entries })); };
  /** Runs the program through a stand-in for Bun, or a program of the user's own (`name`), that counts its runs and first does `slow`. */
  const through = (slow: string, name = 'bun') => {
    const runner = join(hook.home, name);
    writeFileSync(runner, `#!/bin/sh\necho x >> '${join(hook.home, 'asked')}'\n${slow}\nexec '${process.execPath}' "$@"\n`);
    chmodSync(runner, 0o755);
    hook.set([runner, at('spend-limits.mjs')]);
  };
  const asked = () => existsSync(join(hook.home, 'asked')) ? readFileSync(join(hook.home, 'asked'), 'utf8').trim().split('\n').length : 0;
  beforeEach(() => { hook.reset(); for (const f of ['spend-limits.sqlite', 'spend-limits.sqlite.damaged']) rmSync(at(f), { force: true }); rmSync(join(hook.home, 'asked'), { force: true }); });
  afterAll(() => { for (const f of ['spend-limits.json', 'spend-limits.mjs', 'spend-limits.sqlite']) rmSync(at(f), { force: true }); });

  test('a call no limit covers goes ahead without it, however broken it is; a covered one is held to its limit', async () => {
    install(EXAMPLE_PROGRAM, DRIFT);
    through('exit 1');
    expect(await inRun(async () => [await pay('search', QUERY), await pay('enrich')], { remote: true })).toEqual([true, true]);
    expect(asked()).toBe(0);
    expect(await inRun(() => pay('drift'))).toBe(false);
    through('');
    expect(await inRun(async () => [await pay('drift'), await pay('drift'), await pay('enrich')])).toEqual([true, false, true]);
    // An amount typed for the command covers everything it does.
    expect(await inRun(async () => [await pay('enrich'), await pay('enrich')], { command: 'enrich', limitUsd: 0.5 })).toEqual([true, false]);
  });

  test('a slow answer lets a covered search go, once asked, and stops other covered work', async () => {
    install(EXAMPLE_PROGRAM, { usd: 5, per: 'day' });
    through('sleep 30');
    expect(await inRun(() => pay('search', QUERY), { remote: true })).toBe(true);
    expect(asked()).toBe(2); // before and after
    expect(await inRun(() => pay('drift'))).toBe(false);
    // Its "stop" still holds for a search.
    install(EXAMPLE_PROGRAM, { usd: 0, per: 'day' });
    through('');
    expect(await inRun(() => pay('search', QUERY))).toBe(false);
  }, 30_000);

  test('a copy the user changed is his: it is asked about every call and its failure stops it', async () => {
    install(`${EXAMPLE_PROGRAM}// mine\n`, DRIFT);
    through('exit 1');
    expect(await inRun(() => pay('search', QUERY))).toBe(false);
    expect(asked()).toBe(2);
    await here(async () => refreshExampleProgram());
    expect(readFileSync(at('spend-limits.mjs'), 'utf8')).toEndWith('// mine\n');
  });

  test('a program of the user that hands the event on to the unchanged example is asked about every call', async () => {
    install(EXAMPLE_PROGRAM, DRIFT);
    through(`echo '{"stop":true,"reason":"my own limit"}'; exit 0`, 'my-limit.sh');
    expect(await inRun(async () => [await pay('search', QUERY), await pay('enrich')])).toEqual([false, false]);
    expect(asked()).toBe(2);
  });

  test('the script named by itself can still be run after it is replaced', async () => {
    install(readFileSync(join(import.meta.dir, 'fixtures/spend-limits-0.60.890.mjs.txt'), 'utf8'), DRIFT);
    chmodSync(at('spend-limits.mjs'), 0o755);
    await here(async () => refreshExampleProgram());
    expect(readFileSync(at('spend-limits.mjs'), 'utf8')).toBe(EXAMPLE_PROGRAM);
    expect(statSync(at('spend-limits.mjs')).mode & 0o777).toBe(0o755);
    hook.set([at('spend-limits.mjs')]);
    expect(await inRun(async () => [await pay('drift'), await pay('drift'), await pay('enrich')])).toEqual([true, false, true]);
  });

  test('the message names the real error when the limits file is gone', async () => {
    install(EXAMPLE_PROGRAM, DRIFT);
    rmSync(at('spend-limits.json'));
    hook.set([process.execPath, at('spend-limits.mjs')]);
    const why = await inRun(() => withAIAttribution({ effect: 'drift' }, () => invokeAI(CHAT, async () => 'answer', () => USED)).then(() => '', error => (error as Error).message));
    expect(why).toContain('exit code 1: ENOENT');
  });

  test('the count needs no flush, and a damaged count file is set aside instead of stopping everything', async () => {
    install(EXAMPLE_PROGRAM, DRIFT);
    hook.set([process.execPath, at('spend-limits.mjs')]);
    expect(EXAMPLE_PROGRAM).toContain('PRAGMA synchronous = OFF');
    writeFileSync(at('spend-limits.sqlite'), 'not a database '.repeat(400));
    expect(await inRun(async () => [await pay('drift'), await pay('drift')])).toEqual([true, false]);
    expect(existsSync(at('spend-limits.sqlite.damaged'))).toBe(true);
  });

  test('an unchanged copy of the first version is replaced, and this version is on the list of shipped ones', async () => {
    expect(SHIPPED_EXAMPLES.at(-1)).toBe(createHash('sha256').update(EXAMPLE_PROGRAM).digest('hex'));
    const first = readFileSync(join(import.meta.dir, 'fixtures/spend-limits-0.60.890.mjs.txt'), 'utf8');
    install(first, DRIFT);
    await here(async () => refreshExampleProgram());
    expect(readFileSync(at('spend-limits.mjs'), 'utf8')).toBe(EXAMPLE_PROGRAM);
  });
});

test('every copied limit names something GBrain sends as a feature', () => {
  const known = new Set<string>([...ALL_PHASES, ...operations.map(o => o.name),
    // jobs, commands and named work (attribution `effect`)
    'extract-atoms-drain', 'embed-backfill', 'loops_extract', 'chronicle_extract', 'nightly_quality_probe', 'maintenance_embed', 'facts-absorb', 'image_text', 'chronicle', 'questions', 'takes']);
  const features = Object.values(MOVED_CAPS).flatMap(l => l.feature ?? []);
  expect(features.filter(f => !known.has(f))).toEqual([]);
});

for (const kind of testBackends()) {
  describe(`copying a user's limits (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    const config = { engine: kind, database_url: `test:${kind}` } as GBrainConfig;
    const plain = () => writeFileSync(at('config.json'), JSON.stringify({ engine: 'pglite', keep: 'me' }));
    const move = (cfg: GBrainConfig = config) => here(() => moveUserCaps(engine, cfg));

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
    }, 240_000);
    beforeEach(() => { hook.reset(); plain(); for (const f of ['spend-caps-moved.json', 'spend-limits.json', 'spend-limits.mjs', 'spend-limits.sqlite']) rmSync(at(f), { force: true }); });
    afterEach(async () => {
      await engine.executeRaw('DELETE FROM oauth_clients');
      for (const key of [...Object.keys(MOVED_CAPS), 'embed.max_usd_per_page', 'dream.budget.allow_unpriced']) await engine.unsetConfig(key);
    });
    afterAll(() => close());

    test('a brain without limits gets nothing, and 0 or "off" is not a limit', async () => {
      await engine.setConfig('cycle.grade_takes.budget_usd', '0');
      await engine.setConfig('embed.backfill_max_usd', 'off');
      expect(await move()).toBeNull();
      expect(existsSync(at('spend-limits.json'))).toBe(false);
      expect(await here(readSpendHook)).toBeNull();
    });

    test('every amount and guest budget is copied once, the notice lists them, and the copy stops the work', async () => {
      for (const key of Object.keys(MOVED_CAPS)) await engine.setConfig(key, '0.5');
      await engine.setConfig('embed.max_usd_per_page', '2');
      await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name, budget_usd_per_day) VALUES ('g-1', 'helper', 3), ('g-2', 'free', NULL), ('g-3', 'off', 0)`);
      const notice = (await move())!;
      const expected = Object.keys(MOVED_CAPS).filter(k => kind === 'pglite' || !k.startsWith('facts.drain'));
      expect(limits().map(l => l.from)).toEqual([...expected, 'budget of g-1']);
      for (const key of expected) expect(notice).toContain(key);
      for (const words of ['$3 a day (guest helper)', 'UNSUPPORTED', 'Each machine counts for itself, so $10 on three machines can become $30.', 'embed.max_usd_per_page can\'t be copied', 'gbrain config unset spend.hook']) expect(notice).toContain(words);
      expect(JSON.parse(readFileSync(at('config.json'), 'utf8')).keep).toBe('me');
      expect(await engine.getConfig('dream.drift.budget')).toBe('0.5');

      expect(await inRun(async () => [await pay('drift'), await pay('drift'), await pay('enrich')])).toEqual([true, false, true]);
      expect(await inRun(async () => [await pay('subagent', { estimatedCostUsd: 2 }), await pay('subagent', { estimatedCostUsd: 2 })], { remote: true, client: 'g-1' })).toEqual([true, false]);

      // Not again: also not after the user took it out.
      expect(await move()).toBeNull();
      plain();
      expect(await move()).toBeNull();
      expect(await here(readSpendHook)).toBeNull();
    });

    test('an unpriced model keeps running where the user allowed that', async () => {
      await engine.setConfig('dream.drift.budget', '1');
      await engine.setConfig('decide.budget.daily_usd', '1');
      await engine.setConfig('dream.budget.allow_unpriced', 'true');
      await move();
      expect(limits().map(l => l.unknown)).toEqual(['go', 'stop']);
    });

    test('a program the user chose stays, and the notice tells him the amounts', async () => {
      hook.set([hook.script]);
      await engine.setConfig('dream.drift.budget', '1');
      const notice = await move();
      expect(notice).toContain('$1 a run (dream.drift.budget)');
      expect(await here(readSpendHook)).toEqual({ argv: [hook.script] });
      expect(existsSync(at('spend-limits.json'))).toBe(false);
      expect(await move()).toBeNull();
    });

    const newBrain = () => engine.executeRaw('UPDATE persistence_brain SET brain_id = gen_random_uuid()');
    const text = () => readFileSync(at('spend-limits.json'), 'utf8');

    test('a new address of the same brain copies nothing again; a second brain adds only what is missing', async () => {
      await engine.setConfig('dream.drift.budget', '1');
      await move();
      const [first] = limits();
      const edited = JSON.stringify({ alert_email: 'ops', limits: [{ ...first, usd: 50, note: 'raised by me' }, { usd: 20, per: 'day' }] });
      writeFileSync(at('spend-limits.json'), edited);
      plain();
      expect(await move({ ...config, database_url: 'test:new-password' })).toBeNull();
      expect(text()).toBe(edited);
      expect(await here(readSpendHook)).toBeNull();

      await newBrain();
      await engine.setConfig('dream.drift.budget', '0.5');
      await engine.setConfig('cycle.grade_takes.budget_usd', '2');
      const notice = await move();
      expect(notice).toContain('$2 a run (cycle.grade_takes.budget_usd)');
      expect(notice).toContain('Already there and unchanged: dream.drift.budget.');
      expect(JSON.parse(text()).alert_email).toBe('ops');
      expect(limits().map(l => [l.from, l.usd, l.note])).toEqual([['dream.drift.budget', 50, 'raised by me'], [undefined, 20, undefined], ['cycle.grade_takes.budget_usd', 2, undefined]]);
    });

    test('config set changes only the amount in the user\'s entry, and an edit made while it reads the database stays', async () => {
      await engine.setConfig('dream.drift.budget', '1');
      await move();
      writeFileSync(at('spend-limits.json'), JSON.stringify({ limits: [{ ...limits()[0], per: 'day', note: 'mine' }], currency: 'usd' }));
      await engine.setConfig('dream.drift.budget', '3');
      const slow = { kind: engine.kind, executeRaw: engine.executeRaw.bind(engine), getConfig: async (key: string) => {
        const file = JSON.parse(text());
        if (!file.limits.some((l: SpendLimit) => l.from === 'other')) writeFileSync(at('spend-limits.json'), JSON.stringify({ ...file, limits: [...file.limits, { from: 'other', usd: 0.99, per: 'day' }] }));
        return engine.getConfig(key);
      } } as BrainEngine;
      expect(await here(() => syncMovedCap(slow, 'dream.drift.budget'))).toContain('$3 a day (mine)');
      expect(JSON.parse(text()).currency).toBe('usd');
      expect(limits().map(l => [l.from, l.usd, l.per, l.note])).toEqual([['dream.drift.budget', 3, 'day', 'mine'], ['other', 0.99, 'day', undefined]]);
    });

    test('two commands at once both land, and a version saved between reading and replacing the file is kept', async () => {
      const keys = ['dream.drift.budget', 'cycle.grade_takes.budget_usd'];
      for (const key of keys) await engine.setConfig(key, '1');
      await move();
      const script = join(hook.home, 'set.ts');
      writeFileSync(script, `import { syncMovedCap } from ${JSON.stringify(join(import.meta.dir, '../src/core/spend-hook/move-caps.ts'))};
        const [key] = process.argv.slice(2);
        for (let n = 2; n <= 40; n++) await syncMovedCap({ kind: 'pglite', getConfig: async (k: string) => k === key ? String(n) : null } as never, key);`);
      const children = keys.map(key => Bun.spawn([process.execPath, script, key], { env: { ...process.env, GBRAIN_HOME: hook.home }, stdout: 'ignore', stderr: 'inherit' }));
      expect(await Promise.all(children.map(child => child.exited))).toEqual([0, 0]);
      expect(limits().map(l => [l.from, l.usd]).sort()).toEqual(keys.map(key => [key, 40]).sort());

      let saved = false;
      await here(() => editLimits(file => {
        if (!saved) writeFileSync(at('spend-limits.json'), JSON.stringify({ ...file, owner_note: 'saved meanwhile' }));
        saved = true;
        file.limits[0]!.usd = 7;
        return true;
      }));
      expect(JSON.parse(text())).toMatchObject({ owner_note: 'saved meanwhile', limits: [{ usd: 7 }, { usd: 40 }] });
      expect(existsSync(at('spend-limits.json.lock'))).toBe(false);
    }, 60_000);

    test('an editor that saves while commands change the file loses none of its text', async () => {
      await engine.setConfig('dream.drift.budget', '1');
      await move();
      const file = at('spend-limits.json');
      // A long file, so that a save often lands while a command is still reading it.
      writeFileSync(file, JSON.stringify({ notes: [], filler: 'x'.repeat(4_000_000), limits: limits() }));
      const command = join(hook.home, 'command.ts');
      writeFileSync(command, `import { editLimits } from ${JSON.stringify(join(import.meta.dir, '../src/core/spend-hook/move-caps.ts'))};
        for (let n = 2; n <= 60; n++) try { editLimits(f => { f.limits[0].usd = n; return true; }); } catch (e) { if (!/keeps changing/.test(e.message)) throw e; }`);
      const running = Bun.spawn([process.execPath, command], { env: { ...process.env, GBRAIN_HOME: hook.home }, stdout: 'ignore', stderr: 'inherit' });
      const lost: number[] = [];
      for (let n = 0; running.exitCode === null; await Bun.sleep(7 + (n * 5) % 23)) {
        let now: { notes: number[] };
        try { now = JSON.parse(text()); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
        if (now.notes.length < n) lost.push(n);
        now.notes = Array.from({ length: ++n }, (_, i) => i);
        writeFileSync(`${file}.editor`, JSON.stringify(now));
        renameSync(`${file}.editor`, file);
      }
      expect(running.exitCode).toBe(0);
      expect(lost).toEqual([]);
      expect(existsSync(`${file}.taken`)).toBe(false);

      // Killed between setting the file aside and writing the new one.
      renameSync(file, `${file}.taken`);
      const taken = readFileSync(`${file}.taken`, 'utf8');
      const mine = `${file}.before-gbrain-1`;
      writeFileSync(mine, 'a backup of the user\'s');
      await here(() => editLimits(f => { f.limits[0]!.usd = 9; return true; }));
      expect(JSON.parse(text())).toMatchObject({ notes: expect.arrayContaining([0]), limits: [{ usd: 9 }] });
      expect(readFileSync(mine, 'utf8')).toBe('a backup of the user\'s');
      expect(readdirSync(dirname(file)).filter(name => name.includes('.before-gbrain-')).map(name => readFileSync(join(dirname(file), name), 'utf8'))).toContain(taken);
    }, 60_000);

    test('a program named while the example is tried stays, and a config.json nobody can read is not replaced', async () => {
      await engine.setConfig('dream.drift.budget', '1');
      const during = async (change: () => void) => {
        // The example program is tried right before the hook is read again, so make the change as it starts.
        const real = childProcess.spawn;
        let pending = change;
        const trying = spyOn(childProcess, 'spawn').mockImplementation(((file: string, args: string[], ...rest: unknown[]) => {
          if (pending && args?.[0] === at('spend-limits.mjs')) { const run = pending; pending = () => {}; run(); }
          return (real as (...a: unknown[]) => unknown)(file, args, ...rest);
        }) as typeof childProcess.spawn);
        try { return await move(); } finally { trying.mockRestore(); }
      };
      expect(await during(() => hook.set([hook.script]))).toContain('only your own program');
      expect(await here(readSpendHook)).toEqual({ argv: [hook.script] });

      await newBrain();
      for (const f of ['spend-limits.json', 'spend-limits.mjs']) rmSync(at(f));
      plain();
      await during(() => writeFileSync(at('config.json'), '{ "engine": '));
      expect(readFileSync(at('config.json'), 'utf8')).toBe('{ "engine": ');
    });

    test('a program of that name GBrain did not write is not run, changed or installed', async () => {
      await engine.setConfig('dream.drift.budget', '1');
      const own = `require('fs').writeFileSync(${JSON.stringify(at('ran'))}, 'x')`;
      writeFileSync(at('spend-limits.mjs'), own);
      const notice = await move();
      expect(notice).toContain('isn\'t GBrain\'s example');
      expect(notice).toContain('$1 a run (dream.drift.budget)');
      expect(existsSync(at('ran'))).toBe(false);
      expect(readFileSync(at('spend-limits.mjs'), 'utf8')).toBe(own);
      expect(await here(readSpendHook)).toBeNull();
      expect(await move()).toBeNull();
    });

    test('amounts GBrain reads leniently are copied, and one it can\'t read or the program can\'t count is named', async () => {
      await engine.setConfig('cycle.synthesize_people.max_daily_cost_usd', '2 usd');
      await engine.setConfig('dream.drift.budget', '1,50');
      const notice = await move();
      expect(limits().map(l => [l.from, l.usd])).toEqual([['cycle.synthesize_people.max_daily_cost_usd', 2]]);
      expect(notice).toContain("Not copied, because it isn't an amount: dream.drift.budget = '1,50'");
      await newBrain();
      await engine.unsetConfig('cycle.synthesize_people.max_daily_cost_usd');
      await engine.unsetConfig('dream.drift.budget');
      await engine.setConfig('embed.max_usd_per_page', '2');
      expect(await move()).toContain('embed.max_usd_per_page can\'t be copied. After that release, the paid work it limits stops until you run: gbrain config unset <setting>.');
    });

    test('the first limit of a brain that had none is copied by the next command', async () => {
      expect(await move()).toBeNull();
      expect(existsSync(at('spend-caps-moved.json'))).toBe(false);
      await engine.setConfig('dream.drift.budget', '1');
      expect(await move()).toContain('$1 a run (dream.drift.budget)');
      expect(await here(readSpendHook)).not.toBeNull();
    });

    test('without a config.json none is written, and the notice says how to turn the program on', async () => {
      rmSync(at('config.json'));
      await engine.setConfig('dream.drift.budget', '1');
      expect(await move()).toContain('To turn it on: gbrain config set spend.hook');
      expect(existsSync(at('config.json'))).toBe(false);
    });

    test('a change of the setting changes the copy; without the example nothing happens', async () => {
      await engine.setConfig('dream.drift.budget', '1');
      expect(await here(() => syncMovedCap(engine, 'dream.drift.budget'))).toBeNull();
      await move();
      const change = async (value: string | null) => {
        if (value === null) await engine.unsetConfig('dream.drift.budget'); else await engine.setConfig('dream.drift.budget', value);
        return [await here(() => syncMovedCap(engine, 'dream.drift.budget')), limits().map(l => l.usd)];
      };
      expect(await change('2')).toEqual([expect.stringContaining('$2 a run'), [2]]);
      expect(await change('2')).toEqual([null, [2]]);
      expect(await change('0')).toEqual([null, [2]]);
      for (const word of ['off', '4,50']) expect(await change(word)).toEqual([expect.stringContaining('still has $2 a run'), [2]]);
      expect(await change('4')).toEqual([expect.stringContaining('$4 a run'), [4]]);
      expect(await change(null)).toEqual([expect.stringMatching(/Also removed .*\$4 a run/), []]);
    });

    test('a folder that can\'t be written is said, changes nothing, and is tried again', async () => {
      await engine.setConfig('dream.drift.budget', '1');
      writeFileSync(at('spend-limits.json'), 'not json');
      const notice = await move();
      expect(notice).toContain('couldn\'t be copied');
      expect(notice).toContain('$1 a run (dream.drift.budget)');
      expect(await here(readSpendHook)).toBeNull();
      expect(readFileSync(at('spend-limits.json'), 'utf8')).toBe('not json');
      rmSync(at('spend-limits.json'));
      expect(await move()).toContain('were copied');
    });

    test('the example goes on when an upgrade moved the program that installed it', async () => {
      await engine.setConfig('dream.drift.budget', '0.5');
      await move();
      const cfg = JSON.parse(readFileSync(at('config.json'), 'utf8'));
      cfg.spend.hook[0] = '/gone/gbrain';
      writeFileSync(at('config.json'), JSON.stringify(cfg));
      expect(await inRun(async () => [await pay('drift'), await pay('drift')])).toEqual([true, false]);
    });
  });
}
