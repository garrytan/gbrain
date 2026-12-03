/**
 * BrainEngine parity — a member's write onto a page it cannot read, through `gbrain serve --http` (every write tool that
 * names a page and checks, before it writes, whether that page exists).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a member's key (a member that is not the brain owner) calls each write tool on the owner's private page
 *    and on a slug that has no page. The call on the private page is refused and changes nothing: the page text, its
 *    tags, timeline, links, raw data, ontology and takes are as they were, and no page appears. The refusal is the one
 *    PGLite gives; the case also records, per tool, whether the private page and the missing slug are refused alike
 *    (`alike`), so a change that makes a private page answer differently from today shows up as a parity failure.
 *    Every engine arm gives the same answers.
 *  - Regression: on a Rust brain the in-process read that a write tool runs before it writes (does this page exist?)
 *    went through the member's privacy filter, so a private page read as "no page": a tool that may create the page
 *    (ontology_propose) wrote onto it. A write that checks existence must refuse a hidden page, not take it for a create.
 *  - Why existing coverage misses it: the member-read tests (rust-host-member-reads) only read; the write parity cases
 *    use a readable page or the owner's key.
 *  - Seam: none. Pages and keys are written through typed members; each call goes through the real bearer check and
 *    the tool dispatch.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MEMBER_KEY_SERVED_STOP, parityArms, resetArm, stopOnMemberKeyRefusal } from './harness.ts';
import { bindKey } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { callTool, startServeHttp } from '../helpers/live-mcp-servers.ts';
import { hashToken } from '../../src/core/utils.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { setOwner } from '../../src/core/access/owner.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { GBrainOAuthProvider } from '../../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../../src/core/sql-query.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import type { AuthInfo } from '../../src/core/ops/contract.ts';

const { parityTest, arms } = parityArms(testBackends());

const HIDDEN = 'people/jo-example';
const OPEN = 'people/ann-example';
const MISSING = 'people/nobody-example';
const KEY = 'tok-hidden-writer';
const SECRET_TEXT = 'Jo Example private ledger text';

const put = (engine: BrainEngine, slug: string, frontmatter: Record<string, unknown> = {}) =>
  engine.putPage(slug, { type: 'person' as never, title: slug, compiled_truth: slug === HIDDEN ? SECRET_TEXT : `About ${slug}.`, timeline: '', frontmatter });

async function memberKey(engine: BrainEngine): Promise<void> {
  await engine.insertAccessToken({
    name: `writer-${KEY}`, token_hash: hashToken(KEY), scopes: ['read', 'write'], permissions: {}, source_grant: 'default',
    source_id: null, federated_read: null, allowed_operations: null, takes_holders: null,
  } as never);
  // A member that is not the owner, on every arm (the owner's key reads private pages).
  await bindKey(engine, { token: `writer-${KEY}` }, 'member');
}

type Reply = { ok: true; answer: string } | { ok: false; code: string };

/** One tools/call as the caller sees it: success, or the refusal's code and message. */
async function call(base: string, tool: string, args: Record<string, unknown>): Promise<Reply> {
  const result = await callTool(base, KEY, tool, { ...args, _meta: { hot_memory: 'off' } });
  const text = result.content[0]?.text ?? '';
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* plain text */ }
  if (result.isError) stopOnMemberKeyRefusal(text); // the served front refuses a member's key by design: the case stops here on the served arm
  if (result.isError) return { ok: false, code: String(body?.code ?? body?.error?.code ?? body?.error ?? text).slice(0, 120) };
  return { ok: true, answer: JSON.stringify({ status: body?.status, removed: body?.removed }) };
}

/** Everything a write tool could change on or around the hidden page. */
async function held(engine: BrainEngine): Promise<unknown> {
  const page = await engine.getPage(HIDDEN, { includeDeleted: true });
  return {
    page: page && { text: page.compiled_truth, timeline: page.timeline, frontmatter: page.frontmatter, deleted: page.deleted_at ?? null, updated: String(page.updated_at) },
    tags: await engine.getTags(HIDDEN),
    links: (await engine.getLinks(HIDDEN)).map(l => `${l.from_slug}>${l.to_slug}:${l.link_type}`),
    backlinks: (await engine.getBacklinks(HIDDEN)).map(l => `${l.from_slug}>${l.to_slug}:${l.link_type}`),
    openLinks: (await engine.getLinks(OPEN)).map(l => `${l.from_slug}>${l.to_slug}:${l.link_type}`),
    raw: await engine.getRawData(HIDDEN),
    ontology: await engine.getOntology(HIDDEN, { asof: '2031-01-01' }),
    takes: await engine.listTakes({ page_slug: HIDDEN } as never),
    slugs: [...(await engine.getAllSlugs())].sort(),
  };
}

const untouched = async (engine: BrainEngine): Promise<void> => {
  expect((await engine.getPage(HIDDEN))?.compiled_truth).toBe(SECRET_TEXT);
  expect((await engine.getOntology(HIDDEN, { asof: '2031-01-01' })).length).toBe(0);
};

