import { afterAll, beforeAll, expect } from 'bun:test';
import { runDream } from '../src/commands/dream.ts';
import { __setChatTransportForTests, type ChatResult } from '../src/core/ai/gateway.ts';
import { runCycle } from '../src/core/cycle.ts';
import { activatePersistence } from '../src/core/persistence/activation.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { keylessDreamTest as test } from './helpers/keyless-dream-test.ts';
import { withEnv } from './helpers/with-env.ts';

const sourceId = 'conversation-source';
const pattern = 'wiki/personal/patterns/review';
const model = 'anthropic:claude-sonnet-4-6';
let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [sourceId]);
  for (let i = 0; i < 3; i++) {
    await engine.putPage(`wiki/personal/reflections/entry-${i}`, {
      type: 'note', title: `Reflection ${i}`, compiled_truth: 'Review the plan.',
    }, { sourceId });
  }
});

afterAll(async () => {
  await disposePersistenceConsumer(engine);
  await engine.disconnect();
});

test('an automatic cycle or an unavailable configured checkout still skips patterns', async () => {
  const automatic = await runCycle(engine, { brainDir: null, phases: ['patterns'], dryRun: true, sourceId });
  expect(automatic.phases).toMatchObject([{ status: 'skipped', details: { reason: 'no_brain_dir' } }]);

  const missing = 'unavailable-source';
  await engine.executeRaw('INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)', [missing, 'relative-root']);
  try {
    const explicit = await runDream(engine, ['--source', missing, '--phase', 'patterns', '--dry-run', '--json']);
    expect(explicit).toMatchObject({ brain_dir: null, phases: [{ status: 'skipped', details: { reason: 'no_brain_dir' } }] });
  } finally {
    await engine.executeRaw('DELETE FROM sources WHERE id=$1', [missing]);
  }
});

test('explicit patterns previews reflections and publishes in the database-only source', async () => {
  const preview = await runDream(engine, ['--phase', 'patterns', '--source', sourceId, '--dry-run', '--json']);
  expect(preview).toMatchObject({ brain_dir: null, phases: [
    { phase: 'patterns', status: 'ok', details: { reflections_considered: 3, patterns_written: 0 } },
  ] });

  await activatePersistence(engine, { confirmQuiesced: true });
  await engine.setConfig('agent.use_gateway_loop', 'true');
  await engine.setConfig('models.dream.patterns', model);
  let wrote = false;
  __setChatTransportForTests(async () => {
    const blocks: ChatResult['blocks'] = wrote ? [{ type: 'text', text: 'Done.' }] : [{
      type: 'tool-call', toolCallId: 'write-pattern', toolName: 'brain_put_page',
      input: { slug: pattern, content: '---\ntitle: Review\ntype: note\n---\nReview the plan.\n' },
    }];
    const stopReason = wrote ? 'end' : 'tool_calls';
    wrote = true;
    return { text: '', model, providerId: 'anthropic', blocks, stopReason,
      usage: { input_tokens: 5, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 } };
  });
  try {
    const report = await withEnv({ ANTHROPIC_API_KEY: 'test-key' }, () =>
      runCycle(engine, { brainDir: null, phases: ['patterns'], directPhases: true, sourceId }));
    expect(report.phases).toMatchObject([{ status: 'ok', details: { patterns_written: 1, reverse_write_count: 0 } }]);
    expect(await engine.getPage(pattern, { sourceId })).toMatchObject({ frontmatter: { dream_generated: true } });
    expect(await engine.getPage(pattern, { sourceId: 'default' })).toBeNull();
  } finally {
    __setChatTransportForTests(null);
  }
});
