/**
 * A whole-body get_page (body:'full') of a page stored in segments is refused for every caller. A remote member is
 * refused first with permission_denied (hidden_source_blocks) when the page holds a citation bullet `- **DATE** | <slug>`
 * of a page the member cannot read (ops/pages.ts), and otherwise told the size of its read projection, never the stored
 * body size. A local `--as <member>` preview runs with `remote` false, so it skipped that check and was told the stored
 * byte count, which counts the hidden bullet: an oracle on the hidden text's length. Under --as the refusal is now the
 * remote member's. On a clean page the preview's byte count equals the remote member's (a control here: with no held
 * row the projection is the stored body).
 * Controls: the remote member already gets this; the trusted local caller still gets page_body_segmented with the stored
 * size.
 */
import { afterAll, afterEach, expect } from 'bun:test';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { readPageBodyPolicy } from '../../src/core/page-body/limits.ts';
import { importStreamedMarkdownFile } from '../../src/core/page-body/streamed-import.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { conversationBody } from '../helpers/conversation-page.ts';
import { openAsPreview } from '../../src/cli/as-preview.ts';
import { parityArms } from './harness.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const dir = mkdtempSync(join(tmpdir(), 'gbrain-parity-as-segmented-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const MEMBER = 'bob-example';
const HIDDEN = 'meetings/hazel-as-private';
const CITING = 'notes/hazel-as-citing';
const CLEAN = 'notes/hazel-as-clean';
const SECRET = 'zqhazelassecret';

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => resetGateway());

async function streamed(engine: BrainEngine, backend: string, slug: string, body: string): Promise<string> {
  const file = join(dir, `${backend}-${slug.replaceAll('/', '-')}-${Date.now()}.md`);
  writeFileSync(file, `---\ntype: note\ntitle: ${slug}\n---\n\n${body}\n`);
  return (await importStreamedMarkdownFile(engine, file, `${slug}.md`, { noEmbed: true }, statSync(file), await readPageBodyPolicy(engine))).status;
}

async function seed(engine: BrainEngine, backend: string): Promise<Caller> {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  await engine.setConfig('pages.segmented_storage', 'on');
  await engine.putPage(HIDDEN, { type: 'meeting', title: 'Hazel as private', compiled_truth: 'Private.', timeline: '',
    frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } } as never);
  expect(await streamed(engine, backend, CITING, `Open segmented page.\n\n- **2025-06-18** | ${HIDDEN} — ${SECRET} remark\n\n${conversationBody(256 * 1024, { seed: 11 })}`)).toBe('imported');
  expect(await streamed(engine, backend, CLEAN, `Clean segmented page.\n\n${conversationBody(256 * 1024, { seed: 12 })}`)).toBe('imported');
  await addMember(engine, MEMBER);
  const minted = await mintLegacyToken(engine, { name: 'hazel-as-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
  return { token: '', clientId: 'hazel-as-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

type Out = { isError?: boolean; content: Array<{ text: string }> };
/** The refusal's code, whether it names hidden_source_blocks, the byte count its message states, and any leak. */
const view = (out: Out) => {
  const text = out.content.map(c => c.text).join('\n');
  let body: Record<string, any> = {};
  try { body = JSON.parse(out.content[0]!.text); } catch { /* a plain-text answer */ }
  const bytes = /(\d+)-byte body/.exec(String(body.message ?? text))?.[1];
  return { isError: out.isError === true, code: body.code ?? body.error ?? null, hiddenBlocks: text.includes('hidden_source_blocks'),
    bytes: bytes === undefined ? null : Number(bytes), leak: text.includes(SECRET) };
};

async function call(engine: BrainEngine, params: Record<string, unknown>, auth?: Caller) {
  return view(await dispatchToolCall(engine, 'get_page', params, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' }) as Out);
}

async function asCall(engine: BrainEngine, params: Record<string, unknown>) {
  const preview = await openAsPreview(engine, MEMBER, 'get_page', true);
  return view(await preview.run(() => dispatchToolCall(engine, 'get_page', { ...params }, preview.context({ remote: false, sourceId: 'default' }) as never)) as Out);
}

parityTest('get_page body full of a segmented page: a --as preview is refused as a remote member is, with no stored byte count', {
  methods: ['setConfig', 'readSegmentedPageHead'],
  timeout: 600_000,
}, async (engine: BrainEngine, backend: string) => {
  const bob = await seed(engine, backend);
  const citing = { slug: CITING, body: 'full' };
  const clean = { slug: CLEAN, body: 'full' };
  const seen = {
    citing: { remote: await call(engine, citing, bob), as: await asCall(engine, citing), local: await call(engine, citing) },
    clean: { remote: await call(engine, clean, bob), as: await asCall(engine, clean), local: await call(engine, clean) },
  };
  // The citing page: the preview gets the remote member's refusal, which states no size.
  expect({ remote: seen.citing.remote, as: seen.citing.as }).toEqual({
    remote: { isError: true, code: 'permission_denied', hiddenBlocks: true, bytes: null, leak: false },
    as: { isError: true, code: 'permission_denied', hiddenBlocks: true, bytes: null, leak: false } });
  expect(seen.citing.local).toMatchObject({ isError: true, code: 'page_body_segmented', hiddenBlocks: false, leak: false });
  // The clean page: the preview is told the read projection's size, as the remote member is.
  expect(seen.clean.as).toMatchObject({ isError: true, code: 'page_body_segmented', hiddenBlocks: false, leak: false });
  expect(seen.clean.as.bytes).toBe(seen.clean.remote.bytes);
  expect(seen.clean.local).toMatchObject({ isError: true, code: 'page_body_segmented' });
  return seen;
});
