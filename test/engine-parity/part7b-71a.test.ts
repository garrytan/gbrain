/**
 * Part 7b area 71a parity: the conversation-fact members (manifest 7.1) plus the relink bookkeeping members the same
 * callers use. Each case owns a positive effect and a control, reached through the public BrainEngine surface only, and
 * returns what the engine answered so the harness compares every arm to PGLite. Strict: an `engine_capability_missing`
 * from any arm is a failure, and the afterAll check demands every selected arm reached every named member.
 */
import { afterAll, expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine, NewFact } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { normalizeLoweredClaim } from '../../src/core/facts/withdrawal-schema.ts';
import { createHash } from 'node:crypto';
import { replaceConversationFacts } from '../../src/core/facts/conversation-publication.ts';
import { seedFact } from '../helpers/part7b-7375-seed.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = [
  'countActiveConversationFacts', 'countConversationFactsOutsideWindows', 'countConversationPagesToExtract', 'countConversationWindowFacts',
  'countEmbeddedFactsAmong', 'countPageConversationFacts', 'findOntologyTwin', 'findSameClaimFenceRow', 'findSpentConversationRequest',
  'listClearedRelinkedFacts', 'listConversationBatchRequests', 'listConversationRelinkPages', 'listEntityHintPages', 'listHeldFactSlots',
  'listMergedEntityAliases', 'listPurgeTombstoneMatches', 'listUnbackedConversationRows', 'listUnlinkedConversationRows',
  'readConversationSlotValueHash', 'readPrincipalCounters', 'readRelinkSource', 'readStoredConversationEntry',
  'readNewestConversationFactId', 'readReextractOutcomeRow', 'readFactContext', 'factRelinkAttemptsTableExists',
  'upsertFactRelinkAttempt', 'listFactRelinkOutcomes', 'deleteFactRelinkMemos',
] as const;
type Member = typeof MEMBERS[number];

