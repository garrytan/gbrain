/**
 * `gbrain search modes --reset` clears overrides of the search mode, so the mode's own values apply again (#13404). It used
 * to clear nearly every stored `search.*` key: settings no mode has a value for were lost, and no output named the values.
 * Doctor counted the same settings as overrides and recommended the command. Synthetic data only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { checkSearchMode } from '../src/commands/doctor/checks/search-eval.ts';
import { runSearch } from '../src/commands/search.ts';
import { KNOWN_CONFIG_KEYS } from '../src/core/config.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { SEARCH_MODE_CONFIG_KEYS } from '../src/core/search/mode.ts';

let engine: PGLiteEngine;
beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); });
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => { await engine.executeRaw(`DELETE FROM config WHERE key LIKE 'search.%'`); await engine.setConfig('search.mode', 'balanced'); });

async function modes(...args: string[]): Promise<string> {
  const log = console.log;
  let out = '';
  console.log = (...a: unknown[]) => { out += a.join(' ') + '\n'; };
  try { await runSearch(engine, ['modes', ...args]); } finally { console.log = log; }
  return out;
}

const SETTINGS = {
  'search.source_boosts': 'wiki/:1.3,daily/:0.8',
  'search.intent_patterns': '{"temporal":["\\\\bsprint \\\\d+\\\\b"]}',
  'search.image_query.daily_budget_usd_per_client': '1',
  'search.not_a_setting_yet': 'kept',
};

describe('search modes --reset', () => {
  test('clears the override and prints its value; every other setting stays', async () => {
    for (const [k, v] of Object.entries(SETTINGS)) await engine.setConfig(k, v);
    await engine.setConfig('search.tokenBudget', '8123');
    const out = await modes('--reset');
    expect(out).toContain('search.tokenBudget = 8123');
    expect(out).toContain('gbrain config set <key> <value>');
    expect(await engine.getConfig('search.tokenBudget')).toBeNull();
    for (const [k, v] of Object.entries(SETTINGS)) expect([k, await engine.getConfig(k)]).toEqual([k, v]);
  });

  test('a write that fails half-way leaves every old value on screen', async () => {
    await engine.setConfig('search.tokenBudget', '8123');
    await engine.setConfig('search.searchLimit', '41');
    const unset = engine.unsetConfig.bind(engine);
    let calls = 0;
    engine.unsetConfig = async (k) => { if (++calls === 2) throw new Error('connection lost'); return unset(k); };
    const log = console.log;
    let out = '';
    console.log = (...a: unknown[]) => { out += a.join(' ') + '\n'; };
    try { await expect(runSearch(engine, ['modes', '--reset'])).rejects.toThrow('connection lost'); } finally { console.log = log; engine.unsetConfig = unset; }
    expect(out).toContain('search.tokenBudget = 8123');
    expect(out).toContain('search.searchLimit = 41');
  });

  test('keeps every registered search setting that is not a mode knob', async () => {
    const keys = KNOWN_CONFIG_KEYS.filter((k) => k.startsWith('search.') && !SEARCH_MODE_CONFIG_KEYS.includes(k));
    expect(keys.length).toBeGreaterThan(20);
    for (const k of keys) await engine.setConfig(k, 'kept');
    await modes('--reset');
    const stored = await Promise.all(keys.map(async (k) => [k, await engine.getConfig(k)]));
    expect(stored.filter(([, v]) => v !== 'kept')).toEqual([]);
  });

  test('the preview shows the same values and changes nothing', async () => {
    await engine.setConfig('search.tokenBudget', '8123');
    await engine.setConfig('search.source_boosts', 'wiki/:1.3');
    const out = await modes('--reset', '--mode', 'balanced');
    expect(out).toContain('search.tokenBudget = 8123');
    expect(out).not.toContain('search.source_boosts');
    expect(await engine.getConfig('search.tokenBudget')).toBe('8123');
  });

  test('control: every mode knob is cleared and the mode stays', async () => {
    for (const k of SEARCH_MODE_CONFIG_KEYS) await engine.setConfig(k, 'x');
    await modes('--reset');
    for (const k of SEARCH_MODE_CONFIG_KEYS) expect([k, await engine.getConfig(k)]).toEqual([k, null]);
    expect(await engine.getConfig('search.mode')).toBe('balanced');
  });
});

describe('doctor search_mode', () => {
  for (const [name, key] of [['a source boost', 'search.source_boosts'], ['the counters a slow search writes on Postgres', 'search.keyword_timeout_stats']]) {
    test(`${name} is not an override, so no reset is recommended`, async () => {
      await engine.setConfig(key!, 'x');
      const { message } = await checkSearchMode(engine);
      expect(message).toContain('no per-key overrides');
      expect(message).not.toContain('--reset');
    });
  }

  test('control: a mode knob is named, with the reset', async () => {
    await engine.setConfig('search.tokenBudget', '8123');
    const { message } = await checkSearchMode(engine);
    expect(message).toContain('search.tokenBudget');
    expect(message).toContain('gbrain search modes --reset');
  });
});
