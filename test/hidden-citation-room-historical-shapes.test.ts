/**
 * A recorded-time (known_as_of) room read is judged on the citations in the page's stored body whatever shape the read
 * returns: a segmented interval, an interval over the inline body size, and a body: 'none' read hand back no inline
 * body, yet the page still quotes a page the room's members cannot read, so the room is never marked readable. A check
 * that misses the room deadline marks the room unknown.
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
import { enableBeliefLedger } from '../src/core/belief/coverage.ts';
import { __setRoomDeadlineForTests } from '../src/core/access/room.ts';

const OWNER = 'owner-example';
const UNLISTED = 'unlisted-example';
const HIDDEN = 'notes/room-shapes-hidden-source';
const QUOTE = 'Copper Heron renewal flagged.';
const OPEN = 'Public renewal flagged.';
const INLINE_KEY = 'mcp.inline_body_bytes';
const SMALL_INLINE = 600;
const META = ['title', 'type', 'tags', 'frontmatter'] as const;

type Auth = { token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] }; scopes: string[]; sourceId: string; allowedSources: string[] };
type RoomRead = { isError: boolean; text: string; json: Record<string, any> | null };

const cited = (quote: string, source: string) => `Quarterly heron notes.\n\n${quote}\nPer the call. [Source: ${source}, 2026-01-03]\n\nPublic tail.`;
const filler = (lines: number) => ('Freight prose line for the oversized body. '.repeat(8) + '\n\n').repeat(lines);

for (const kind of testBackends()) {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let owner: Auth;
  const at: Record<string, string> = {};

  const now = async () => {
    await new Promise(r => setTimeout(r, 30));
    const [row] = await engine.executeRaw<{ t: string }>(`SELECT clock_timestamp() AS t`);
    await new Promise(r => setTimeout(r, 30));
    return new Date(row!.t).toISOString();
  };
  const put = async (slug: string, body: string) => {
    const out = await dispatchToolCall(engine, 'put_page', { slug, request_id: `room-shapes-${slug}-${Math.random()}`, force: true,
      content: `---\ntitle: ${slug}\ntype: note\ntags: [shape]\n---\n\n${body}\n` }, { remote: false, sourceId: 'default' } as never);
    if (out.isError) throw new Error(`local put_page failed: ${out.content.map(part => part.text).join('\n').slice(0, 600)}`);
  };
  /** Writes `slug` quoting `source` and records the instant; `past` then rewrites it so that write is a closed interval, else it stays the open one. */
  const seed = async (slug: string, quoteText: string, source: string, extra: string, past: boolean) => {
    await put(slug, cited(quoteText, source) + extra);
    at[slug] = await now();
    if (past) await put(slug, `Rewritten ${slug}.\n\nNothing quoted here.\n` + extra);
  };

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    for (const member of [OWNER, UNLISTED]) await addMember(engine, member);
    await setOwner(engine, OWNER);
    __resetPrivateVisibilityCacheForTests();
    const o = await mintLegacyToken(engine, { name: 'room-shapes-owner', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
    await bindCredential(engine, { kind: 'token', id: o.id }, { member: OWNER });
    owner = { token: o.token, principal: { kind: 'legacy_token', id: o.id }, member: { id: OWNER, groups: [] }, scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
    await enableBeliefLedger(engine, 'default');
    await engine.putPage(HIDDEN, { type: 'note', title: 'Room shapes hidden source', compiled_truth: 'Private.', timeline: '', frontmatter: { readable_by: [OWNER] } }, { sourceId: 'default' });
    await engine.setConfig(INLINE_KEY, String(SMALL_INLINE));
    for (const [shape, extra] of [['small', ''], ['big', `\n\n${filler(40)}`], ['seg', `\n\n${filler(1400 * 3)}`]] as const) {
      // Oversized inline: over the inline body size, under the segmented-storage size. Segmented: over the size one row holds.
      if (shape === 'seg') await engine.setConfig('pages.segmented_storage', 'on');
      for (const when of ['head', 'past'] as const) {
        await seed(`notes/room-shapes-${shape}-hidden-${when}`, QUOTE, HIDDEN, extra, when === 'past');
        await seed(`notes/room-shapes-${shape}-open-${when}`, OPEN, `notes/room-shapes-${shape}-open-${when}`, extra, when === 'past');
      }
    }
    // Valid-time (as_of) editions that read as a window: oversized inline pages, one quoting the hidden page and one not.
    const edition = { valid_from: '2025-06-18' };
    const dated = { effective_date: new Date('2025-06-18T00:00:00.000Z'), effective_date_source: 'date' };
    for (const [slug, text] of [['notes/room-shapes-edition-hidden', cited(QUOTE, HIDDEN)], ['notes/room-shapes-edition-open', cited(OPEN, 'notes/room-shapes-edition-open')]] as const) {
      await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `${text}\n\n${filler(40)}`, timeline: '', frontmatter: edition, ...dated } as never, { sourceId: 'default' });
      await engine.createVersion(slug, { sourceId: 'default' });
    }
  }, 600_000);

  afterAll(async () => { await close?.(); });

  const roomRead = async (params: Record<string, unknown>): Promise<RoomRead> => {
    const out = await dispatchToolCall(engine, 'get_page', params,
      { remote: true, transport: 'http', auth: owner, sourceId: 'default', takesHoldersAllowList: ['world'], room: { header: UNLISTED } } as never);
    const text = out.content.map(part => part.text).join('\n');
    return { isError: out.isError === true, text, json: (() => { try { return JSON.parse(out.content[0]!.text) as Record<string, any>; } catch { return null; } })() };
  };
  const late = async (run: () => Promise<RoomRead>) => {
    __setRoomDeadlineForTests({ ms: 1, delay: () => new Promise(r => setTimeout(r, 50)) });
    try { return await run(); } finally { __setRoomDeadlineForTests(null); }
  };
  const read = async (shape: string, citing: 'hidden' | 'open', when: string, body?: 'none') => {
    const slug = `notes/room-shapes-${shape}-${citing}-${when}`;
    const out = await roomRead({ slug, known_as_of: at[slug], ...(body ? { body } : {}) });
    if (out.isError) throw new Error(`known_as_of read of ${slug} failed: ${out.text.slice(0, 600)}`);
    return out;
  };
  const meta = (r: RoomRead) => Object.fromEntries(META.map(k => [k, r.json![k] === undefined ? undefined : typeof r.json![k]]));

  for (const shape of ['small', 'big', 'seg']) {
    for (const when of ['head', 'past']) {
      test(`known_as_of ${shape} ${when} interval whose stored body quotes a page the room cannot read is not marked readable (${kind})`, async () => {
        const hidden = await read(shape, 'hidden', when);
        const open = await read(shape, 'open', when);
        expect(hidden.json!.room_access).toEqual({ readable: false, reason: 'derived' });
        expect(open.json!.room_access).toEqual({ readable: true });
        // The answer carries what the same page with no hidden citation carries, and nothing more.
        expect(meta(hidden)).toEqual(meta(open));
        expect(Object.keys(hidden.json!).sort()).toEqual(Object.keys(open.json!).sort());
        if (shape === 'small') expect(hidden.text).toContain(QUOTE);
        else expect(hidden.json!.body_ref).toBeDefined();
        // The shapes are the ones named: a segmented body is stored in segments, an oversized one inline.
        expect(hidden.json!.body === 'segmented').toBe(shape === 'seg');
      }, 300_000);

      test(`known_as_of body none of a ${shape} ${when} interval whose stored body quotes a hidden page is not marked readable (${kind})`, async () => {
        const hidden = await read(shape, 'hidden', when, 'none');
        const open = await read(shape, 'open', when, 'none');
        expect(hidden.text).not.toContain(QUOTE);
        expect(hidden.json!.room_access).toEqual({ readable: false, reason: 'derived' });
        expect(open.json!.room_access).toEqual({ readable: true });
        expect(meta(hidden)).toEqual(meta(open));
        expect(Object.keys(hidden.json!).sort()).toEqual(Object.keys(open.json!).sort());
      }, 300_000);
    }
  }

  test(`a recorded-time room check on a segmented, oversized or body none read that misses the room deadline is unknown, never readable (${kind})`, async () => {
    for (const [shape, when, body] of [['seg', 'head', undefined], ['seg', 'past', undefined], ['big', 'head', undefined], ['big', 'past', undefined], ['small', 'head', 'none'], ['big', 'past', 'none'], ['seg', 'head', 'none']] as const) {
      const out = await late(() => read(shape, 'hidden', when, body));
      expect({ shape, when, body, access: out.json!.room_access }).toEqual({ shape, when, body, access: { readable: 'unknown', reason: 'deadline' } });
    }
  }, 300_000);

  test(`get_page as_of: an oversized edition read as a window, first or later, is not marked readable when it quotes a hidden page (${kind})`, async () => {
    const hidden = await roomRead({ slug: 'notes/room-shapes-edition-hidden', as_of: '2026-12-09', max_bytes: 2000 });
    const open = await roomRead({ slug: 'notes/room-shapes-edition-open', as_of: '2026-12-09' });
    expect(hidden.json!.body).toBe('window');
    expect(hidden.json!.room_access).toEqual({ readable: false, reason: 'derived' });
    expect(open.json!.room_access).toEqual({ readable: true });
    const next = await roomRead({ slug: 'notes/room-shapes-edition-hidden', as_of: '2026-12-09', max_bytes: 2000, cursor: hidden.json!.next_cursor });
    expect(next.json!.window.byte_start).toBeGreaterThan(0);
    expect(next.json!.room_access).toEqual({ readable: false, reason: 'derived' });
  }, 120_000);

  test(`get_versions known_as_of with a room is never marked readable: the room does not cover it (${kind})`, async () => {
    const out = await dispatchToolCall(engine, 'get_versions', { slug: 'notes/room-shapes-big-hidden-head', known_as_of: at['notes/room-shapes-big-hidden-head'], include_body: true, diff: true },
      { remote: true, transport: 'http', auth: owner, sourceId: 'default', takesHoldersAllowList: ['world'], room: { header: UNLISTED } } as never);
    const text = out.content.map(part => part.text).join('\n');
    expect(out.isError === true).toBe(false);
    expect(text).not.toContain('"readable": true');
    expect(text).not.toContain('"readable":true');
    expect(text).toContain('op_not_covered');
  }, 120_000);
}
