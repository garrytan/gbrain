/**
 * A member key's trust floor on the served wire (multi-user trunk follow-up D; coordinator ruling EMBER-mu2-startD:1150-PST).
 * A key minted or set with `min_trust` (`gbrain auth set-min-trust`) must never read a fact below that tier, whatever
 * floor the client sends. In process the floor comes from the bearer check (`AuthInfo.minTrust`) into each read's
 * eligibility. Over the served wire the client builds the fact reads' scope itself, so the brain server applies the
 * credential's floor: the member key's principal carries it in its member claim (served/auth.ts memberPrincipal,
 * member-claim.ts), the fact-id guard reads under it (served/remote-fact-guard.ts), and the fact pool reads run with the
 * strictest of the client's floor and the credential's (served/remote-trust-floor.ts).
 *
 * Mode: the owner opens with GBRAIN_RUST_MULTIUSER=1 set in-run (after the preload); the test asserts its store reports
 * `multiuser: true`. The member wire switch is injected open (`memberWire`), as the member-key test does.
 *
 * 1. Protects (both served call paths: an ordinary call frame and a call in a transaction the caller holds):
 *    - a member key whose floor is above a fact's tier: the fact-date read refuses an id of that fact
 *      (permission_denied/read_out_of_scope) and answers the date of a fact at or above the floor;
 *    - the quoted page matches read (listFactQuotedPageMatches, Ask B) refuses the same way and runs for ids at or above it;
 *    - the pool reads (listPooledFactRows, listPoolEntityPairs) leave the fact out, when the client sends no floor and
 *      when it sends a lower one; a stricter floor the client sends still applies;
 *    - the same member's key with no floor reads the fact (the control: the floor, not the brain policy, hides it).
 * 2. Fails on: a server that answers a member key's fact reads under the client's floor (none here) instead of the
 *    credential's.
 * 3. Seam: none below the engine: a real owner, a real v3 listener, real served connections. Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { listenServed, type ServedListener } from '../src/core/rust-engine/served/listener.ts';
import { connectServed, type ServedConnection } from '../src/core/rust-engine/served/client.ts';
import { byteBudget, encodeLengthFrame, readLengthFrames } from '../src/core/rust-engine/served/framing.ts';
import { decodeError, decodeValue, encodeValue, type Wire } from '../src/core/rust-engine/owner-ipc/codec.ts';
import { CORRECTION_CUE } from '../src/core/search/saved-facts-match.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { setMinTrust } from '../src/core/trust/min-trust.ts';
import { setRowTier } from '../src/core/trust/page-handlers.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { loadRustArmAddon, rustArmAddonPath } from './engine-parity/rust-arm.ts';
import { quotedPageMatchSpec } from '../src/core/search/transcript-quote.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const saved = process.env.GBRAIN_RUST_MULTIUSER;
const OWNER = 'alice-example';
const MEMBER = 'bob-example';
const FLOOR = 'agent_written';
const REFUSED = 'permission_denied:read_out_of_scope';
const NOTE = (title: string) => ({ type: 'note', title, compiled_truth: `Text of ${title}.`, timeline: '', frontmatter: {} }) as never;
/** [name, tier, entity, valid_from]: `high` and `mid` are above the key's floor, `low` below it; only `high` is at `user_confirmed`. */
const FACTS: ReadonlyArray<[string, string, string, string]> = [
  ['high', 'user_confirmed', 'people/high-example', '2026-05-06T12:00:00Z'],
  ['mid', 'tool_observed', 'people/mid-example', '2026-05-08T12:00:00Z'],
  ['low', 'external_untrusted', 'people/low-example', '2026-05-07T12:00:00Z'],
];
const SCOPE = { sourceId: 'default', worldOnly: true, excludePrivate: true };
/** [slug, tier]: pages and takes at three tiers; `high` and `mid` are at or above the key's floor, `low` below it. */
const TIERS: ReadonlyArray<[string, string]> = [['high', 'user_confirmed'], ['mid', 'tool_observed'], ['low', 'external_untrusted']];
const PAGE = (name: string) => ({ type: 'note', title: `Zebrafinch ${name}`, compiled_truth: `Zebrafinch report ${name}. ${'Long text. '.repeat(40)}`, timeline: '', frontmatter: {} }) as never;
const MATCH = (minTrust?: string) => ({ sources: ['default'], terms: ['fact'], pats: [null], cue: CORRECTION_CUE, supersede: false, excludePrivate: true, worldOnly: true, ...(minTrust ? { minTrust } : {}) });

