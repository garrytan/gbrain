import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDreamRetriage } from '../src/commands/dream-retriage.ts';
import { __setChatTransportForTests, resetGateway } from '../src/core/ai/gateway.ts';
import { CHARS_PER_TOKEN } from '../src/core/cycle/synthesize.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' });
  await engine.initSchema();
}, 60_000);
afterAll(async () => { await engine.disconnect(); });

test('retriage estimates and caps the reject audit at the registered chat price', async () => {
  const corpus = mkdtempSync(join(tmpdir(), 'retriage-pricing-'));
  const model = 'google:gemini-3.8-flash';
  const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true);
  let calls = 0;
  __setChatTransportForTests(async () => {
    calls++;
    return {
      text: JSON.stringify({ score: 0.1, content_type: 'mixed', segments: [], entities: [], reasons: ['low score'] }),
      blocks: [], stopReason: 'end', model, providerId: 'google',
      usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 0, cache_creation_tokens: 0 },
    };
  });
  try {
    writeFileSync(join(corpus, '2026-12-31-review.txt'), 'Synthetic conversation for review.\n'.repeat(200));
    await engine.setConfig('dream.synthesize.enabled', 'true');
    await engine.setConfig('dream.synthesize.session_corpus_dir', corpus);
    await engine.setConfig('models.dream.triage', model);
    await engine.setConfig('models.dream.synthesize', model);
    await engine.setConfig('dream.triage.max_chars', String(395_000 * CHARS_PER_TOKEN));
    await engine.setConfig('dream.triage.max_tokens', '1000');

    // One triage call and one audit cost $0.60 together at the promotional rate.
    // At the January rate the same pair costs $1.20, so only triage fits.
    for (const [input, output, estimate, expectedCalls] of [
      [0.75, 3.75, '0.60', 2],
      [1.50, 7.50, '1.20', 1],
    ] as const) {
      await engine.setConfig('pricing.overrides', JSON.stringify({ [model]: { input, output } }));
      calls = 0;
      stderr.mockClear();
      await runDreamRetriage(engine, ['--audit-rejects', '1', '--max-usd', '1', '--force', '--yes', '--json']);
      expect(calls).toBe(expectedCalls);
      expect(stderr.mock.calls.map(([line]) => String(line)).join('')).toContain(`estimated ≤ $${estimate}`);
    }
  } finally {
    stderr.mockRestore();
    __setChatTransportForTests(null);
    resetGateway();
    rmSync(corpus, { recursive: true, force: true });
  }
});
