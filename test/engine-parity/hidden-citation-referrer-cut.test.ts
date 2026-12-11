/**
 * A referrer's preview is read from the first 4000 characters of its body. When a long takes fence fills most of
 * that window and a hidden citation bullet `- **DATE** | <slug> — text` follows it, the 4000-character read can end inside the
 * bullet's header, before its ` — `. The cited slug is then no complete source, so the citation filter cannot tell the
 * bullet is hidden, and the preview (which strips the fence) starts with the cut header. A remote reader and an operator's
 * `--as <member>` preview must never get that header: it names a page the reader cannot read.
 * Controls: a long body whose last line is plain text keeps it, and the trusted local caller still reads the header.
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
const ENTITY = 'people/tamsin-example';
const HIDDEN = 'meetings/zqcutheader-private-sync';
const SECRET = 'zqcutsecret';
const BEGIN = '<!--- gbrain:takes:begin -->';
const END = '<!--- gbrain:takes:end -->';
const CAP = 4000;

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

async function member(engine: BrainEngine): Promise<Caller> {
  await addMember(engine, ALICE);
  const minted = await mintLegacyToken(engine, { name: 'tamsin-cut-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: ALICE });
  return { token: '', clientId: 'tamsin-cut-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: ALICE, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

/** A body whose first `CAP` characters end `extra` characters before the end of the cited slug: a takes fence, then the hidden bullet. */
function cutBody(extra: number): string {
  const header = `- **2025-06-18** | ${HIDDEN}`;
  const bullet = `${header} — ${SECRET} remark`;
  const fixed = `${BEGIN}\n\n${END}\n`;
  // The fence's filler brings the bullet's header to the cap: CAP - (fence + header chars kept) = filler length.
  const keep = header.length - extra;
  const filler = 'x'.repeat(CAP - fixed.length - keep);
  return `${BEGIN}\n${filler}\n${END}\n${bullet}\n\nZqtamsintail words after the bullet.\n`;
}

async function seed(engine: BrainEngine): Promise<Caller> {
  await engine.putPage(HIDDEN, { type: 'meeting', title: 'Cut header private', compiled_truth: 'Private.', timeline: '',
    frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } } as never);
  await engine.putPage(ENTITY, { type: 'person', title: 'Tamsin Example', compiled_truth: 'Tamsin Example keeps the ledger.', timeline: '', frontmatter: {} } as never);
  const pages: Array<[string, string]> = [
    ['notes/tamsin-cut-at-slug', cutBody(0)],
    ['notes/tamsin-cut-in-slug', cutBody(12)],
    ['notes/tamsin-plain-tail', `${BEGIN}\n${'x'.repeat(3900)}\n${END}\nZqtamsinplaintail words fill the cap and run well past it ${'y'.repeat(300)}\n`],
  ];
  for (const [slug, body] of pages) {
    await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: body, timeline: '', frontmatter: {} } as never);
  }
  await engine.addLinksBatch(pages.map(([slug]) => ({ from_slug: slug, to_slug: ENTITY, link_type: 'mentions', context: '', link_source: 'manual', from_source_id: 'default', to_source_id: 'default' })));
  return member(engine);
}

type Mode = 'remote' | 'as' | 'local';

async function previews(engine: BrainEngine, mode: Mode, auth: Caller): Promise<Record<string, string>> {
  // The same preview the CLI opens for `--as <member>`.
  const preview = mode === 'as' ? await openAsPreview(engine, ALICE, 'get_backlinks', true) : null;
  // The CLI runs the handler under a context the preview builds (applyRemoteReadPolicy on, remote false).
  const viaPreview = async () => {
    const params = { slug: ENTITY, group: 'page' };
    const ctx = preview!.context(buildOperationContext(engine, params, { remote: false, sourceId: 'default' }), params);
    return await operationsByName.get_backlinks!.handler(ctx, params) as { rows: Array<{ slug: string; preview: string }> };
  };
  const run = async () => {
    const out = await dispatchToolCall(engine, 'get_backlinks', { slug: ENTITY, group: 'page' },
      mode === 'remote' ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
        : { remote: false, sourceId: 'default' });
    // The reply is the JSON object, then any notices on later lines.
    return JSON.parse(out.content.map(c => c.text).join('\n').split('\n')[0]!) as { rows: Array<{ slug: string; preview: string }> };
  };
  const got = preview ? await preview.run(viaPreview) : await run();
  return Object.fromEntries(got.rows.map(r => [r.slug, r.preview]));
}

for (const mode of ['remote', 'as'] as const) {
  parityTest(`a ${mode === 'remote' ? 'remote member' : 'local --as preview'} gets no cut bullet header in a referrer preview when a long takes fence fills the 4000 characters before it`, {
    methods: ['putPage', 'addLinksBatch', 'readReferrerPageDetails'],
  }, async engine => {
    const alice = await seed(engine);
    const got = await previews(engine, mode, alice);
    const all = Object.values(got).join('\n');
    const seen = { leaksSlug: all.includes('zqcutheader'), leaksDate: all.includes('2025-06-18'), plainTail: (got['notes/tamsin-plain-tail'] ?? '').includes('Zqtamsinplaintail'), rows: Object.keys(got).length };
    expect(seen).toEqual({ leaksSlug: false, leaksDate: false, plainTail: true, rows: 3 });
    return seen;
  });
}

parityTest('control: the trusted local caller still reads the cut header in a referrer preview', {
  methods: ['putPage', 'addLinksBatch', 'readReferrerPageDetails'],
}, async engine => {
  const alice = await seed(engine);
  const got = await previews(engine, 'local', alice);
  const seen = { atSlug: (got['notes/tamsin-cut-at-slug'] ?? '').includes('zqcutheader'), inSlug: (got['notes/tamsin-cut-in-slug'] ?? '').includes('| meetings/zqcutheader'), rows: Object.keys(got).length };
  expect(seen).toEqual({ atSlug: true, inSlug: true, rows: 3 });
  return seen;
});
