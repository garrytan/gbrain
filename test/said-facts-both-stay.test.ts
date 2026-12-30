/**
 * Two facts the user states that only sound alike both stay (docs/protocol/MEMORY_VERBS_v1.md, "What may end a fact"). The
 * reply names the older one, and `replaces` ends it, also when both are saved already. PGLite and Postgres, as a remote agent.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const DIMS = 1024, ENTITY = 'companies/acme-example', SAID = { content_origin: 'user_said' };
const PAIRS = readFileSync(new URL('./fixtures/facts/close-pairs.tsv', import.meta.url), 'utf8').split('\n')
  .filter(line => line && !line.startsWith('#')).map(line => line.split('\t')).filter(([, label]) => label === 'different')
  .filter((_, index) => index % 6 === 0).map(([, , first, second]) => [first!, second!] as const);
const meeting = (day: string) => `Alice Example leads the planning meeting every ${day}.`;
/** Degrees: Wednesday is within the threshold of both other days, which are not within it of each other. */
const ANGLE: Record<string, number> = { Tuesday: 0, Wednesday: 15, Thursday: 30 };
let everythingAlike = true;
const vectors = new Map<string, number[]>();
/** Stands in for voyage-4: all texts at 0.99 of each other, or the days at their angles. */
function vectorOf(text: string): number[] {
  const v = new Array<number>(DIMS).fill(0);
  if (!everythingAlike) {
    const angle = ANGLE[/every (\w+)/.exec(text)?.[1] ?? ''] ?? 90;
    v[0] = Math.cos(angle * Math.PI / 180); v[1] = Math.sin(angle * Math.PI / 180);
    return v;
  }
  const known = vectors.get(text);
  if (known) return known;
  v[0] = Math.sqrt(0.99); v[vectors.size % (DIMS - 2) + 2] = Math.sqrt(0.01);
  vectors.set(text, v);
  return v;
}

