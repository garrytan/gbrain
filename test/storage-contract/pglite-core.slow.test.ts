/**
 * 1. Protects: the core scenarios of the storage correctness contract hold on
 *    PGLite through the real command line, MCP server and page files.
 * 2. Fails when: a core scenario breaks a step that is not a known failure, a
 *    known failure starts passing and is still listed, or the engine does not start.
 *    The nightly run (storage-contract-nightly.yml) covers every scenario on every engine.
 */
import { expect, test } from 'bun:test';
import { gbrain } from './adapters/gbrain.ts';
import { KNOWN_FAILURES } from './known-failures.ts';
import { runScenario } from './run.ts';
import { SCENARIOS } from './scenarios/index.ts';

const engine = gbrain({ engine: 'pglite', version: 'checkout' });

for (const scenario of SCENARIOS.filter(s => s.core)) {
  test(`${scenario.id} on PGLite: ${scenario.title}`, async () => {
    const outcome = await runScenario(engine, scenario, KNOWN_FAILURES);
    expect(['pass', 'known failure'], JSON.stringify(outcome, null, 1).slice(0, 6000)).toContain(outcome.status);
  }, 600_000);
}
