/**
 * The recall fence's quoted page matches and the version history's page rows on the served wire (multi-user trunk
 * Ask B; coordinator ruling EMBER-mu2-Dgo:1347-PST). Both reads name pages by id with no page-policy predicate, so a
 * remote caller was refused them (owner-ipc/routes.ts OWNER_IPC_REMOTE_DENY): a remote recall could not fence quoted
 * facts and a remote get_versions could not hide deleted pages. The brain server now runs each read and cuts its rows to
 * the pages the caller may read (served/remote-output-guard.ts).
 *
 * Mode: the owner opens with GBRAIN_RUST_MULTIUSER=1 set in-run (after the preload); the test asserts its store reports
 * `multiuser: true`. The member wire switch is injected open (`memberWire`), as the member-key test does.
 *
 * 1. Protects (both served call paths: an ordinary call frame and a call in a transaction the caller holds), for a member
 *    key that may read chats/open but not chats/secret (readable_by the owner only):
 *    - listFactQuotedPageMatches answers the rows of a readable quoted page as the owner reads them in process; the row of
 *      a quoted page the member may not read is left out, so the answer equals the one with that page deleted (nothing
 *      about the page, its existence included, crosses); a fact id the member may not read refuses the whole call;
 *      page types or session prefixes other than the server's refuse the call;
 *    - readVersionHistoryPageRows answers only the live pages the member may read, of the ids and the slug it names (a
 *      deleted page is left out); its slug match reaches the store scoped to the sources the member may read, whatever
 *      source scope the member sent (one it may not read becomes a scope that matches nothing), so the store never
 *      reads a slug in a source outside the grant;
 *    - the in-process owner read answers every row (the control: the guard, not the data, hides the page);
 *    - constant work (coordinator ruling EMBER-mu2-D-done:1644-PST): for each read, the engine members the brain server
 *      calls to answer a page the member may not read are exactly those it calls to answer a missing page, by name and
 *      count, so the time a call takes does not tell a hidden page from a missing one. Every guard lookup is sent with
 *      ids or pages (padded when there is nothing to ask), so each engine member call reaches the store.
 * 2. Fails on: a server that refuses either read to a member (the old deny), or answers a row that names a page the
 *    member may not read.
 * 3. Seam: none below the engine: a real owner, a real v3 listener, real served connections. Synthetic data only. The
 *    constant-work case counts engine member calls by wrapping RustEngine.prototype members for the one call and
 *    restoring them after.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRustEngine, RustEngine } from '../src/core/rust-engine.ts';
import { listenServed, type ServedListener } from '../src/core/rust-engine/served/listener.ts';
import { connectServed, type ServedConnection } from '../src/core/rust-engine/served/client.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { quotedPageMatchSpec } from '../src/core/search/transcript-quote.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { createRustSource, loadRustArmAddon, rustArmAddonPath } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const saved = process.env.GBRAIN_RUST_MULTIUSER;
const OWNER = 'alice-example';
const MEMBER = 'bob-example';
const REFUSED = 'permission_denied:read_out_of_scope';
const PAGE = (title: string, type: string, frontmatter: Record<string, unknown> = {}) =>
  ({ type, title, compiled_truth: `Text of ${title}.`, timeline: '', frontmatter }) as never;
/** [name, holding page, writer, session]: `onOpen` is held by a quoted page; the other two name one by their session. */
const FACTS: ReadonlyArray<[string, string, string, string | null]> = [
  ['onOpen', 'chats/open', 'test', null],
  ['viaOpen', 'notes/open', 'mcp:put_page', 'put_page:chats/open'],
  ['viaSecret', 'notes/open', 'mcp:put_page', 'put_page:chats/secret'],
  ['viaMissing', 'notes/open', 'mcp:put_page', 'put_page:chats/missing'],
];

type Outcome = { code: string; value: unknown };
const settle = (p: Promise<unknown>): Promise<Outcome> => p.then(value => ({ code: 'ok', value }), (e: { code?: string; reason?: string; message?: string }) => ({ code: `${e.code ?? String(e.message)}${e.reason ? `:${e.reason}` : ''}`, value: e.message }));

