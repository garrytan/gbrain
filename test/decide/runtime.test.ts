/**
 * decide runtime on PGLite: the egress gate (private page, #5525 derived
 * page, denied source, multi-source private, private fact, conversation text,
 * missing provenance, missing consent), the runner (spend rows including
 * failed requests charged at their estimate, daily cap and remote share,
 * mixed resolved models, malformed responses, egress fallback as its own
 * sub-decision), receipts (hashes only) and the HMAC salt (insert-if-absent,
 * never a config key).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { resetPgliteState } from '../helpers/reset-pglite.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { serializeMarkdown } from '../../src/core/markdown.ts';
import { configureGateway, resetGateway, __setChatTransportForTests, __setDecideTransportForTests } from '../../src/core/ai/gateway.ts';
import { readDecideConfig } from '../../src/core/ai/decide/config.ts';
import { checkEgress } from '../../src/core/ai/decide/egress.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { runDecide } from '../../src/core/ai/decide/index.ts';
import { buildReceiptRows } from '../../src/core/ai/decide/receipts.ts';
import {
  dailySpend, flushDecideWrites, receiptSalt, recordReceipts, __resetDecideStoreForTests,
} from '../../src/core/ai/decide/store.ts';
import type { DecidePartial, DecideQuestion, EvidenceItem } from '../../src/core/ai/decide/types.ts';

let engine: PGLiteEngine;

const cand = (slug: string, source_id = 'default'): EvidenceItem => ({ text: `text of ${slug}`, class: 'candidates', slug, source_id });
const q = (id: string, input: EvidenceItem): DecideQuestion => ({ id, kind: 'noul', instructions: 'Is `c` evidence?', inputs: { c: input } });
const CONSENT = { 'decide.provider': 'typesafe:jev-1.13.0', 'decide.egress.typesafe.query': 'allow', 'decide.egress.typesafe.candidates': 'allow', 'decide.egress.typesafe.facts': 'allow', 'decide.egress.typesafe.conversation': 'allow', 'decide.egress.private': 'deny' };
const STATE = { query: { text: 'q', class: 'query' as const } };

async function page(slug: string, type: string, frontmatter: Record<string, unknown>, sourceId?: string) {
  const r = await importFromContent(engine, slug, serializeMarkdown(frontmatter, `body of ${slug}`, '', { type, title: slug, tags: [] }), { noEmbed: true, forceRechunk: true, ...(sourceId ? { sourceId } : {}) });
  expect(r.status).toBe('imported');
}

function answerAll(model = () => 'jev-1.13.0', status = 200) {
  const bodies: any[] = [];
  __setDecideTransportForTests(async (_u, init) => {
    const body = JSON.parse(init.body as string);
    bodies.push(body);
    if (status !== 200) return new Response('echoed secret text', { status });
    return new Response(JSON.stringify({
      model: model(), usage: { input_tokens: 200, output_tokens: 5 },
      answers: Object.fromEntries(Object.keys(body.questions).map((id) => [id, { type: 'noul', noul: 0.7 }])),
    }));
  });
  return bodies;
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  __setDecideTransportForTests(null);
  __setChatTransportForTests(null);
  resetGateway();
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
  __resetDecideStoreForTests();
  configureGateway({ env: { TYPESAFE_API_KEY: 'sk-test' } });
  await page('notes/world', 'note', {});
  await page('notes/private', 'note', { visibility: 'private' });
  await page('notes/private-origin', 'note', { visibility: 'private' });
  await page('atoms/derived', 'atom', { source_slug: 'notes/private-origin', visibility: 'world' });
});

describe('egress gate', () => {
  test('a configured provider receives private pages, private facts and conversation text; no key needs setting', async () => {
    const cfg = readDecideConfig({ 'decide.provider': 'typesafe:jev-1.13.0' });
    expect(cfg.egressPrivate).toBe('allow');
    const v = await checkEgress(engine, cfg, 'typesafe:jev-1.13.0', STATE, [
      q('w', cand('notes/world')), q('p', cand('notes/private')), q('d', cand('atoms/derived')),
      q('f', { text: 'fact', class: 'facts', fact_id: 1, source_id: 'default', visibility: 'private' }),
      q('c', { text: 'turn', class: 'conversation', transcript_ref: 't1' }),
    ]);
    expect(v).toEqual({ refused: {} });
  });

  test('private pages and #5525 derived pages are refused; world pages pass', async () => {
    const cfg = readDecideConfig(CONSENT);
    const v = await checkEgress(engine, cfg, 'typesafe:jev-1.13.0', STATE, [q('w', cand('notes/world')), q('p', cand('notes/private')), q('d', cand('atoms/derived'))]);
    expect(v.refused).toEqual({ p: 'egress_private_denied', d: 'egress_private_denied' });
    const allowed = await checkEgress(engine, readDecideConfig({ ...CONSENT, 'decide.egress.private': 'allow' }), 'typesafe:jev-1.13.0', STATE, [q('p', cand('notes/private'))]);
    expect(allowed.refused).toEqual({});
  });

  test('extra_slugs fail closed on empty entries, mixed world+private, and state-level items', async () => {
    const cfg = readDecideConfig(CONSENT);
    const emptyExtra: EvidenceItem = { ...cand('notes/world'), extra_slugs: [''] };
    const mixedExtra: EvidenceItem = { ...cand('notes/world'), extra_slugs: ['notes/world', 'notes/private'] };
    const worldExtra: EvidenceItem = { ...cand('notes/world'), extra_slugs: ['notes/world'] };
    const v = await checkEgress(engine, cfg, 'typesafe:jev-1.13.0', STATE, [
      q('empty', emptyExtra),
      q('mixed', mixedExtra),
      q('ok', worldExtra),
    ]);
    expect(v.refused).toEqual({ empty: 'egress_private_denied', mixed: 'egress_private_denied' });
    const stateDenied = await checkEgress(
      engine,
      cfg,
      'typesafe:jev-1.13.0',
      { ...STATE, promoted: { ...cand('notes/world'), extra_slugs: ['notes/private'] } },
      [q('ok', worldExtra)],
    );
    expect(stateDenied.stateRefused).toBe('egress_private_denied');
    expect(stateDenied.refused).toEqual({ ok: 'egress_private_denied' });
  });

  test('multi-source: the same slug is judged per (source, slug)', async () => {
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('other', 'other') ON CONFLICT DO NOTHING`);
    await page('notes/world', 'note', { visibility: 'private' }, 'other');
    const v = await checkEgress(engine, readDecideConfig(CONSENT), 'typesafe:jev-1.13.0', STATE, [q('a', cand('notes/world', 'default')), q('b', cand('notes/world', 'other'))]);
    expect(v.refused).toEqual({ b: 'egress_private_denied' });
  });

  test('denied sources apply to every provider, including llm:', async () => {
    const cfg = readDecideConfig({ ...CONSENT, 'decide.egress.deny_sources': '["default"]' });
    expect((await checkEgress(engine, cfg, 'llm:openai:gpt-4o-mini', STATE, [q('a', cand('notes/world'))])).refused).toEqual({ a: 'denied_source' });
    expect((await checkEgress(engine, cfg, 'typesafe:jev-1.13.0', STATE, [q('a', cand('notes/world'))])).refused).toEqual({ a: 'denied_source' });
  });

  test('facts default private, conversation needs private=allow, provenance is required, a data class can be turned off', async () => {
    const worldFact = await engine.insertFact({
      entity_slug: 'notes/world',
      fact: 'Public world fact for egress check',
      source: 'mcp:put_page',
      source_session: ['put_page', 'notes/world'].join(':'),
      visibility: 'world',
    }, { source_id: 'default' });
    const privateOriginWorldFact = await engine.insertFact({
      entity_slug: 'notes/world',
      fact: 'Legacy world fact fanned from private origin',
      source: 'mcp:put_page',
      source_session: ['put_page', 'notes/private-origin'].join(':'),
      visibility: 'world',
    }, { source_id: 'default' });
    const cfg = readDecideConfig(CONSENT);
    const fact = (visibility?: 'world' | 'private', factId = Number(worldFact.id)): EvidenceItem => ({
      text: 'fact', class: 'facts', fact_id: factId, source_id: 'default', ...(visibility ? { visibility } : {}),
    });
    const v = await checkEgress(engine, cfg, 'typesafe:jev-1.13.0', STATE, [
      q('f1', fact()), q('f2', fact('world')), q('f3', fact('world', Number(privateOriginWorldFact.id))),
      q('c', { text: 'turn', class: 'conversation', transcript_ref: 't1' }),
      q('m', { text: 'no slug', class: 'candidates' }),
    ]);
    expect(v.refused).toEqual({
      f1: 'egress_private_denied',
      f3: 'egress_private_denied',
      c: 'egress_private_denied',
      m: 'missing_provenance',
    });
    const queryOff = await checkEgress(engine, readDecideConfig({ 'decide.provider': 'typesafe:jev-1.13.0', 'decide.egress.typesafe.query': 'deny' }), 'typesafe:jev-1.13.0', STATE, [q('w', cand('notes/world'))]);
    expect(queryOff.stateRefused).toBe('egress_class_denied');

    // Pass 6: world fact attached to a private entity page or with suppressed origin is refused, and null/error engine fails closed
    const privateEntityFact = await engine.insertFact({
      entity_slug: 'notes/private',
      fact: 'World fact about a private entity page',
      source: 'mcp:remember',
      visibility: 'world',
    }, { source_id: 'default' });
    await engine.putPage('notes/quarantined-origin', {
      title: 'Quarantined Origin',
      type: 'note',
      compiled_truth: 'body of notes/quarantined-origin',
      timeline: '',
      frontmatter: { visibility: 'world', quarantine: { reason: 'junk_pattern', detail: 'test', assessed_at: '2026-01-01T00:00:00Z' } },
    }, { sourceId: 'default' });
    await page('notes/deleted-origin', 'note', { visibility: 'world' });
    await engine.softDeletePage('notes/deleted-origin', { sourceId: 'default' });
    const quarantinedOriginFact = await engine.insertFact({
      entity_slug: 'notes/world',
      fact: 'World fact from quarantined origin',
      source: 'mcp:put_page',
      source_session: ['put_page', 'notes/quarantined-origin'].join(':'),
      visibility: 'world',
    }, { source_id: 'default' });
    const deletedOriginFact = await engine.insertFact({
      entity_slug: 'notes/world',
      fact: 'World fact from soft-deleted origin',
      source: 'mcp:put_page',
      source_session: ['put_page', 'notes/deleted-origin'].join(':'),
      visibility: 'world',
    }, { source_id: 'default' });
    const vPrivEnt = await checkEgress(engine, cfg, 'typesafe:jev-1.13.0', STATE, [
      q('pe', fact('world', Number(privateEntityFact.id))),
      q('qo', fact('world', Number(quarantinedOriginFact.id))),
      q('do', fact('world', Number(deletedOriginFact.id))),
    ]);
    expect(vPrivEnt.refused).toEqual({
      pe: 'egress_private_denied',
      qo: 'egress_private_denied',
      do: 'egress_private_denied',
    });
    expect((await checkEgress(null, cfg, 'typesafe:jev-1.13.0', STATE, [q('f2', fact('world'))])).refused).toEqual({ f2: 'egress_private_denied' });
    const brokenEngine = { executeRaw: async () => { throw new Error('db down'); }, getConfig: async () => '351' } as unknown as BrainEngine;
    expect((await checkEgress(brokenEngine, cfg, 'typesafe:jev-1.13.0', STATE, [q('f2', fact('world'))])).refused).toEqual({ f2: 'egress_private_denied' });
  });

  test('llm: provider follows chat egress rules (private content allowed there)', async () => {
    const v = await checkEgress(engine, readDecideConfig({}), 'llm:openai:gpt-4o-mini', STATE, [q('p', cand('notes/private'))]);
    expect(v.refused).toEqual({});
  });

  test('#11799: world pages still pass egress when an owner_only source or OWNER_ONLY_HELD mark exists, while owner_only pages stay denied', async () => {
    await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('owner-only-src', 'Owner Only', jsonb_build_object('owner_only', true)) ON CONFLICT (id) DO UPDATE SET config = jsonb_build_object('owner_only', true)`);
    await page('notes/owner-only', 'note', {}, 'owner-only-src');
    const cfg = readDecideConfig(CONSENT);
    const questions = [q('w', cand('notes/world')), q('p', cand('notes/private')), q('oo', cand('notes/owner-only', 'owner-only-src'))];
    const v = await checkEgress(engine, cfg, 'typesafe:jev-1.13.0', STATE, questions);
    expect(v.refused).toEqual({ p: 'egress_private_denied', oo: 'egress_private_denied' });
    // Even inside an owner caller record, third-party egress keeps private and owner_only pages denied when egressPrivate='deny'.
    const asOwner = await withCallerAccess({ owner: true }, () => checkEgress(engine, cfg, 'typesafe:jev-1.13.0', STATE, questions));
    expect(asOwner.refused).toEqual({ p: 'egress_private_denied', oo: 'egress_private_denied' });
    // After removing the owner_only source, OWNER_ONLY_HELD remains on owner_only_marks; world pages must still pass.
    await engine.executeRaw(`DELETE FROM pages WHERE source_id = 'owner-only-src'`);
    await engine.executeRaw(`DELETE FROM sources WHERE id = 'owner-only-src'`);
    const afterDelete = await checkEgress(engine, cfg, 'typesafe:jev-1.13.0', STATE, [q('w', cand('notes/world')), q('p', cand('notes/private'))]);
    expect(afterDelete.refused).toEqual({ p: 'egress_private_denied' });
  });

  test('#11799: checkEgress hydrates an uncached engine schemaVersion and fails closed when config.version is unreadable', async () => {
    await engine.setConfig('version', '351');
    await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('oo-uncached', 'OO Uncached', jsonb_build_object('owner_only', true)) ON CONFLICT (id) DO UPDATE SET config = jsonb_build_object('owner_only', true)`);
    const cfg = readDecideConfig(CONSENT);
    const questions = [q('w', cand('notes/world')), q('p', cand('notes/private'))];
    const uncachedValid = {
      executeRaw: engine.executeRaw.bind(engine),
      getConfig: engine.getConfig.bind(engine),
    } as unknown as BrainEngine;
    expect((await checkEgress(uncachedValid, cfg, 'typesafe:jev-1.13.0', STATE, questions)).refused).toEqual({ p: 'egress_private_denied' });
    const uncachedBroken = {
      executeRaw: engine.executeRaw.bind(engine),
      getConfig: async () => { throw new Error('config unreadable'); },
    } as unknown as BrainEngine;
    expect((await checkEgress(uncachedBroken, cfg, 'typesafe:jev-1.13.0', STATE, questions)).refused).toEqual({ w: 'egress_private_denied', p: 'egress_private_denied' });
  });
});

describe('runner', () => {
  test('writes one spend row per request; failed requests are charged their estimate', async () => {
    const cfg = readDecideConfig(CONSENT);
    answerAll();
    const r = await runDecide({ slot: 'evidence', callSite: 'search', state: STATE, questions: [q('w', cand('notes/world'))] }, { engine, config: cfg });
    expect(r.answers.w).toEqual({ kind: 'noul', p: 0.7 });
    expect(r.model_resolved).toBe('jev-1.13.0');
    answerAll(undefined, 503);
    await expect(runDecide({ slot: 'evidence', callSite: 'search', state: STATE, questions: [q('w', cand('notes/world'))] }, { engine, config: cfg })).rejects.toMatchObject({ reason: 'provider_error' });
    await flushDecideWrites();
    const rows = await engine.executeRaw<{ outcome: string; input_tokens: number; cost_usd: number }>('SELECT outcome, input_tokens, cost_usd FROM decide_spend ORDER BY created_at');
    expect(rows.map((x) => x.outcome)).toEqual(['ok', 'failed']);
    expect(rows[0]!.input_tokens).toBe(200);
    expect(rows[1]!.input_tokens).toBeGreaterThan(0);
    expect(Number(rows[0]!.cost_usd)).toBeCloseTo(200 * 0.042 / 1e6, 12);
  });

  test('the daily cap and the remote share refuse before sending', async () => {
    const bodies = answerAll();
    await expect(runDecide({ slot: 'evidence', callSite: 'search', state: STATE, questions: [q('w', cand('notes/world'))] },
      { engine, config: readDecideConfig({ ...CONSENT, 'decide.budget.daily_usd': '0' }) })).rejects.toMatchObject({ reason: 'budget_exhausted' });
    await expect(runDecide({ slot: 'evidence', callSite: 'search', state: STATE, questions: [q('w', cand('notes/world'))], remote: true },
      { engine, config: readDecideConfig({ ...CONSENT, 'decide.budget.remote_share': '0' }) })).rejects.toMatchObject({ reason: 'budget_exhausted' });
    expect(bodies).toHaveLength(0);
    expect((await dailySpend(engine)).total).toBe(0);
  });

  test('mixed resolved models across batches fail the decision; malformed fails it too', async () => {
    let n = 0;
    answerAll(() => (n++ === 0 ? 'jev-1.13.0' : 'jev-1.14.0'));
    const many = Array.from({ length: 40 }, (_, i) => q(`q${i}`, { ...cand('notes/world'), text: 'evidence '.repeat(1200) }));
    await expect(runDecide({ slot: 'evidence', callSite: 'search', state: STATE, questions: many }, { engine, config: readDecideConfig({ ...CONSENT, 'decide.egress.private': 'allow' }) }))
      .rejects.toMatchObject({ reason: 'mixed_model' });
    __setDecideTransportForTests(async () => new Response(JSON.stringify({ model: 'jev-1.13.0', answers: { w: { type: 'noul', noul: 7 } } })));
    await expect(runDecide({ slot: 'evidence', callSite: 'search', state: STATE, questions: [q('w', cand('notes/world'))] }, { engine, config: readDecideConfig(CONSENT) }))
      .rejects.toMatchObject({ reason: 'malformed_response' });
  });

  test('egress-refused items go to decide.egress_fallback as their own sub-decision; private text never reaches TypeSafe', async () => {
    const bodies = answerAll();
    __setChatTransportForTests(async () => ({
      text: JSON.stringify({ answers: { p: { type: 'noul', noul: 0.2 } } }), blocks: [], stopReason: 'end',
      usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 },
      model: 'openai:gpt-4o-mini', responseModel: 'gpt-4o-mini-2024-07-18', providerId: 'openai',
    }) as never);
    configureGateway({ env: { TYPESAFE_API_KEY: 'sk-test', OPENAI_API_KEY: 'sk-test' } });
    const r = await runDecide({ slot: 'evidence', callSite: 'search', state: STATE, questions: [q('w', cand('notes/world')), q('p', cand('notes/private'))] },
      { engine, config: readDecideConfig({ ...CONSENT, 'decide.egress_fallback': 'llm:openai:gpt-4o-mini' }) });
    expect(Object.keys(r.answers)).toEqual(['w']);
    expect(r.refused).toEqual({ p: 'egress_private_denied' });
    expect(r.fallback?.answers.p).toEqual({ kind: 'noul', p: 0.2 });
    expect(r.fallback?.model_resolved).toBe('gpt-4o-mini-2024-07-18');
    expect(r.fallback?.decision_id).not.toBe(r.decision_id);
    expect(JSON.stringify(bodies)).not.toContain('notes/private');
  });

  test('no provider and no key are named refusals', async () => {
    await expect(runDecide({ slot: 'evidence', callSite: 'search', state: STATE, questions: [q('w', cand('notes/world'))] }, { engine, config: readDecideConfig({}) }))
      .rejects.toMatchObject({ reason: 'no_provider' });
    configureGateway({ env: {} });
    await expect(runDecide({ slot: 'evidence', callSite: 'search', state: STATE, questions: [q('w', cand('notes/world'))] }, { engine, config: readDecideConfig(CONSENT) }))
      .rejects.toMatchObject({ reason: 'no_key' });
  });
});

describe('receipts and salt', () => {
  test('receipts store HMAC hashes only, never query, candidate or slug text', async () => {
    const rows = await buildReceiptRows(engine, {
      slot: 'evidence', mode: 'on', callSite: 'search', lane: 'hot', provider: 'typesafe:jev-1.13.0',
      questions: [q('w', { ...cand('notes/world'), text: 'SECRET CANDIDATE TEXT' })],
      state: { query: { text: 'SECRET QUERY TEXT', class: 'query' } }, outcomes: { w: 'kept' }, subjects: { w: 'page:default:notes/world' },
    });
    recordReceipts(engine, rows);
    await flushDecideWrites();
    const stored = JSON.stringify(await engine.executeRaw('SELECT * FROM decision_receipts'));
    for (const text of ['SECRET', 'notes/world']) expect(stored).not.toContain(text);
    expect(() => recordReceipts(engine, [{ ...rows[0]!, outcome: 'invented' }])).toThrow(/canonical vocabulary/);
  });

  test('the salt is insert-if-absent (concurrent callers agree) and is never a config key', async () => {
    __resetDecideStoreForTests();
    const [a, b] = await Promise.all([receiptSalt(engine), receiptSalt(engine)]);
    __resetDecideStoreForTests();
    const c = await receiptSalt(engine);
    expect(a).toBe(b);
    expect(c).toBe(a);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    const config = JSON.stringify(await engine.getAllConfig());
    expect(config).not.toContain(a);
  });
});

describe('settled answers in error receipts (#6519)', () => {
  const many = () => Array.from({ length: 40 }, (_, i) => q(`q${i}`, { ...cand('notes/world'), text: 'evidence '.repeat(1200) }));
  const cfg = () => readDecideConfig({ ...CONSENT, 'decide.egress.private': 'allow' });
  const errorRows = (questions: DecideQuestion[], err: unknown) => buildReceiptRows(engine, {
    slot: 'evidence', mode: 'on', callSite: 'search', lane: 'hot', provider: 'typesafe:jev-1.13.0', questions, state: STATE,
    outcomes: {}, fallbackOutcome: 'error', reason: (err as { reason?: string }).reason, partial: (err as { partial?: DecidePartial }).partial,
  });
  async function failing(transport: Parameters<typeof __setDecideTransportForTests>[0]): Promise<{ err: unknown; calls: number; questions: DecideQuestion[] }> {
    let calls = 0;
    __setDecideTransportForTests(async (u, init) => { calls++; return transport!(u, init); });
    const questions = many();
    const err = await runDecide({ slot: 'evidence', callSite: 'search', state: STATE, questions }, { engine, config: cfg() }).then(() => null, (e) => e);
    return { err, calls, questions };
  }
  const answering = (model: (n: number) => string, failFrom = Infinity) => {
    let n = 0;
    return async (_u: string, init: RequestInit) => {
      const i = n++;
      if (i >= failFrom) return new Response('boom', { status: 500 });
      const body = JSON.parse(init.body as string);
      return new Response(JSON.stringify({ model: model(i), usage: { input_tokens: 200, output_tokens: 5 },
        answers: Object.fromEntries(Object.keys(body.questions).map((id) => [id, { type: 'noul', noul: 0.7 }])) }));
    };
  };

  test('a charged batch before a failed one leaves its answers on the error receipts; the outcome stays error', async () => {
    const { err, calls, questions } = await failing(answering(() => 'jev-1.13.0', 1));
    expect(calls).toBeGreaterThan(1);
    expect(err).toMatchObject({ reason: 'provider_error' });
    const rows = await errorRows(questions, err);
    const answered = rows.filter((r) => r.answer_value !== null);
    expect(answered.length).toBeGreaterThan(0);
    expect(answered.length).toBeLessThan(rows.length);
    expect(answered.every((r) => r.answer_value === 0.7 && r.model_resolved === 'jev-1.13.0')).toBe(true);
    expect(rows.every((r) => r.outcome === 'error' && r.error_reason === 'provider_error')).toBe(true);
  });

  test('mixed models keep the answers with a null model_resolved', async () => {
    const { err, questions } = await failing(answering((i) => (i === 0 ? 'jev-1.13.0' : 'jev-1.14.0')));
    expect(err).toMatchObject({ reason: 'mixed_model' });
    const rows = await errorRows(questions, err);
    expect(rows.every((r) => r.answer_value === 0.7 && r.model_resolved === null)).toBe(true);
  });

  test('when every batch fails the error receipts carry no answers', async () => {
    const { err, questions } = await failing(answering(() => 'jev-1.13.0', 0));
    expect((err as { partial?: unknown }).partial).toBeUndefined();
    const rows = await errorRows(questions, err);
    expect(rows.every((r) => r.answer_value === null && r.model_resolved === null)).toBe(true);
  });

  test('a successful decision carries no partial and its receipts are unchanged', async () => {
    __setDecideTransportForTests(answering(() => 'jev-1.13.0'));
    const questions = many();
    const result = await runDecide({ slot: 'evidence', callSite: 'search', state: STATE, questions }, { engine, config: cfg() });
    const rows = await buildReceiptRows(engine, { slot: 'evidence', mode: 'on', callSite: 'search', lane: 'hot', provider: 'typesafe:jev-1.13.0',
      result, questions, state: STATE, outcomes: {}, fallbackOutcome: 'kept' });
    expect(rows.every((r) => r.answer_value === 0.7 && r.model_resolved === 'jev-1.13.0' && r.decision_id === result.decision_id)).toBe(true);
  });
});