type Outcome = { code: string; value: unknown };
const settle = (p: Promise<unknown>): Promise<Outcome> => p.then(value => ({ code: 'ok', value }), (e: { code?: string; reason?: string; message?: string }) => ({ code: `${e.code ?? String(e.message)}${e.reason ? `:${e.reason}` : ''}`, value: e.message }));

let dir = '';
let owner: RustEngine;
let listener: ServedListener;
const keys = { floored: '', plain: '' };
const id: Record<string, number> = {};
const pageId: Record<string, number> = {};
const takeId: Record<string, number> = {};
const open: ServedConnection[] = [];
const nameOf = (factId: unknown) => Object.keys(id).find(k => id[k] === Number(factId)) ?? `unknown:${String(factId)}`;

/** The member sent with `token` on an ordinary frame and inside a transaction the caller holds. */
async function sendMember(token: string, member: string, args: unknown[]): Promise<{ frame: Outcome; txn: Outcome }> {
  const c = await connectServed(`gbrain+tcp://127.0.0.1:${listener.port}`, { token });
  open.push(c);
  const frame = await settle(c.request('call', member, args));
  const ref = await c.txn('begin', { readOnly: true }) as string;
  try {
    return { frame, txn: await settle(c.request('call', member, args, { txn: ref })) };
  } finally { await c.txn('rollback', { txn: ref }).catch(() => undefined); }
}
const both = (answer: unknown) => ({ frame: answer, txn: answer });
const each = (out: { frame: Outcome; txn: Outcome }, read: (o: Outcome) => unknown) => ({ frame: read(out.frame), txn: read(out.txn) });
const dates = (o: Outcome) => (o.code !== 'ok' ? o.code
  : Object.fromEntries((o.value as Array<{ id: number | string; d: string }>).map(r => [nameOf(r.id), r.d]).sort(([a], [b]) => a.localeCompare(b))));
const names = (o: Outcome) => (o.code !== 'ok' ? o.code : (o.value as Array<{ id: number | string }>).map(r => nameOf(r.id)).sort());
const entities = (o: Outcome) => (o.code !== 'ok' ? o.code : (o.value as Array<{ entity_slug: string }>).map(r => r.entity_slug).sort());
const pageName = (pid: unknown) => Object.keys(pageId).find(k => pageId[k] === Number(pid)) ?? `unknown:${String(pid)}`;
const takeName = (tid: unknown) => Object.keys(takeId).find(k => takeId[k] === Number(tid)) ?? `unknown:${String(tid)}`;
/** Every page a page read answered, by name (a page outside the fixture names itself `unknown:<id>`, so it fails). */
const pages = (o: Outcome) => (o.code !== 'ok' ? o.code
  : (Array.isArray(o.value) ? o.value : [o.value]).filter(Boolean).map(r => pageName((r as { page_id?: unknown; id?: unknown }).page_id ?? (r as { id: unknown }).id)).sort());