for (const backend of testBackends()) describe(`[${backend}] two facts the user states both stay`, () => {
  let engine: BrainEngine, close: () => Promise<void>;
  const home = mkdtempSync(join(tmpdir(), 'said-facts-'));
  const auth = { token: 't', clientId: 'agent-example', principal: { kind: 'oauth_client', id: 'agent-example' }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] };
  const remember = (fact: string, extra: Record<string, unknown> = SAID) => withEnv({ GBRAIN_HOME: home }, async () => {
    const out = await dispatchToolCall(engine as never, 'remember', { fact, entity: ENTITY, provenance: 'chat', ...extra }, { remote: true, transport: 'http', sourceId: 'default', auth } as never);
    return JSON.parse(out.content[0]!.text!) as Record<string, any>;
  });
  const current = async () => (await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE expired_at IS NULL ORDER BY id')).map(row => row.fact);

  beforeAll(async () => {
    configureGateway({ embedding_model: 'voyage:voyage-4', embedding_dimensions: DIMS, env: { VOYAGE_API_KEY: 'test-key' } } as never);
    __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(vectorOf) })) as never);
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); engine = pglite; close = () => pglite.disconnect(); }
    await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name, scope, source_id) VALUES ('agent-example', 'agent-example', 'read write', 'default')`);
    await engine.putPage(ENTITY, { type: 'company', title: 'Acme Example', compiled_truth: 'A synthetic company.', timeline: '', frontmatter: {} });
  }, 180_000);
  afterAll(async () => { __setEmbedTransportForTests(null); resetGateway(); await disposePersistenceConsumer(engine); await close(); rmSync(home, { recursive: true, force: true }); }, 60_000);
  beforeEach(async () => { everythingAlike = true; for (const table of ['trust_proposals', 'facts', 'fact_withdrawals']) await engine.executeRaw(`DELETE FROM ${table}`); });

  test('pairs labelled different stay two facts, and the reply names the first', async () => {
    expect(PAIRS.length).toBeGreaterThan(15);
    const wrong: unknown[] = [];
    for (const [first, second] of PAIRS) {
      await engine.executeRaw('DELETE FROM facts');
      const old = await remember(first), next = await remember(second);
      if (next.status !== 'inserted' || next.contested || String(next.similar_fact_ids) !== String(old.id) || !next.status_text.includes(`replaces: "${old.id}"`) || (await current()).length !== 2) wrong.push([first, second, next.status]);
    }
    expect(wrong).toEqual([]);
  }, 120_000);

  test('said again, each stays the one it is', async () => {
    const statuses = [];
    for (const day of ['Tuesday', 'Thursday', 'Tuesday', 'Thursday']) statuses.push((await remember(meeting(day))).status);
    expect(statuses).toEqual(['inserted', 'inserted', 'duplicate', 'duplicate']);
    expect(await current()).toEqual([meeting('Tuesday'), meeting('Thursday')]);
  }, 60_000);

  for (const [name, origin] of [['the user\'s word', SAID], ['a call that names no origin', {}]] as const) test(`replaces ends the older fact when both are saved, from ${name}, and one copy of the new one stays with its dates`, async () => {
    const old = await remember(meeting('Tuesday'));
    const next = await remember(meeting('Thursday'), { ...SAID, valid_from: '2026-03-01' });
    const fixed = await remember(meeting('Thursday'), { ...origin, replaces: next.similar_fact_ids[0] });
    expect({ error: fixed.error, status: fixed.status, ended: fixed.superseded_fact_id }).toEqual({ error: undefined, status: 'superseded', ended: String(old.id) });
    expect(await current()).toEqual([meeting('Thursday')]);
    const [kept] = await engine.executeRaw<{ from: string }>(`SELECT to_char(valid_from AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS from FROM facts WHERE expired_at IS NULL`);
    expect(kept!.from).toBe('2026-03-01');
    expect((await remember(meeting('Tuesday'), { ...SAID, replaces: String(fixed.id) })).status).toBe('superseded');
    expect(await current()).toEqual([meeting('Tuesday')]);
  }, 60_000);

  /** Corrects one named fact after another, as an agent that does what each reply says, until none is named. */
  async function endEach(fact: string, origin: Record<string, unknown>, first: string) {
    const ended: string[] = [];
    for (let next: string | undefined = first; next !== undefined && ended.length < 5;) {
      ended.push(next);
      const reply: Record<string, any> = await remember(fact, { ...origin, replaces: next });
      expect(reply).toMatchObject({ status: 'superseded', superseded_fact_id: next });
      next = reply.similar_fact_ids?.[0];
      if (next !== undefined) expect(reply.status_text).toContain(`#${next}`);
    }
    return ended;
  }

  for (const [name, origin] of [['the user\'s word', SAID], ['a call that names no origin', {}]] as const) test(`one claim in three wordings, corrected by ${name}: the reply names each that stays current, until none is left`, async () => {
    const olds: string[] = [];
    for (const fact of [meeting('Tuesday'), 'Every Tuesday, Alice Example leads the planning meeting.', 'The planning meeting every Tuesday is led by Alice Example.']) olds.push(String((await remember(fact)).id));
    const next = await remember(meeting('Thursday'), origin);
    expect(next.status).toBe('inserted');
    expect(olds.filter(id => !next.status_text.includes(`#${id}`))).toEqual([]);
    expect((await endEach(meeting('Thursday'), origin, olds[0]!)).sort()).toEqual(olds);
    expect(await current()).toEqual([meeting('Thursday')]);
  }, 60_000);

  test('corrected in one call, another wording of the replaced fact is named, also when only the replaced one is close to the new words', async () => {
    everythingAlike = false;
    const other = String((await remember(meeting('Tuesday'))).id), named = String((await remember(meeting('Wednesday'))).id);
    const fixed = await remember(meeting('Thursday'), { ...SAID, replaces: named });
    expect({ status: fixed.status, similar: fixed.similar_fact_ids }).toEqual({ status: 'superseded', similar: [other] });
    expect(await current()).toEqual([meeting('Tuesday'), meeting('Thursday')]);
  }, 60_000);

  test('a private wording is never named to a save everyone may read', async () => {
    const hidden = String((await remember('Every Tuesday, Alice Example leads the planning meeting.')).id), named = String((await remember(meeting('Tuesday'))).id);
    await engine.executeRaw(`UPDATE facts SET visibility = 'private' WHERE id = ${Number(hidden)}`);
    for (const reply of [await remember(meeting('Thursday')), await remember(meeting('Thursday'), { ...SAID, replaces: named })]) expect(JSON.stringify(reply)).not.toContain(`#${hidden}`);
  }, 60_000);

  test('a private save by a remote caller names no private fact it did not already name', async () => {
    const hidden: string[] = [];
    for (const fact of [meeting('Tuesday'), meeting('Wednesday')]) hidden.push(String((await remember(fact)).id));
    await engine.executeRaw(`UPDATE facts SET visibility = 'private'`);
    const reply = await remember(meeting('Thursday'), { ...SAID, visibility: 'private', kind: 'preference' });
    expect(reply.status).toBe('inserted');
    expect({ similar: reply.similar_fact_ids, named: hidden.filter(id => reply.status_text.includes(`#${id}`)) }).toEqual({ similar: undefined, named: [] });
  }, 60_000);

  test('a guess that names the older fact still ends nothing the user said, and adds no second copy', async () => {
    const old = await remember(meeting('Tuesday'));
    await remember(meeting('Thursday'));
    expect((await remember(meeting('Thursday'), { content_origin: 'inferred', replaces: String(old.id) })).error).toBeDefined();
    expect(await current()).toEqual([meeting('Tuesday'), meeting('Thursday')]);
  }, 60_000);

  test('a guess between two facts of the user ends alone, and the reply names the user\'s own', async () => {
    everythingAlike = false;
    const old = await remember(meeting('Tuesday'));
    const guess = await remember(meeting('Wednesday'), { content_origin: 'inferred' });
    expect(guess.contested).toBeDefined();
    const next = await remember(meeting('Thursday'));
    expect({ status: next.status, ended: next.superseded_fact_id, similar: next.similar_fact_ids }).toEqual({ status: 'superseded', ended: String(guess.id), similar: [String(old.id)] });
    expect(await current()).toEqual([meeting('Tuesday'), meeting('Thursday')]);
  }, 60_000);
});
