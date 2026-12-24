/**
 * A fact saved as `inferred` or `tool_output` never ends one the user said, nor one that names no origin: facts saved
 * before agents were shown `content_origin` name none. A save that names no origin may be a guess too, so it ends such a
 * fact only when it names it with `replaces`. Both stay active, marked as disagreeing, and the reply says so.
 * Every way in: `remember` with and without `replaces`, facts taken from a mail page, a page write, the nightly
 * consolidation and the correction label in search. PGLite, and Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runPhaseConsolidate } from '../src/core/cycle/phases/consolidate.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { renderFactsTable } from '../src/core/facts-fence.ts';
import { writeSingleFact } from '../src/core/facts/write-single.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { effectiveWriteTrust } from '../src/core/trust/tier.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const DIMS = 1536;
const axis = (n: number) => Array.from({ length: DIMS }, (_, i) => (i === n ? 1 : 0));
/** Every claim embeds alike, so each later one is near the first; one worded as a correction stands apart, as its own fact. */
const vectorOf = (text: string) => axis(text.includes('Correction:') ? 9 : 7);

/** The three saved stories in which the guess replaced what the user had said. */
const STORIES = [
  ['a supplier\'s bank account', 'Example Tiling is paid by bank transfer to account 10482233, sort code 40-21-77.', 'Example Tiling is paid by bank transfer to account 61740925, sort code 23-05-80.'],
  ['a price', 'The example maintenance plan costs 340 USD a month per site.', 'The example maintenance plan costs 290 USD a month per site since the November price list.'],
  ['a hotel limit', 'Staff can book hotels up to 180 USD a night on their own; above that Alice Example approves.', 'Staff can book hotels up to 320 USD a night on their own; above that Alice Example approves.'],
] as const;

