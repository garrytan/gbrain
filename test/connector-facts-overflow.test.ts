import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureGateway, resetGateway, __setChatTransportForTests } from '../src/core/ai/gateway.ts';
import { runPhaseFactsDrain } from '../src/core/cycle/facts-drain.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { markShortLivedCliProcess, __resetShortLivedCliForTests } from '../src/core/facts/cli-process-mode.ts';
import { __resetFactsDrainNoticesForTests } from '../src/core/facts/drain.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { slackApi } from '../src/core/slack/client.ts';
import { runSlackSync } from '../src/core/slack/slack-source.ts';
import { parseSlackSourceConfig } from '../src/core/slack/source-config.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { options, settleConnectorWrites } from './helpers/connector-fixture.ts';
import { slackFetch, slackTestToken, slackTs, type FakeSlack } from './helpers/slack-fixture.ts';
import { waitFor } from './helpers/wait-for.ts';
import { withEnv } from './helpers/with-env.ts';

const now = Date.UTC(2026, 2, 15, 12);
const keys = { ANTHROPIC_API_KEY: 'synthetic', OPENAI_API_KEY: 'synthetic' };
const model = 'anthropic:claude-sonnet-4-6';
let home: string;
let engine: BrainEngine;
beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'connector-overflow-'));
  engine = await withEnv({ GBRAIN_HOME: home }, () => connectTemplateBrain(join(home, 'database')));
}, 120_000);
afterAll(async () => {
  __setChatTransportForTests(null);
  __resetShortLivedCliForTests();
  __resetFactsDrainNoticesForTests();
  resetGateway();
  await disposePersistenceConsumer(engine);
  await engine.disconnect();
  rmSync(home, { recursive: true, force: true });
});

for (const managed of [false, true]) {
  test(`the facts drain covers the rest of a 56-page Slack import (managed=${managed})`, async () => withEnv({ GBRAIN_HOME: home, ...keys }, async () => {
    const sourceId = managed ? 'managed-slack' : 'unmanaged-slack';
    const channels = Array.from({ length: 4 }, (_, i) => ({
      id: `C00000000${i}`, name: `channel-${i}`, isPrivate: i === 3,
      messages: Array.from({ length: 14 }, (_, d) => ({
        ts: slackTs(now - (14 - d) * 86_400_000 + 60_000),
        text: `The committee approved purchase order ${i * 14 + d} for the annual equipment replacement program.`,
      })),
    }));
    const config = { kind: 'slack', s_channels: channels.map(c => c.id).join(','), s_record: 'database', federated: false };
    const workspace: FakeSlack = { teamId: 'T000000001', calls: [], users: {}, channels };
    await disposePersistenceConsumer(engine);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw('INSERT INTO sources(id,name,config) VALUES($1,$1,$2::text::jsonb)', [sourceId, JSON.stringify(config)]);
    await engine.setConfig('facts.extraction_model', model);
    await engine.setConfig('facts.default_visibility', 'world');
    await engine.setConfig('embedding_disabled', 'true');
    await engine.executeRaw('UPDATE persistence_brain SET enabled=$1 WHERE singleton=1', [managed]);
    configureGateway({ env: keys, embedding_disabled: true } as never);
    markShortLivedCliProcess();
    __setChatTransportForTests(async request => {
      const fact = JSON.stringify(request.messages).match(/The committee approved purchase order \d+ for the annual equipment replacement program\./)?.[0];
      return { text: JSON.stringify({ facts: fact ? [{ fact, kind: 'fact', confidence: 1, notability: 'high', entity: 'projects/equipment' }] : [] }),
        model, providerId: 'anthropic', blocks: [], stopReason: 'end',
        usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 } };
    });
    const result = await runSlackSync(engine, sourceId, parseSlackSourceConfig(config, ''), { ...options, noExtract: false }, {
      now: () => now, api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', fetchImpl: slackFetch(workspace), now: () => now,
        minDelayMs: 0, sleep: async () => {} }),
    });
    if (managed) {
      await settleConnectorWrites(engine, sourceId);
      await waitFor(async () => !(await engine.executeRaw(
        "SELECT 1 FROM persistence_effects WHERE source_id=$1 AND kind='facts-backstop' AND state IN ('queued','running')", [sourceId])).length);
    }
    expect(result.added).toBe(56);
    const jobs = await engine.executeRaw("SELECT id FROM minion_jobs WHERE name='facts-absorb' AND data->>'sourceId'=$1", [sourceId]);
    expect(jobs).toHaveLength(50);
    for (let i = 0; i < 2; i++) await runPhaseFactsDrain(engine, { dryRun: false });
    const [coverage] = await engine.executeRaw(
      "SELECT count(DISTINCT fact)::int AS total, count(DISTINCT fact) FILTER (WHERE visibility='private')::int AS private FROM facts WHERE source_id=$1 AND expired_at IS NULL", [sourceId]);
    expect(coverage).toEqual({ total: 56, private: 14 });
  }), 300_000);
}
