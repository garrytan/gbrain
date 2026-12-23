/**
 * A preference the user says again must not age as if it had been said once.
 * GBrain answers `duplicate` for a repeat; the repeat's date is stored in
 * facts.last_confirmed_at, its days in facts.confirmed_days, and the
 * session-start list ranks by both.
 *
 * Protects, on PGLite and Postgres, on an unmanaged and a managed source: an
 * old preference repeated through `remember` or automatic capture is on the
 * startup list with its original date; an unrepeated one ranks as before; only
 * the user's own words count; a withdrawn, expired, replaced or purged fact
 * stays gone; a private mark, an untrusted tier and a quarantine-by-label stay
 * as they were; a failing confirmation never costs a save; a page rewrite
 * keeps the date.
 * Seams: chat and embedding transports only. Invented names only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { configureGateway, resetGateway, __setChatTransportForTests, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { runFactsBackstop, runFactsPipeline, type FactsBackstopCtx } from '../src/core/facts/backstop.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { disposePersistenceConsumer, persistenceConsumerStatus } from '../src/core/persistence/service.ts';
import { getBrainHotMemoryMeta, __resetHotMemoryCacheForTests } from '../src/core/facts/meta-hook.ts';
import { confirmSaidAgain, publishConversationFacts } from '../src/core/facts/conversation-publication.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';

const DIM = 1536;
const MODEL = 'openai:text-embedding-3-large';
const ALICE = 'people/alice-example';
const PREF = 'Alice Example wants every weekly summary as three short bullets';
const DAY = 86_400_000;
let engine: BrainEngine;
let sourceId: string;
let home: string;
const vectors = new Map<string, number[]>();
let nextAxis = 1;

function embedding(text: string): number[] {
  if (!vectors.has(text)) { const v = Array(DIM).fill(0); v[nextAxis++] = 1; vectors.set(text, v); }
  return vectors.get(text)!;
}
function extracts(facts: Array<{ fact: string; attributed_to?: string; kind?: string }>) {
  __setChatTransportForTests(async () => ({
    text: JSON.stringify({ facts: facts.map(f => ({ entity: ALICE, kind: 'preference', confidence: 1, notability: 'high', ...f })) }),
    blocks: [], stopReason: 'end', model: 'test:stub', providerId: 'test',
    usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 },
  }));
}
async function settled() {
  for (const deadline = Date.now() + 10_000; Date.now() < deadline; await new Promise(r => setTimeout(r, 10))) {
    const s = persistenceConsumerStatus(engine);
    if (s.active_preparations === 0 && s.active_worktrees === 0) return;
  }
  throw new Error('persistence consumer did not settle');
}
async function call(op: string, params: Record<string, unknown>) {
  const r = await dispatchToolCall(engine, op, params, { remote: false, sourceId });
  await settled();
  return { isError: r.isError === true, body: JSON.parse((r.content[0] as { text: string }).text) as Record<string, any> };
}
const remember = async (fact: string, extra: Record<string, unknown> = {}) => {
  const r = await call('remember', { fact, entity: ALICE, kind: 'preference', provenance: 'user told me', content_origin: 'user_said', ...extra });
  expect(r.isError, JSON.stringify(r.body)).toBe(false);
  return r.body;
};
async function capture(source: FactsBackstopCtx['source'], sessionId: string | null, extra: Partial<FactsBackstopCtx> = {}) {
  const r = await runFactsPipeline(`A synthetic turn ${Math.random()}`, { engine, sourceId, sessionId, source, mode: 'inline', remote: false, visibility: 'world', ...extra });
  await settled();
  return r;
}
interface Row { id: number; fact: string; visibility: string; created_at: Date; expired_at: Date | null; last_confirmed_at: Date | null }
const rows = async (fact = PREF) => (await engine.executeRaw<Row>(
  'SELECT id::int AS id,fact,visibility,created_at,expired_at,last_confirmed_at FROM facts WHERE source_id=$1 AND fact=$2 ORDER BY id', [sourceId, fact]))
  .map(r => ({ ...r, created_at: new Date(r.created_at), expired_at: r.expired_at && new Date(r.expired_at), last_confirmed_at: r.last_confirmed_at && new Date(r.last_confirmed_at) }));
/** Edits fixture rows with the managed writer guard paused. */
async function edit(sql: string, params: unknown[]) {
  const [{ enabled }] = await engine.executeRaw<{ enabled: boolean }>('SELECT enabled FROM persistence_brain WHERE singleton=1');
  if (enabled) { await disposePersistenceConsumer(engine); await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1'); }
  try { await engine.executeRaw(sql, params); }
  finally { if (enabled) await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1'); }
}
const age = (fact: string, days: number) => edit(
  `UPDATE facts SET created_at=now()-($3::int * interval '1 day'), valid_from=now()-($3::int * interval '1 day') WHERE source_id=$1 AND fact=$2`, [sourceId, fact, days]);
interface Listed { id: number; fact: string; created_at: string; last_confirmed_at?: string; confidence: number; lane: string }
/** The list an agent gets at session start. */
async function startup(topK = 4, remote = false): Promise<Listed[]> {
  __resetHotMemoryCacheForTests();
  const meta = await getBrainHotMemoryMeta('context_pack', { engine, remote, sourceId } as OperationContext, { allowWidenedFallback: true, topK });
  return ((meta?.brain_hot_memory as { facts: Listed[] } | undefined)?.facts) ?? [];
}
const listed = async (topK?: number) => (await startup(topK)).map(f => f.fact);

async function freshSource(mode: 'unmanaged' | 'managed') {
  sourceId = `rc-${randomUUID().slice(0, 8)}`;
  const root = mkdtempSync(join(home, 'root-'));
  await disposePersistenceConsumer(engine);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, mode === 'managed' ? root : null]);
  if (mode === 'managed') {
    await claimWorktree(engine, sourceId, root);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
  }
  const r = await call('put_page', { slug: ALICE, content: '---\ntitle: Alice Example\ntype: person\n---\n\nAlice Example is a synthetic entity.\n' });
  expect(r.isError, JSON.stringify(r.body)).toBe(false);
}
/** The preference, 60 days old, under six facts saved this month: too old for a list of four. */
async function oldPreference(extra: Record<string, unknown> = {}) {
  await remember(PREF, extra);
  await age(PREF, 60);
  for (let i = 1; i <= 6; i++) {
    const noise = `Alice Example filed synthetic note number ${i}`;
    await remember(noise, { kind: 'fact' });
    await age(noise, i * 3);
  }
}

