/**
 * A segmented page's bytes hold inline `[Source: …]` citations too: the streamed
 * source scan (`streamCitationSources`, behind `segmentedDocHidden`) must name
 * them. Today it reads only the dated-bullet grammar, so a segmented page whose
 * inline citation quotes a page this caller cannot read scans as clean and the
 * read surface delivers its raw bytes — the paragraph and the hidden slug —
 * unfiltered, the same leak `filterSourceBlocks` closes for inline pages.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { createSegmentedPage } from './helpers/segmented-page.ts';
import { streamCitationSources } from '../src/core/timeline-source-blocks.ts';

const OWNER = 'seg-owner', READER = 'seg-reader', UNLISTED = 'seg-unlisted';
const HIDDEN = 'notes/seg-inline-private-source';
const SEG_PARENT = 'people/seg-inline-citation-parent';
const SECRET = 'canary-segmented-inline-secret';

const BODY = `Public intro.\n\nThis is ${SECRET} detail. [Source: ${HIDDEN}, 2026-12-01]\n\npublic overflow witness\n`;

type Auth = { token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] }; scopes: string[]; sourceId: string; allowedSources: string[] };
async function call(engine: BrainEngine, auth: Auth | null, name: string, params: Record<string, unknown>) {
  const out = await dispatchToolCall(engine, name, params, (auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' }) as never);
  return { error: out.isError === true, text: out.content.map(x => x.text).join('\n') };
}

for (const kind of testBackends()) {
  let engine: BrainEngine; let close: () => Promise<void>;
  let owner: Auth; let unlisted: Auth;

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    for (const member of [OWNER, READER, UNLISTED]) await addMember(engine, member);
    await setOwner(engine, OWNER); __resetPrivateVisibilityCacheForTests();

    const tokenFor = async (name: string, member: string): Promise<Auth> => {
      const minted = await mintLegacyToken(engine, { name, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
      return {
        token: minted.token,
        principal: { kind: 'legacy_token' as const, id: minted.id },
        member: { id: member, groups: [] },
        scopes: ['read'], sourceId: 'default', allowedSources: ['default'],
      };
    };
    owner = await tokenFor('segmented-inline-owner', OWNER);
    unlisted = await tokenFor('segmented-inline-unlisted', UNLISTED);

    await engine.putPage(HIDDEN, {
      type: 'note', title: 'Private segmented source', compiled_truth: 'The source is private.', timeline: '',
      frontmatter: { readable_by: [OWNER, READER] },
    }, { sourceId: 'default' });
    await createSegmentedPage(engine, {
      slug: SEG_PARENT, truth: BODY, meta: { type: 'person', title: 'Segmented inline citation parent', frontmatter: {} },
    });
  }, 180_000);
  afterAll(async () => { await close(); });

  test(`local get_page keeps a segmented page's inline-citation bytes (${kind})`, async () => {
    const out = await call(engine, null, 'get_page', { slug: SEG_PARENT, lines: { from: 1, count: 40 } });
    expect(out.error).toBe(false);
    expect(out.text).toContain(SECRET);
  }, 180_000);

  test(`a remote caller who can read the cited page keeps its bytes (${kind})`, async () => {
    const out = await call(engine, owner, 'get_page', { slug: SEG_PARENT, lines: { from: 1, count: 40 } });
    expect(out.error).toBe(false);
    expect(out.text).toContain(SECRET);
    expect(out.text).toContain('public overflow witness');
  }, 180_000);

  test(`get_page refuses a segmented page whose inline citation is unreadable (${kind})`, async () => {
    const denied = await call(engine, unlisted, 'get_page', { slug: SEG_PARENT, lines: { from: 1, count: 40 } });
    const code = (() => { try { return JSON.parse(denied.text).code; } catch { return undefined; } })();
    expect({ error: denied.error, code, leak: denied.text.includes(SECRET) || denied.text.includes(HIDDEN) })
      .toEqual({ error: true, code: 'segmented_page_owner_only', leak: false });
  }, 180_000);

  test(`streamCitationSources names the page's inline citation source (${kind})`, async () => {
    let sent = false;
    const sources = await streamCitationSources(async () => {
      if (sent) return null;
      sent = true;
      return Buffer.from(BODY);
    });
    expect(sources).toContain(HIDDEN);
  }, 180_000);

  test(`streamCitationSources names a citation wrapped under a list item, heading or quote (${kind})`, async () => {
    for (const lead of ['- ', '1. ', '## ', '> ']) {
      const text = `Intro.\n\n${lead}wrapped ${SECRET} [Source: ${HIDDEN},\n${lead === '> ' ? '> ' : '  '}2026-12-01] end\n`;
      let sent = false;
      const sources = await streamCitationSources(async () => { if (sent) return null; sent = true; return Buffer.from(text); });
      expect({ lead, sources }).toEqual({ lead, sources: [HIDDEN] });
    }
  }, 180_000);
}
