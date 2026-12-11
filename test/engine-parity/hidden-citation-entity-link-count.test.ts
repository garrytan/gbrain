/**
 * find_conflicts reads the entity page plus the pages that name it or link to it, and reports how many pages it scanned.
 * A page whose only link to the entity sits inside a dated bullet `- **DATE** | <slug> — text` citing a page the reader
 * cannot read must not count: its bullet is taken out of the reader's text, so counting the page tells the reader that a
 * hidden bullet linked to the entity. This holds for a remote member and for an operator's `--as <member>` preview.
 * Controls: a page with a visible mention still counts, a page whose bullet and visible text both mention the entity
 * still counts, and the trusted local caller counts every page.
 */
import { expect } from 'bun:test';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { openAsPreview } from '../../src/cli/as-preview.ts';
import { buildOperationContext, dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { operationsByName } from '../../src/core/operations.ts';
import { parityArms } from './harness.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const ALICE = 'alice-example';
const ENTITY = 'companies/vale-example';
const HIDDEN = 'meetings/vale-linkcount-private';
const SECRET = 'zqvalelinksecret';
const BULLET = `- **2025-06-18** | ${HIDDEN} — Met [Vale Example](${ENTITY}) about ${SECRET}`;

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

async function member(engine: BrainEngine): Promise<Caller> {
  await addMember(engine, ALICE);
  const minted = await mintLegacyToken(engine, { name: 'vale-linkcount-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: ALICE });
  return { token: '', clientId: 'vale-linkcount-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: ALICE, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

const LINKED_ONLY_IN_BULLET = 'notes/vale-linked-in-bullet';
const VISIBLE = 'notes/vale-visible-mention';
const BOTH = 'notes/vale-bullet-and-mention';

async function seed(engine: BrainEngine): Promise<Caller> {
  await engine.putPage(HIDDEN, { type: 'meeting', title: 'Vale private', compiled_truth: 'Private.', timeline: '',
    frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } } as never);
  await engine.putPage(ENTITY, { type: 'company', title: 'Vale Example', compiled_truth: 'Vale Example builds widgets.', timeline: '', frontmatter: {} } as never);
  const pages: Array<[string, string]> = [
    [LINKED_ONLY_IN_BULLET, `Weekly recap.\n\n${BULLET}\n`],
    [VISIBLE, 'Vale Example announced a partnership.'],
    [BOTH, `Vale Example hired a chief of staff.\n\n${BULLET}\n`],
  ];
  for (const [slug, body] of pages) await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: body, timeline: '', frontmatter: {} } as never);
  await engine.addLinksBatch(pages.map(([slug]) => ({ from_slug: slug, to_slug: ENTITY, link_type: 'mentions', context: '', link_source: 'manual', from_source_id: 'default', to_source_id: 'default' })));
  return member(engine);
}

type Mode = 'remote' | 'as' | 'local';

async function conflicts(engine: BrainEngine, mode: Mode, auth: Caller) {
  // The same preview the CLI opens for `--as <member>`.
  const preview = mode === 'as' ? await openAsPreview(engine, ALICE, 'find_conflicts', true) : null;
  // The CLI runs the handler under a context the preview builds (applyRemoteReadPolicy on, remote false).
  const viaPreview = async () => {
    const params = { slug: ENTITY };
    const ctx = preview!.context(buildOperationContext(engine, params, { remote: false, sourceId: 'default' }), params);
    return JSON.stringify(await operationsByName.find_conflicts!.handler(ctx, params));
  };
  const run = async () => {
    const out = await dispatchToolCall(engine, 'find_conflicts', { slug: ENTITY },
      mode === 'remote' ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
        : { remote: false, sourceId: 'default' });
    return out.content.map(c => c.text).join('\n');
  };
  const text = preview ? await preview.run(viaPreview) : await run();
  // A brain whose engine has no raw SQL answers with a typed refusal; surface it as the error it is.
  if (text.startsWith('{\n')) {
    const refusal = JSON.parse(text) as { code?: string; message?: string; reason?: string };
    throw Object.assign(new Error(refusal.message ?? 'refused'), { code: refusal.code, reason: refusal.reason });
  }
  const parsed = JSON.parse(text.split('\n')[0]!) as { scanned: { pages: number } };
  return { pages: parsed.scanned.pages, secret: text.includes(SECRET) };
}

for (const mode of ['remote', 'as'] as const) {
  parityTest(`find_conflicts does not count a page linked to the entity only inside a hidden bullet for a ${mode === 'remote' ? 'remote member' : 'local --as preview'}`, {
    methods: ['putPage', 'addLinksBatch', 'executeRaw'],
  }, async engine => {
    const alice = await seed(engine);
    const seen = await conflicts(engine, mode, alice);
    // The entity page, the page with a visible mention, and the page whose visible text names the entity.
    expect(seen).toEqual({ pages: 3, secret: false });
    return seen;
  });
}

parityTest('control: the trusted local caller counts every page, including the one linked only inside the bullet', {
  methods: ['putPage', 'addLinksBatch', 'executeRaw'],
}, async engine => {
  const alice = await seed(engine);
  const seen = await conflicts(engine, 'local', alice);
  expect(seen.pages).toBe(4);
  return seen;
});