const takes = (o: Outcome) => (o.code !== 'ok' ? o.code : (o.value as Array<{ id?: unknown; take_id?: unknown }>).map(r => takeName(r.take_id ?? r.id)).sort());
/** A raw v3 peer that says hello with `token` and sends frames as given (a frame claim the client chose included). */
async function rawPeer(token: string) {
  const socket = await new Promise<net.Socket>(resolve => { const s = net.createConnection({ host: '127.0.0.1', port: listener.port }, () => resolve(s)); s.on('error', () => {}); });
  const queue: Record<string, unknown>[] = [];
  const waiters: Array<(f: Record<string, unknown>) => void> = [];
  readLengthFrames(socket, { maxFrameBytes: () => 1 << 26, budget: byteBudget(1 << 30), onFrame: f => { const w = waiters.shift(); if (w) w(f); else queue.push(f); }, onBad: () => {} });
  const next = () => queue.length ? Promise.resolve(queue.shift()!) : new Promise<Record<string, unknown>>(r => waiters.push(r));
  socket.write(encodeLengthFrame({ t: 'hello', v: 3, version: 3, caps: [], auth: { scheme: 'bearer', token } })!);
  await next();
  let n = 0;
  const call = async (member: string, args: unknown[], extra: Record<string, unknown> = {}): Promise<Outcome> => {
    socket.write(encodeLengthFrame({ t: 'call', id: ++n, member, args: encodeValue(args), remote: true, ...extra })!);
    const result = await next();
    if (result.ok === true) return { code: 'ok', value: decodeValue(result.value as Wire) };
    const error = decodeError(result.error as never) as { code?: string; reason?: string };
    return { code: `${error.code}${error.reason ? `:${error.reason}` : ''}`, value: null };
  };
  return { call, close: () => socket.destroy() };
}
const day = (name: string) => FACTS.find(f => f[0] === name)![3].slice(0, 10);

