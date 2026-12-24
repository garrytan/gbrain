/**
 * v0.42.42.0 (#2139) — `--max-usd off` / `--max-cost off` uncapped-switch pins
 * across onboard / reindex (the T6 secondary cost gates).
 *
 * reindex + onboard detect `off` inline at the CLI dispatch and proceed past the
 * confirmation / missing-cap refusal; those are pinned as source-level regression
 * guards.
 */
import { describe, test, expect } from 'bun:test';

describe('reindex / onboard off-switch dispatch (regression guards)', () => {
  test('reindex-code: --max-cost off proceeds past the confirmation gate', async () => {
    const src = await Bun.file(new URL('../src/commands/reindex-code.ts', import.meta.url)).text();
    // off sets maxCostOff and proceeds without asking; tokenmax authorizes
    // through requireConsent and stays uncapped (C2: tokenmaxUncappedEnv).
    expect(src).toMatch(/maxCostOff\s*=\s*true/);
    expect(src).toMatch(/if \(maxCostOff\) \{/);
    expect(src).toMatch(/tokenmaxUncappedEnv\(engine/);
  });

  test('onboard: --max-usd off lifts the --auto missing-cap refusal', async () => {
    const src = await Bun.file(new URL('../src/commands/onboard.ts', import.meta.url)).text();
    expect(src).toMatch(/maxUsdOff\s*=/);
    // refusal skipped when (maxUsdOff || tokenmax).
    expect(src).toMatch(/maxUsdOff \|\| tokenmax/);
  });
});
