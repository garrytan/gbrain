/**
 * `find_contradictions` re-reads each stored side live for a scoped reader (D9, scoped-read.ts) and drops a finding whose
 * side the reader cannot see. A local `--as <member>` preview runs with `remote: false`, so the op took it for the trusted
 * operator twice (Carbon MUST 3):
 *  - the bare command (`localSourceImplicit: true`, no source named) counted as unscoped and returned the stored report
 *    as it is, `visibility: private` page text included;
 *  - with a source named, the live re-read ran, but `readableChunks` (scoped-read.ts) skipped the hidden-citation cut for
 *    any `remote === false` caller, so a side that holds a citation bullet of a page the member cannot read came back.
 * Under --as both reads now cut what the member's own key cuts. Controls on every row: the remote member already gets
 * only the open pair; the trusted local caller still reads every finding; the open pair reaches every reader.
 *
 * Keyless: the contradiction report is a stored fixture row (no judge model).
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
import { openAsPreview } from '../../src/cli/as-preview.ts';
import { parityArms } from './harness.ts';
import { rustServedRequested } from './rust-arm.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());
/**
 * The served Rust arm refuses a remote member's find_contradictions (listLiveChunksByIds is not an owner-IPC hand read;
 * hidden-citation-experts-contradictions.test.ts pins that stop): that leg runs in process only.
 */
const REMOTE = !rustServedRequested();

const MEMBER = 'bob-example';
const HIDDEN = 'meetings/tamsin-as-private';
const PRIVATE = 'notes/tamsin-as-private-figures';
const LEDGER = 'notes/tamsin-as-ledger';
const OPEN_A = 'notes/tamsin-as-open-a';
const OPEN_B = 'notes/tamsin-as-open-b';
const SECRET = /zqtamsinsecret/;

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => resetGateway());

const words = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}`).join(' ');

async function seed(engine: BrainEngine): Promise<Caller> {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  await engine.putPage(HIDDEN, { type: 'meeting', title: 'Tamsin private', compiled_truth: 'Private.', timeline: '',
    frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } } as never);
  await importFromContent(engine, PRIVATE, `---\ntitle: Tamsin private figures\ntype: note\nvisibility: private\nreadable_by: [${FIXTURE_OWNER}]\n---\n\nTamsin revenue is zqtamsinsecretprivate.\n`, { noEmbed: true } as never);
  await importFromContent(engine, LEDGER, `---\ntitle: Tamsin ledger\ntype: note\nreadable_by: [${MEMBER}, ${FIXTURE_OWNER}]\n---\n\nPublic intro zqtamsinintro.\n\n`
    + `- **2025-06-18** | ${HIDDEN} — ${words('zqtamsinsecret', 40)}\n`, { noEmbed: true } as never);
  await importFromContent(engine, OPEN_A, '---\ntitle: Open A\ntype: note\n---\n\nTamsin revenue is zqtamsinopena.\n', { noEmbed: true } as never);
  await importFromContent(engine, OPEN_B, '---\ntitle: Open B\ntype: note\n---\n\nTamsin revenue is zqtamsinopenb.\n', { noEmbed: true } as never);
  const first = async (slug: string) => (await engine.getChunkPage(slug, { sourceId: 'default', fromIndex: 0, limit: 50 })).chunks;
  const bullet = (await first(LEDGER)).find(c => c.chunk_text.includes(`| ${HIDDEN}`))!;
  const member = (slug: string, c: { id: number; chunk_text: string }) => ({ slug, chunk_id: c.id, take_id: null, take_row_num: null, source_tier: 'curated', holder: null,
    text: c.chunk_text, effective_date: null, effective_date_source: null });
  const openB = member(OPEN_B, (await first(OPEN_B))[0]!);
  const pair = (name: string, a: ReturnType<typeof member>) => ({
    kind: 'cross_slug_chunks', a, b: openB, combined_score: 1, verdict: 'contradiction', severity: 'high', axis: `${name} figure`, confidence: 0.9,
    resolution_kind: 'manual_review', resolution_command: '' });
  const findings = [pair('bullet', member(LEDGER, bullet)), pair('private', member(PRIVATE, (await first(PRIVATE))[0]!)), pair('open', member(OPEN_A, (await first(OPEN_A))[0]!))];
  await engine.writeContradictionsRun({ run_id: 'as-preview-contradictions-run', judge_model: 'fixture', prompt_version: 'fixture', queries_evaluated: 1, queries_with_contradiction: 1,
    total_contradictions_flagged: findings.length, wilson_ci_lower: 0, wilson_ci_upper: 1, judge_errors_total: 0, cost_usd_total: 0, duration_ms: 1,
    source_tier_breakdown: {}, report_json: { per_query: [{ query: 'q', contradictions: findings }] } } as never);
  await addMember(engine, MEMBER);
  const minted = await mintLegacyToken(engine, { name: 'tamsin-as-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
  return { token: '', clientId: 'tamsin-as-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

type Out = { content: Array<{ text: string }> };
type Local = { localSourceImplicit?: true };
const parse = (out: Out) => JSON.parse(out.content[0]!.text) as { contradictions?: Array<{ axis: string }> };

async function call(engine: BrainEngine, auth?: Caller, local: Local = {}) {
  return parse(await dispatchToolCall(engine, 'find_contradictions', {}, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default', ...local }) as Out);
}

/** The operator's local `--as <member>` preview, composed as src/cli/main.ts composes it. */
async function asCall(engine: BrainEngine, local: Local) {
  const preview = await openAsPreview(engine, MEMBER, 'find_contradictions', true);
  return parse(await preview.run(() => dispatchToolCall(engine, 'find_contradictions', {}, preview.context({ remote: false, sourceId: 'default', ...local }) as never)) as Out);
}

const view = (body: { contradictions?: Array<{ axis: string }> }) =>
  ({ axes: (body.contradictions ?? []).map(f => f.axis).sort(), secret: SECRET.test(JSON.stringify(body)) });

async function fourWays(engine: BrainEngine, local: Local) {
  const bob = await seed(engine);
  const as = view(await asCall(engine, local));
  return { remote: REMOTE ? view(await call(engine, bob)) : as, as, local: view(await call(engine, undefined, local)) };
}

const OPEN_ONLY = { axes: ['open figure'], secret: false };
const ALL = { axes: ['bullet figure', 'open figure', 'private figure'], secret: true };

parityTest('find_contradictions: a bare --as preview (no source named) returns no private side, as the remote member does', {
  methods: ['putPage', 'writeContradictionsRun', 'loadContradictionsTrend', 'getChunkPage'],
}, async engine => {
  const seen = await fourWays(engine, { localSourceImplicit: true });
  expect(seen).toEqual({ remote: OPEN_ONLY, as: OPEN_ONLY, local: ALL });
  return seen;
});

parityTest('find_contradictions: a --as preview with a source named returns no side that holds a hidden citation bullet, as the remote member does', {
  methods: ['putPage', 'writeContradictionsRun', 'loadContradictionsTrend', 'getChunkPage'],
}, async engine => {
  const seen = await fourWays(engine, {});
  expect(seen).toEqual({ remote: OPEN_ONLY, as: OPEN_ONLY, local: ALL });
  return seen;
});