/** Runs a case body; a typed capability refusal is a parity failure, and every member the body names is marked reached. */
async function strict<T>(backend: string, members: readonly Member[], body: () => Promise<T>): Promise<T> {
  try { const result = await body(); for (const m of members) reached.add(`${backend}:${m}`); return result; }
  catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${members.join('+')}: typed refusal is a parity failure`);
    throw error;
  }
}
afterAll(() => { for (const backend of selected()) for (const member of MEMBERS) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true); });

const CONV = 'cli:extract-conversation-facts';
const TERMINAL = 'cli:extract-conversation-facts:terminal:v2';
type Row = NewFact & { row_num: number; source_markdown_slug: string };
const row = (slug: string, n: number, text: string, extra: Partial<NewFact> = {}): Row =>
  ({ fact: text, entity_slug: null, source: CONV, kind: 'fact', visibility: 'private', attributed_to: 'user', row_num: n, source_markdown_slug: slug, ...extra });
const seed = async (e: BrainEngine, rows: Row[]) => (await e.insertFacts(rows, { source_id: 'default' })).ids.map(Number);
const page = (e: BrainEngine, slug: string, extra: Record<string, unknown> = {}, type = 'conversation') =>
  e.putPage(slug, { type, title: slug, compiled_truth: 'body', timeline: '', frontmatter: extra });
const win = (n: number) => ({ occurrence_id: 1, window_ordinal: n, window_text_sha: `sha${n}` });
const key = (n: number) => `1:${n}:sha${n}`;
const iso = (v: unknown) => (v == null ? null : new Date(v as string).toISOString());

parityTest('countPageConversationFacts and countActiveConversationFacts count the live extractor rows of one page and skip audit, expired and foreign rows', { methods: ['countPageConversationFacts', 'countActiveConversationFacts'] }, async (e, b) => strict(b, ['countPageConversationFacts', 'countActiveConversationFacts'], async () => {
  const slug = 'conversations/p71a-count';
  await seed(e, [row(slug, 1, 'live one'), row(slug, 2, 'live two'), row(slug, 3, 'expired', { expired_at: new Date('2026-01-02T00:00:00Z') }),
    row(slug, 4, 'outcome', { source: TERMINAL }), row(slug, 5, 'foreign', { source: 'mcp:put_page' }), row('conversations/p71a-count-control', 1, 'other page')]);
  const out = { page: await e.countPageConversationFacts('default', slug), active: await e.countActiveConversationFacts('default', slug),
    control: await e.countPageConversationFacts('default', 'conversations/p71a-count-control'), none: await e.countActiveConversationFacts('default', 'conversations/p71a-nothing') };
  expect(out).toEqual({ page: 2, active: 2, control: 1, none: 0 });
  return out;
}));

parityTest('countConversationWindowFacts and countConversationFactsOutsideWindows follow the anchored window keys and keep unanchored rows outside', { methods: ['countConversationWindowFacts', 'countConversationFactsOutsideWindows'] }, async (e, b) => strict(b, ['countConversationWindowFacts', 'countConversationFactsOutsideWindows'], async () => {
  const slug = 'conversations/p71a-window';
  const ids = await seed(e, [row(slug, 1, 'w1 a'), row(slug, 2, 'w1 b'), row(slug, 3, 'w2'), row(slug, 4, 'unanchored'), row(slug, 5, 'w1 expired', { expired_at: new Date('2026-01-02T00:00:00Z') }), row(slug, 6, 'outcome', { source: TERMINAL })]);
  await e.stampConversationSourceWindows([{ id: ids[0]!, w: win(1) }, { id: ids[1]!, w: win(1) }, { id: ids[2]!, w: win(2) }, { id: ids[4]!, w: win(1) }]);
  const out = { w1: await e.countConversationWindowFacts('default', slug, key(1)), w2: await e.countConversationWindowFacts('default', slug, key(2)), none: await e.countConversationWindowFacts('default', slug, key(9)),
    outsideW1: await e.countConversationFactsOutsideWindows('default', slug, [key(1)]), outsideBoth: await e.countConversationFactsOutsideWindows('default', slug, [key(1), key(2)]), outsideNone: await e.countConversationFactsOutsideWindows('default', slug, []) };
  expect(out).toEqual({ w1: 2, w2: 1, none: 0, outsideW1: 2, outsideBoth: 1, outsideNone: 4 });
  return out;
}));

parityTest('countConversationPagesToExtract counts pages with no outcome row, all with force, and drops an OpenClaw cron page unless its job is allowed', { methods: ['countConversationPagesToExtract'] }, async (e, b) => strict(b, ['countConversationPagesToExtract'], async () => {
  const cron = { transcript_archive: { harness: 'openclaw', cron_job: 'nightly-digest' } };
  await page(e, 'conversations/p71a-pages-open'); await page(e, 'conversations/p71a-pages-done'); await page(e, 'conversations/p71a-pages-note', {}, 'note');
  await page(e, 'conversations/openclaw/2026-01-02/cron-nightly-digest-0a1b2c3d', cron); await page(e, 'conversations/openclaw/2026-01-02/chat-0a1b2c3d', { transcript_archive: { harness: 'openclaw' } });
  await seed(e, [row('conversations/p71a-pages-done', 1, 'done outcome', { source: TERMINAL })]);
  const types = ['conversation'];
  const base = await e.countConversationPagesToExtract('default', types, false);
  const out = { base, force: await e.countConversationPagesToExtract('default', types, true), cron: await e.countConversationPagesToExtract('default', types, false, true),
    cronAllowed: await e.countConversationPagesToExtract('default', types, false, true, ['nightly-digest']), otherJob: await e.countConversationPagesToExtract('default', types, false, true, ['someone-else']),
    noTypes: await e.countConversationPagesToExtract('default', ['meeting'], false), cronForce: await e.countConversationPagesToExtract('default', types, true, true) };
  expect(out.cron).toBe(out.base - 1); expect(out.cronAllowed).toBe(out.base); expect(out.otherJob).toBe(out.base - 1);
  expect(out.force).toBe(out.base + 1); expect(out.cronForce).toBe(out.force - 1); expect(out.noTypes).toBe(0);
  return out;
}));

parityTest('countConversationPagesToExtract keeps SQL three-valued cron logic: an absent or null harness drops a cron-shaped page that no allowed job names, a different harness keeps it', { methods: ['countConversationPagesToExtract'] }, async (e, b) => strict(b, ['countConversationPagesToExtract'], async () => {
  const cronSlug = (label: string) => `conversations/openclaw/2026-05-01/cron-${label}-0123abcd`;
  await page(e, cronSlug('alpha'));                                                              // cron slug, no metadata at all
  await page(e, cronSlug('bravo'), { transcript_archive: { harness: null } });                  // JSON-null harness
  await page(e, cronSlug('charlie'), { transcript_archive: {} });                               // archive without a harness
  await page(e, cronSlug('delta'), { transcript_archive: { harness: 'claude' } });              // a different explicit harness
  await page(e, 'conversations/p71a-cron-plain');                                               // no cron shape, no metadata
  await page(e, 'conversations/p71a-cron-job-unharnessed', { transcript_archive: { cron_job: 'Job One' } }); // a cron_job without a harness
  await page(e, 'conversations/p71a-cron-job-other-harness', { transcript_archive: { harness: 'claude', cron_job: 'job-two' } });
  await page(e, cronSlug('echo'), { transcript_archive: { harness: 'openclaw' } });             // the explicit openclaw control
  const types = ['conversation'];
  const count = (excludeCron: boolean, allow: string[]) => e.countConversationPagesToExtract('default', types, false, excludeCron, allow);
  const out = { all: await count(false, []), noAllow: await count(true, []), noAllowIgnored: await count(false, ['alpha', 'job-one']), alpha: await count(true, ['alpha']),
    jobOne: await count(true, ['job-one']), several: await count(true, ['bravo', 'charlie', 'echo']), unrelated: await count(true, ['no-such-job']), force: await e.countConversationPagesToExtract('default', types, true, true, []) };
  // Missing harness is UNKNOWN in SQL: a cron-shaped page nobody allows is dropped (NOT NULL is NULL), everything else stays.
  expect(out).toEqual({ all: 8, noAllow: 3, noAllowIgnored: 8, alpha: 4, jobOne: 4, several: 6, unrelated: 3, force: 3 });
  return out;
}));

parityTest('countEmbeddedFactsAmong counts only the named facts that carry an embedding', { methods: ['countEmbeddedFactsAmong'] }, async (e, b) => strict(b, ['countEmbeddedFactsAmong'], async () => {
  await e.setConfig('embedding_model', 'p71a-model'); await e.setConfig('embedding_dimensions', '1536');
  const source = await e.readSourceIncarnation('default'); expect(source).not.toBeNull();
  const slug = 'conversations/p71a-embedded';
  const [a, c, d] = await seed(e, [row(slug, 1, 'embedded'), row(slug, 2, 'plain'), row(slug, 3, 'unnamed embedded')]);
  const census = await e.readStaleFactEmbeddingCensus({ sourceId: 'default', model: 'p71a-model', dims: 1536, afterId: '0', lastId: '0', limit: 0 });
  const batch = await e.listStaleFactEmbeddingBatch({ sourceId: 'default', model: 'p71a-model', dims: 1536, afterId: '0', lastId: census.lastId, limit: 50 });
  const vector = `[${Array(1536).fill(0.25).join(',')}]`;
  const pick = batch.filter(r => [a, d].includes(Number(r.id)));
  expect(pick).toHaveLength(2);
  await e.installFactEmbeddings({ sourceId: 'default', incarnation: source!.incarnation, model: 'p71a-model', dims: 1536, columnType: 'halfvec', expect: { model: 'p71a-model', dims: '1536' }, rows: pick.map(r => ({ id: r.id, version: r.version, embedding: vector })) });
  const out = { both: await e.countEmbeddedFactsAmong('default', [a!, c!]), plain: await e.countEmbeddedFactsAmong('default', [c!]), none: await e.countEmbeddedFactsAmong('default', []) };
  expect(out).toEqual({ both: 1, plain: 0, none: 0 });
  return out;
}));

parityTest('findSameClaimFenceRow finds the page fence row of a claim and source, and findOntologyTwin the page row that shares an observation key', { methods: ['findSameClaimFenceRow', 'findOntologyTwin'] }, async (e, b) => strict(b, ['findSameClaimFenceRow', 'findOntologyTwin'], async () => {
  const slug = 'people/p71a-twin';
  const from = new Date('2026-02-03T04:05:06Z');
  const [held, other, mention] = await seed(e, [
    row(slug, 1, 'the claim', { entity_slug: slug, source: 'twin-src', visibility: 'world' }), row(slug, 2, 'other claim', { entity_slug: slug, source: 'other-src' }),
    row(slug, 3, 'the claim', { entity_slug: slug, source: 'twin-src', expired_at: new Date('2026-01-02T00:00:00Z') })]);
  const same = await e.findSameClaimFenceRow('default', slug, 'the claim', 'twin-src');
  const noSource = await e.findSameClaimFenceRow('default', slug, 'the claim', 'missing-src');
  const noClaim = await e.findSameClaimFenceRow('default', slug, 'no such claim', 'twin-src');
  const [obs, twin] = await seed(e, [row(slug, 5, 'obs', { entity_slug: slug, dimension: 'role', value: 'lead', valid_from: from }), row('conversations/p71a-twin-src', 1, 'obs unlinked', { dimension: 'role', value: 'lead', valid_from: from })]);
  const [lone] = await seed(e, [row('conversations/p71a-twin-src', 2, 'lone', { dimension: 'role', value: 'solo', valid_from: from })]);
  const found = await e.findOntologyTwin('default', slug, twin!);
  const none = await e.findOntologyTwin('default', slug, lone!);
  expect(Number(same?.id)).toBe(held); expect(same?.visibility).toBe('world'); expect(noSource).toBeNull(); expect(noClaim).toBeNull();
  expect(Number(found?.id)).toBe(obs); expect(none).toBeNull();
  void other; void mention;
  return { same: same && { held: Number(same.id) === held, visibility: same.visibility }, noSource, noClaim, found: found && { obs: Number(found.id) === obs }, none };
}));

parityTest('the persistence reads find a spent batch request, list its pending members, read a stored entry and the writer counters', { methods: ['findSpentConversationRequest', 'listConversationBatchRequests', 'readStoredConversationEntry', 'readPrincipalCounters'] }, async (e, b) => strict(b, ['findSpentConversationRequest', 'listConversationBatchRequests', 'readStoredConversationEntry', 'readPrincipalCounters'], async () => {
  let incarnation: string;
  const counterKey = 'p71a-writer-counter';
  if (b === 'rust') {
    const { brain } = (e as RustEngine).openStore('insertWriteRequestGroup');
    incarnation = (await brain.readSourceState('default')).incarnation; await brain.lockPersistenceCounters([counterKey]);
  } else { incarnation = (await e.readSourceMembership('default'))!.incarnation; await e.lockPersistenceCounters([counterKey]); }
  const requestId = '71a00000-0000-4000-8000-000000000001';
  const intent = { kind: 'conversation_facts', pages: [{ generation: 'gen-1', attempt: 2, rows: [] }, { generation: 'gen-2', attempt: 1, rows: [] }] };
  const [req] = await e.insertWriteRequestGroup({ principalKind: 'local_cli', principalId: 'p71a', operation: 'submit_job', sourceId: 'default', sourceIncarnation: incarnation, worktreeId: null, topologyGeneration: null,
    authority: { attestedOp: 'p71a' }, admitterVersion: 'p71a', admitterHostId: null, counterKeys: [counterKey],
    items: [{ requestId, pageId: null, slug: '.maintenance/conversation-facts', digest: 'dig-a', intent, intentBytes: 40, terminalReservation: 1000, clientRequestId: null }] });
  const spent = await e.findSpentConversationRequest('local_cli', 'p71a', requestId, 'dig-other');
  const sameDigest = await e.findSpentConversationRequest('local_cli', 'p71a', requestId, 'dig-a');
  const otherPrincipal = await e.findSpentConversationRequest('local_cli', 'someone', requestId, 'dig-other');
  const pending = await e.listConversationBatchRequests('local_cli', 'p71a', 'default', '.maintenance/conversation-facts');
  const noPending = await e.listConversationBatchRequests('local_cli', 'p71a', 'default', 'notes/elsewhere');
  const stored = await e.readStoredConversationEntry(req.id, 'gen-1');
  const noStored = await e.readStoredConversationEntry(req.id, 'gen-9');
  const counters = await e.readPrincipalCounters(counterKey);
  const noCounters = await e.readPrincipalCounters('p71a-no-such-counter');
  expect(spent?.request_id).toBe(requestId); expect(sameDigest).toBeNull(); expect(otherPrincipal).toBeNull();
  expect(pending).toHaveLength(1); expect(pending[0]!.request_id).toBe(requestId); expect(noPending).toEqual([]);
  expect(stored as unknown).toEqual({ generation: 'gen-1', attempt: 2, rows: [] }); expect(noStored).toBeNull(); expect(noCounters).toBeNull();
  return { spent: spent?.request_id, sameDigest, otherPrincipal, pending: pending.map(r => ({ request_id: r.request_id, state: r.state, error_code: r.error_code, members: r.members })), noPending, stored, noStored,
    counters: counters && { outstanding: Number(counters.outstanding_count), bytes: Number(counters.terminal_bytes), lifetime: Number(counters.lifetime_ids) }, noCounters };
}));

parityTest('listConversationBatchRequests reads an attempt as the int4 Postgres reads, spellings and refusals included', { methods: ['listConversationBatchRequests'] }, async (e, b) => strict(b, ['listConversationBatchRequests'], async () => {
  let incarnation: string;
  const counterKey = 'p71a-attempt-counter';
  if (b === 'rust') {
    const { brain } = (e as RustEngine).openStore('insertWriteRequestGroup');
    incarnation = (await brain.readSourceState('default')).incarnation; await brain.lockPersistenceCounters([counterKey]);
  } else { incarnation = (await e.readSourceMembership('default'))!.incarnation; await e.lockPersistenceCounters([counterKey]); }
  const admit = (n: number, slug: string, attempts: unknown[]) => e.insertWriteRequestGroup({ principalKind: 'local_cli', principalId: 'p71a-attempt', operation: 'submit_job', sourceId: 'default', sourceIncarnation: incarnation,
    worktreeId: null, topologyGeneration: null, authority: { attestedOp: 'p71a' }, admitterVersion: 'p71a', admitterHostId: null, counterKeys: [counterKey],
    items: [{ requestId: `71a00000-0000-4000-8000-0000000000${n}`, pageId: null, slug, digest: `dig-${n}`, intent: { kind: 'conversation_facts', pages: attempts.map((attempt, i) => ({ generation: `gen-${i}`, attempt, rows: [] })) },
      intentBytes: 40, terminalReservation: 1000, clientRequestId: null }] });
  const spellings = [' 7 ', '1_000', '0x10', '\u000b5', '+3', '-2147483648', '2147483647', 4, 5.0];
  await admit(10, '.maintenance/attempt-ok', spellings);
  const read = async (slug: string) => { try { return { rows: (await e.listConversationBatchRequests('local_cli', 'p71a-attempt', 'default', slug)).map(r => r.members) }; } catch (error) { const { code, message } = error as { code?: unknown; message?: unknown }; return { code, message }; } };
  const ok = await read('.maintenance/attempt-ok');
  expect(ok).toEqual({ rows: [[{ generation: 'gen-0', attempt: 7 }, { generation: 'gen-1', attempt: 1000 }, { generation: 'gen-2', attempt: 16 }, { generation: 'gen-3', attempt: 5 }, { generation: 'gen-4', attempt: 3 },
    { generation: 'gen-5', attempt: -2147483648 }, { generation: 'gen-6', attempt: 2147483647 }, { generation: 'gen-7', attempt: 4 }, { generation: 'gen-8', attempt: 5 }]] });
  const refused: Record<string, unknown> = {};
  let n = 20;
  for (const attempt of ['2147483648', '-2147483649', '1.5', 'x1', '1__0', '_1', '0x', '1 2']) {
    const slug = `.maintenance/attempt-${n}`;
    await admit(n++, slug, [attempt]);
    refused[attempt] = await read(slug);
  }
  expect(refused['2147483648']).toEqual({ code: '22003', message: 'value "2147483648" is out of range for type integer' });
  expect(refused['1.5']).toEqual({ code: '22P02', message: 'invalid input syntax for type integer: "1.5"' });
  return { ok, refused };
}));

parityTest('listClearedRelinkedFacts returns the prior relinked rows of the asked claims, with the carried flag the active scope decides', { methods: ['listClearedRelinkedFacts'] }, async (e, b) => strict(b, ['listClearedRelinkedFacts'], async () => {
  const slug = 'conversations/p71a-cleared';
  await page(e, 'people/p71a-linked');
  const relinked = 'entity relinked from mention';
  const [, , , w1] = await seed(e, [
    row(slug, 1, 'claim expired', { entity_slug: 'people/p71a-linked', context: relinked, expired_at: new Date('2026-01-02T00:00:00Z') }),
    row(slug, 2, 'claim active', { entity_slug: 'people/p71a-linked', context: relinked }),
    row(slug, 3, 'claim ghost', { entity_slug: 'people/p71a-ghost', context: relinked, expired_at: new Date('2026-01-02T00:00:00Z') }),
    row(slug, 4, 'claim windowed', { entity_slug: 'people/p71a-linked', context: relinked }), row(slug, 5, 'claim other', { entity_slug: 'people/p71a-linked', context: 'plain' , expired_at: new Date('2026-01-02T00:00:00Z') })]);
  await e.stampConversationSourceWindows([{ id: w1!, w: win(1) }]);
  const claims = ['claim expired', 'claim active', 'claim ghost', 'claim windowed', 'claim other'];
  const view = async (opts: Parameters<BrainEngine['listClearedRelinkedFacts']>[2]) => (await e.listClearedRelinkedFacts('default', slug, opts)).map(r => `${r.fact}|${r.entity_slug}|${r.carried}`);
  const out = {
    unscoped: await view({ candidates: claims }), none: await view({ candidates: claims, activeScope: { kind: 'none' } }), all: await view({ candidates: claims, activeScope: { kind: 'all' } }),
    replaceW1: await view({ candidates: claims, activeScope: { kind: 'windows', replace: [key(1)], live: null } }), liveW2: await view({ candidates: claims, activeScope: { kind: 'windows', replace: [], live: [key(2)] } }),
    noCandidates: await view({ candidates: ['unknown claim'] }), emptyCandidates: await view({ candidates: [] }),
    otherPage: (await e.listClearedRelinkedFacts('default', 'conversations/p71a-cleared-control', { candidates: claims })).length,
  };
  // ORDER BY (retiring first), f.id DESC: the exact order, with ids ascending in claim order (expired=1, active=2, ghost=3, windowed=4, other=5).
  expect(out.unscoped).toEqual(['claim other|people/p71a-linked|false', 'claim ghost|people/p71a-ghost|false', 'claim expired|people/p71a-linked|true']);
  expect(out.all).toEqual(['claim windowed|people/p71a-linked|true', 'claim active|people/p71a-linked|true', 'claim other|people/p71a-linked|false', 'claim ghost|people/p71a-ghost|false', 'claim expired|people/p71a-linked|true']);
  expect(out.replaceW1).toEqual(['claim windowed|people/p71a-linked|true', 'claim other|people/p71a-linked|false', 'claim ghost|people/p71a-ghost|false', 'claim active|people/p71a-linked|false', 'claim expired|people/p71a-linked|true']);
  expect(out.unscoped).toHaveLength(3); expect(out.all.some(r => r === 'claim active|people/p71a-linked|true')).toBe(true); expect(out.none.some(r => r === 'claim active|people/p71a-linked|false')).toBe(true);
  expect(out.noCandidates).toEqual([]); expect(out.emptyCandidates).toEqual([]); expect(out.otherPage).toBe(0);
  return out;
}));

parityTest('the relink planners list pages by unlinked rows, skip tried claims, and read the unlinked and unbacked rows with the master filters', { methods: ['listConversationRelinkPages', 'listUnlinkedConversationRows', 'listUnbackedConversationRows', 'upsertFactRelinkAttempt', 'factRelinkAttemptsTableExists'] }, async (e, b) => strict(b, ['listConversationRelinkPages', 'listUnlinkedConversationRows', 'listUnbackedConversationRows', 'upsertFactRelinkAttempt', 'factRelinkAttemptsTableExists'], async () => {
  const [big, small, tried, unbacked, linked] = ['conversations/p71a-rl-big', 'conversations/p71a-rl-small', 'conversations/p71a-rl-tried', 'conversations/p71a-rl-unbacked', 'conversations/p71a-rl-linked'];
  // Inserted out of (slug, id) order on purpose, so only the ORDER BY puts the rows in the order asserted below.
  const earlyUnbacked = 'conversations/p71a-rl-a-unbacked';
  const ids = await seed(e, [row(small, 1, 'small a'), row(small, 2, 'speaker', { context: 'speaker unknown' }), row(big, 1, 'big a'), row(tried, 1, 'tried a'), row(big, 2, 'big b'), row(small, 3, 'agent said', { attributed_to: 'assistant' }),
    row('conversations/p71a-rl-assistant', 1, 'assistant only', { attributed_to: 'assistant' }), row(unbacked, 1, 'unbacked a', { entity_slug: 'zed-nobody' }), row(linked, 1, 'linked', { entity_slug: 'people/someone' }), row(big, 3, 'big c'),
    row(big, 4, 'outcome', { source: TERMINAL }), row(earlyUnbacked, 1, 'unbacked b', { entity_slug: 'zed-nobody' }), row(unbacked, 2, 'unbacked c', { entity_slug: 'zed-nobody' })]);
  const triedId = ids[3]!;
  const assistantOnly = 'conversations/p71a-rl-assistant';
  expect(await e.factRelinkAttemptsTableExists()).toBe(true);
  const before = await e.listConversationRelinkPages('default', { limit: 10, unbacked: false, skipTried: true });
  await e.upsertFactRelinkAttempt('default', { factId: triedId, outcome: 'conversation_unresolved', reason: 'no_page', tier: 'mention', model: null, targetSlug: null, runId: null });
  const afterTried = await e.listConversationRelinkPages('default', { limit: 10, unbacked: false, skipTried: true });
  const untriedFilter = await e.listConversationRelinkPages('default', { limit: 10, unbacked: false, skipTried: false });
  const limited = await e.listConversationRelinkPages('default', { limit: 1, unbacked: false, skipTried: false });
  const unbackedPages = await e.listConversationRelinkPages('default', { limit: 10, unbacked: true, skipTried: false });
  const unlinkedRows = (await e.listUnlinkedConversationRows('default', [big, small, tried, linked])).map(r => ({ fact: r.fact, slug: r.slug, visibility: r.visibility, attributed_to: r.attributed_to, context: r.context }));
  const unbackedRows = (await e.listUnbackedConversationRows('default', [unbacked, linked, earlyUnbacked])).map(r => ({ fact: r.fact, slug: r.slug, entity_slug: r.entity_slug }));
  expect(before).toContain(tried); expect(before).not.toContain(assistantOnly); expect(before).not.toContain(linked); expect(afterTried).not.toContain(tried); expect(untriedFilter).toContain(tried);
  expect(before[0]).toBe(big); expect(limited).toEqual([big]); expect(unbackedPages).toContain(unbacked); expect(unbackedPages).not.toContain(linked);
  // ORDER BY f.source_markdown_slug, f.id: slugs ascending, then ids (insertion order) within a slug.
  expect(unlinkedRows.map(r => r.fact)).toEqual(['big a', 'big b', 'big c', 'small a', 'agent said', 'tried a']);
  expect(unbackedRows.map(r => r.fact)).toEqual(['unbacked b', 'unbacked a', 'unbacked c']);
  return { before, afterTried, untriedFilter, limited, unbackedPages, unlinkedRows, unbackedRows };
}));

parityTest('listEntityHintPages reads the live pages of the asked slugs with the retired and folder-restricted flags', { methods: ['listEntityHintPages'] }, async (e, b) => strict(b, ['listEntityHintPages'], async () => {
  await page(e, 'people/p71a-hint-live', { canonical: true }, 'person'); await page(e, 'people/p71a-hint-retired', { canonical: false }, 'person'); await page(e, 'people/p71a-hint-gone', {}, 'person');
  await e.deletePage('people/p71a-hint-gone');
  const rows = await e.listEntityHintPages('default', ['people/p71a-hint-live', 'people/p71a-hint-retired', 'people/p71a-hint-gone', 'people/p71a-hint-missing']);
  const none = await e.listEntityHintPages('default', []);
  const view = rows.map(r => ({ slug: r.slug, type: r.type, frontmatter: r.frontmatter, retired: r.retired, folder_restricted: r.folder_restricted })).sort((x, y) => x.slug.localeCompare(y.slug));
  expect(view.map(r => r.slug)).toEqual(['people/p71a-hint-live', 'people/p71a-hint-retired']); expect(view[1]!.retired).toBe(true); expect(view[0]!.retired).toBe(false); expect(none).toEqual([]);
  return view;
}));

parityTest('listHeldFactSlots lists a page slot rows and readConversationSlotValueHash reads the newest extractor value at or before a date', { methods: ['listHeldFactSlots', 'readConversationSlotValueHash'] }, async (e, b) => strict(b, ['listHeldFactSlots', 'readConversationSlotValueHash'], async () => {
  const slug = 'conversations/p71a-slots'; const entity = 'people/p71a-slots';
  const early = new Date('2026-01-01T00:00:00Z'); const late = new Date('2026-03-01T00:00:00Z');
  await seed(e, [row(slug, 1, 'slot early', { entity_slug: entity, dimension: 'role', value: 'engineer', valid_from: early }), row(slug, 2, 'slot late', { entity_slug: entity, dimension: 'role', value: 'director', valid_from: late }),
    row(slug, 3, 'slot foreign', { entity_slug: entity, dimension: 'role', value: 'foreign', valid_from: new Date('2026-02-01T00:00:00Z'), source: 'mcp:put_page' }), row(slug, 4, 'no slot', { entity_slug: entity }), row('conversations/p71a-slots-control', 1, 'control', { entity_slug: entity, dimension: 'role', value: 'control', valid_from: new Date('2025-06-01T00:00:00Z') })]);
  const held = (await e.listHeldFactSlots('default', slug)).map(r => ({ entity_slug: r.entity_slug, dimension: r.dimension, value_hash: r.value_hash, valid_from: iso(r.valid_from) })).sort((x, y) => String(x.valid_from).localeCompare(String(y.valid_from)));
  const mid = await e.readConversationSlotValueHash('default', entity, 'role', new Date('2026-02-01T00:00:00Z'));
  const atLate = await e.readConversationSlotValueHash('default', entity, 'role', late);
  const before = await e.readConversationSlotValueHash('default', entity, 'role', new Date('2025-01-01T00:00:00Z'));
  const otherDimension = await e.readConversationSlotValueHash('default', entity, 'location', late);
  expect(held).toHaveLength(3); expect(mid?.value_hash).toBe(held[0]!.value_hash); expect(atLate?.value_hash).toBe(held[2]!.value_hash); expect(before).toBeNull(); expect(otherDimension).toBeNull();
  return { held, mid, atLate, before, otherDimension };
}));

parityTest('listMergedEntityAliases returns an alias whose page is gone and whose canonical page is live, and no other alias', { methods: ['listMergedEntityAliases'] }, async (e, b) => strict(b, ['listMergedEntityAliases'], async () => {
  await page(e, 'people/p71a-canonical', {}, 'person'); await page(e, 'people/p71a-alias-live', {}, 'person');
  const aliases = [['people/p71a-alias-gone', 'people/p71a-canonical'], ['people/p71a-alias-live', 'people/p71a-canonical'], ['people/p71a-alias-orphan', 'people/p71a-missing-canonical']] as const;
  for (const [alias, canonical] of aliases) await e.recordRenameAlias('default', alias, canonical);
  const rows = await e.listMergedEntityAliases('default', aliases.map(a => a[0]));
  const control = await e.listMergedEntityAliases('default', ['people/p71a-not-an-alias']);
  const view = rows.map(r => `${r.alias_slug}->${r.canonical_slug}`);
  expect(view).toEqual(['people/p71a-alias-gone->people/p71a-canonical']); expect(control).toEqual([]);
  return view;
}));

/** The tombstone writer is another area's member: the native arm seeds it through its store handle, as the other direct cases do. */
const seedPurge = async (e: BrainEngine, b: string, tombstone: Parameters<BrainEngine['insertFactPurge']>[0]) => {
  if (b === 'rust') await (e as RustEngine).openStore('insertFactPurge').brain.insertFactPurge(tombstone); else await e.insertFactPurge(tombstone);
};
const T1 = '2026-03-01T00:00:00.000Z';
const T2 = '2026-03-02T00:00:00.000Z';
const claimsOf = (list: Array<{ fact: string; vis?: string; entity?: string | null; source?: string | null; from?: string | null }>) => ({
  facts: list.map(c => c.fact), visibilities: list.map(c => c.vis ?? 'private'), entitySlugs: list.map(c => c.entity ?? null) as Array<string | null>,
  sources: list.map(c => c.source === undefined ? CONV : c.source) as Array<string | null>, validFroms: list.map(c => c.from ?? null) as Array<string | null>,
});
const view = (rows: Array<{ ord: number | string; is_purged: boolean; is_superseded: boolean }>) =>
  rows.map(r => ({ ord: Number(r.ord), purged: r.is_purged === true, superseded: r.is_superseded === true })).sort((x, y) => x.ord - y.ord);

/**
 * A page whose rows were superseded: A (no entity, valid from T1), B (an entity, no valid_from), C (no entity, no valid_from), plus
 * a live control row D and rows a supersede must not reach (another page, a non-conversation source). Each superseded row points at
 * a successor on another page, so deleting that successor is the undo that clears `superseded_by`.
 */
async function seedSuperseded(e: BrainEngine, slug: string) {
  const [a, b, c, d, otherPage, foreign] = await seed(e, [
    row(slug, 1, 'Sup Claim A', { valid_from: new Date(T1) }), row(slug, 2, 'sup claim b', { entity_slug: 'people/p71a-sup-b' }), row(slug, 3, 'sup claim c'),
    row(slug, 4, 'sup claim d', { valid_from: new Date(T1) }), row(`${slug}-other`, 1, 'sup claim other page'), row(slug, 5, 'sup claim foreign', { source: 'mcp:put_page' })]);
  const [succA, succB, succC, succOther, succForeign] = await seed(e, [row(`${slug}-succ`, 1, 'succ a'), row(`${slug}-succ`, 2, 'succ b'), row(`${slug}-succ`, 3, 'succ c'),
    row(`${slug}-succ`, 4, 'succ other'), row(`${slug}-succ`, 5, 'succ foreign')]);
  for (const [old, next] of [[a, succA], [b, succB], [c, succC], [otherPage, succOther], [foreign, succForeign]] as const) await e.linkSupersededFact(old!, next!);
  return { a: a!, b: b!, c: c!, d: d!, succ: [succA!, succB!, succC!] };
}

parityTest('listPurgeTombstoneMatches reports the claim positions that match a purge tombstone, never an outcome row', { methods: ['listPurgeTombstoneMatches'] }, async (e, b) => strict(b, ['listPurgeTombstoneMatches'], async () => {
  const claim = 'p71a purged claim';
  await seedPurge(e, b, { sourceId: 'default', visibility: 'world', subject: 'people/p71a-subject', factHash: fingerprint(claim), requestId: null, actor: 'p71a', reason: null });
  const claims = claimsOf([{ fact: claim, vis: 'world', entity: 'people/p71a-subject' }, { fact: claim, entity: 'people/p71a-subject' }, { fact: claim, vis: 'world', entity: 'people/p71a-other' },
    { fact: 'not purged', vis: 'world', entity: 'people/p71a-subject' }, { fact: 'EXTRACTION_COMPLETE', vis: 'world', source: TERMINAL }]);
  const matches = view(await e.listPurgeTombstoneMatches('default', 'conversations/p71a-purge-none', claims));
  const none = await e.listPurgeTombstoneMatches('default', 'conversations/p71a-purge-none', claimsOf([]));
  // Every claim but the outcome marker is answered, each with both flags; only the first is purged.
  expect(matches).toEqual([1, 2, 3, 4].map(ord => ({ ord, purged: ord === 1, superseded: false }))); expect(none).toEqual([]);
  return { matches, none };
}));

parityTest('listPurgeTombstoneMatches flags a claim superseded on the page by claim, entity and valid_from, whatever its visibility, and never a control', { methods: ['listPurgeTombstoneMatches'] }, async (e, b) => strict(b, ['listPurgeTombstoneMatches'], async () => {
  const slug = 'conversations/p71a-sup';
  await seedSuperseded(e, slug);
  const claims = claimsOf([
    { fact: 'sup  claim a', from: T1 },                                  // 1: A again, whitespace and case folded away: superseded
    { fact: 'sup claim a', vis: 'world', from: T1 },                     // 2: the world copy of A: visibility is not part of the match
    { fact: 'sup claim a', from: null },                                 // 3: a null valid_from against A's T1: no match
    { fact: 'sup claim a', from: T2 },                                   // 4: another valid_from: no match
    { fact: 'sup claim b', entity: 'people/p71a-sup-b' },                // 5: B, a null valid_from on both sides and the same entity: superseded
    { fact: 'sup claim b', entity: 'people/p71a-sup-b', from: T1 },      // 6: a valid_from against B's null: no match
    { fact: 'sup claim b' },                                             // 7: no entity against B's entity: no match
    { fact: 'sup claim c' },                                             // 8: C, null entity and null valid_from on both sides: superseded
    { fact: 'sup claim c', entity: 'people/p71a-sup-b' },                // 9: an entity against C's null: no match
    { fact: 'sup claim d', from: T1 },                                   // 10: the live control row: neither flag
    { fact: 'sup claim other page', from: null },                        // 11: superseded on another page only: no match
    { fact: 'sup claim foreign', from: null },                           // 12: superseded under a source outside the extractor: no match
    { fact: 'sup claim a', from: T1, source: TERMINAL },                 // 13: an audit source but not an outcome claim: still read
    { fact: 'EXTRACTION_COMPLETE', from: T1, source: TERMINAL },         // 14: an outcome marker: not answered at all
  ]);
  const rows = view(await e.listPurgeTombstoneMatches('default', slug, claims));
  const want = new Set([1, 2, 5, 8, 13]);
  expect(rows).toEqual(Array.from({ length: 13 }, (_, i) => ({ ord: i + 1, purged: false, superseded: want.has(i + 1) })));
  return rows;
}));

parityTest('listPurgeTombstoneMatches reports a claim that is both purged and superseded with both flags, and clears the flag when the successor is gone (undo)', { methods: ['listPurgeTombstoneMatches', 'deletePurgedFacts'] }, async (e, b) => strict(b, ['listPurgeTombstoneMatches'], async () => {
  const slug = 'conversations/p71a-sup-both';
  const { succ } = await seedSuperseded(e, slug);
  await seedPurge(e, b, { sourceId: 'default', visibility: 'private', subject: '*', factHash: fingerprint('sup claim a'), requestId: null, actor: 'p71a', reason: null });
  const claims = claimsOf([{ fact: 'sup claim a', from: T1 }, { fact: 'sup claim a', vis: 'world', from: T1 }, { fact: 'sup claim c' }]);
  const before = view(await e.listPurgeTombstoneMatches('default', slug, claims));
  const removed = await e.deletePurgedFacts([succ[0]!, succ[2]!], 'default');
  const after = view(await e.listPurgeTombstoneMatches('default', slug, claims));
  expect(before).toEqual([{ ord: 1, purged: true, superseded: true }, { ord: 2, purged: false, superseded: true }, { ord: 3, purged: false, superseded: true }]);
  expect(removed).toBe(2);
  expect(after).toEqual([{ ord: 1, purged: true, superseded: false }, { ord: 2, purged: false, superseded: false }, { ord: 3, purged: false, superseded: false }]);
  return { before, after };
}));

parityTest('listPurgeTombstoneMatches reads positions past a shorter array as NULL', { methods: ['listPurgeTombstoneMatches'] }, async (e, b) => strict(b, ['listPurgeTombstoneMatches'], async () => {
  const slug = 'conversations/p71a-sup-shape';
  await seedSuperseded(e, slug);
  // Facts and visibilities name three claims; the entity, source and valid_from arrays stop early and read as NULL.
  const short = { facts: ['sup claim c', 'sup claim c', 'sup claim a'], visibilities: ['private', 'private', 'private'], entitySlugs: [null], sources: [CONV], validFroms: [null] };
  const rows = view(await e.listPurgeTombstoneMatches('default', slug, short));
  expect(rows.map(r => r.superseded)).toEqual([true, true, false]);
  return { rows };
}));

parityTest('listPurgeTombstoneMatches drops a position whose claim and source both read as NULL, as the SQL outcome-row test does', { methods: ['listPurgeTombstoneMatches'] }, async (e, b) => strict(b, ['listPurgeTombstoneMatches'], async () => {
  const slug = 'conversations/p71a-null-claim';
  // `NOT (source IN (...) AND fact IN (...))` keeps a position only when one side is known to be outside its list:
  // a NULL claim with a NULL source is NULL, so the row is dropped; a known claim or a known non-audit source keeps it.
  // A claim reads as NULL past the end of a shorter facts array (the type has no NULL claim).
  const ords = async (claims: Parameters<BrainEngine['listPurgeTombstoneMatches']>[2]) =>
    (await e.listPurgeTombstoneMatches('default', slug, claims)).map(r => Number(r.ord));
  const shapes = {
    factsEndFirst: await ords({ facts: [], visibilities: ['private'], entitySlugs: [], sources: [null], validFroms: [] }),
    nullClaimAfterKnown: await ords({ facts: ['one'], visibilities: ['private'], entitySlugs: [], sources: [], validFroms: [null, null] }),
    nullClaimKnownSource: await ords({ facts: [], visibilities: ['private', 'private'], entitySlugs: [], sources: [CONV, 'cli:extract-conversation-facts:terminal'], validFroms: [] }),
    markerUnknownSource: await ords({ facts: ['EXTRACTION_COMPLETE'], visibilities: ['private'], entitySlugs: [], sources: [null], validFroms: [] }),
  };
  expect(shapes).toEqual({ factsEndFirst: [], nullClaimAfterKnown: [1], nullClaimKnownSource: [1], markerUnknownSource: [] });
  return shapes;
}));

/** What the page reads as after a publication replaced it: the numbers each set holds and the active conversation rows left. */
const outcomeOf = async (e: BrainEngine, slug: string, r: { deleted: number; inserted: number; ids: number[]; purged: Set<number>; superseded: Set<number> }) => ({
  deleted: r.deleted, inserted: r.inserted, ids: r.ids.length, purged: [...r.purged].sort((x, y) => x - y), superseded: [...r.superseded].sort((x, y) => x - y), active: await e.countPageConversationFacts('default', slug),
});
const fresh = (text: string, extra: Partial<NewFact> = {}) => ({ fact: text, entity_slug: null, source: CONV, kind: 'fact', visibility: 'private', attributed_to: 'user', ...extra }) as NewFact;

parityTest('replaceConversationFacts skips a superseded claim, counts a purged and superseded claim as purged, and keeps the page numbering', { methods: ['listPurgeTombstoneMatches', 'maxConversationRowNum'] }, async (e, b) => strict(b, ['listPurgeTombstoneMatches'], async () => {
  const slug = 'conversations/p71a-replace';
  await seedSuperseded(e, slug);
  await seedPurge(e, b, { sourceId: 'default', visibility: 'private', subject: '*', factHash: fingerprint('sup claim c'), requestId: null, actor: 'p71a', reason: null });
  const rows = [
    fresh('sup claim a', { valid_from: new Date(T1) }),                       // 0: superseded
    fresh('sup claim a', { valid_from: new Date(T1), visibility: 'world' }), // 1: the world copy of the superseded claim
    fresh('sup claim a', { valid_from: new Date(T2) }),                       // 2: another valid_from: stored
    fresh('sup claim c'),                                                      // 3: purged and superseded: purged only
    fresh('sup claim c', { visibility: 'world' }),                            // 4: superseded only (the purge is private)
    fresh('brand new claim'),                                                  // 5: stored
    fresh('EXTRACTION_COMPLETE', { source: TERMINAL }),                        // 6: the page outcome row: stored, never matched
  ];
  const out = await outcomeOf(e, slug, await replaceConversationFacts(e, 'default', slug, rows, { skipRelinkCarry: true }));
  expect(out).toMatchObject({ inserted: 3, ids: 3, purged: [3], superseded: [0, 1, 4] });
  return out;
}));

parityTest('replaceConversationFacts stores a claim again once the fact that superseded it is gone, and a superseded world copy blocks the private replay', { methods: ['listPurgeTombstoneMatches', 'deletePurgedFacts'] }, async (e, b) => strict(b, ['listPurgeTombstoneMatches'], async () => {
  const slug = 'conversations/p71a-replay';
  const { succ } = await seedSuperseded(e, slug);
  const replay = () => [fresh('sup claim a', { valid_from: new Date(T1) }), fresh('sup claim c', { visibility: 'world' }), fresh('replay control')];
  const blocked = await outcomeOf(e, slug, await replaceConversationFacts(e, 'default', slug, replay(), { skipRelinkCarry: true }));
  await e.deletePurgedFacts([succ[0]!, succ[2]!], 'default');
  const restored = await outcomeOf(e, slug, await replaceConversationFacts(e, 'default', slug, replay(), { skipRelinkCarry: true }));
  expect(blocked).toMatchObject({ inserted: 1, purged: [], superseded: [0, 1] });
  expect(restored).toMatchObject({ inserted: 3, purged: [], superseded: [] });
  return { blocked, restored };
}));

parityTest('readRelinkSource reads an active source and answers null for an unknown one', { methods: ['readRelinkSource'] }, async (e, b) => strict(b, ['readRelinkSource'], async () => {
  const known = await e.readRelinkSource('default'); const unknown = await e.readRelinkSource('p71a-no-such-source');
  expect(known).not.toBeNull(); expect(known!.archived).toBe(false); expect(unknown).toBeNull();
  return { archived: known!.archived, kind: known!.kind, hasIncarnation: typeof known!.incarnation === 'string' && known!.incarnation.length > 0, unknown };
}));

parityTest('the relink bookkeeping members read the newest extractor row, the re-extract outcome row, a fact context, and keep and delete the attempt memos', { methods: ['readNewestConversationFactId', 'readReextractOutcomeRow', 'readFactContext', 'upsertFactRelinkAttempt', 'listFactRelinkOutcomes', 'deleteFactRelinkMemos'] }, async (e, b) => strict(b, ['readNewestConversationFactId', 'readReextractOutcomeRow', 'readFactContext', 'upsertFactRelinkAttempt', 'listFactRelinkOutcomes', 'deleteFactRelinkMemos'], async () => {
  const slug = 'conversations/p71a-book';
  await e.putPage(slug, { type: 'conversation', title: slug, compiled_truth: 'body', timeline: '', effective_date: new Date('2026-04-05T06:07:08.000Z') });
  const [a, c, outcome] = await seed(e, [row(slug, 1, 'first', { context: 'ctx first' }), row(slug, 2, 'second', { context: null }), row(slug, 3, 'done', { source: TERMINAL, source_session: 'session-71a' })]);
  const newest = await e.readNewestConversationFactId('default', slug);
  const newestNone = await e.readNewestConversationFactId('default', 'conversations/p71a-book-none');
  const reextract = await e.readReextractOutcomeRow('default', slug);
  const reextractNone = await e.readReextractOutcomeRow('default', 'conversations/p71a-book-none');
  const ctx = await e.readFactContext('default', a!); const ctxNull = await e.readFactContext('default', c!); const ctxMissing = await e.readFactContext('default', 999999999);
  await e.upsertFactRelinkAttempt('default', { factId: a!, outcome: 'no_subject', reason: 'r1', tier: 'model', model: 'm1', targetSlug: null, runId: 'run-1' });
  await e.upsertFactRelinkAttempt('default', { factId: c!, outcome: 'linked', reason: null, tier: 'mention', model: null, targetSlug: 'people/p71a-x', runId: null });
  await e.upsertFactRelinkAttempt('default', { factId: a!, outcome: 'ambiguous', reason: 'r2', tier: 'model', model: 'm2', targetSlug: null, runId: 'run-2' });
  const outcomes = (await e.listFactRelinkOutcomes('default', [a!, c!], ['ambiguous', 'no_subject'])).map(r => `${Number(r.fact_id) === a ? 'a' : 'c'}:${r.outcome}`);
  const outcomesNone = await e.listFactRelinkOutcomes('default', [a!, c!], ['nothing-here']);
  await e.deleteFactRelinkMemos('default', 'mention', 'people/p71a-other');
  const afterWrongDelete = (await e.listFactRelinkOutcomes('default', [c!], ['linked'])).length;
  await e.deleteFactRelinkMemos('default', 'mention', 'people/p71a-x');
  const afterDelete = (await e.listFactRelinkOutcomes('default', [c!], ['linked'])).length;
  const keptModel = (await e.listFactRelinkOutcomes('default', [a!], ['ambiguous'])).length;
  expect(Number(newest)).toBe(outcome); expect(newestNone).toBeNull(); expect(reextract).not.toBeNull(); expect(reextract!.effective_date).toBeInstanceOf(Date); expect(Number(reextract!.id)).toBe(outcome); expect(reextract!.source_session).toBe('session-71a'); expect(iso(reextract!.effective_date)).toBe('2026-04-05T06:07:08.000Z'); expect(reextract!.hash.length).toBeGreaterThan(0); expect(reextractNone).toBeNull();
  expect(ctx).toEqual({ context: 'ctx first' }); expect(ctxNull).toEqual({ context: null }); expect(ctxMissing).toBeNull();
  expect(outcomes).toEqual(['a:ambiguous']); expect(outcomesNone).toEqual([]); expect([afterWrongDelete, afterDelete, keptModel]).toEqual([1, 0, 1]);
  return { newest: Number(newest) === outcome, newestNone, reextract: reextract && { source_session: reextract.source_session, hash: reextract.hash, effective_date: (reextract.effective_date as Date).toISOString(), id: Number(reextract.id) === outcome }, reextractNone, ctx, ctxNull, ctxMissing, outcomes, outcomesNone, afterWrongDelete, afterDelete, keptModel };
}));

/** A fact id past 2^53 is read by the digits JavaScript prints for it: the SQL engines bind `String(n)`, so `2**62` looks up `4611686018427388000`, not the exact double `4611686018427387904`. */
parityTest('readFactContext reads a fact by the digits JavaScript prints for its id, past 2^53', { methods: ['readFactContext'] }, async (e, b) => strict(b, ['readFactContext'], async () => {
  const printed = String(2 ** 62);
  expect(printed).toBe('4611686018427388000');
  await seedFact(e, b, { sourceId: 'default', text: 'p71a high id fact', id: printed, context: 'ctx high id' });
  const found = await e.readFactContext('default', 2 ** 62);
  const otherSource = await e.readFactContext('p71a-other-source', 2 ** 62);
  const exactDouble = await e.readFactContext('default', 2 ** 62 - 1024);
  expect(found).toEqual({ context: 'ctx high id' }); expect(otherSource).toBeNull(); expect(exactDouble).toBeNull();
  return { found, otherSource, exactDouble };
}));

const fingerprint = (claim: string) => createHash('sha256').update(normalizeLoweredClaim(claim.trim().toLowerCase().replace(/\s+/g, ' '))).digest('hex');