let dir = '';
let owner: RustEngine;
let listener: ServedListener;
let key = '';
let ownerKey = '';
const fact: Record<string, number> = {};
const page: Record<string, number> = {};
const open: ServedConnection[] = [];
const factName = (v: unknown) => Object.keys(fact).find(k => fact[k] === Number(v)) ?? `unknown:${String(v)}`;
const pageName = (v: unknown) => (Number(v) === 0 ? '-' : Object.keys(page).find(k => page[k] === Number(v)) ?? `unknown:${String(v)}`);

/** The member sent with the member key on an ordinary frame and inside a transaction the caller holds. */
async function sendMember(member: string, args: unknown[], token = key): Promise<{ frame: Outcome; txn: Outcome }> {
  const c = await connectServed(`gbrain+tcp://127.0.0.1:${listener.port}`, { token });
  open.push(c);
  const frame = await settle(c.request('call', member, args));
  const ref = await c.txn('begin', { readOnly: true }) as string;
  try {
    return { frame, txn: await settle(c.request('call', member, args, { txn: ref })) };
  } finally { await c.txn('rollback', { txn: ref }).catch(() => undefined); }
}
const both = (answer: unknown) => ({ frame: answer, txn: answer });

/** The engine members the owner calls while `run` runs, by name with their counts (sorted), and how many got no input. */
async function countMembers(run: () => Promise<unknown>): Promise<{ calls: string[]; empty: string[] }> {
  const proto = RustEngine.prototype as unknown as Record<string, unknown>;
  const counts = new Map<string, number>();
  const empty: string[] = [];
  const saved: Array<[string, PropertyDescriptor]> = [];
  for (const name of Object.getOwnPropertyNames(proto)) {
    const d = Object.getOwnPropertyDescriptor(proto, name)!;
    if (name === 'constructor' || typeof d.value !== 'function' || !d.configurable) continue;
    const original = d.value as (...a: unknown[]) => unknown;
    saved.push([name, d]);
    Object.defineProperty(proto, name, { ...d, value: function counted(this: unknown, ...a: unknown[]) {
      counts.set(name, (counts.get(name) ?? 0) + 1);
      if (Array.isArray(a[0]) && a[0].length === 0) empty.push(name);
      return original.apply(this, a);
    } });
  }
  try { await run(); } finally { for (const [name, d] of saved) Object.defineProperty(proto, name, d); }
  return { calls: [...counts].map(([n, c]) => `${n}x${c}`).sort(), empty: [...new Set(empty)].sort() };
}
/** The specs the owner's store got for readVersionHistoryPageRows while `run` ran (the engine member, wrapped for the run). */
async function storeSpecs(run: () => Promise<unknown>): Promise<Array<Record<string, unknown>>> {
  const proto = RustEngine.prototype as unknown as Record<string, unknown>;
  const d = Object.getOwnPropertyDescriptor(proto, 'readVersionHistoryPageRows')!;
  const original = d.value as (...a: unknown[]) => unknown;
  const seen: Array<Record<string, unknown>> = [];
  Object.defineProperty(proto, 'readVersionHistoryPageRows', { ...d, value: function recorded(this: unknown, ...a: unknown[]) {
    seen.push({ ...(a[0] as Record<string, unknown>) });
    return original.apply(this, a);
  } });
  try { await run(); } finally { Object.defineProperty(proto, 'readVersionHistoryPageRows', d); }
  return seen;
}
/** The member calls of one served call with `args`, on a frame and in a held transaction. */
async function memberCalls(member: string, args: unknown[]) {
  const c = await connectServed(`gbrain+tcp://127.0.0.1:${listener.port}`, { token: key });
  open.push(c);
  const frame = await countMembers(() => c.request('call', member, args));
  const ref = await c.txn('begin', { readOnly: true }) as string;
  try {
    return { frame, txn: await countMembers(() => c.request('call', member, args, { txn: ref })) };
  } finally { await c.txn('rollback', { txn: ref }).catch(() => undefined); }
}
const each = (out: { frame: Outcome; txn: Outcome }, read: (o: Outcome) => unknown) => ({ frame: read(out.frame), txn: read(out.txn) });
type Match = { id: number; page_id: number; source_id: string; slug: string; type: string; changed: boolean };
const matchRows = (rows: Match[]) => rows.map(r => `${factName(r.id)}>${pageName(r.page_id)}|${r.source_id}|${r.slug}|${r.type}|${r.changed}`);
const matches = (o: Outcome) => (o.code !== 'ok' ? o.code : matchRows(o.value as Match[]));
type PageRow = { id: number; source_id: string; deleted: boolean };
const pageRows = (rows: PageRow[]) => rows.map(r => `${pageName(r.id)}|${r.source_id}|${r.deleted}`);
const history = (o: Outcome) => (o.code !== 'ok' ? o.code : pageRows(o.value as PageRow[]));