for (const backend of testBackends()) describe(`a repeated fact on ${backend}`, () => {
let close: (() => Promise<void>) | undefined;
beforeAll(async () => {
  if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
  else { const pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); engine = pglite; }
  await engine.setConfig('embedding_model', MODEL);
  await engine.setConfig('embedding_dimensions', String(DIM));
  await engine.setConfig('memory.auto_writeback', 'all');
}, 120_000);
afterAll(async () => { await disposePersistenceConsumer(engine); if (close) await close(); else await engine.disconnect(); });
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-fact-repeat-'));
  vectors.clear(); nextAxis = 1;
  configureGateway({ embedding_model: MODEL, embedding_dimensions: DIM, env: { OPENAI_API_KEY: 'synthetic-only' } });
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ values, warnings: [], usage: { tokens: 1 },
    embeddings: values.map(embedding) })) as never);
});
afterEach(async () => {
  __setChatTransportForTests(null); __setEmbedTransportForTests(null); resetGateway();
  await disposePersistenceConsumer(engine);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  rmSync(home, { recursive: true, force: true });
});

for (const mode of ['unmanaged', 'managed'] as const) describe(mode, () => {
  const run = (fn: () => Promise<void>) => withEnv({ GBRAIN_HOME: home }, async () => { await freshSource(mode); await fn(); });

  test('said again through remember, it is on the startup list and keeps its original date', () => run(async () => {
    await oldPreference();
    const before = await startup();
    expect(before).toHaveLength(4);
    expect(before.map(f => f.fact)).not.toContain(PREF);
    const [original] = await rows();

    expect((await remember(PREF)).status).toBe('duplicate');

    const [stored, ...others] = await rows();
    expect(others).toHaveLength(0);
    expect(stored.id).toBe(original.id);
    expect(stored.created_at).toEqual(original.created_at);
    expect(Date.now() - stored.last_confirmed_at!.getTime()).toBeLessThan(60_000);
    const after = await startup();
    const shown = after.find(f => f.fact === PREF)!;
    expect(shown.created_at).toBe(original.created_at.toISOString());
    expect(shown.last_confirmed_at).toBe(stored.last_confirmed_at!.toISOString());
    expect(shown.confidence).toBeGreaterThan(0.99);
    // Facts nobody repeated keep their order and show no date.
    expect(after.filter(f => f.fact !== PREF).map(f => f.fact)).toEqual(before.map(f => f.fact).slice(0, 3));
    expect(after.filter(f => f.fact !== PREF).some(f => 'last_confirmed_at' in f)).toBe(false);
  }), 60_000);

  test('recall keeps its order and its confidence', () => run(async () => {
    await oldPreference();
    const read = async () => {
      const r = await call('recall', { entity: ALICE, limit: 50 });
      expect(r.isError, JSON.stringify(r.body)).toBe(false);
      return (r.body.facts as Array<Record<string, unknown>>).map(f => ({ fact: f.fact, confidence: f.confidence, effective_confidence: f.effective_confidence, created_at: f.created_at }));
    };
    const before = await read();
    expect(before.map(f => f.fact)).toContain(PREF);
    await remember(PREF);
    expect(await read()).toEqual(before);
  }), 60_000);

  test('older than the 90-day window, a repeat still brings it back', () => run(async () => {
    await oldPreference();
    await age(PREF, 200);
    expect(await listed(25)).not.toContain(PREF);
    await remember(PREF);
    expect(await listed()).toContain(PREF);
  }), 60_000);

  test('every day it was said counts, up to the last ten', () => run(async () => {
    const ago = (days: number) => new Date(Date.now() - days * DAY);
    const day = (days: number) => ago(days).toISOString().slice(0, 10);
    const said = async (days: number) => {
      extracts([{ fact: PREF, attributed_to: 'user' }]);
      expect(await capture('mcp:extract_facts', `sess-${days}`, { validFrom: ago(days) })).toMatchObject({ inserted: 0, duplicate: 1 });
    };
    const days = async () => (await engine.executeRaw<{ days: string[] }>(
      'SELECT to_jsonb(confirmed_days) AS days FROM facts WHERE source_id=$1 AND fact=$2', [sourceId, PREF]))[0].days;
    await oldPreference();
    // Said once more, three weeks ago: six newer notes still push it off a list of four.
    await said(22);
    expect(await listed()).not.toContain(PREF);
    // Said on two other days as well, reported late: the date stays, the days count.
    await said(28);
    await said(35);
    await said(35);
    expect(await days()).toEqual([day(35), day(28), day(22)]);
    expect((await rows())[0].last_confirmed_at!.toISOString().slice(0, 10)).toBe(day(22));
    expect(await listed()).toContain(PREF);

    for (let d = 14; d >= 4; d--) await said(d);
    await said(50);
    expect(await days()).toEqual([13, 12, 11, 10, 9, 8, 7, 6, 5, 4].map(day));
  }), 90_000);

  test('only the user saying it counts', () => run(async () => {
    await oldPreference();
    const before = await listed();
    for (const content_origin of [undefined, 'inferred', 'tool_output']) {
      const r = await call('remember', { fact: PREF, entity: ALICE, kind: 'preference', provenance: 'read back from memory', ...(content_origin ? { content_origin } : {}) });
      expect(r.isError).toBe(false);
      expect(r.body.status).toBe('duplicate');
    }
    extracts([{ fact: PREF, attributed_to: 'assistant' }]);
    await capture('mcp:extract_facts', 'sess-a');
    // The extractor can take the voice of a page for the user's: a turn read from outside text, and a page an agent wrote.
    extracts([{ fact: PREF, attributed_to: 'user' }]);
    const body = 'I want every weekly summary as three short bullets. '.repeat(4).trim();
    const page = async (slug: string, content_origin: string) => {
      const r = await call('put_page', { slug, content_origin, content: `---\ntitle: ${slug}\ntype: note\n---\n\n${body}\n` });
      expect(r.isError, JSON.stringify(r.body)).toBe(false);
    };
    await page('notes/outside-text', 'tool_output');
    expect(await capture('mcp:extract_facts', 'sess-outside', { sourceSlug: 'notes/outside-text' })).toMatchObject({ inserted: 0, duplicate: 1 });
    await page('notes/agent-summary', 'inferred');
    const stored = (await engine.readPageSnapshot('notes/agent-summary', { sourceId }))!.page;
    const written = await runFactsBackstop({ slug: stored.slug, type: 'note', frontmatter: stored.frontmatter, compiled_truth: stored.compiled_truth },
      { engine, sourceId, sessionId: null, source: 'mcp:put_page', mode: 'inline', remote: false, visibility: 'world' });
    await settled();
    expect(written).toMatchObject({ inserted: 0, duplicate: 1 });
    expect((await rows()).filter(r => r.last_confirmed_at)).toHaveLength(0);
    expect(await listed()).toEqual(before);
  }), 60_000);

  test('automatic capture and extract_facts count the user, at the time they said it, and never move back', () => run(async () => {
    await oldPreference();
    extracts([{ fact: PREF, attributed_to: 'user' }]);
    const said = new Date(Date.now() - 5 * DAY);
    expect(await capture('mcp:extract_facts', 'sess-b', { validFrom: said })).toMatchObject({ inserted: 0, duplicate: 1 });
    expect((await rows())[0].last_confirmed_at).toEqual(said);
    await capture('mcp:extract_facts', 'sess-c', { validFrom: new Date(Date.now() - 20 * DAY) });
    expect((await rows())[0].last_confirmed_at).toEqual(said);

    // A capture lane drops a repeat of its own conversation before either writer runs.
    const captured = 'Alice Example wants release notes without emoji';
    extracts([{ fact: captured, attributed_to: 'user' }]);
    expect(await capture('hook:writeback', 'sess-d')).toMatchObject({ inserted: 1 });
    await age(captured, 30);
    expect(await capture('hook:writeback', 'sess-d')).toMatchObject({ inserted: 0, duplicate: 1 });
    expect(Date.now() - (await rows(captured))[0].last_confirmed_at!.getTime()).toBeLessThan(60_000);
    expect(await listed()).toEqual(expect.arrayContaining([captured, PREF]));
  }), 60_000);

  test('a withdrawn, expired, replaced or purged fact stays gone', () => run(async () => {
    const gone = async (fact: string, ids: number[]) => {
      for (const r of (await rows(fact)).filter(r => ids.includes(r.id))) {
        expect(r.expired_at).not.toBeNull();
        expect(r.last_confirmed_at).toBeNull();
      }
    };
    await oldPreference();
    const [withdrawn] = await rows();
    expect((await call('forget', { fact_id: String(withdrawn.id), reason: 'no longer true' })).isError).toBe(false);
    await call('remember', { fact: PREF, entity: ALICE, kind: 'preference', provenance: 'said', content_origin: 'user_said' });
    await gone(PREF, [withdrawn.id]);
    expect(await listed(25)).not.toContain(PREF);

    const purged = 'Alice Example wants the old floor plan';
    await engine.executeRaw(`INSERT INTO fact_purges(source_id,visibility,subject,fact_hash) VALUES($1,'world','*',gbrain_fact_fingerprint($2))`, [sourceId, purged]);
    expect((await call('remember', { fact: purged, entity: ALICE, kind: 'preference', provenance: 'said', content_origin: 'user_said' })).isError).toBe(true);
    expect(await rows(purged)).toHaveLength(0);

    const old = 'Alice Example wants meetings on Mondays';
    const replaced = await remember(old);
    await remember('Alice Example wants meetings on Thursdays', { replaces: String(replaced.fact_id ?? replaced.id) });
    const [retired] = await rows(old);
    expect(retired.expired_at).not.toBeNull();
    await remember(old);
    await gone(old, [retired.id]);

    const lapsed = 'Alice Example wants the winter schedule';
    await remember(lapsed);
    await age(lapsed, 40);
    await edit(`UPDATE facts SET valid_until=now()-interval '1 day' WHERE source_id=$1 AND fact=$2`, [sourceId, lapsed]);
    const [ended] = await rows(lapsed);
    await remember(lapsed);
    expect((await rows(lapsed)).find(r => r.id === ended.id)!.last_confirmed_at).toBeNull();
  }), 90_000);

  test('a private fact stays private, and other readers never see it', () => run(async () => {
    await oldPreference({ visibility: 'private' });
    await remember(PREF, { visibility: 'private' });
    const [row] = await rows();
    expect(row.visibility).toBe('private');
    expect(row.last_confirmed_at).not.toBeNull();
    expect(await listed()).toContain(PREF);
    expect((await startup(25, true)).map(f => f.fact)).not.toContain(PREF);
  }), 60_000);

  test('text from outside does not move up when it is repeated', () => run(async () => {
    await oldPreference({ content_origin: 'tool_output' });
    const before = await listed();
    await remember(PREF);
    expect(await listed()).toEqual(before);
    expect((await startup(25)).find(f => f.fact === PREF)?.last_confirmed_at).toBeUndefined();
  }), 60_000);

  test('a confirmation that fails costs no save and no list', () => run(async () => {
    await oldPreference();
    const warned = spyOn(console, 'warn').mockImplementation(() => {});
    await engine.executeRaw('ALTER TABLE facts RENAME COLUMN last_confirmed_at TO last_confirmed_at_gone');
    try {
      expect((await remember(PREF)).status).toBe('duplicate');
      const added = 'Alice Example wants invoices as PDF';
      extracts([{ fact: PREF, attributed_to: 'user' }, { fact: added, attributed_to: 'user' }]);
      expect(await capture('mcp:extract_facts', 'sess-e')).toMatchObject({ inserted: 1, duplicate: 1 });
      expect(warned.mock.calls.flat().join('\n')).toContain('the saved fact is unchanged');
      expect(await listed()).toContain(added);
    } finally {
      await engine.executeRaw('ALTER TABLE facts RENAME COLUMN last_confirmed_at_gone TO last_confirmed_at');
      warned.mockRestore();
    }
  }), 60_000);

  test('rewriting the page that holds it keeps the date', () => run(async () => {
    await oldPreference();
    await remember(PREF);
    const [before] = await rows();
    const page = (await call('get_page', { slug: ALICE })).body;
    const r = await call('put_page', { slug: ALICE, expected_revision: page.revision, content: `---\ntitle: Alice Example\ntype: person\n---\n\n${page.compiled_truth}\n\nOne more line.\n${page.timeline ? `\n<!-- timeline -->\n\n${page.timeline}\n` : ''}` });
    expect(r.isError, JSON.stringify(r.body)).toBe(false);
    const [after] = await rows();
    expect(after).toEqual(before);
  }), 60_000);
});

