import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { runConfig } from '../src/commands/config.ts';
import { RETIRED_CONFIG_KEYS } from '../src/core/retired-config.ts';
import { _resetWarnOnceForTests } from '../src/core/utils.ts';
import { KNOWN_CONFIG_KEYS } from '../src/core/config.ts';
import { loadSearchModeConfig, resolveSearchMode } from '../src/core/search/mode.ts';
import type { BrainEngine } from '../src/core/engine.ts';

const KEY = 'search.cross_modal.llm_intent';

function fakeEngine(rows: Record<string, string>): { engine: BrainEngine; writes: string[] } {
  const writes: string[] = [];
  const engine = {
    getConfig: async (k: string) => rows[k] ?? null,
    getAllConfig: async () => rows,
    setConfig: async (k: string) => { writes.push(k); },
  } as unknown as BrainEngine;
  return { engine, writes };
}

describe('settings that steered removed code', () => {
  let lines: string[];
  let spies: Array<ReturnType<typeof spyOn>>;
  beforeEach(() => {
    lines = [];
    _resetWarnOnceForTests();
    spies = (['error', 'warn'] as const).map(m => spyOn(console, m).mockImplementation((line: string) => { lines.push(line); }));
  });
  afterEach(() => { for (const spy of spies) spy.mockRestore(); _resetWarnOnceForTests(); });

  test('each stays a registered name, so no command calls it unknown before its deprecation date', () => {
    for (const key of Object.keys(RETIRED_CONFIG_KEYS)) expect(KNOWN_CONFIG_KEYS).toContain(key);
  });

  test('a brain that still holds one searches as if it were unset and says so once per process', async () => {
    const { engine } = fakeEngine({ [KEY]: 'true', 'search.mode': 'balanced' });
    const first = resolveSearchMode(await loadSearchModeConfig(engine));
    await loadSearchModeConfig(engine);
    expect(first).toEqual(resolveSearchMode(await loadSearchModeConfig(fakeEngine({ 'search.mode': 'balanced' }).engine)));
    expect(lines).toEqual([expect.stringContaining(`${KEY} was removed and is ignored`)]);
    expect(lines[0]).toContain(`gbrain config unset ${KEY}`);
  });

  test('config set on one writes nothing, says so in one line and does not fail', async () => {
    const { engine, writes } = fakeEngine({});
    await runConfig(engine, ['set', KEY, 'true']);
    expect(writes).toEqual([]);
    expect(lines).toEqual([expect.stringContaining('Nothing was written.')]);
  });
});