describeAddon('the quoted page matches and the version history page rows on the served wire', () => {
  beforeAll(async () => {
    process.env.GBRAIN_RUST_MULTIUSER = '1';
    dir = mkdtempSync(join(tmpdir(), 'gbrain-quoted-history-'));
    owner = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, servedOptions: { verify: { memberWire: () => true } } });
    await owner.connect({ engine: 'rust', database_path: dir } as never);
    const e = owner as unknown as BrainEngine;
    await addMember(e, OWNER);
    await setOwner(e, OWNER);
    await addMember(e, MEMBER);
    const minted = await mintLegacyToken(e, { name: 'bob-key', scopes: ['read'], takesHolders: ['world'], sourceGrant: ['default'] });
    await bindCredential(e, { kind: 'token', id: minted.id }, { member: MEMBER });
    key = minted.token;
    await owner.putPage('notes/open', PAGE('Notes open', 'note'));
    await owner.putPage('chats/open', PAGE('Chat open', 'chat'));
    await owner.putPage('chats/secret', PAGE('Chat secret', 'chat', { readable_by: [OWNER] }));
    for (const slug of ['notes/open', 'chats/open', 'chats/secret']) page[slug] = Number((await owner.getPage(slug, { sourceId: 'default' }))!.id);
    // A page in a source the member key is not granted, and a deleted page in its granted source.
    await createRustSource(owner, 'other', {});
    await owner.putPage('chats/shared', PAGE('Chat shared', 'chat'), { sourceId: 'other' });
    page['other:chats/shared'] = Number((await owner.getPage('chats/shared', { sourceId: 'other' }))!.id);
    await owner.putPage('notes/gone', PAGE('Notes gone', 'note'));
    page['notes/gone'] = Number((await owner.getPage('notes/gone', { sourceId: 'default' }))!.id);
    await owner.softDeletePage('notes/gone', { sourceId: 'default' });
    // A fact that exists but the member may not read: it lives in the source the member key is not granted.
    const hidden = await owner.insertFacts([{
      fact: 'fact inOther', kind: 'fact', visibility: 'world', source: 'test', entity_slug: 'people/someone-example',
      source_markdown_slug: 'chats/shared', row_num: 1, valid_from: new Date('2026-05-06T12:00:00Z'),
    }] as never, { source_id: 'other' });
    fact.inOther = Number(hidden.ids[0]);
    for (const [i, [name, holder, writer, session]] of FACTS.entries()) {
      const out = await owner.insertFacts([{
        fact: `fact ${name}`, kind: 'fact', visibility: 'world', source: writer, ...(session ? { source_session: session } : {}),
        entity_slug: 'people/someone-example', source_markdown_slug: holder, row_num: i + 1, valid_from: new Date('2026-05-06T12:00:00Z'),
      }] as never, { source_id: 'default' });
      fact[name] = Number(out.ids[0]);
    }
    // The brain owner's own key, and a private fact of its recall pool taken from a chat page (inserted last, so no id above moves).
    const mintedOwner = await mintLegacyToken(e, { name: 'owner-key', scopes: ['read'], takesHolders: ['world'], sourceGrant: ['default'] });
    await bindCredential(e, { kind: 'token', id: mintedOwner.id }, { member: OWNER });
    ownerKey = mintedOwner.token;
    const priv = await owner.insertFacts([{
      fact: 'fact privOnOpen', kind: 'fact', visibility: 'private', source: 'test', entity_slug: 'people/someone-example',
      source_markdown_slug: 'chats/open', row_num: 99, valid_from: new Date('2026-05-06T12:00:00Z'),
    }] as never, { source_id: 'default' });
    fact.privOnOpen = Number(priv.ids[0]);
    listener = await listenServed(owner.ownerServer()!, { host: '127.0.0.1', port: 0 });
  }, 120_000);

  afterAll(async () => {
    for (const c of open.splice(0)) c.close();
    await listener?.close().catch(() => undefined);
    await owner?.disconnect().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
    if (saved === undefined) delete process.env.GBRAIN_RUST_MULTIUSER; else process.env.GBRAIN_RUST_MULTIUSER = saved;
  });

  test('the owner runs multi-user', () => {
    expect(owner.openStore('quoted-history-guards').multiuser).toBe(true);
  });

  test('the quoted page matches answer readable pages and leave out, without a trace, a page the member may not read', async () => {
    const spec = quotedPageMatchSpec();
    const ids = [fact.onOpen!, fact.viaOpen!, fact.viaSecret!];
    const local = matchRows(await owner.listFactQuotedPageMatches({ ids, ...spec }) as Match[]);
    const got = {
      local,
      member: each(await sendMember('listFactQuotedPageMatches', [{ ids, ...spec }]), matches),
      unknownFact: each(await sendMember('listFactQuotedPageMatches', [{ ids: [fact.onOpen!, 987654321], ...spec }]), matches),
      deniedFact: each(await sendMember('listFactQuotedPageMatches', [{ ids: [fact.onOpen!, fact.inOther!], ...spec }]), matches),
      otherTypes: each(await sendMember('listFactQuotedPageMatches', [{ ids, ...spec, pageTypes: ['chat'] }]), matches),
      otherPrefixes: each(await sendMember('listFactQuotedPageMatches', [{ ids, ...spec, backstop: ['put_page:'] }]), matches),
      // The fact whose quoted page the member may not read answers as a fact whose quoted page does not exist (none).
      gone: each(await sendMember('listFactQuotedPageMatches', [{ ids: [fact.viaSecret!], ...spec }]), matches),
      // The control: a fact whose session names a page that does not exist.
      missing: each(await sendMember('listFactQuotedPageMatches', [{ ids: [fact.viaMissing!], ...spec }]), matches),
    };
    expect(got).toEqual({
      local: [
        'onOpen>chats/open|default|chats/open|chat|false',
        'viaOpen>chats/open|default|chats/open|chat|false',
        'viaSecret>chats/secret|default|chats/secret|chat|false',
      ],
      member: both([
        'onOpen>chats/open|default|chats/open|chat|false',
        'viaOpen>chats/open|default|chats/open|chat|false',
      ]),
      gone: both([]),
      missing: both([]),
      unknownFact: both(REFUSED),
      deniedFact: both(REFUSED),
      otherTypes: both(REFUSED),
      otherPrefixes: both(REFUSED),
    });
  });

  test('the owner key reads the quoted page matches of a private fact in its recall pool; a member key is still refused', async () => {
    const spec = quotedPageMatchSpec();
    const ids = [fact.onOpen!, fact.privOnOpen!];
    const got = {
      local: matchRows(await owner.listFactQuotedPageMatches({ ids, ...spec }) as Match[]),
      owner: each(await sendMember('listFactQuotedPageMatches', [{ ids, ...spec }], ownerKey), matches),
      member: each(await sendMember('listFactQuotedPageMatches', [{ ids, ...spec }]), matches),
      // The owner key's source grant still holds: a fact in a source the key is not granted refuses the call.
      ownerOtherSource: each(await sendMember('listFactQuotedPageMatches', [{ ids: [fact.onOpen!, fact.inOther!], ...spec }], ownerKey), matches),
      ownerUnknownFact: each(await sendMember('listFactQuotedPageMatches', [{ ids: [fact.onOpen!, 987654321], ...spec }], ownerKey), matches),
    };
    const rows = ['onOpen>chats/open|default|chats/open|chat|false', 'privOnOpen>chats/open|default|chats/open|chat|false'];
    expect(got).toEqual({ local: rows, owner: both(rows), member: both(REFUSED), ownerOtherSource: both(REFUSED), ownerUnknownFact: both(REFUSED) });
  });

  test('the version history page rows answer only the live pages the member may read', async () => {
    const spec = { ids: [page['chats/open']!, page['chats/secret']!, page['notes/open']!, page['notes/gone']!, page['other:chats/shared']!], slug: 'chats/secret' };
    const got = {
      local: pageRows(await owner.readVersionHistoryPageRows(spec) as PageRow[]),
      member: each(await sendMember('readVersionHistoryPageRows', [spec]), history),
      bySlug: each(await sendMember('readVersionHistoryPageRows', [{ ids: [], slug: 'chats/secret' }]), history),
      readableSlug: each(await sendMember('readVersionHistoryPageRows', [{ ids: [], slug: 'chats/open' }]), history),
      missingSlug: each(await sendMember('readVersionHistoryPageRows', [{ ids: [], slug: 'chats/missing' }]), history),
      // The control: the owner's in-process read finds the slug in the source the member is not granted.
      localOther: pageRows(await owner.readVersionHistoryPageRows({ ids: [], slug: 'chats/shared' }) as PageRow[]),
      otherSlug: each(await sendMember('readVersionHistoryPageRows', [{ ids: [], slug: 'chats/shared' }]), history),
    };
    expect(got).toEqual({
      local: ['notes/open|default|false', 'chats/open|default|false', 'chats/secret|default|false', 'other:chats/shared|other|false', 'notes/gone|default|true'],
      member: both(['notes/open|default|false', 'chats/open|default|false']),
      bySlug: both([]),
      readableSlug: both(['chats/open|default|false']),
      missingSlug: both([]),
      localOther: ['other:chats/shared|other|false'],
      otherSlug: both([]),
    });
  });

  test('the version history slug match reaches the store scoped to the member grant, whatever scope the member sent', async () => {
    const scopes = async (spec: Record<string, unknown>) => {
      const seen = await storeSpecs(() => sendMember('readVersionHistoryPageRows', [spec]));
      return seen.map(s => ({ sourceId: s.sourceId ?? null, sourceIds: s.sourceIds ?? null }));
    };
    const granted = { sourceId: null, sourceIds: ['default'] };
    const nothing = { sourceId: null, sourceIds: ['gbrain-guard-pad/none'] };
    const ownSource = { sourceId: 'default', sourceIds: null };
    expect({
      unscoped: await scopes({ ids: [], slug: 'chats/shared' }),
      other: await scopes({ ids: [], slug: 'chats/shared', sourceId: 'other' }),
      mixed: await scopes({ ids: [], slug: 'chats/shared', sourceIds: ['other', 'default'] }),
      own: await scopes({ ids: [], slug: 'chats/open', sourceId: 'default' }),
    }).toEqual({
      // One spec per path: the frame call and the held-transaction call.
      unscoped: [granted, granted],
      other: [nothing, nothing],
      mixed: [granted, granted],
      own: [ownSource, ownSource],
    });
  });

  test('a page the member may not read costs the same engine member calls as a missing page, on both reads', async () => {
    const spec = quotedPageMatchSpec();
    // Warm both paths once so a first-call cache does not count.
    await memberCalls('listFactQuotedPageMatches', [{ ids: [fact.viaSecret!], ...spec }]);
    await memberCalls('readVersionHistoryPageRows', [{ ids: [], slug: 'chats/secret' }]);
    const quotedHidden = await memberCalls('listFactQuotedPageMatches', [{ ids: [fact.viaSecret!], ...spec }]);
    const quotedMissing = await memberCalls('listFactQuotedPageMatches', [{ ids: [fact.viaMissing!], ...spec }]);
    const historyHidden = await memberCalls('readVersionHistoryPageRows', [{ ids: [], slug: 'chats/secret' }]);
    const historyMissing = await memberCalls('readVersionHistoryPageRows', [{ ids: [], slug: 'chats/missing' }]);
    expect({ quoted: quotedHidden, history: historyHidden }).toEqual({ quoted: quotedMissing, history: historyMissing });
    // The guard's lookups all ran, with input, on both paths (so each one reached the store).
    for (const out of [quotedHidden, quotedMissing, historyHidden, historyMissing]) {
      for (const path of [out.frame, out.txn]) {
        expect(path.calls.filter(c => /^(listPageRefsByIds|filterPageIdsByFrontmatter|readCallerPageAccess)x/.test(c))).toEqual(
          ['filterPageIdsByFrontmatterx1', 'listPageRefsByIdsx1', 'readCallerPageAccessx1']);
        expect(path.empty.filter(n => ['listPageRefsByIds', 'filterPageIdsByFrontmatter', 'readCallerPageAccess'].includes(n))).toEqual([]);
      }
    }
  });
});
