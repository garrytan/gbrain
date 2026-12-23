/**
 * synthesize_concepts is off until `cycle.synthesize_concepts.enabled` is `true`, wherever the schema pack is set
 * (#13355, #13950). It replaced the text already on a concept page, and `enabled false` was ignored when the pack came
 * from config.json or GBRAIN_SCHEMA_PACK.
 *
 * runCycle over the phases the global maintenance job runs and over a plain `gbrain dream`, with a stubbed model.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MAINTENANCE_PHASES, runCycle } from '../src/core/cycle.ts';
import { __setChatTransportForTests } from '../src/core/ai/gateway.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { emptyHome, withEnv } from './helpers/with-env.ts';

const SETTING = 'cycle.synthesize_concepts.enabled';
const PAGE = 'concepts/example-topic';
const TEXT = 'Text that was on the page before the dream run.';
const NEW_TEXT = 'A narrative the model wrote.';
const TIERS = ['database', 'config.json', 'GBRAIN_SCHEMA_PACK'] as const;

for (const backend of testBackends()) describe(`synthesize_concepts is off by default (${backend})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let brainDir: string;

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(requirePostgresTestDatabase()));
    else {
      const pglite = new PGLiteEngine();
      await pglite.connect({});
      await pglite.initSchema();
      engine = pglite;
      close = () => pglite.disconnect();
    }
    brainDir = mkdtempSync(join(tmpdir(), 'gbrain-concepts-off-'));
    for (let i = 0; i < 5; i++) {
      await engine.putPage(`atoms/example-${i}`, { title: `Atom ${i}`, type: 'atom', compiled_truth: `A made-up insight ${i}.`, frontmatter: { concepts: [PAGE] } });
    }
  }, 120_000);
  afterAll(async () => { __setChatTransportForTests(null); await close(); rmSync(brainDir, { recursive: true, force: true }); });
  beforeEach(async () => {
    await engine.executeRaw(`DELETE FROM config WHERE key LIKE 'schema_pack%' OR key = $1`, [SETTING]);
    await engine.executeRaw('DELETE FROM gbrain_cycle_locks');
    await engine.setConfig('models.dream.synthesize', 'anthropic:claude-sonnet-4-6');
    await engine.putPage(PAGE, { title: 'Example topic', type: 'concept', compiled_truth: TEXT, frontmatter: { synthesized_by: 'synthesize_concepts-v0.41', member_hash: 'earlier' } });
  });

  async function dream(tier: typeof TIERS[number], phases?: typeof MAINTENANCE_PHASES) {
    const home = emptyHome();
    if (tier === 'database') await engine.setConfig('schema_pack', 'gbrain-creator');
    if (tier === 'config.json') {
      mkdirSync(join(home, '.gbrain'), { recursive: true });
      writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', schema_pack: 'gbrain-creator' }));
    }
    __setChatTransportForTests(async () => ({ text: NEW_TEXT, blocks: [{ type: 'text', text: NEW_TEXT }], stopReason: 'end',
      usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-sonnet-4-6', providerId: 'anthropic' }));
    const report = await withEnv({ GBRAIN_HOME: home, GBRAIN_SCHEMA_PACK: tier === 'GBRAIN_SCHEMA_PACK' ? 'gbrain-creator' : undefined,
      OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined }, () => runCycle(engine, { brainDir, ...(phases ? { phases } : {}) }));
    return { phase: report.phases.find(p => p.phase === 'synthesize_concepts')!, text: (await engine.getPage(PAGE))!.compiled_truth };
  }

  for (const tier of TIERS) {
    for (const value of [undefined, 'false']) {
      test(`pack from ${tier}, setting ${value ?? 'unset'}: the step is skipped and the page keeps its text`, async () => {
        if (value) await engine.setConfig(SETTING, value);
        const { phase, text } = await dream(tier, MAINTENANCE_PHASES);
        expect(text).toBe(TEXT);
        expect(phase).toMatchObject({ status: 'skipped', details: { reason: 'consent_required' } });
        expect(phase.summary).toContain(`gbrain config set ${SETTING} true`);
      }, 120_000);
    }

    test(`pack from ${tier}, setting true: the step runs`, async () => {
      await engine.setConfig(SETTING, 'true');
      const { phase, text } = await dream(tier, ['synthesize_concepts']);
      expect(phase.status).not.toBe('skipped');
      expect(text).toContain(NEW_TEXT);
    }, 120_000);
  }

  test('a plain gbrain dream leaves the page alone', async () => {
    expect(await dream('GBRAIN_SCHEMA_PACK')).toMatchObject({ phase: { status: 'skipped', details: { reason: 'consent_required' } }, text: TEXT });
  }, 180_000);

  test('extract_atoms still runs without a setting', async () => {
    const home = emptyHome();
    const report = await withEnv({ GBRAIN_HOME: home, GBRAIN_SCHEMA_PACK: 'gbrain-creator', OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined },
      () => runCycle(engine, { brainDir, phases: ['extract_atoms'], dryRun: true }));
    expect(report.phases.find(p => p.phase === 'extract_atoms')!.details?.reason).not.toBe('consent_required');
  }, 60_000);
});
