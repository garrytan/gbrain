/**
 * Review-voice repros for hidden citations (EMBER-11319-ship2-2, class A). Each case reads a page through a remote
 * caller who cannot read a cited source page and checks that the citation's text never comes back.
 *
 * - A fenced code block that holds a blank line is still one code block: the paragraph right after its closing fence
 *   is prose, so an inline `[Source: …]` citation there is hidden like any other.
 * - Search's alias fan-out is judged on readable text: a name declared only in a hidden citation is not searched, and
 *   the fan-out's own alias search does not find a page that names the alias only in a hidden citation. The vector
 *   path of the same rule is in hidden-citation-alias-vector.serial.test.ts.
 * - A room mark is judged on the citations in the delivered body: when the reader sees a quotation the room's members
 *   cannot read, the page is not marked readable for the room, segmented pages included; a late judgment is unknown.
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
import { importFromContent } from '../src/core/import-file.ts';
import { serializeMarkdown } from '../src/core/markdown.ts';
import { __setRoomDeadlineForTests } from '../src/core/access/room.ts';
import { importSegmented, pageContent } from './helpers/segmented-privacy-fixture.ts';

const OWNER = 'owner-example';
const UNLISTED = 'unlisted-example';
const HIDDEN = 'notes/voices-hidden-source';
const FENCE_SECRET = 'canary-voices-after-fence';
const ALIAS_SECRET = 'Copper Marten';
// A name declared only inside a hidden citation paragraph; the page's public text names the account.
const ALIAS_BODY = `Segment: freight\n\nInternal nickname: ${ALIAS_SECRET}\nNoted on a call. [Source: ${HIDDEN}, 2026-01-02]\n\nWidget Vole discount review.`;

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
  let owner: Auth;

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    for (const member of [OWNER, UNLISTED]) await addMember(engine, member);
    await setOwner(engine, OWNER);
    __resetPrivateVisibilityCacheForTests();
    const t = await mintLegacyToken(engine, { name: 'voices-unlisted', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
    await bindCredential(engine, { kind: 'token', id: t.id }, { member: UNLISTED });
    const o = await mintLegacyToken(engine, { name: 'voices-owner', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
    await bindCredential(engine, { kind: 'token', id: o.id }, { member: OWNER });
    owner = { token: o.token, principal: { kind: 'legacy_token', id: o.id }, member: { id: OWNER, groups: [] }, scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
    unlisted = { token: t.token, principal: { kind: 'legacy_token', id: t.id }, member: { id: UNLISTED, groups: [] }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] };
    await engine.putPage(HIDDEN, { type: 'note', title: 'Voices hidden source', compiled_truth: 'Private.', timeline: '', frontmatter: { readable_by: [OWNER] } }, { sourceId: 'default' });
    await importFromContent(engine, 'accounts/voices-widget-vole', serializeMarkdown({}, ALIAS_BODY, '', { type: 'account', title: 'Account sheet: Widget Vole', tags: [] }), { noEmbed: true, forceRechunk: true });
    await importFromContent(engine, 'accounts/voices-widget-stoat', serializeMarkdown({}, 'Segment: freight\n\nInternal nickname: Copper Stoat\n\nWidget Stoat discount review.', '', { type: 'account', title: 'Account sheet: Widget Stoat', tags: [] }), { noEmbed: true, forceRechunk: true });
    await importFromContent(engine, 'tickets/voices-stoat', serializeMarkdown({}, 'Copper Stoat asked for a refund.', '', { type: 'ticket', title: 'Voices stoat ticket', tags: [] }), { noEmbed: true, forceRechunk: true });
    // Names the public alias only inside a hidden citation paragraph.
    await importFromContent(engine, 'notes/voices-stoat-hidden', serializeMarkdown({}, `Quarterly freight notes.\n\nCopper Stoat renewal flagged.\nPer the call. [Source: ${HIDDEN}, 2026-01-03]`, '', { type: 'note', title: 'Voices freight notes', tags: [] }), { noEmbed: true, forceRechunk: true });
    await importFromContent(engine, 'tickets/voices-vole', serializeMarkdown({}, `${ALIAS_SECRET} asked for a refund.`, '', { type: 'ticket', title: 'Voices ticket', tags: [] }), { noEmbed: true, forceRechunk: true });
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

  test(`search's alias fan-out takes no name from a hidden citation (${kind})`, async () => {
    const out = await dispatchToolCall(engine, 'search', { query: 'Widget Vole discount' },
      { remote: true, transport: 'http', auth: unlisted, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
    expect(out.isError ?? false).toBe(false);
    const text = out.content.map(part => part.text ?? '').join('\n');
    expect(text).toContain('voices-widget-vole');
    // The ticket shares no word with the query: only a search of the hidden name finds it.
    expect(text).not.toContain('tickets/voices-vole');
    expect(text).not.toContain(ALIAS_SECRET);
    expect(JSON.stringify(out._meta ?? {})).not.toContain(ALIAS_SECRET);
    // Control: the same declaration in public text is searched, and its ticket arrives.
    const control = await dispatchToolCall(engine, 'search', { query: 'Widget Stoat discount' },
      { remote: true, transport: 'http', auth: unlisted, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
    const controlText = control.content.map(part => part.text ?? '').join('\n');
    expect(controlText).toContain('tickets/voices-stoat');
    expect(JSON.stringify(control._meta ?? {})).toContain('Copper Stoat');
    // The alias search is judged on readable text too: a page that names the alias only in a hidden citation is not found.
    expect(controlText).not.toContain('notes/voices-stoat-hidden');
    // The query op's fan-out is judged the same way.
    const viaQuery = await dispatchToolCall(engine, 'query', { query: 'Widget Stoat discount' },
      { remote: true, transport: 'http', auth: unlisted, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
    const queryText = viaQuery.content.map(part => part.text ?? '').join('\n');
    expect(queryText).toContain('tickets/voices-stoat');
    expect(queryText).not.toContain('notes/voices-stoat-hidden');
  }, 120_000);

  test(`a room is not marked able to read a quotation its members cannot read (${kind})`, async () => {
    const read = async (slug: string) => {
      const out = await dispatchToolCall(engine, 'get_page', { slug },
        { remote: true, transport: 'http', auth: owner, sourceId: 'default', takesHoldersAllowList: ['world'], room: { header: UNLISTED } } as never);
      expect(out.isError ?? false).toBe(false);
      return JSON.parse(out.content[0]!.text) as { compiled_truth: string; room_access: { readable: unknown; reason?: string } };
    };
    const quoted = await read('notes/voices-stoat-hidden');
    // The owner reads the cited page, so the quotation is delivered.
    expect(quoted.compiled_truth).toContain('Copper Stoat renewal flagged.');
    expect(quoted.room_access.readable).toBe(false);
    // Control: a page with no hidden citation is readable for the same room.
    expect((await read('tickets/voices-stoat')).room_access.readable).toBe(true);
  }, 120_000);

  test(`a segmented page is not marked able to read a quotation its members cannot read, and a late check is never readable (${kind})`, async () => {
    const prose = ('Segmented freight prose line. '.repeat(40) + '\n\n').repeat(1400);
    await importSegmented(engine, 'notes/voices-seg-quote', pageContent(`Segmented freight notes.\n\nCopper Stoat segmented renewal.\nPer the call. [Source: ${HIDDEN}, 2026-01-04]\n\n${prose}`));
    await importSegmented(engine, 'notes/voices-seg-plain', pageContent(`Segmented plain notes.\n\n${prose}`));
    const read = async (slug: string) => {
      const out = await dispatchToolCall(engine, 'get_page', { slug },
        { remote: true, transport: 'http', auth: owner, sourceId: 'default', takesHoldersAllowList: ['world'], room: { header: UNLISTED } } as never);
      expect(out.isError ?? false).toBe(false);
      return JSON.parse(out.content[0]!.text) as { room_access: { readable: unknown; reason?: string } } & Record<string, unknown>;
    };
    const quoted = await read('notes/voices-seg-quote');
    // The owner reads the cited page, so the window holding the quotation is delivered.
    expect(JSON.stringify(quoted)).toContain('Copper Stoat segmented renewal.');
    expect(quoted.room_access.readable).toBe(false);
    // Control: a segmented page with no hidden citation is readable for the same room.
    expect((await read('notes/voices-seg-plain')).room_access.readable).toBe(true);
    // A judgment that misses the room deadline fails closed: unknown, never readable.
    __setRoomDeadlineForTests({ ms: 1, delay: () => new Promise(r => setTimeout(r, 50)) });
    try {
      const late = await read('notes/voices-seg-quote');
      expect(late.room_access).toEqual({ readable: 'unknown', reason: 'deadline' });
    } finally { __setRoomDeadlineForTests(null); }
  }, 180_000);
}
