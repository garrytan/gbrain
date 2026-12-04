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
 *    - the pool reads (listPooledFactRows, listPoolEntityPairs) leave the fact out, when the client sends no floor and
 *      when it sends a lower one; a stricter floor the client sends still applies;
 *    - the same member's key with no floor reads the fact (the control: the floor, not the brain policy, hides it).
 * 2. Fails on: a server that answers a member key's fact reads under the client's floor (none here) instead of the
 *    credential's.
 * 3. Seam: none below the engine: a real owner, a real v3 listener, real served connections. Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { listenServed, type ServedListener } from '../src/core/rust-engine/served/listener.ts';
import { connectServed, type ServedConnection } from '../src/core/rust-engine/served/client.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { setMinTrust } from '../src/core/trust/min-trust.ts';
import { setRowTier } from '../src/core/trust/page-handlers.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { loadRustArmAddon, rustArmAddonPath } from './engine-parity/rust-arm.ts';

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

type Outcome = { code: string; value: unknown };
const settle = (p: Promise<unknown>): Promise<Outcome> => p.then(value => ({ code: 'ok', value }), (e: { code?: string; reason?: string; message?: string }) => ({ code: `${e.code ?? String(e.message)}${e.reason ? `:${e.reason}` : ''}`, value: e.message }));

let dir = '';
let owner: RustEngine;
let listener: ServedListener;
const keys = { floored: '', plain: '' };
const id: Record<string, number> = {};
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
});
