/**
 * The same on a managed brain (persistence enabled): notes somebody added to a connector page's timeline, dated or
 * not, stay when the coordinator publishes the connector's next version. PGLite, and PostgreSQL when DATABASE_URL is set.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { operationsByName } from '../src/core/operations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { slackApi } from '../src/core/slack/client.ts';
import { runSlackSync } from '../src/core/slack/slack-source.ts';
import { parseSlackSourceConfig } from '../src/core/slack/source-config.ts';
import { createConnectorFixture, options, settleConnectorWrites } from './helpers/connector-fixture.ts';
import { slackFetch, slackTestToken, slackTs, type FakeSlack } from './helpers/slack-fixture.ts';
import { withEnv } from './helpers/with-env.ts';

const { engines, env, setup, teardown } = createConnectorFixture();
beforeAll(setup, 120_000);
afterAll(teardown);

const ID = 'slack-notes-managed';
const HAND_NOTE = '- **2026-06-02** | Phone call — Prefers mornings';
const LOOSE_NOTE = 'Ask about the harbor trip next time.';
const COMMAND_NOTE = 'Agreed to send the draft on Friday';

test('a managed connector page keeps dated and undated notes through a re-render', async () => withEnv(env, async () => {
  for (const engine of engines) {
    const config = { kind: 'slack', s_channels: 'CGENERAL01', s_record: 'database', federated: false };
    await disposePersistenceConsumer(engine);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,NULL,$2::text::jsonb)', [ID, JSON.stringify(config)]);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const fake: FakeSlack = { teamId: 'TACME00001', users: { UALICE0001: { name: 'Alice Example' } }, calls: [], channels: [
      { id: 'CGENERAL01', name: 'general', messages: [{ ts: slackTs(Date.now() - 86_400_000), user: 'UALICE0001', text: 'The launch review is at noon.' }] }] };
    const sync = async () => {
      await runSlackSync(engine, ID, parseSlackSourceConfig(config, ''), { ...options, full: true } as typeof options,
        { api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', fetchImpl: slackFetch(fake), sleep: async () => {}, minDelayMs: 0 }) });
      await settleConnectorWrites(engine, ID);
    };
    await sync();
    const [{ slug }] = await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL', [ID]) as [{ slug: string }];
    const page = async () => (await engine.getPage(slug, { sourceId: ID }))!;
    const ctx = { engine, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId: ID, logger: { info() {}, warn() {}, error() {} } } as never;
    await operationsByName.put_page!.handler(ctx, { slug, request_id: randomUUID(), expected_revision: (await engine.readPageSnapshot(slug, { sourceId: ID }))!.revision,
      content: serializePageToMarkdown({ ...await page(), timeline: `${HAND_NOTE}\n\n${LOOSE_NOTE}` }, await engine.getTags(slug, { sourceId: ID })) });
    await operationsByName.add_timeline_entry!.handler(ctx, { slug, request_id: randomUUID(), date: '2026-06-03', summary: COMMAND_NOTE, source: 'owner note' });
    const noted = (await page()).timeline;
    for (const note of [HAND_NOTE, LOOSE_NOTE, COMMAND_NOTE]) expect(noted).toContain(note);

    fake.channels[0]!.messages[0]!.text = 'The launch review moved to three.';
    await sync();
    const after = await page();
    expect(after.compiled_truth).toContain('The launch review moved to three.');
    expect(after.timeline).toBe(noted);
    expect((await engine.getTimeline(slug, { sourceId: ID })).map(entry => entry.summary).sort()).toEqual([COMMAND_NOTE, 'Prefers mornings'].sort());
    await sync();
    expect((await page()).content_hash).toBe(after.content_hash);
  }
}), 120_000);
