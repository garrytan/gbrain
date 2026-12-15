/**
 * A room mark on a historical get_page read (`as_of` and `known_as_of`) is judged on the citations in the body the
 * reader gets, as the current-page read is (hidden-citation-review-voices.test.ts). An owner who reads an edition that
 * quotes a page the room's members cannot read must not get `room_access.readable: true`; a check that misses the room
 * deadline or fails marks the room unknown, never readable.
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
import { importSegmented } from './helpers/segmented-privacy-fixture.ts';

const OWNER = 'owner-example';
const UNLISTED = 'unlisted-example';
const HIDDEN = 'notes/room-historical-hidden-source';
const PAGE = 'notes/room-historical-quoting';
const PLAIN = 'notes/room-historical-plain';
const SEGMENTED = 'notes/room-historical-segmented-quoting';
const LEDGER_PAGE = 'notes/room-historical-ledger-quoting';
const LEDGER_PLAIN = 'notes/room-historical-ledger-plain';
const QUOTE = 'Copper Heron renewal flagged.';

type Auth = { token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] }; scopes: string[]; sourceId: string; allowedSources: string[] };
type RoomRead = { isError: boolean; text: string; json: Record<string, any> | null };

for (const kind of testBackends()) {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let owner: Auth;
  let afterWrite = '';

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    for (const member of [OWNER, UNLISTED]) await addMember(engine, member);
    await setOwner(engine, OWNER);
    __resetPrivateVisibilityCacheForTests();
    const o = await mintLegacyToken(engine, { name: 'room-historical-owner', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
    await bindCredential(engine, { kind: 'token', id: o.id }, { member: OWNER });
    owner = { token: o.token, principal: { kind: 'legacy_token', id: o.id }, member: { id: OWNER, groups: [] }, scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
    await enableBeliefLedger(engine, 'default');
    await engine.putPage(HIDDEN, { type: 'note', title: 'Room historical hidden source', compiled_truth: 'Private.', timeline: '', frontmatter: { readable_by: [OWNER] } }, { sourceId: 'default' });
    const quoting = `Quarterly heron notes.\n\n${QUOTE}\nPer the call. [Source: ${HIDDEN}, 2026-01-03]\n\nPublic tail.`;
    const edition = { valid_from: '2025-06-18' };
    const dated = { effective_date: new Date('2025-06-18T00:00:00.000Z'), effective_date_source: 'date' };
    for (const [slug, text] of [[PAGE, quoting], [PLAIN, 'Quarterly heron notes without a citation.\n\nPublic tail.']] as const) {
      await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: text, timeline: '', frontmatter: edition, ...dated } as never, { sourceId: 'default' });
      await engine.createVersion(slug, { sourceId: 'default' });
    }
    // Ledger-recorded writes (known_as_of reads only what the belief ledger recorded).
    for (const [slug, text] of [[LEDGER_PAGE, quoting], [LEDGER_PLAIN, 'Quarterly heron notes without a citation.\n\nPublic tail.']] as const) {
      const put = await dispatchToolCall(engine, 'put_page', { slug, request_id: `room-historical-${slug}`,
        content: `---\ntitle: ${slug}\ntype: note\n---\n\n${text}\n` }, { remote: false, sourceId: 'default' } as never);
      if (put.isError) throw new Error(`local put_page failed: ${put.content.map(part => part.text).join('\n').slice(0, 600)}`);
    }
    await new Promise(r => setTimeout(r, 30));
    const [row] = await engine.executeRaw<{ t: string }>(`SELECT clock_timestamp() AS t`);
    afterWrite = new Date(row!.t).toISOString();
  }, 120_000);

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

  test(`control: a current get_page of the quoting page is not readable for the room (${kind})`, async () => {
    const cur = await roomRead({ slug: PAGE });
    expect(cur.isError).toBe(false);
    expect(cur.text).toContain(QUOTE);
    expect(cur.json!.room_access.readable).toBe(false);
  }, 60_000);

  test(`get_page as_of: an edition quoting a page the room cannot read is not marked readable (${kind})`, async () => {
    const hist = await roomRead({ slug: PAGE, as_of: '2026-12-09' });
    expect(hist.isError).toBe(false);
    // The owner reads the cited page, so the quotation is delivered in the historical edition.
    expect(hist.text).toContain(QUOTE);
    expect(hist.json!.room_access).toEqual({ readable: false, reason: 'derived' });
    // Control: an edition with no hidden citation is readable for the same room.
    const plain = await roomRead({ slug: PLAIN, as_of: '2026-12-09' });
    expect(plain.isError).toBe(false);
    expect(plain.text).toContain('Public tail.');
    expect(plain.json!.room_access.readable).toBe(true);
  }, 60_000);

  test(`get_page as_of: a segmented edition quoting a page the room cannot read is not marked readable (${kind})`, async () => {
    const prose = ('Segmented freight prose line. '.repeat(40) + '\n\n').repeat(1400);
    await importSegmented(engine, SEGMENTED, `---\ntitle: Segmented historical\ntype: note\nvalid_from: 2025-06-18\n---\nSegmented heron notes.\n\n${QUOTE}\nPer the call. [Source: ${HIDDEN}, 2026-01-03]\n\n${prose}`);
    const hist = await roomRead({ slug: SEGMENTED, as_of: '2026-12-09' });
    if (hist.isError) throw new Error(`segmented as_of read failed: ${hist.text.slice(0, 600)}`);
    expect(hist.text).toContain(QUOTE);
    expect(hist.json!.room_access).toEqual({ readable: false, reason: 'derived' });
    const lateRead = await late(() => roomRead({ slug: SEGMENTED, as_of: '2026-12-09' }));
    expect(lateRead.json!.room_access).toEqual({ readable: 'unknown', reason: 'deadline' });
  }, 180_000);

  test(`get_page known_as_of: the recorded page quoting a page the room cannot read is not marked readable (${kind})`, async () => {
    const rec = await roomRead({ slug: LEDGER_PAGE, known_as_of: afterWrite });
    if (rec.isError) throw new Error(`known_as_of read failed: ${rec.text.slice(0, 600)}`);
    expect(rec.text).toContain(QUOTE);
    expect(rec.json!.room_access).toEqual({ readable: false, reason: 'derived' });
    // Control: a recorded page with no hidden citation is readable for the same room.
    const plain = await roomRead({ slug: LEDGER_PLAIN, known_as_of: afterWrite });
    if (plain.isError) throw new Error(`known_as_of read failed: ${plain.text.slice(0, 600)}`);
    expect(plain.text).toContain('Public tail.');
    expect(plain.json!.room_access.readable).toBe(true);
  }, 60_000);

  test(`a historical room check that misses the room deadline is unknown, never readable (${kind})`, async () => {
    const asOf = await late(() => roomRead({ slug: PAGE, as_of: '2026-12-09' }));
    expect(asOf.text).toContain(QUOTE);
    expect(asOf.json!.room_access).toEqual({ readable: 'unknown', reason: 'deadline' });
    const known = await late(() => roomRead({ slug: LEDGER_PAGE, known_as_of: afterWrite }));
    expect(known.text).toContain(QUOTE);
    expect(known.json!.room_access).toEqual({ readable: 'unknown', reason: 'deadline' });
  }, 60_000);
}
