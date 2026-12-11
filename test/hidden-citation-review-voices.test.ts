/**
 * Review-voice repros for hidden citations (EMBER-11319-ship2-2, class A). Each case reads a page through a remote
 * caller who cannot read a cited source page and checks that the citation's text never comes back.
 *
 * - A fenced code block that holds a blank line is still one code block: the paragraph right after its closing fence
 *   is prose, so an inline `[Source: …]` citation there is hidden like any other.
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
import { scanCitations, unitSources } from '../src/core/timeline-source-blocks.ts';

const OWNER = 'owner-example';
const UNLISTED = 'unlisted-example';
const HIDDEN = 'notes/voices-hidden-source';
const FENCE_SECRET = 'canary-voices-after-fence';

// The fence's blank line splits the scan into paragraph groups; the closing fence must not open a new one.
const FENCE_BODY = ['# Fenced', '', 'intro text', '', '```', 'code line', '', 'more code', '```',
  `Prose ${FENCE_SECRET} was reported. [Source: ${HIDDEN}, 2026-01-01]`, '', 'public tail'].join('\n');

type Auth = { token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] }; scopes: string[]; sourceId: string; allowedSources: string[] };

async function remote(engine: BrainEngine, auth: Auth, name: string, params: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
  const out = await dispatchToolCall(engine, name, params,
    { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
  return { isError: out.isError === true, text: out.content.map(part => part.text).join('\n') };
}

test('the scanner keeps a fenced block with a blank line as one block, so the prose after it is a citation unit', () => {
  const { lines, units } = scanCitations(FENCE_BODY);
  expect([...unitSources(units)]).toEqual([HIDDEN]);
  const unit = units[0]!;
  expect(lines.slice(unit.hideFrom, unit.end).join('\n')).toContain(FENCE_SECRET);
  expect(lines.slice(unit.hideFrom, unit.end)).toEqual([FENCE_BODY.split('\n')[9]]);
});

for (const kind of testBackends()) {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let unlisted: Auth;

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    for (const member of [OWNER, UNLISTED]) await addMember(engine, member);
    await setOwner(engine, OWNER);
    __resetPrivateVisibilityCacheForTests();
    const t = await mintLegacyToken(engine, { name: 'voices-unlisted', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
    await bindCredential(engine, { kind: 'token', id: t.id }, { member: UNLISTED });
    unlisted = { token: t.token, principal: { kind: 'legacy_token', id: t.id }, member: { id: UNLISTED, groups: [] }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] };
    await engine.putPage(HIDDEN, { type: 'note', title: 'Voices hidden source', compiled_truth: 'Private.', timeline: '', frontmatter: { readable_by: [OWNER] } }, { sourceId: 'default' });
    await engine.putPage('notes/voices-fenced', { type: 'note', title: 'Voices fenced', compiled_truth: FENCE_BODY, timeline: '', frontmatter: {} }, { sourceId: 'default' });
  }, 120_000);

  afterAll(async () => { await close?.(); });

  test(`get_page hides an inline citation right after a fenced block that holds a blank line (${kind})`, async () => {
    const read = await remote(engine, unlisted, 'get_page', { slug: 'notes/voices-fenced', include_content: true });
    expect(read.isError).toBe(false);
    expect(read.text).toContain('public tail');
    expect(read.text).toContain('more code');
    expect(read.text).not.toContain(FENCE_SECRET);
  }, 120_000);
}