/** Each write tool, called on a page by slug. `page` is the slug the call names. */
const TOOLS: Array<{ name: string; tool: string; noop?: boolean; args: (page: string) => Record<string, unknown> }> = [
  { name: 'ontology_propose', tool: 'ontology_propose', args: page => ({ entity: page, dimension: 'role', value: 'founder', visibility: 'world' }) },
  { name: 'put_page over the page', tool: 'put_page', args: page => ({ slug: page, request_id: randomUUID(), content: `---\ntype: person\ntitle: ${page}\n---\n\nOverwritten by a member.\n` }) },
  { name: 'put_page over the page with a revision', tool: 'put_page', args: page => ({ slug: page, request_id: randomUUID(), expected_revision: 'stale', content: `---\ntype: person\ntitle: ${page}\n---\n\nOverwritten by a member.\n` }) },
  { name: 'add_link from the page', tool: 'add_link', args: page => ({ from: page, to: OPEN, link_type: 'mentions', request_id: randomUUID() }) },
  { name: 'add_link to the page', tool: 'add_link', args: page => ({ from: OPEN, to: page, link_type: 'mentions', request_id: randomUUID() }) },
  { name: 'remove_link from the page', tool: 'remove_link', noop: true, args: page => ({ from: page, to: OPEN, request_id: randomUUID() }) },
  { name: 'add_timeline_entry', tool: 'add_timeline_entry', args: page => ({ slug: page, date: '2026-01-02', summary: 'A member note', request_id: randomUUID() }) },
  { name: 'put_raw_data', tool: 'put_raw_data', args: page => ({ slug: page, source: 'crustdata', data: { note: 'member' } }) },
  { name: 'add_tag', tool: 'add_tag', args: page => ({ slug: page, tag: 'member-tag' }) },
  { name: 'remove_tag', tool: 'remove_tag', args: page => ({ slug: page, tag: 'member-tag' }) },
  { name: 'append_page', tool: 'append_page', args: page => ({ slug: page, text: 'Appended by a member.', request_id: randomUUID() }) },
  { name: 'edit_page', tool: 'edit_page', args: page => ({ slug: page, expected_revision: 'stale', edits: [{ old_text: 'About', new_text: 'Edited' }], request_id: randomUUID() }) },
  { name: 'delete_page', tool: 'delete_page', args: page => ({ slug: page, force: true, request_id: randomUUID() }) },
  { name: 'restore_page', tool: 'restore_page', args: page => ({ slug: page, request_id: randomUUID() }) },
  { name: 'takes_add', tool: 'takes_add', args: page => ({ slug: page, claim: 'A member take', kind: 'take', holder: 'world', weight: 0.5, request_id: randomUUID() }) },
];

describe('a member\'s write tools on a private page', () => {
  for (const { name, tool, args, noop } of TOOLS) {
    parityTest(`${name} on a private page the member cannot read ${noop ? 'removes nothing, as for a missing page,' : 'is refused'} and changes nothing`, {
      rustMultiuserStop: MEMBER_KEY_SERVED_STOP(untouched),
      methods: ['putPage', 'insertAccessToken', 'getPage', 'getTags', 'getLinks', 'getBacklinks', 'getRawData', 'getOntology', 'listTakes', 'getAllSlugs'], timeout: 120_000,
    }, async (engine) => {
      await put(engine, HIDDEN, { visibility: 'private' });
      await put(engine, OPEN);
      await memberKey(engine);
      const live = await startServeHttp(engine, { surface: 'full' });
      try {
        const before = await held(engine);
        const onHidden = await call(live.base, tool, args(HIDDEN));
        const after = await held(engine);
        // Not vacuous: the same call on a slug with no page is judged on the same arm, and the owner's page text is intact.
        const onMissing = await call(live.base, tool, args(MISSING));
        // remove_link answers a hidden page as it answers a missing one: success with nothing removed.
        if (noop) expect(onHidden).toEqual({ ok: true, answer: JSON.stringify({ status: 'ok', removed: 0 }) });
        else expect(onHidden.ok).toBe(false);
        expect(after).toEqual(before);
        expect((after as { page: { text: string } }).page.text).toBe(SECRET_TEXT);
        return { tool: name, onHidden, onMissingRefused: !onMissing.ok, alike: JSON.stringify(onHidden) === JSON.stringify(onMissing) };
      } finally {
        await live.close();
      }
    });
  }
});

test('on a single-user brain whose operator shows private pages to remote callers, a non-owner key\'s get_page returns the private page, as on PGLite', async () => {
  let ran = 0;
  for (const arm of arms()) {
    // A multi-user Rust brain never shows a member another person's private page, whatever the operator setting says
    // (test/rust-host-member-reads.serial.test.ts); this case is for the single-user brain.
    if (arm.backend === 'rust' && (arm.engine as unknown as { multiuser?: boolean }).multiuser === true) continue;
    await resetArm(arm);
    const { engine } = arm;
    await addMember(engine, 'alice-example');
    await setOwner(engine, 'alice-example');
    await addMember(engine, 'bob-example');
    await put(engine, HIDDEN, { visibility: 'private' });
    await engine.setConfig('search.remote_private_pages', 'visible');
    const minted = await mintLegacyToken(engine, { name: 'bob-key', scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: ['default'] });
    await bindCredential(engine, { kind: 'token', id: minted.id }, { member: 'bob-example' });
    const auth = await new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), engine }).verifyAccessToken(minted.token) as unknown as AuthInfo;
    const out = await dispatchToolCall(engine, 'get_page', { slug: HIDDEN }, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'], surfaceCeiling: 'full' } as never)
      .catch((e: { code?: string }) => ({ isError: true, content: [{ text: JSON.stringify({ code: e.code ?? 'thrown' }) }] }));
    expect({ backend: arm.backend, refused: out.isError === true, showsText: out.content.map(c => c.text).join('').includes(SECRET_TEXT) })
      .toEqual({ backend: arm.backend, refused: false, showsText: true });
    ran++;
  }
  expect(ran).toBeGreaterThan(0);
}, 120_000);
