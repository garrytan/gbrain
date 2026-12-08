/**
 * Every remote read whose arguments carry a trust floor gets the credential's floor on the served wire (multi-user trunk
 * follow-up D2; rulings EMBER-mu2-e7done:2003-PST and EMBER-mu2-D2scope:0016-PST).
 *
 * 1. Protects: served/remote-trust-floor.ts TRUST_FLOOR_PATHS (the engine filters the read) and FLOOR_NOT_FILTERED (it
 *    cannot) are together exactly the trust floors a scan of the BrainEngine types finds in the reads a remote caller
 *    reaches (owner-ipc/routes.ts OWNER_IPC_REMOTE_READS), path by path, so a new read that takes a floor, or a floor
 *    moved to another argument, fails here until it is classified; every remote read is in exactly one class under a
 *    credential floor (filtered, guarded, no memory text, refused), and every read the engine cannot filter is refused;
 *    a read with no memory text names what it returns and takes no floor; every floor on the table is a floor field
 *    (`minTrust` or `floor`), never some other trust tier field the server would raise;
 *    the scan itself finds a floor in a parameter, an options object, a nested scope, an intersection, a type
 *    parameter's constraint, a narrower tier union, any overload, an array element, an index signature value and a
 *    mapped type's property, marks the parts a caller may leave out, and skips
 *    a string field that is not a trust tier.
 * 2. Fails on: a remote read that takes a client-chosen floor and is missing from the table (it would run under the
 *    client's floor), a stale or wrong path, a read in two classes or none, a read the engine cannot filter that runs
 *    under a floor, a non-floor tier field on the table, or a scan that finds nothing.
 * 3. Seam: none. The TypeScript compiler reads src/core/engine.ts; the scan fixture is a synthetic engine file.
 *    The pool-guard check uses real PGLite facts/pages and remoteMemberPolicy with ambient caller claims.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { OWNER_IPC_REMOTE_READS } from '../src/core/rust-engine/owner-ipc/routes.ts';
import { FLOOR_CHECKED_BY_GUARD, FLOOR_NOT_FILTERED, NO_MEMORY_TEXT, readsRefusedUnderFloor, TRUST_FLOOR_PATHS } from '../src/core/rust-engine/served/remote-trust-floor.ts';
import { FACT_ID_GUARD_MEMBERS } from '../src/core/rust-engine/served/remote-fact-guard.ts';
import { trustFloorInventory } from './helpers/trust-floor-inventory.ts';

const root = join(import.meta.dir, '..');
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

describe('the served trust floor table', () => {
  // One PGLite brain for the pool-guard check, opened here and closed in afterAll so it cannot outlive this file in a shared shard process.
  let engine: PGLiteEngine;
  beforeAll(async () => {
    const { PGLiteEngine } = await import('../src/core/pglite-engine.ts');
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 120_000);
  afterAll(async () => { await engine?.disconnect(); });

  test('classifies exactly the trust floors the remote reads take, path by path', () => {
    const scanned = trustFloorInventory(root, OWNER_IPC_REMOTE_READS);
    expect(Object.keys(scanned).length).toBeGreaterThan(80);
    const table: Record<string, string[]> = {};
    for (const [m, r] of Object.entries(TRUST_FLOOR_PATHS)) table[m] = [...r.raise, ...(r.unread ?? [])].sort();
    for (const [m, r] of Object.entries(FLOOR_NOT_FILTERED)) table[m] = [...(table[m] ?? []), ...r.paths].sort();
    const missing = Object.keys(scanned).filter(m => !Object.hasOwn(table, m));
    const extra = Object.keys(table).filter(m => !Object.hasOwn(scanned, m));
    const wrong = Object.keys(scanned).filter(m => Object.hasOwn(table, m) && JSON.stringify(table[m]) !== JSON.stringify(scanned[m]));
    const both = Object.keys(TRUST_FLOOR_PATHS).filter(m => Object.hasOwn(FLOOR_NOT_FILTERED, m));
    const nothingRaised = Object.entries(TRUST_FLOOR_PATHS).filter(([, r]) => r.raise.length === 0).map(([m]) => m);
    expect({ missing, extra, wrong, both, nothingRaised }).toEqual({ missing: [], extra: [], wrong: [], both: [], nothingRaised: [] });
  }, 120_000);

  test('puts every remote read in exactly one class under a credential floor', () => {
    const classes = {
      floored: Object.keys(TRUST_FLOOR_PATHS), guarded: Object.keys(FLOOR_CHECKED_BY_GUARD),
      noMemoryText: Object.keys(NO_MEMORY_TEXT), refused: readsRefusedUnderFloor(),
    };
    const all = Object.values(classes).flat();
    const counts = new Map<string, number>();
    for (const m of all) counts.set(m, (counts.get(m) ?? 0) + 1);
    expect({
      notRemoteRead: all.filter(m => !OWNER_IPC_REMOTE_READS.has(m)),
      twice: [...counts].filter(([, n]) => n > 1).map(([m]) => m),
      unclassified: [...OWNER_IPC_REMOTE_READS].filter(m => !counts.has(m)),
      notFilteredRefused: Object.keys(FLOOR_NOT_FILTERED).filter(m => !classes.refused.includes(m)),
      guardedIsFactGuard: [...classes.guarded].sort(),
      sizes: Object.fromEntries(Object.entries(classes).map(([k, v]) => [k, v.length])),
    }).toEqual({
      notRemoteRead: [], twice: [], unclassified: [], notFilteredRefused: [],
      guardedIsFactGuard: [...FACT_ID_GUARD_MEMBERS].sort(),
      sizes: { floored: 63, guarded: 5, noMemoryText: 16, refused: OWNER_IPC_REMOTE_READS.size - 84 },
    });
  });

  test('every fact-id guarded read enforces the credential floor, while unclassified reads stay refused', async () => {
    const { setRowTier } = await import('../src/core/trust/page-handlers.ts');
    const { withMemberClaim } = await import('../src/core/member-claim.ts');
    const { withRemoteCaller } = await import('../src/core/remote-caller.ts');
    const { withCallerAccess } = await import('../src/core/search/private-visibility.ts');
    const { remoteMemberPolicy } = await import('../src/core/rust-engine/served/remote-member-policy.ts');
    const slug = 'notes/floor-example';
    await engine.putPage(slug, { type: 'note', title: 'Floor example', compiled_truth: 'Public notes.', timeline: '', frontmatter: {} });
    const ids: number[] = [];
    for (const tier of ['user_confirmed', 'external_untrusted'] as const) {
      const inserted = await engine.insertFacts([{
        fact: 'Floor example ' + tier, kind: 'fact', visibility: 'world', source: 'test', source_markdown_slug: slug, row_num: ids.length + 1,
        valid_from: new Date(),
      }], { source_id: 'default' });
      const id = Number(inserted.ids[0]);
      ids.push(id);
      await setRowTier(engine, { table: 'facts', id, sourceId: 'default', tier, ceiling: 'user_confirmed' });
    }
    const claim = { clientId: 'floor-example', sourceId: 'default', allowedSources: ['default'], minTrust: 'agent_written' as const };
    const read = (member: string, args: unknown[]) => withRemoteCaller(true, () => withCallerAccess(
      { identity: [], audience: null, audienceIdentities: [], hidePrivate: true }, () => withMemberClaim(claim, () => {
        const method = async function (this: typeof engine, ...a: unknown[]) {
          return (this[member as keyof typeof engine] as (...p: unknown[]) => Promise<unknown>).apply(this, a);
        };
        return remoteMemberPolicy(engine, member, method)(...args);
      })));
    // One case per FLOOR_CHECKED_BY_GUARD entry: how each member takes its fact ids, so every guarded read is proven, not two of five.
    const { quotedPageMatchSpec } = await import('../src/core/search/transcript-quote.ts');
    const cases: Record<string, (fact: number[]) => unknown[]> = {
      listFactHoldingRefs: f => [f],
      listFactSourcePages: f => [f],
      readFactWrittenDates: f => [f],
      readOwnMemberFactIds: f => ['default', f],
      listFactQuotedPageMatches: f => [{ ids: f, ...quotedPageMatchSpec() }],
    };
    expect(Object.keys(cases).sort()).toEqual(Object.keys(FLOOR_CHECKED_BY_GUARD).sort());
    for (const [member, argsFor] of Object.entries(cases)) {
      const direct = await (engine as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[member]!(...argsFor([ids[0]!]));
      if (!['listFactQuotedPageMatches', 'readOwnMemberFactIds'].includes(member)) expect(direct).toHaveLength(1); // Positive control: these are actual stored fact/page rows (the other two need a quoting or member page).
      expect(await read(member, argsFor([ids[0]!]))).toEqual(direct);
      await expect(read(member, argsFor([ids[1]!]))).rejects.toMatchObject({ code: 'permission_denied', reason: 'read_out_of_scope' });
      await expect(read(member, argsFor(ids))).rejects.toMatchObject({ code: 'permission_denied', reason: 'read_out_of_scope' });
      if (member !== 'readOwnMemberFactIds') expect(await read(member, argsFor([]))).toEqual(await (engine as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[member]!(...argsFor([])));
    }
    // A known unclassified read remains denied by the same gate. The reconciliation is not a default allow.
    expect(readsRefusedUnderFloor()).toContain('getPage');
    await expect(read('getPage', [slug])).rejects.toMatchObject({ code: 'permission_denied', reason: 'read_out_of_scope' });
  }, 120_000);

  test('a read with no memory text names what it returns, and takes no trust floor', () => {
    const scanned = trustFloorInventory(root, Object.keys(NO_MEMORY_TEXT));
    expect({
      floors: Object.keys(scanned),
      short: Object.entries(NO_MEMORY_TEXT).filter(([, why]) => why.length < 30).map(([m]) => m),
    }).toEqual({ floors: [], short: [] });
  }, 120_000);

  test('every floor on the table is a floor field', () => {
    const leaves = new Set([...Object.values(TRUST_FLOOR_PATHS).flatMap(r => [...r.raise, ...(r.unread ?? [])]), ...Object.values(FLOOR_NOT_FILTERED).flatMap(r => r.paths)]
      .map(p => p.split('.').at(-1)));
    expect([...leaves].sort()).toEqual(['floor', 'minTrust']);
  });

  test('the scan finds a floor in a parameter, an options object, a nested scope, an intersection, a type parameter, a narrower tier, an overload, an array, an index signature and a mapped type', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-trust-floor-scan-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'src/core'), { recursive: true });
    writeFileSync(join(dir, 'src/core/engine.ts'), `
type TrustTier = 'user_confirmed' | 'tool_observed' | 'agent_written' | 'external_untrusted';
type Mode = 'user_confirmed' | 'other';
type HighTier = 'user_confirmed' | 'tool_observed';
interface Scope { sourceId?: string; minTrust?: TrustTier }
interface Eligibility { floor?: TrustTier; suppressFlagged?: boolean }
export interface BrainEngine {
  bare(floor: TrustTier): Promise<void>;
  opts(slug: string, opts?: Scope): Promise<void>;
  nested(q: { scope: Scope; eligibility?: Eligibility }): Promise<void>;
  mixed(q: Scope & { mode: Mode }): Promise<void>;
  arrays(rows: Scope[]): Promise<void>;
  plain(slug: string): Promise<void>;
  offList(opts?: Scope): Promise<void>;
  generic<T extends { minTrust?: TrustTier }>(opts: T): Promise<void>;
  narrow(q: { floor: HighTier }): Promise<void>;
  overloaded(slug: string): Promise<void>;
  overloaded(slug: string, opts: { eligibility: Eligibility }): Promise<void>;
  byKey(scopes: Record<string, Scope>): Promise<void>;
  mapped(q: Record<'minTrust', TrustTier>): Promise<void>;
}
`);
    expect(trustFloorInventory(dir, ['bare', 'opts', 'nested', 'mixed', 'arrays', 'plain', 'missing', 'generic', 'narrow', 'overloaded', 'byKey', 'mapped'])).toEqual({
      bare: ['0'],
      opts: ['1?.minTrust'],
      nested: ['0.eligibility?.floor', '0.scope.minTrust'],
      mixed: ['0.minTrust'],
      generic: ['0.minTrust'],
      narrow: ['0.floor'],
      overloaded: ['1.eligibility.floor'],
      arrays: ['0[].minTrust'],
      byKey: ['0[*].minTrust'],
      mapped: ['0.minTrust'],
    });
  }, 60_000);
});
