/**
 * search_exact, get_chunks, get_versions (include_body) and find_experts filter hidden citation bullets on the caller's
 * `remote` flag; a local `--as <member>` preview runs with that flag false, so it read them as the trusted operator does.
 * A dated bullet `- **DATE** | <slug> — text` citing a page the member cannot read now stays out of each under --as, as it
 * does for the remote member: search_exact finds no hit for a phrase only that bullet holds, get_chunks and the version
 * body leave the bullet out, and find_experts returns no entity whose only match is that bullet.
 * Controls on every row: the remote member already gets this; the trusted local caller still reads the bullet; the
 * public line beside it reaches every reader.
 *
 * Keyless: the embedder is unconfigured, so find_experts runs on keyword search.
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
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { rustServedRequested } from './rust-arm.ts';

const { parityTest } = parityArms(testBackends());

const MEMBER = 'bob-example';
const HIDDEN = 'meetings/wren-as-private';
const PAGE = 'people/wren-as-example';
const SECRET = 'zqwrenassecret';
const PUBLIC = 'Zqwrenaspublic';

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => resetGateway());

async function seed(engine: BrainEngine, opts: { version?: boolean } = {}): Promise<Caller> {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  await engine.putPage(HIDDEN, { type: 'meeting', title: 'Wren as private', compiled_truth: 'Private.', timeline: '',
    frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } } as never);
  await importFromContent(engine, PAGE, `---\ntitle: Wren As Example\ntype: person\n---\n\n${PUBLIC} keeps the ledger.\n\n- **2025-06-18** | ${HIDDEN} — ${SECRET} remark\n`, { noEmbed: true } as never);
  if (opts.version) {
    // The snapshot holds the bullet; the live page no longer does.
    await engine.createVersion(PAGE);
    await importFromContent(engine, PAGE, `---\ntitle: Wren As Example\ntype: person\n---\n\n${PUBLIC} keeps the ledger, updated.\n`, { noEmbed: true } as never);
  }
  await addMember(engine, MEMBER);
  const minted = await mintLegacyToken(engine, { name: 'wren-as-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
  return { token: '', clientId: 'wren-as-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

type Out = { content: Array<{ text: string }> };
/** Every block of the reply, the first (the op's JSON result) apart from the notices after it. */
const text = (out: Out) => out.content.map(c => c.text).join('\n\u0000');

async function call(engine: BrainEngine, tool: string, params: Record<string, unknown>, auth?: Caller): Promise<string> {
  return text(await dispatchToolCall(engine, tool, params, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' }) as Out);
}

/** The operator's local `--as <member>` preview of one read op, composed as src/cli/main.ts composes it. */
async function asCall(engine: BrainEngine, tool: string, params: Record<string, unknown>): Promise<string> {
  const preview = await openAsPreview(engine, MEMBER, tool, true);
  return text(await preview.run(() => dispatchToolCall(engine, tool, { ...params }, preview.context({ remote: false, sourceId: 'default' }) as never)) as Out);
}

const first = (out: string) => JSON.parse(out.split('\n\u0000')[0]!);
const exactHits = (out: string) => (first(out).matches as Array<{ slug: string }>).map(m => m.slug);
const expertSlugs = (out: string) => (first(out) as Array<{ slug: string }>).map(r => r.slug);
const leaks = (out: string) => ({ hidden: out.includes(SECRET) || out.includes(HIDDEN), open: out.includes(PUBLIC) });


parityTest('search_exact: a --as preview finds no hit for a phrase only a hidden citation bullet holds, as a remote member does', { methods: ['putPage'] }, async engine => {
  const bob = await seed(engine);
  const hidden = { phrase: SECRET };
  const open = { phrase: PUBLIC };
  const seen = {
    hidden: { remote: exactHits(await call(engine, 'search_exact', hidden, bob)), as: exactHits(await asCall(engine, 'search_exact', hidden)), local: exactHits(await call(engine, 'search_exact', hidden)) },
    open: { remote: exactHits(await call(engine, 'search_exact', open, bob)), as: exactHits(await asCall(engine, 'search_exact', open)), local: exactHits(await call(engine, 'search_exact', open)) },
  };
  expect(seen).toEqual({ hidden: { remote: [], as: [], local: [PAGE] }, open: { remote: [PAGE], as: [PAGE], local: [PAGE] } });
  // The public phrase's snippet carries no hidden bullet text either.
  const snippet = { remote: leaks(await call(engine, 'search_exact', open, bob)).hidden, as: leaks(await asCall(engine, 'search_exact', open)).hidden };
  expect(snippet).toEqual({ remote: false, as: false });
  return { ...seen, snippet };
});

parityTest('get_chunks: a --as preview gets no hidden citation bullet in chunk text, as a remote member does', { methods: ['putPage', 'getChunkPage'] }, async engine => {
  const bob = await seed(engine);
  const params = { slug: PAGE };
  const seen = { remote: leaks(await call(engine, 'get_chunks', params, bob)), as: leaks(await asCall(engine, 'get_chunks', params)), local: leaks(await call(engine, 'get_chunks', params)) };
  expect(seen).toEqual({ remote: { hidden: false, open: true }, as: { hidden: false, open: true }, local: { hidden: true, open: true } });
  return seen;
});

parityTest('get_versions include_body: a --as preview gets no hidden citation bullet in a version body, as a remote member does', { methods: ['putPage', 'createVersion'] }, async engine => {
  const bob = await seed(engine, { version: true });
  const params = { slug: PAGE, include_body: true };
  // A served Rust arm refuses a remote member's version body read (it fails closed), as
  // hidden-citation-as-preview-reads.test.ts notes for segmented reads: the remote way is asked only in process there.
  const remote = !rustServedRequested();
  const seen = { ...(remote ? { remote: leaks(await call(engine, 'get_versions', params, bob)) } : {}), as: leaks(await asCall(engine, 'get_versions', params)), local: leaks(await call(engine, 'get_versions', params)) };
  expect(seen).toEqual({ ...(remote ? { remote: { hidden: false, open: true } } : {}), as: { hidden: false, open: true }, local: { hidden: true, open: true } });
  return seen;
});

parityTest('find_experts: a --as preview returns no entity whose only match is a hidden citation bullet, as a remote member does', { methods: ['putPage'] }, async engine => {
  const bob = await seed(engine);
  const hidden = { topic: SECRET };
  const seen = { remote: expertSlugs(await call(engine, 'find_experts', hidden, bob)), as: expertSlugs(await asCall(engine, 'find_experts', hidden)), local: expertSlugs(await call(engine, 'find_experts', hidden)) };
  expect(seen).toEqual({ remote: [], as: [], local: [PAGE] });
  return seen;
});
