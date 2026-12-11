/**
 * `find_experts` and `find_contradictions` are remote-callable and read page text a reader may not see in part.
 *  - find_experts ranked its raw search hits before any hidden-citation filter, so an entity whose only match for the topic
 *    was a citation bullet of a page the reader cannot read (a dated line `- **DATE** | <slug> — text` and its indented
 *    detail) was returned: a presence oracle for the hidden words.
 *  - find_contradictions re-reads each stored side live, but handed back the stored chunk text as it stood, so a side that
 *    held such a bullet (or a continuation cut from inside one) reached the reader in `a.text` / `b.text`, and the axis
 *    describes it.
 * Controls: a public entity and a public pair read the same for the remote reader and the local caller, a side on the
 * same page that holds only public text stays, and the trusted local caller still sees the hidden words.
 *
 * Keyless: the embedder is unconfigured, so the expert search runs on keyword search; the contradiction report is a
 * stored fixture row (no judge model).
 */
import { afterEach, expect } from 'bun:test';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { MultiuserStopError, parityArms } from './harness.ts';
import { rustServedRequested } from './rust-arm.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const ALICE = 'alice-example';
const HIDDEN = 'meetings/rowan-insights-private';

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => resetGateway());

async function member(engine: BrainEngine): Promise<Caller> {
  await addMember(engine, ALICE);
  const minted = await mintLegacyToken(engine, { name: 'rowan-insights-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: ALICE });
  return { token: '', clientId: 'rowan-insights-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: ALICE, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

async function seedHidden(engine: BrainEngine): Promise<Caller> {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await engine.putPage(HIDDEN, { type: 'meeting', title: 'Rowan insights private', compiled_truth: 'Private.', timeline: '',
    frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } } as never);
  return member(engine);
}

async function ask(engine: BrainEngine, tool: string, params: Record<string, unknown>, auth?: Caller): Promise<any> {
  const out = await dispatchToolCall(engine, tool, params, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' });
  return JSON.parse(out.content[0]!.text);
}

const EXPERT_HIDDEN = 'people/rowan-expert-example';
const EXPERT_PUBLIC = 'people/dana-expert-example';
const bullet = (secret: string, detail: string) => `- **2025-06-18** | ${HIDDEN} — ${secret} remark\n  ${detail} continuation line`;

parityTest('find_experts does not return an entity whose only match is a hidden citation bullet, and ranks the rest as before', {
  methods: ['putPage'],
}, async engine => {
  const alice = await seedHidden(engine);
  await importFromContent(engine, EXPERT_HIDDEN, `---\ntitle: Rowan Expert\ntype: person\n---\n\n${bullet('zqexperthidden', 'zqexperthiddendetail')}\n\nRowan Expert writes about zqexpertpublic ledgers.\n`, { noEmbed: true } as never);
  await importFromContent(engine, EXPERT_PUBLIC, `---\ntitle: Dana Expert\ntype: person\n---\n\nDana Expert also writes about zqexpertpublic ledgers every week.\n`, { noEmbed: true } as never);
  const slugs = (rows: Array<{ slug: string }>) => rows.map(r => r.slug);
  const hiddenTopic = { remote: slugs(await ask(engine, 'find_experts', { topic: 'zqexperthidden' }, alice)),
    detail: slugs(await ask(engine, 'find_experts', { topic: 'zqexperthiddendetail' }, alice)), local: slugs(await ask(engine, 'find_experts', { topic: 'zqexperthidden' })) };
  const publicRemote = await ask(engine, 'find_experts', { topic: 'zqexpertpublic' }, alice);
  const publicLocal = await ask(engine, 'find_experts', { topic: 'zqexpertpublic' });
  const seen = { hiddenTopic, publicSlugs: slugs(publicRemote).sort(), sameRanking: JSON.stringify(slugs(publicRemote)) === JSON.stringify(slugs(publicLocal)),
    // The recency factor reads the wall clock, so two calls differ in the ninth decimal.
    sameScores: JSON.stringify(publicRemote.map((r: { score: number }) => r.score.toFixed(6))) === JSON.stringify(publicLocal.map((r: { score: number }) => r.score.toFixed(6))) };
  expect(seen).toEqual({
    hiddenTopic: { remote: [], detail: [], local: [EXPERT_HIDDEN] },
    publicSlugs: [EXPERT_HIDDEN, EXPERT_PUBLIC].sort(),
    sameRanking: true,
    sameScores: true,
  });
  return seen;
});

const words = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}`).join(' ');
const LEDGER = 'notes/rowan-contradiction-ledger';
const OPEN_A = 'notes/rowan-contradiction-open-a';
const OPEN_B = 'notes/rowan-contradiction-open-b';
const SECRET = /zqcontrasecret/;

/**
 * The served Rust lane: listLiveChunksByIds is not an owner IPC hand read (a frozen list), so find_contradictions refuses
 * for a remote caller of a served client (the local caller still forwards it), at ea86d8eef1 too. It fails closed; the case stops there.
 */
const LIVE_CHUNKS_SERVED_STOP = { code: 'engine_capability_missing', message: 'listLiveChunksByIds cannot run from a second process',
  owner: 'Rust served lane L3 (owner IPC hand read for listLiveChunksByIds; pre-existing)', due: '2027-01-15', served: true } as const;

parityTest('find_contradictions never returns a side that holds a hidden citation bullet or a chunk cut from one', {
  methods: ['putPage', 'writeContradictionsRun', 'loadContradictionsTrend', 'getChunkPage'],
  rustMultiuserStop: LIVE_CHUNKS_SERVED_STOP,
}, async (engine, backend) => {
  const alice = await seedHidden(engine);
  // An oversized hidden bullet (its continuation chunks hold only hidden words), then an oversized public bullet whose continuation stays visible.
  await importFromContent(engine, LEDGER, `---\ntitle: Rowan ledger\ntype: note\nreadable_by: [${ALICE}, ${FIXTURE_OWNER}]\n---\n\nPublic intro zqcontraintro.\n\n`
    + `- **2025-06-18** | ${HIDDEN} — ${words('zqcontrasecret', 700)}\n- **2025-06-19** | notes/open — ${words('zqcontrapublic', 700)}\n`, { noEmbed: true } as never);
  await importFromContent(engine, OPEN_A, '---\ntitle: Open A\ntype: note\n---\n\nRowan revenue is zqcontraopena.\n', { noEmbed: true } as never);
  await importFromContent(engine, OPEN_B, '---\ntitle: Open B\ntype: note\n---\n\nRowan revenue is zqcontraopenb.\n', { noEmbed: true } as never);
  const chunksOf = async (slug: string) => (await engine.getChunkPage(slug, { sourceId: 'default', fromIndex: 0, limit: 50 })).chunks;
  const ledger = await chunksOf(LEDGER);
  const withBullet = ledger.find(c => c.chunk_text.includes(`| ${HIDDEN}`));
  const continuation = ledger.find(c => c.chunk_text.startsWith('zqcontrasecret') && !c.chunk_text.includes('zqcontrapublic'));
  const publicTail = ledger.find(c => c.chunk_text.startsWith('zqcontrapublic'));
  const openA = (await chunksOf(OPEN_A))[0]!;
  const openB = (await chunksOf(OPEN_B))[0]!;
  expect({ withBullet: !!withBullet, continuation: !!continuation, publicTail: !!publicTail && !SECRET.test(publicTail.chunk_text) })
    .toEqual({ withBullet: true, continuation: true, publicTail: true });
  const member = (slug: string, c: { id: number; chunk_text: string }) => ({ slug, chunk_id: c.id, take_id: null, take_row_num: null, source_tier: 'curated', holder: null,
    text: c.chunk_text, effective_date: null, effective_date_source: null });
  const pair = (name: string, a: ReturnType<typeof member>, b: ReturnType<typeof member>) => ({
    kind: 'cross_slug_chunks', a, b, combined_score: 1, verdict: 'contradiction', severity: 'high', axis: `${name} figure`, confidence: 0.9,
    resolution_kind: 'manual_review', resolution_command: '' });
  const findings = [
    pair('bullet', member(LEDGER, withBullet!), member(OPEN_B, openB)),
    pair('continuation', member(LEDGER, continuation!), member(OPEN_B, openB)),
    pair('publictail', member(LEDGER, publicTail!), member(OPEN_B, openB)),
    pair('open', member(OPEN_A, openA), member(OPEN_B, openB)),
  ];
  await engine.writeContradictionsRun({ run_id: 'experts-contradictions-run', judge_model: 'fixture', prompt_version: 'fixture', queries_evaluated: 1, queries_with_contradiction: 1,
    total_contradictions_flagged: findings.length, wilson_ci_lower: 0, wilson_ci_upper: 1, judge_errors_total: 0, cost_usd_total: 0, duration_ms: 1,
    source_tier_breakdown: {}, report_json: { per_query: [{ query: 'q', contradictions: findings }] } } as never);
  const remote = await ask(engine, 'find_contradictions', {}, alice);
  const local = await ask(engine, 'find_contradictions', {});
  if (backend === 'rust' && rustServedRequested() && remote.code === LIVE_CHUNKS_SERVED_STOP.code) {
    // The remote refusal carries no side text; the local caller still reads every finding.
    expect({ remoteLeaks: SECRET.test(JSON.stringify(remote)), local: local.contradictions.map((f: { axis: string }) => f.axis).sort() })
      .toEqual({ remoteLeaks: false, local: ['bullet figure', 'continuation figure', 'open figure', 'publictail figure'] });
    throw new MultiuserStopError(remote.code, String(remote.message));
  }
  const axes = (body: { contradictions: Array<{ axis: string }> }) => body.contradictions.map(f => f.axis).sort();
  const seen = { remote: axes(remote), remoteLeaks: SECRET.test(JSON.stringify(remote)), local: axes(local), localHasSecret: SECRET.test(JSON.stringify(local)) };
  expect(seen).toEqual({ remote: ['open figure', 'publictail figure'], remoteLeaks: false,
    local: ['bullet figure', 'continuation figure', 'open figure', 'publictail figure'], localHasSecret: true });
  return seen;
});