describeAddon('a member key\'s trust floor on the served wire', () => {
  beforeAll(async () => {
    process.env.GBRAIN_RUST_MULTIUSER = '1';
    dir = mkdtempSync(join(tmpdir(), 'gbrain-member-trust-floor-'));
    owner = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, servedOptions: { verify: { memberWire: () => true } } });
    await owner.connect({ engine: 'rust', database_path: dir } as never);
    const e = owner as unknown as BrainEngine;
    await addMember(e, OWNER);
    await setOwner(e, OWNER);
    await addMember(e, MEMBER);
    const mint = async (name: string) => {
      const minted = await mintLegacyToken(e, { name, scopes: ['read'], takesHolders: ['world'], sourceGrant: ['default'] });
      await bindCredential(e, { kind: 'token', id: minted.id }, { member: MEMBER });
      return minted;
    };
    const floored = await mint('bob-floored');
    await setMinTrust(e, floored.id, FLOOR);
    keys.floored = floored.token;
    keys.plain = (await mint('bob-plain')).token;
    await owner.putPage('notes/open', NOTE('notes/open'));
    for (const [i, [name, tier, entity, validFrom]] of FACTS.entries()) {
      const out = await owner.insertFacts([{
        fact: `fact ${name}`, kind: 'fact', visibility: 'world', source: 'test', entity_slug: entity, source_markdown_slug: 'notes/open', row_num: i + 1, valid_from: new Date(validFrom),
      }] as never, { source_id: 'default' });
      id[name] = Number(out.ids[0]);
      await setRowTier(owner, { table: 'facts', id: id[name]!, sourceId: 'default', tier: tier as never, ceiling: 'user_confirmed' });
    }
    for (const [name, tier] of TIERS) {
      const page = await owner.putPage(`notes/tier-${name}`, PAGE(name));
      pageId[name] = Number((page as { id: number }).id);
      await owner.sealChunks(`notes/tier-${name}`, [{ chunk_index: 0, chunk_text: `Zebrafinch report ${name}.`, chunk_source: 'compiled_truth' }] as never);
      await setRowTier(owner, { table: 'pages', id: pageId[name]!, sourceId: 'default', tier: tier as never, ceiling: 'user_confirmed' });
    }
    await owner.addTakesBatch(TIERS.map(([name], i) => ({ page_id: pageId.high!, row_num: i + 1, claim: `Zebrafinch take ${name}`, kind: 'take', holder: 'world' })));
    for (const take of await owner.listTakes({ page_id: pageId.high! })) {
      const name = take.claim.replace('Zebrafinch take ', '');
      takeId[name] = Number(take.id);
      await setRowTier(owner, { table: 'takes', id: takeId[name]!, sourceId: 'default', tier: TIERS.find(t => t[0] === name)![1] as never, ceiling: 'user_confirmed' });
    }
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
    expect(owner.openStore('member-trust-floor').multiuser).toBe(true);
  });

  test('the fact-date read refuses an id below the key\'s floor and answers one at or above it', async () => {
    const got = {
      floored: each(await sendMember(keys.floored, 'readFactWrittenDates', [[id.high!, id.low!]]), dates),
      flooredAbove: each(await sendMember(keys.floored, 'readFactWrittenDates', [[id.high!, id.mid!]]), dates),
      plain: each(await sendMember(keys.plain, 'readFactWrittenDates', [[id.high!, id.low!]]), dates),
    };
    expect(got).toEqual({
      floored: both(REFUSED),
      flooredAbove: both({ high: day('high'), mid: day('mid') }),
      plain: both({ high: day('high'), low: day('low') }),
    });
  });

  test('the quoted page matches read refuses an id below the key\'s floor and answers one at or above it', async () => {
    const spec = quotedPageMatchSpec();
    const ran = (o: Outcome) => (o.code !== 'ok' ? o.code : Array.isArray(o.value) ? 'ok' : `not a list: ${JSON.stringify(o.value)}`);
    const got = {
      floored: each(await sendMember(keys.floored, 'listFactQuotedPageMatches', [{ ids: [id.high!, id.low!], ...spec }]), ran),
      flooredAbove: each(await sendMember(keys.floored, 'listFactQuotedPageMatches', [{ ids: [id.high!, id.mid!], ...spec }]), ran),
      plain: each(await sendMember(keys.plain, 'listFactQuotedPageMatches', [{ ids: [id.high!, id.low!], ...spec }]), ran),
    };
    expect(got).toEqual({ floored: both(REFUSED), flooredAbove: both('ok'), plain: both('ok') });
  });

  test('the pooled fact rows leave out a fact below the key\'s floor, whatever lower floor the client sends', async () => {
    const ids = [id.high!, id.mid!, id.low!];
    const got = {
      none: each(await sendMember(keys.floored, 'listPooledFactRows', [SCOPE, undefined, ids]), names),
      lower: each(await sendMember(keys.floored, 'listPooledFactRows', [{ ...SCOPE, minTrust: 'external_untrusted' }, undefined, ids]), names),
      stricter: each(await sendMember(keys.floored, 'listPooledFactRows', [{ ...SCOPE, minTrust: 'user_confirmed' }, undefined, ids]), names),
      plain: each(await sendMember(keys.plain, 'listPooledFactRows', [SCOPE, undefined, ids]), names),
    };
    expect(got).toEqual({ none: both(['high', 'mid']), lower: both(['high', 'mid']), stricter: both(['high']), plain: both(['high', 'low', 'mid']) });
  });

  test('the pool\'s entity pairs leave out a fact below the key\'s floor', async () => {
    const got = {
      floored: each(await sendMember(keys.floored, 'listPoolEntityPairs', [SCOPE, {}]), entities),
      plain: each(await sendMember(keys.plain, 'listPoolEntityPairs', [SCOPE, {}]), entities),
    };
    expect(got).toEqual({ floored: both(['people/high-example', 'people/mid-example']), plain: both(['people/high-example', 'people/low-example', 'people/mid-example']) });
  });

  test('a read the server cannot filter by the floor is refused for a floored key and answered for a plain one', async () => {
    const got = {
      floored: each(await sendMember(keys.floored, 'getPage', ['notes/tier-high']), o => o.code),
      flooredVersions: each(await sendMember(keys.floored, 'getVersions', ['notes/tier-high']), o => o.code),
      plain: each(await sendMember(keys.plain, 'getPage', ['notes/tier-low']), pages),
    };
    expect(got).toEqual({ floored: both(REFUSED), flooredVersions: both(REFUSED), plain: both(['low']) });
  });

  test('a refusal under the floor reaches the client with its one shape', async () => {
    const c = await connectServed(`gbrain+tcp://127.0.0.1:${listener.port}`, { token: keys.floored });
    open.push(c);
    const e = await c.request('call', 'getPage', ['notes/tier-high']).then(() => null, (err: Record<string, unknown>) => err);
    expect({ code: e?.code, reason: e?.reason, retryable: e?.retryable, why: e?.why, detail: e?.detail }).toEqual({
      code: 'permission_denied', reason: 'read_out_of_scope', retryable: false, why: 'the Rust engine refuses a floor',
      detail: 'member=getPage via=served floor=credential read=nothing',
    });
  });

  test('the keyword search leaves out a page below the key\'s floor, whatever lower floor the client sends', async () => {
    const got = {
      none: each(await sendMember(keys.floored, 'searchKeyword', ['Zebrafinch']), pages),
      lower: each(await sendMember(keys.floored, 'searchKeyword', ['Zebrafinch', { minTrust: 'external_untrusted' }]), pages),
      stricter: each(await sendMember(keys.floored, 'searchKeyword', ['Zebrafinch', { minTrust: 'user_confirmed' }]), pages),
      plain: each(await sendMember(keys.plain, 'searchKeyword', ['Zebrafinch']), pages),
    };
    expect(got).toEqual({ none: both(['high', 'mid']), lower: both(['high', 'mid']), stricter: both(['high']), plain: both(['high', 'low', 'mid']) });
  });

  test('the take reads leave out a take below the key\'s floor, in the options and in a nested eligibility scope', async () => {
    const list = (key: string, opts?: unknown) => sendMember(key, 'listTakes', opts === undefined ? [] : [opts]);
    const got = {
      none: each(await list(keys.floored), takes),
      lower: each(await list(keys.floored, { page_id: pageId.high, minTrust: 'external_untrusted' }), takes),
      nestedLower: each(await list(keys.floored, { page_id: pageId.high, eligibility: { floor: 'external_untrusted' } }), takes),
      search: each(await sendMember(keys.floored, 'searchTakes', ['Zebrafinch', { eligibility: { floor: 'external_untrusted' } }]), takes),
      plain: each(await list(keys.plain), takes),
      plainSearch: each(await sendMember(keys.plain, 'searchTakes', ['Zebrafinch']), takes),
    };
    expect(got).toEqual({
      none: both(['high', 'mid']), lower: both(['high', 'mid']), nestedLower: both(['high', 'mid']), search: both(['high', 'mid']),
      plain: both(['high', 'low', 'mid']), plainSearch: both(['high', 'low', 'mid']),
    });
  });

  test('the saved-facts match leaves out a fact below the key\'s floor, whatever lower floor the client sends', async () => {
    const got = {
      none: each(await sendMember(keys.floored, 'matchSavedFacts', [MATCH()]), names),
      lower: each(await sendMember(keys.floored, 'matchSavedFacts', [MATCH('external_untrusted')]), names),
      plain: each(await sendMember(keys.plain, 'matchSavedFacts', [MATCH()]), names),
    };
    expect(got).toEqual({ none: both(['high', 'mid']), lower: both(['high', 'mid']), plain: both(['high', 'low', 'mid']) });
  });

  test('the long-page size read leaves out a page below the key\'s floor, whatever lower floor the client sends', async () => {
    const ids = [pageId.high!, pageId.mid!, pageId.low!];
    const got = {
      none: each(await sendMember(keys.floored, 'readLongPageSizes', [ids, {}, { includeTimeline: false }]), pages),
      lower: each(await sendMember(keys.floored, 'readLongPageSizes', [ids, { minTrust: 'external_untrusted' }, { includeTimeline: false }]), pages),
      plain: each(await sendMember(keys.plain, 'readLongPageSizes', [ids, {}, { includeTimeline: false }]), pages),
    };
    expect(got).toEqual({ none: both(['high', 'mid']), lower: both(['high', 'mid']), plain: both(['high', 'low', 'mid']) });
  });

  test('a frame claim the client chose with a lower floor, or none, never lowers the key\'s floor', async () => {
    // session.ts prepareCall: a member key's call runs under the stored claim, whatever claim the frame carries.
    const raw = await rawPeer(keys.floored);
    try {
      const base = { clientId: 'bob-floored', sourceId: 'default', allowedSources: ['default'] };
      const got = {
        lower: pages(await raw.call('searchKeyword', ['Zebrafinch'], { claim: { ...base, minTrust: 'external_untrusted' } })),
        none: pages(await raw.call('searchKeyword', ['Zebrafinch'], { claim: base })),
        refused: pages(await raw.call('getPage', ['notes/tier-high'], { claim: base })),
      };
      expect(got).toEqual({ lower: ['high', 'mid'], none: ['high', 'mid'], refused: REFUSED });
    } finally { raw.close(); }
  });
});
