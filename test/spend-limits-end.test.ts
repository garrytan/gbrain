/**
 * The announced end of GBrain's own dollar limits (deprecations.d/spend_limit_*.md).
 *
 * Protects: every documented dollar limit that goes is announced with the same date, and whoever sets or types one is
 * told when it ends and what replaces it.
 * Fails when: a limit in docs/contracts/public-surface.json is neither announced nor listed below as staying, a record
 * names another day than the program says, or the warning is missing, wrong or shown for a 0.
 * Real seams: the records, the public list, config.json, the settings the copy covers.
 */
import { afterAll, beforeEach, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MOVED_CAPS, SPEND_LIMITS_END, STAY } from '../src/core/spend-hook/move-caps.ts';
import { flagEndsNotice, settingEndsLine } from '../src/core/spend-hook/removal.ts';
import { installSpendHook } from './helpers/spend-hook.ts';
import { withEnv } from './helpers/with-env.ts';

const root = join(import.meta.dir, '..');
const hook = installSpendHook();
const here = <T>(fn: () => T) => withEnv({ GBRAIN_HOME: hook.home }, fn);
/** No program is set until a test sets one. */
beforeEach(() => { hook.reset(); hook.set(undefined); });
afterAll(() => hook.dispose());

/** Names with a dollar amount that aren't limits GBrain keeps: questions asked first, a value of time, a purchase record. */
const NOT_A_LIMIT = ['consent.preapprove.paid.max_usd_per_run', 'sync.cost_gate_min_usd', 'value.hourly_usd', 'log_action.cost_usd', 'gbrain onboard --hourly-usd', 'gbrain onboard --no-usd'];

test('every documented dollar limit is announced for the same day', () => {
  const records = readdirSync(join(root, 'deprecations.d')).filter(f => f.startsWith('spend_limit_')).map(f => {
    const text = readFileSync(join(root, 'deprecations.d', f), 'utf8');
    const field = (name: string) => text.split('\n').find(line => line.startsWith(`${name}: `))!.slice(name.length + 2);
    return { surface: field('surface'), name: field('name'), day: field('remove_after') };
  });
  expect(new Set(records.map(r => r.day))).toEqual(new Set([SPEND_LIMITS_END]));
  const surface = JSON.parse(readFileSync(join(root, 'docs/contracts/public-surface.json'), 'utf8')) as Record<string, string[]>;
  const documented = ['config-key', 'cli-flag', 'mcp-param'].flatMap(s => surface[s]!.filter(n => /usd|--max-cost/.test(n) && !NOT_A_LIMIT.includes(n)).map(n => `${s} ${n}`));
  expect(records.map(r => `${r.surface} ${r.name}`).sort()).toEqual(documented.sort());
  const known = [...Object.keys(MOVED_CAPS), ...STAY];
  expect(records.filter(r => r.surface === 'config-key' && !known.includes(r.name))).toEqual([]);
});

test('setting a limit says when it ends and what replaces it; a 0 and other settings say nothing', async () => {
  const line = (await here(() => settingEndsLine('dream.drift.budget', '2')))!;
  expect(line).toContain(SPEND_LIMITS_END);
  expect(line).toContain('gbrain config set spend.hook');
  expect(await here(() => settingEndsLine('dream.drift.budget', '0'))).toBeNull();
  expect(await here(() => settingEndsLine('search.mode', '2'))).toBeNull();
  hook.set([hook.script]);
  expect(await here(() => settingEndsLine('dream.drift.budget', '2'))).toContain('only your program (spend.hook) limits spending');
});

test('typing a limit for a command says it only while no program is set', async () => {
  for (const argv of [['enrich', '--max-usd', '2'], ['reindex-code', '--max-usd=2'], ['skillopt', '--max-cost-usd', '2']]) expect(await here(() => flagEndsNotice(argv))).toContain(SPEND_LIMITS_END);
  expect(await here(() => flagEndsNotice(['enrich', '--limit', '2']))).toBeNull();
  hook.set([hook.script]);
  expect(await here(() => flagEndsNotice(['enrich', '--max-usd', '2']))).toBeNull();
});
