import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { maintenancePreflight } from '../src/core/persistence/prepared-maintenance.ts';
import { postprocessManagedSynthesis } from '../src/core/cycle/synthesize-postprocess.ts';
import { managedSynthesisFixture } from './helpers/managed-synthesis-fixture.ts';

const engines: BrainEngine[] = [];
let dataDir: string;
beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'gbrain-postprocess-12095-'));
  configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} });
  const engine = new PGLiteEngine();
  await engine.connect({ database_path: dataDir });
  await engine.initSchema();
  engines.push(engine);
}, 120_000);
afterAll(async () => {
  for (const engine of engines) { await disposePersistenceConsumer(engine); await engine.disconnect(); }
  resetGateway();
  rmSync(dataDir, { recursive: true, force: true });
});

test('#12095: an output no committed row matches is reported as a conflict, not thrown', async () => {
  await managedSynthesisFixture(engines, async ({ engine, sourceId, root }) => {
    const authority = (await maintenancePreflight(engine, sourceId, root))!;
    const ref = { slug: 'wiki/personal/reflections/retitled-rerun', source_id: sourceId, raw_source: join(root, 'x.txt') };
    let error: unknown, result: Awaited<ReturnType<typeof postprocessManagedSynthesis>> | undefined;
    try {
      result = await postprocessManagedSynthesis(engine, authority, [ref], [], new Map(), [],
        { cycleDate: '2026-09-20', quoteVerify: false, sinceByTranscript: new Map(), committedOutputs: { outputs: [] } });
    } catch (e) { error = e; }
    expect(error).toBeUndefined();
    expect(result?.conflicts.map(c => ({ slug: c.slug, code: c.code }))).toEqual([{ slug: ref.slug, code: 'recovery_required' }]);
    // A later cycle must not report the same conflict again.
    const again = await postprocessManagedSynthesis(engine, authority, [ref], [], new Map(), [],
      { cycleDate: '2026-09-21', quoteVerify: false, sinceByTranscript: new Map(), committedOutputs: { outputs: [] } });
    expect(again.conflicts).toEqual([]);
  });
}, 120_000);
