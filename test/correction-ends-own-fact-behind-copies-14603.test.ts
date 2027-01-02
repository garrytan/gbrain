/**
 * A save looks at the five nearest facts about a person. Repeated copies of one claim are equally near (conversation
 * extraction before #7043 stored one for each session), and copies on other pages or of another visibility can't be ended
 * by the save. Fails when they take the places, so the save doesn't name the person's own older fact, or when the
 * correction that names it leaves it current, whichever was saved first. Managed writes on and off. PGLite; Postgres when DATABASE_URL is set.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const ALICE = 'people/alice-example', MODEL = 'openai:text-embedding-3-large';
const works = (city: string) => `Works at the Acme office in ${city} as a designer`;
afterEach(() => { __setEmbedTransportForTests(null); resetGateway(); });

for (const backend of testBackends()) for (const managed of [true, false]) describe(`a correction ends her own older fact behind copies of it [${backend}, managed writes ${managed ? 'on' : 'off'}]`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  for (const [copies, page, visibility] of [['private copies from conversations', (n: number) => `conversations/chat-${n}`, 'private'], ['shared copies on other pages', (n: number) => `notes/call-${n}`, 'world'],
    ['private copies without a page', () => null, 'private']] as const) for (const first of visibility === 'world' ? ['her fact'] : ['her fact', 'the copies']) test(`${copies}, ${first} first`, () => managedBrain(async ({ engine, ctx: base }) => {
    if (!managed) await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    const [column] = await engine.executeRaw<{ type: string }>("SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute WHERE attrelid='facts'::regclass AND attname='embedding'");
    const dims = Number(/\((\d+)\)/.exec(column!.type)![1]);
    /** The two cities are near each other, and everything else is far. */
    const vector = (text: string) => Array.from({ length: dims }, (_, i) => i === 0 ? (text.includes('Acme office') ? 1 : 0) : i === 1 ? (text.includes('Porto') ? 0.1 : 0) : i === 2 && !text.includes('Acme office') ? 1 : 0);
    configureGateway({ embedding_model: MODEL, embedding_dimensions: dims, env: { OPENAI_API_KEY: 'placeholder' } });
    __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(vector) })) as never);
    await engine.setConfig('embedding_model', MODEL);
    await engine.setConfig('embedding_dimensions', String(dims));
    await engine.setConfig('facts.supersession_thresholds', JSON.stringify({ [`${MODEL}@${dims}`]: 0.95 }));
    const ctx = { ...base, config: { engine: engine.kind, embedding_model: MODEL, embedding_dimensions: dims } } as OperationContext;
    const call = (name: string, params: Record<string, unknown>, as = ctx) => operationsByName[name]!.handler(as, params) as Promise<Record<string, any>>;
    const say = (city: string, more = {}) => call('remember', { fact: works(city), entity: ALICE, provenance: 'chat', content_origin: 'user_said', visibility: 'world', request_id: randomUUID(), ...more });
    const addCopies = () => engine.transaction(async tx => {
      await tx.executeRaw('SET LOCAL session_replication_role = replica');
      await tx.executeRaw(`INSERT INTO facts (source_id, entity_slug, source_markdown_slug, visibility, fact, kind, source, valid_from, embedding, embedding_model, embedded_text_hash, embedded_at)
      SELECT 'default', $1, slug, $2, $3, 'fact', 'cli:extract-conversation-facts', now(), $4::text::vector, $5, md5($3), now() FROM unnest($6::text[]) AS c(slug)`,
    [ALICE, visibility, works('Lisbon'), `[${vector(works('Lisbon')).join(',')}]`, MODEL, Array.from({ length: 6 }, (_, n) => page(n))]);
    });
    await call('put_page', { slug: ALICE, content: '# Alice\n\nA friend.\n', request_id: randomUUID() });
    if (first === 'the copies') await addCopies();
    const lisbon = await say('Lisbon');
    expect(lisbon.status).toBe('inserted');
    if (first === 'her fact') await addCopies();
    // #14809: gbrain can't tell a correction from a second true fact, so the save names her older fact and the agent ends it.
    const porto = await say('Porto');
    expect(porto).toMatchObject({ status: 'inserted', similar_fact_ids: [lisbon.id] });
    expect((await say('Porto', { replaces: lisbon.id })).status).toBe('superseded');
    const own = await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE source_markdown_slug=$1 AND expired_at IS NULL AND (valid_until IS NULL OR valid_until > now())', [ALICE]);
    expect(own.map(row => row.fact)).toEqual([works('Porto')]);
    const [left] = await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM facts WHERE source='cli:extract-conversation-facts' AND expired_at IS NULL");
    expect(left!.n).toBe(6);
    if (visibility === 'private') {
      const known = await call('recall', { entity: ALICE }, { ...ctx, remote: true } as OperationContext);
      expect(known.facts.map((row: { fact: string }) => row.fact)).toEqual([expect.stringContaining(works('Porto'))]);
    }
  }, { databaseUrl }), 180_000);
});