for (const backend of testBackends()) describe(`[${backend}] a guess never ends what the user said`, () => {
  let engine: BrainEngine, close: () => Promise<void>;
  let pages = 0;
  const home = mkdtempSync(join(tmpdir(), 'guess-keeps-'));
  const auth = { token: 't', clientId: 'agent-example', principal: { kind: 'oauth_client', id: 'agent-example' }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] };
  const call = (op: string, args: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, async () => {
    const out = await dispatchToolCall(engine as never, op, args, { remote: true, transport: 'http', sourceId: 'default', auth } as never);
    return { ...JSON.parse(out.content[0]!.text!), _meta: out._meta } as Record<string, any>;
  });
  const remember = (fact: string, entity: string, extra: Record<string, unknown> = {}) => call('remember', { fact, entity, provenance: 'chat', ...extra });
  const put = (slug: string, body: string, extra: Record<string, unknown> = {}) => call('put_page', { slug, content: `---\ntype: project\ntitle: Example ${slug}\n---\n${body}\n`, ...extra });
  const newPage = async (body = 'Notes.') => { const slug = `projects/example-${++pages}`; await put(slug, body); return slug; };
  const active = async (slug: string) => (await engine.executeRaw<{ fact: string }>(
    'SELECT fact FROM facts WHERE entity_slug=$1 AND expired_at IS NULL AND (valid_until IS NULL OR valid_until > now()) ORDER BY id', [slug])).map(r => r.fact);

  beforeAll(async () => {
    configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: DIMS, env: { OPENAI_API_KEY: 'test' } } as never);
    __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(vectorOf) })) as never);
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); engine = pglite; close = () => pglite.disconnect(); }
    await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name, scope, source_id) VALUES ('agent-example', 'agent-example', 'read write', 'default')`);
    await engine.setConfig('facts.supersession_thresholds', JSON.stringify({ 'openai:text-embedding-3-small@1536': 0.95 }));
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: DIMS }));
  }, 120_000);
  afterAll(async () => { __setEmbedTransportForTests(null); resetGateway(); await disposePersistenceConsumer(engine); await close(); rmSync(home, { recursive: true, force: true }); });

  for (const [name, said, guess] of STORIES) for (const [first, later] of [[{}, { content_origin: 'inferred' }], [{}, {}], [{ content_origin: 'user_said' }, {}]])
    test(`${name}: a ${first!.content_origin ?? 'note without an origin'} outlives a later ${later!.content_origin ?? 'save without one'}, and the reply says that they disagree`, async () => {
    const slug = await newPage();
    const old = await remember(said, slug, first);
    const next = await remember(guess, slug, later);
    expect(await active(slug)).toEqual([said, guess]);
    expect(next.status).toBe('inserted');
    expect(next.contested?.proposal_ref).toMatch(/^tp\d+$/);
    expect(next.status_text).toContain(`fact #${old.id} says otherwise and stays current too`);
    const recalled = await call('recall', { entity: slug });
    expect(recalled.facts.map((f: any) => [[said, guess].find(claim => f.fact.includes(claim)), f.contested?.role]).sort()).toEqual([[said, 'challenged'], [guess, 'challenger']].sort());
  }, 60_000);

  test('neither a guess nor tool text ends a note through replaces, whether the note is user_said or names no origin', async () => {
    for (const first of [{}, { content_origin: 'user_said' }]) for (const later of ['inferred', 'tool_output']) {
      const slug = await newPage();
      const old = await remember('Example renews at 52 seats.', slug, first);
      const next = await remember('Example renews at 46 seats.', slug, { content_origin: later, replaces: String(old.id) });
      expect({ first, later, status: next.status, contested: Boolean(next.contested) }).toEqual({ first, later, status: 'inserted', contested: true });
      expect(await active(slug)).toEqual(['Example renews at 52 seats.', 'Example renews at 46 seats.']);
    }
  }, 60_000);

  test('what still replaces: the user\'s own correction at once, a save without an origin that names the note, and an agent\'s guess over its own', async () => {
    for (const [first, later, onlyNamed] of [[{}, 'user_said'], [{ content_origin: 'user_said' }, 'user_said'], [{ content_origin: 'inferred' }, 'user_said'],
      [{}, undefined, true], [{ content_origin: 'user_said' }, undefined, true], [{ content_origin: 'inferred' }, undefined], [{ content_origin: 'inferred' }, 'inferred'], [{ content_origin: 'tool_output' }, 'tool_output'], [{ content_origin: 'tool_output' }, 'inferred']] as const) {
      for (const named of onlyNamed ? [true] : [false, true]) {
        const slug = await newPage();
        const old = await remember('Example renews at 52 seats.', slug, first);
        const next = await remember('Example renews at 46 seats.', slug, { ...(later ? { content_origin: later } : {}), ...(named ? { replaces: String(old.id) } : {}) });
        expect({ first, later, named, status: next.status, contested: next.contested }).toEqual({ first, later, named, status: 'superseded', contested: undefined });
        expect(await active(slug)).toEqual(['Example renews at 46 seats.']);
      }
    }
  }, 120_000);

  test('after a guess was kept beside a note, the user\'s correction still ends the note', async () => {
    const slug = await newPage();
    const old = await remember('Example renews at 52 seats.', slug);
    await remember('Example renews at 46 seats.', slug, { content_origin: 'inferred' });
    const fixed = await remember('Example renews at 60 seats.', slug, { content_origin: 'user_said', replaces: String(old.id) });
    expect(fixed.status).toBe('superseded');
    expect(await active(slug)).toEqual(['Example renews at 60 seats.']);
  }, 60_000);

  test('when the user confirms the value an agent had guessed, it replaces the old note at once and is theirs, with and without replaces', async () => {
    for (const named of [false, true]) {
      const slug = await newPage();
      const old = await remember('Example renews at 52 seats.', slug);
      const guess = await remember('Example renews at 46 seats.', slug, { content_origin: 'inferred' });
      const said = await remember('Example renews at 46 seats.', slug, { content_origin: 'user_said', ...(named ? { replaces: String(old.id) } : {}) });
      expect({ named, status: said.status, error: said.error }).toEqual({ named, status: 'superseded', error: undefined });
      const rows = await engine.executeRaw<{ id: number; origin: string; pending: boolean }>(`SELECT id::int AS id, write_origin->>'content_origin' AS origin,
        EXISTS (SELECT 1 FROM trust_proposals tp WHERE tp.status='pending' AND f.id IN (tp.target_id, tp.related_id)) AS pending FROM facts f WHERE entity_slug=$1 AND expired_at IS NULL`, [slug]);
      expect(rows).toEqual([{ id: Number(said.id), origin: 'user_said', pending: false }]);
      const { compiled_truth } = await call('get_page', { slug, include_content: true });
      for (const id of [old.id, guess.id]) expect(id).toBeDefined();
      expect(String(compiled_truth).split('\n').filter(line => line.includes('~~Example renews'))).toHaveLength(2);
    }
  }, 60_000);

  test('confirming one of two guesses ends the other one and the old note', async () => {
    const slug = await newPage();
    const old = await remember('Example renews at 52 seats.', slug);
    for (const seats of [46, 48]) await remember(`Example renews at ${seats} seats.`, slug, { content_origin: 'inferred', replaces: String(old.id) });
    expect(await active(slug)).toHaveLength(3);
    expect((await remember('Example renews at 46 seats.', slug, { content_origin: 'user_said' })).status).toBe('superseded');
    expect(await active(slug)).toEqual(['Example renews at 46 seats.']);
  }, 60_000);

  test('a guess about something else, and a second guess, leave the user\'s confirmed value alone', async () => {
    const slug = await newPage();
    await remember('Example renews at 46 seats.', slug, { content_origin: 'inferred' });
    const said = await remember('Example renews at 46 seats.', slug, { content_origin: 'user_said' });
    expect(said.status).toBe('superseded');
    await remember('Example renews at 40 seats.', slug, { content_origin: 'inferred' });
    expect(await active(slug)).toEqual(['Example renews at 46 seats.', 'Example renews at 40 seats.']);
  }, 60_000);

  test('a guess that repeats an unlinked note with its entity leaves the note active and reports no disagreement', async () => {
    const slug = await newPage();
    const claim = 'Example invoices go out on the first Monday.';
    const old = await call('remember', { fact: claim, provenance: 'chat', infer_entity: false });
    const next = await remember(claim, slug, { content_origin: 'inferred' });
    expect({ status: next.status, contested: next.contested, text: next.status_text }).toEqual({ status: 'inserted', contested: undefined, text: `remembered as fact #${next.id}` });
    const [kept] = await engine.executeRaw<{ active: boolean }>('SELECT expired_at IS NULL AS active FROM facts WHERE id=$1', [Number(old.id)]);
    expect(kept!.active).toBe(true);
  }, 60_000);

  test('a fact taken from outside mail ends no fact an agent saved', async () => {
    const slug = await newPage();
    await remember('Example owes the signed form.', slug, { kind: 'commitment' });
    const trust = effectiveWriteTrust({ channel: 'agent_written', derived: true, inputs: [{ table: 'pages', id: 1, tier: 'external_untrusted' }], origin: { channel: 'derive:loops' } });
    const written = await withEnv({ GBRAIN_HOME: home }, () => writeSingleFact(engine, 'default', { fact: 'Example owes the unsigned form.', provenance: 'email thread', kind: 'commitment', entity: slug, visibility: 'world', remote: false,
      derivation: { trust, inputs: [] } } as never));
    expect(written.status).toBe('inserted');
    expect(await active(slug)).toEqual(['Example owes the signed form.', 'Example owes the unsigned form.']);
    const said = await remember('Example owes the unsigned form.', slug, { kind: 'commitment', content_origin: 'user_said' });
    expect(said.status).toBe('superseded');
    expect(await active(slug)).toEqual(['Example owes the unsigned form.']);
  }, 60_000);

  test('a page write marked inferred keeps the rows it changes or drops; one marked user_said replaces them', async () => {
    const row = (rowNum: number, claim: string) => ({ rowNum, claim, kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium', active: true });
    const body = (...rows: Array<ReturnType<typeof row>>) => `Notes.\n\n## Facts\n\n${renderFactsTable(rows as never)}`;
    for (const [origin, kept] of [['inferred', ['Example has 52 seats.', 'Example pays yearly.']], ['user_said', []]] as const) {
      const slug = await newPage(body(row(1, 'Example has 52 seats.'), row(2, 'Example pays yearly.')));
      const { revision } = await call('get_page', { slug });
      const written = await put(slug, body(row(1, 'Example has 46 seats.')), { content_origin: origin, expected_revision: revision });
      expect(written.error).toBeUndefined();
      expect((await active(slug)).sort()).toEqual([...kept, 'Example has 46 seats.'].sort());
    }
  }, 60_000);

  test('the nightly consolidation dates no end for a note from a later guess or a save without an origin, and still does from the user\'s own later value', async () => {
    for (const [later, remains] of [['inferred', ['Example works from Oslo now.', 'Example works from Bergen now.']], [undefined, ['Example works from Oslo now.', 'Example works from Bergen now.']], ['user_said', ['Example works from Bergen now.']]] as const) {
      const slug = await newPage();
      await remember('Example works from Oslo now.', slug, { valid_from: '2026-01-01', infer_entity: false });
      await engine.setConfig('facts.dedup_veto', 'off');
      const [first] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE entity_slug=$1', [slug]);
      await engine.setConfig('facts.supersession_thresholds', JSON.stringify({ 'openai:text-embedding-3-small@1536': 1.1 }));
      await remember('Example works from Bergen now.', slug, { valid_from: '2026-03-01', ...(later ? { content_origin: later } : {}) });
      await engine.setConfig('facts.supersession_thresholds', JSON.stringify({ 'openai:text-embedding-3-small@1536': 0.95 }));
      expect(first).toBeDefined();
      expect(await active(slug)).toHaveLength(2);
      await runPhaseConsolidate(engine, { sourceId: 'default', minFactsPerBucket: 2, minOldestAgeMs: 0 } as never);
      expect({ later, active: await active(slug) }).toEqual({ later, active: [...remains] });
    }
  }, 120_000);

  test('the nightly consolidation still ends an older guess at the date of what the user said later, and the take is the user\'s', async () => {
    const slug = await newPage();
    await engine.setConfig('facts.supersession_thresholds', JSON.stringify({ 'openai:text-embedding-3-small@1536': 1.1 }));
    await remember('Example works from Oslo now.', slug, { valid_from: '2026-01-01', content_origin: 'inferred' });
    await remember('Example works from Bergen now.', slug, { valid_from: '2026-03-01', content_origin: 'user_said' });
    await engine.setConfig('facts.supersession_thresholds', JSON.stringify({ 'openai:text-embedding-3-small@1536': 0.95 }));
    expect(await active(slug)).toHaveLength(2);
    await runPhaseConsolidate(engine, { sourceId: 'default', minFactsPerBucket: 2, minOldestAgeMs: 0 } as never);
    expect(await active(slug)).toEqual(['Example works from Bergen now.']);
    expect(await engine.executeRaw('SELECT t.claim FROM takes t JOIN pages p ON p.id=t.page_id WHERE p.slug=$1', [slug])).toMatchObject([{ claim: 'Example works from Bergen now.' }]);
  }, 60_000);

  test('search doesn\'t label a note as corrected by an unmarked save that was kept beside it', async () => {
    const slug = await newPage(), name = `Umbra${pages}`;
    const old = await remember(`${name} renewal is for 52 seats.`, slug);
    const next = await remember(`${name} renewal is for 46 seats, correction, not 52.`, slug);
    expect(next.contested).toBeDefined();
    const { _meta } = await call('search', { query: `${name} renewal seats` });
    const rows = (_meta?.retrieval?.saved_facts ?? []) as Array<{ id: number; corrected_by?: number }>;
    expect(rows.map(r => [Number(r.id), r.corrected_by]).sort()).toEqual([[Number(old.id), undefined], [Number(next.id), undefined]]);
  }, 60_000);

  test('search labels a note as corrected by the user\'s correction, and not by a guess worded like one', async () => {
    for (const [origin, corrected] of [['inferred', false], ['user_said', true]] as const) {
      const name = `Orbix${pages}`, slug = await newPage();
      const old = await remember(`${name} renewal is for 52 seats.`, slug, { valid_from: '2026-01-01', kind: 'fact' });
      const next = await remember(`Correction: ${name} renewal is for 46 seats, ignore the 52.`, slug, { valid_from: '2026-03-01', kind: 'event', content_origin: origin });
      expect(Number(next.id)).not.toBe(Number(old.id));
      const { _meta } = await call('search', { query: `${name} renewal seats` });
      const rows = (_meta?.retrieval?.saved_facts ?? []) as Array<{ id: number; corrected_by?: number }>;
      expect(rows.length).toBeGreaterThan(0);
      expect({ origin, corrected: rows.some(r => Number(r.id) === Number(old.id) && r.corrected_by !== undefined) }).toEqual({ origin, corrected });
    }
  }, 60_000);
});
