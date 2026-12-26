/** #13133: an update of a meeting ends only the facts whose text is gone, also when that sync runs without extraction. */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { configureGateway, resetGateway, __setChatTransportForTests, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { readFactsEmbeddingDim } from '../src/core/embedding-dim-check.ts';
import { getFactsQueue } from '../src/core/facts/queue.ts';
import { runMeetingsSync } from '../src/core/meetings/meetings-source.ts';
import { firefliesProvider } from '../src/core/meetings/providers/fireflies.ts';
import { parseMeetingsSourceConfig } from '../src/core/meetings/source-config.ts';
import { makeFactsAbsorbHandler } from '../src/core/minions/handlers/facts-absorb.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { json, settleConnectorWrites } from './helpers/connector-fixture.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { waitFor } from './helpers/wait-for.ts';
import { withEnv } from './helpers/with-env.ts';

const NOW = Date.now();
const OWNER = 'owner@example.invalid';
const KEYS = { ANTHROPIC_API_KEY: 'synthetic', OPENAI_API_KEY: 'synthetic' };
const MODEL = 'anthropic:claude-sonnet-4-6';
const ENTITY = 'companies/beta-example';
const ANNUAL = 'Beta Example moves its pricing to annual plans in the spring.';
const MONTHLY = 'Beta Example moves its pricing to monthly plans in the spring.';
const OFFICE = 'Beta Example opens a second office in the harbor district.';
const HIRING = 'Beta Example hires two engineers in July.';
const OPEN = 'Beta Example keeps the harbor showroom open.';
const CLOSED = 'Beta Example keeps the harbor showroom closed.';
const RAISED = 'Acme Example raised ten million dollars in Series A';
const CLAIMS = [ANNUAL, MONTHLY, OFFICE, HIRING, OPEN, CLOSED, RAISED];
const filler = (n: number) => Array.from({ length: n }, (_, i) => `Point ${i}: the usual weekly numbers were read out, and the design group will post them in the shared folder after the last review.`).join('\n');

for (const kind of testBackends()) describe(`facts of an updated meeting (${kind})`, () => {
  let home: string, engine: BrainEngine, close: () => Promise<void>, n = 0;
  const restore: Array<() => void | Promise<void>> = [];
  afterEach(async () => { for (const back of restore.splice(0).reverse()) await back(); });
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-meeting-facts-'));
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = await connectTemplateBrain(join(home, 'database')); close = () => engine.disconnect(); }
    await engine.setConfig('facts.extraction_model', MODEL);
    await engine.setConfig('embedding_disabled', 'true');
  }, 180_000);
  afterAll(async () => {
    __setChatTransportForTests(null);
    __setEmbedTransportForTests(null);
    resetGateway();
    await disposePersistenceConsumer(engine);
    await close();
    rmSync(home, { recursive: true, force: true });
  });

  /** One meeting at the provider, and a stubbed model that answers with the claims it was shown. */
  async function meetingBrain(managed: boolean, filed: boolean) {
    configureGateway({ embedding_disabled: true, embedding_dimensions: (await readFactsEmbeddingDim(engine)).dims, env: KEYS } as never);
    const prompts: string[] = [];
    const model = { down: false, garbled: false };
    __setChatTransportForTests((async (request: { messages: unknown }) => {
      const seen = JSON.stringify(request.messages);
      prompts.push(seen);
      if (model.down) throw new Error('the model is unavailable');
      if (model.garbled) return { text: 'no JSON here', blocks: [], stopReason: 'end', model: MODEL, providerId: 'anthropic', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 } };
      const facts = CLAIMS.filter(claim => seen.includes(claim)).map(claim => claim.replace('ten million dollars', '$10M')).map(fact => ({ fact, kind: 'fact', entity: ENTITY, confidence: 0.9, notability: 'high' }));
      return { text: JSON.stringify({ facts }), blocks: [], stopReason: 'end', model: MODEL, providerId: 'anthropic', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 } };
    }) as never);
    const id = `meeting-${kind}-${++n}`;
    const config = { kind: 'meetings', m_provider: 'fireflies', m_account: OWNER, m_token_env: 'MEETINGS_TEST_TOKEN', m_record: 'database', federated: false };
    await disposePersistenceConsumer(engine);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,NULL,$2::text::jsonb)', [id, JSON.stringify(config)]);
    if (filed) await engine.putPage(ENTITY, { type: 'company', title: 'Beta Example', compiled_truth: 'Beta Example is a synthetic company.', timeline: '' } as never, { sourceId: id });
    await engine.executeRaw('UPDATE persistence_brain SET enabled=$1 WHERE singleton=1', [managed]);

    const meeting: { summary: string; actions: string | null; gone?: boolean; /** A second meeting that the provider refuses to hand over. */ limited?: boolean } = { summary: '', actions: null };
    const fetchImpl = async (_url: string, init: RequestInit) => {
      const { query } = JSON.parse(String(init.body)) as { query: string };
      if (query.includes('GbrainUser')) return json({ data: { user: { user_id: 'u-1', email: OWNER, name: 'Owner Example' } } });
      const head = { id: 'mtg-abc123', title: 'Pricing review', date: NOW - 86_400_000 };
      if (query.includes('GbrainTranscripts')) return json({ data: { transcripts: meeting.gone ? [] : [head, ...meeting.limited ? [{ id: 'mtg-def456', title: 'Later review', date: NOW - 40_000_000 }] : []] } });
      if (meeting.limited && String(init.body).includes('mtg-def456')) return json({ errors: [{ message: 'Too many requests', extensions: { code: 'too_many_requests' } }] }, 429);
      if (meeting.gone) return json({ data: { transcript: null }, errors: [{ message: 'Transcript not found', extensions: { code: 'object_not_found' } }] });
      return json({ data: { transcript: { ...head, duration: 30, transcript_url: 'https://app.fireflies.example/view/mtg-abc123', organizer_email: OWNER, participants: [OWNER],
        meeting_attendees: [{ email: OWNER, displayName: 'Owner Example' }], summary: { overview: meeting.summary, action_items: meeting.actions, keywords: [] } } } });
    };
    let now = NOW, output = '';
    /** One scheduled sync and the fact extraction it queues; returns the prompts that extraction sent. */
    const sync = async (options: { noExtract?: boolean } = {}) => {
      const sent = prompts.length;
      now += 3_600_000;
      const write = process.stderr.write;
      output = '';
      process.stderr.write = ((chunk: string, ...rest: never[]) => { output += chunk; return write.call(process.stderr, chunk, ...rest); }) as typeof process.stderr.write;
      try {
        await runMeetingsSync(engine, id, parseMeetingsSourceConfig(config, ''), { noEmbed: true, noSchemaPack: true, ...options } as never,
          { provider: firefliesProvider({ token: 'synthetic-fixture-key', userAgent: 'gbrain-test', now: () => now, fetchImpl: fetchImpl as never, sleep: async () => {} }), now: () => now });
      } finally { process.stderr.write = write; }
      if (managed) await settleConnectorWrites(engine, id); else await getFactsQueue().drainPending({ timeout: 60_000 });
      await waitFor(async () => (await engine.executeRaw(`SELECT 1 FROM persistence_effects WHERE source_id=$1 AND kind='facts-backstop' AND state IN ('queued','running')`, [id])).length === 0, { timeoutMs: 30_000 });
      for (const job of await engine.executeRaw<{ id: number; data: Record<string, unknown> }>(`SELECT id,data FROM minion_jobs WHERE name='facts-absorb' AND data->>'sourceId'=$1 AND status='waiting' ORDER BY id`, [id])) {
        const run = makeFactsAbsorbHandler(engine)({ id: job.id, name: 'facts-absorb', data: job.data, signal: new AbortController().signal } as never);
        await engine.executeRaw('UPDATE minion_jobs SET status=$2 WHERE id=$1', [job.id, await run.then(() => 'completed', error => { if (!model.down) throw error; return 'dead'; })]);
      }
      return prompts.slice(sent);
    };
    const active = async () => (await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE source_id=$1 AND expired_at IS NULL ORDER BY fact', [id])).map(r => r.fact);
    return { id, meeting, model, sync, active, said: () => output };
  }
  const scenario = (name: string, run: () => Promise<void>) => test(name, () => withEnv({ GBRAIN_HOME: home, MEETINGS_TEST_TOKEN: 'synthetic-fixture-key', ...KEYS }, run), 180_000);

  for (const managed of [true, false]) {
    const brain = managed ? 'managed' : 'unmanaged';

    scenario(`${brain}: a meeting that gains text keeps its facts, and the next extraction adds the new ones`, async () => {
      const { meeting, sync, active } = await meetingBrain(managed, true);
      meeting.summary = `${ANNUAL}\n${OFFICE}`;
      await sync();
      expect(await active()).toEqual([ANNUAL, OFFICE].sort());
      meeting.actions = `- ${HIRING}`;
      expect(await sync({ noExtract: true })).toEqual([]);
      expect(await active()).toEqual([ANNUAL, OFFICE].sort());
      meeting.actions = `- ${HIRING}\n- ${OPEN}`;
      await sync();
      expect(await active()).toEqual([ANNUAL, OFFICE, HIRING, OPEN].sort());
    });

    scenario(`${brain}: a fact stays when the line after it, which has no full stop between them, is removed or changed`, async () => {
      const { meeting, sync, active } = await meetingBrain(managed, true);
      const fact = RAISED.replace('ten million dollars', '$10M');
      for (const [before, after] of [['see you at 10\n- one more thing', '- one more thing'], ['see you at 10', 'see you at 11'], ['see you at 10', '']] as const) {
        meeting.summary = `${OFFICE}\n${RAISED}\n${before}`;
        await sync();
        expect(await active()).toEqual([fact, OFFICE].sort());
        meeting.summary = `${OFFICE}\n${RAISED}\n${after}`;
        const sent = await sync();
        expect(await active()).toEqual([fact, OFFICE].sort());
        for (const prompt of sent) expect(prompt).not.toContain(OFFICE);
      }
    });

    scenario(`${brain}: a line changed to one that stands elsewhere in the summary is read again`, async () => {
      const { meeting, sync } = await meetingBrain(managed, true);
      meeting.summary = 'Project Alpha\nStatus: blocked\nProject Beta\nStatus: shipped';
      await sync();
      meeting.summary = 'Project Alpha\nStatus: shipped\nProject Beta\nStatus: shipped';
      const sent = await sync();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain('Status: shipped\\nProject Beta');
    });

    scenario(`${brain}: a line that is corrected or taken out ends its own fact only`, async () => {
      const { meeting, sync, active } = await meetingBrain(managed, true);
      meeting.summary = `${ANNUAL}\n${OFFICE}\n${HIRING}`;
      await sync();
      meeting.summary = `${ANNUAL}\n${HIRING}`;
      await sync({ noExtract: true });
      expect(await active()).toEqual([ANNUAL, HIRING].sort());
      meeting.summary = `${MONTHLY}\n${HIRING}`;
      await sync();
      expect(await active()).toEqual([MONTHLY, HIRING].sort());
      meeting.gone = true;
      await sync();
      expect(await active()).toEqual([]);
    });
  }
});