test('an imported conversation counts the user at the time of the message, after its facts are committed', () => withEnv({ GBRAIN_HOME: home }, async () => {
  await freshSource('unmanaged');
  await oldPreference();
  await engine.putPage('chats/synthetic-chat', { type: 'conversation', title: 'Synthetic chat', compiled_truth: 'Alice Example: hello' }, { sourceId });
  const said = new Date(Date.now() - 4 * DAY);
  const row = (fact: string, attributed_to: string) => ({ fact, entity_slug: ALICE, kind: 'preference', source: 'cli:extract-conversation-facts', visibility: 'world', attributed_to, valid_from: said });
  const publish = (...facts: unknown[]) => engine.transaction(tx => publishConversationFacts(tx, sourceId, 'chats/synthetic-chat', facts as never, { scope: 'window' }));
  expect((await publish(row(PREF, 'assistant'))).said_again).toBeUndefined();
  await engine.putPage('chats/outside-chat', { type: 'conversation', title: 'Outside chat', compiled_truth: 'Alice Example: hello' }, { sourceId });
  await engine.executeRaw("UPDATE pages SET trust_tier='external_untrusted' WHERE source_id=$1 AND slug='chats/outside-chat'", [sourceId]);
  const outside = await engine.transaction(tx => publishConversationFacts(tx, sourceId, 'chats/outside-chat', [row(PREF, 'user')] as never, { scope: 'window' }));
  expect(outside).toMatchObject({ duplicates_skipped: 1 });
  expect(outside.said_again).toBeUndefined();
  const published = await publish(row(PREF, 'user'), row('Alice Example wants the budget in euros', 'user'));
  expect(published).toMatchObject({ facts_inserted: 1, duplicates_skipped: 1 });
  expect((await rows())[0].last_confirmed_at).toBeNull();
  await confirmSaidAgain(engine, sourceId, published.said_again);
  expect((await rows())[0].last_confirmed_at).toEqual(said);
  expect(await listed()).toContain(PREF);
}), 60_000);
});
