/**
 * C1 carry parity: the two withdrawal reads a facts-fence import makes (facts/withdrawal.ts), on every arm (PGLite
 * always; Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts). `listFactWithdrawalDates` gives
 * the earliest withdrawal of each fence row (preserveWithdrawnFenceRows strikes those rows again on re-import), and
 * `hasWithdrawnFenceClaim` says whether a malformed fence holds a withdrawn or purged claim
 * (assertPreparedFactWithdrawals refuses such a fence).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: both members match a claim by its fingerprint or its v1 fingerprint, within the source, at the claim's
 *    visibility (`hasWithdrawnFenceClaim`: any visibility when the claim has none), under subject '*' or the subject
 *    (any subject when it is null); `hasWithdrawnFenceClaim` also reads the fact purge ledger. A small page with a facts
 *    fence imports; a withdrawn row is struck again with its withdrawal date when the page is imported again; the
 *    prepared-import guard refuses a changed body with `revision_conflict` and a malformed fence holding a withdrawn or
 *    purged claim with `invalid_fence` / `withdrawn_claim_in_malformed_fence`. Each answer is the same on every arm.
 *  - Regression: both reads ran through `executeRaw`, which the Rust engine refuses, so every import of a page with a
 *    facts fence on a Rust brain stopped with a typed `engine_capability_missing` before it saved the page.
 *  - Why existing coverage misses it: test/withdrawal-fence-sql-pin.test.ts pins the Postgres statement text only, and
 *    the withdrawal tests run the SQL engines; no case drove a facts-fence import through a Rust arm.
 *  - Seam: none. Real engines, typed members. test/fact-withdrawal-dates-sql-pin.test.ts pins the Postgres text.
 *
 * Strict: a typed `engine_capability_missing` anywhere in a case is a failure, and the completion check below proves
 * every selected arm reached both members (transactions included). The guard and import cases do not declare the two
 * members: the import reaches them through facts/withdrawal.ts, and the completion check holds every arm to that.
 */
import { afterAll, describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { assertPreparedFactWithdrawals } from '../../src/core/facts/withdrawal.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { parseFactsFence } from '../../src/core/facts-fence.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { normalizeLoweredClaim } from '../../src/core/facts/withdrawal-schema.ts';
import { createHash } from 'node:crypto';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['listFactWithdrawalDates', 'hasWithdrawnFenceClaim'] as const;

/** The engine, with each member call recorded as reached on success and a typed refusal turned into a failure (transactions included). */
function strict(engine: BrainEngine, backend: string): BrainEngine {
  const wrap = (target: BrainEngine): BrainEngine => new Proxy(target, {
    get(next, prop, receiver) {
      const value = Reflect.get(next, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        if ((prop === 'transaction' || prop === 'transactionDirect') && typeof args[0] === 'function') {
          const run = args[0] as (tx: BrainEngine) => unknown;
          args = [(tx: BrainEngine) => run(wrap(tx)), ...args.slice(1)];
        }
        const result = (value as (...a: unknown[]) => unknown).apply(target, args);
        if (!(result instanceof Promise)) return result;
        return result.then(done => { reached.add(`${backend}:${prop}`); return done; }, (error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${prop}: typed refusal is a parity failure`);
          throw error;
        });
      };
    },
  });
  return wrap(engine);
}

afterAll(() => {
  for (const backend of selected()) for (const member of MEMBERS) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true);
});

const SRC = 'default';
const SLUG = 'people/fence-example';
const OTHER = 'people/other-fence-example';
const T1 = '2026-03-01T10:00:00.000Z';
const T2 = '2026-03-05T10:00:00.000Z';
const T3 = '2026-02-10T10:00:00.000Z';
const REQUEST = '6f9619ff-8b86-4d01-b42d-00cf4fc964aa';

/**
 * The fingerprint `gbrain_fact_fingerprint` gives (facts/withdrawal-schema.ts), so each arm can hold the same purge
 * tombstone. The tombstone writer is another lane's member (its claim read, `loadPurgeTarget`, is not served on Rust):
 * the Rust arm seeds it through its store handle, as test/engine-parity/part7b-71a.test.ts does.
 */
const fingerprint = (claim: string) => createHash('sha256').update(normalizeLoweredClaim(claim.trim().toLowerCase().replace(/\s+/g, ' '))).digest('hex');

async function purge(engine: BrainEngine, backend: string, visibility: string, subject: string, claim: string): Promise<void> {
  const tombstone = { sourceId: SRC, visibility, subject, factHash: fingerprint(claim), requestId: REQUEST, actor: 'owner:local', reason: 'parity' };
  if (backend === 'rust') await (engine as unknown as RustEngine).openStore('insertFactPurge').brain.insertFactPurge(tombstone);
  else await engine.insertFactPurge(tombstone);
}

async function seed(engine: BrainEngine, backend: string): Promise<void> {
  await purge(engine, backend, 'world', '*', 'Prefers email');
  await purge(engine, backend, 'private', SLUG, 'Has a budget');
  await purge(engine, backend, 'world', OTHER, 'Plays chess');
  await engine.insertFactWithdrawal(SRC, 'world', 'Lives in Lisbon', SLUG, T1);
  await engine.insertFactWithdrawal(SRC, 'private', 'Rides a bike', '*', T1);
}

const HEADER = '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n'
  + '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|\n';
const row = (n: number, claim: string, visibility: string) => `| ${n} | ${claim} | preference | 1.0 | ${visibility} | medium | 2026-01-01 |  | chat |  |\n`;
/** A facts fence with no end marker, holding one row: the import guard reads its rows as ambiguous claims. */
const unbalanced = (claim: string, visibility: string) => `# Fence Example\n\n<!--- gbrain:facts:begin -->\n${HEADER}${row(1, claim, visibility)}`;
const fenced = (rows: string) => `# Fence Example\n\n<!--- gbrain:facts:begin -->\n${HEADER}${rows}<!--- gbrain:facts:end -->\n`;
const pageFile = (rows: string) => `---\ntype: person\ntitle: Fence Example\n---\n\n${fenced(rows)}`;

const outcome = async (run: () => Promise<unknown>) => {
  try { await run(); return 'passed'; } catch (e) {
    const err = e as { code?: string; canonical?: string; reason?: string; fence?: { section?: string } };
    return { code: err.code, canonical: err.canonical, reason: err.reason, section: err.fence?.section };
  }
};

const storedFence = async (engine: BrainEngine) => {
  const page = await engine.getPage(SLUG, { sourceId: SRC });
  expect(page).not.toBeNull();
  return parseFactsFence(page!.compiled_truth).facts
    .map(f => ({ row: f.rowNum, claim: f.claim, visibility: f.visibility, active: f.active, validUntil: f.validUntil ?? null, context: f.context ?? null }));
};

describe('C1 carry: the withdrawal reads of a facts fence', () => {
  parityTest('hasWithdrawnFenceClaim matches both ledgers at the visibility, for the subject', { methods: ['insertFactWithdrawal', 'hasWithdrawnFenceClaim'] }, async (raw, backend) => {
    const engine = strict(raw, backend);
    await seed(engine, backend);
    const has = (claim: string, visibility: string | null, subject: string | null, sourceId = SRC) =>
      engine.hasWithdrawnFenceClaim(sourceId, [{ claim, visibility }], subject);
    const out = {
      none: await engine.hasWithdrawnFenceClaim(SRC, [], SLUG),
      purgeWildcard: await has('  PREFERS   email. ', 'world', SLUG),
      purgeWildcardNoSubject: await has('Prefers email', 'world', null),
      purgeAnyVisibility: await has('Prefers email', null, OTHER),
      purgeOtherVisibility: await has('Prefers email', 'private', SLUG),
      purgeSubject: await has('Has a budget', 'private', SLUG),
      purgeNotThatSubject: await has('Has a budget', 'private', OTHER),
      purgeAnySubject: await has('Plays chess', 'world', null),
      purgeOtherSubject: await has('Plays chess', 'world', SLUG),
      withdrawalSubject: await has('lives in LISBON', 'world', SLUG),
      withdrawalNotThatSubject: await has('Lives in Lisbon', 'world', OTHER),
      withdrawalAnySubject: await has('Lives in Lisbon', null, null),
      withdrawalWildcard: await has('Rides a bike', 'private', OTHER),
      withdrawalOtherVisibility: await has('Rides a bike', 'world', OTHER),
      otherSource: await has('Prefers email', 'world', SLUG, 'missing'),
      unknownClaim: await has('Flies kites', null, null),
      oneOfMany: await engine.hasWithdrawnFenceClaim(SRC, [{ claim: 'Flies kites', visibility: 'world' }, { claim: 'Plays chess', visibility: null }], OTHER),
    };
    expect(out).toEqual({ none: false, purgeWildcard: true, purgeWildcardNoSubject: true, purgeAnyVisibility: true, purgeOtherVisibility: false,
      purgeSubject: true, purgeNotThatSubject: false, purgeAnySubject: true, purgeOtherSubject: false, withdrawalSubject: true,
      withdrawalNotThatSubject: false, withdrawalAnySubject: true, withdrawalWildcard: true, withdrawalOtherVisibility: false,
      otherSource: false, unknownClaim: false, oneOfMany: true });
    return out;
  });

  parityTest('listFactWithdrawalDates returns the earliest matching withdrawal per claim row', { methods: ['insertFactWithdrawal', 'listFactWithdrawalDates'] }, async (raw, backend) => {
    const engine = strict(raw, backend);
    await engine.insertFactWithdrawal(SRC, 'private', 'Claim A', '*', T2);
    await engine.insertFactWithdrawal(SRC, 'private', 'Claim A', 'people/x', T1);
    await engine.insertFactWithdrawal(SRC, 'private', 'Claim B', 'people/y', T3);
    await engine.insertFactWithdrawal(SRC, 'world', 'Claim C', '*', T3);
    const claims = [
      { row_num: 3, claim: 'claim a', visibility: 'world' },
      { row_num: 2, claim: 'CLAIM B!', visibility: 'private' },
      { row_num: 1, claim: 'claim  a.', visibility: 'private' },
      { row_num: 4, claim: 'Claim C', visibility: 'world' },
      { row_num: 5, claim: 'Claim D', visibility: 'world' },
    ];
    const dates = async (subject: string | null, sourceId = SRC) => (await engine.listFactWithdrawalDates(sourceId, claims, subject))
      .map(r => ({ row_num: r.row_num, withdrawn_at: r.withdrawn_at.toISOString() }))
      .sort((a, b) => a.row_num - b.row_num);
    const out = { any: await dates(null), x: await dates('people/x'), other: await dates('people/z'), otherSource: await dates(null, 'missing'),
      empty: await engine.listFactWithdrawalDates(SRC, [], null) };
    expect(out).toEqual({
      any: [{ row_num: 1, withdrawn_at: T1 }, { row_num: 2, withdrawn_at: T3 }, { row_num: 4, withdrawn_at: T3 }],
      x: [{ row_num: 1, withdrawn_at: T1 }, { row_num: 4, withdrawn_at: T3 }],
      other: [{ row_num: 1, withdrawn_at: T2 }, { row_num: 4, withdrawn_at: T3 }],
      otherSource: [],
      empty: [],
    });
    return out;
  });

  parityTest('a prepared import refuses a changed body and a malformed fence that holds a purged or withdrawn claim', { methods: ['insertFactWithdrawal'] }, async (raw, backend) => {
    const engine = strict(raw, backend);
    await seed(engine, backend);
    const guard = (body: string, timeline: string, subject?: string) => outcome(() => assertPreparedFactWithdrawals(engine, SRC, body, timeline, subject));
    const out = {
      withdrawnRowUnstruck: await guard(fenced(row(1, 'Lives in Lisbon', 'world')), '', SLUG),
      withdrawnRowInTimeline: await guard('# Fence Example\n', fenced(row(1, 'Lives in Lisbon', 'world')), SLUG),
      withdrawnRowOtherSubject: await guard(fenced(row(1, 'Lives in Lisbon', 'world')), '', OTHER),
      purgedInBody: await guard(unbalanced('Prefers email', 'world'), '', SLUG),
      purgedInTimeline: await guard('# Fence Example\n', unbalanced('Prefers email', 'world'), SLUG),
      purgedNoSubject: await guard(unbalanced('Plays chess', 'world'), ''),
      purgedOtherVisibility: await guard(unbalanced('Prefers email', 'private'), '', SLUG),
      purgedOtherSubject: await guard(unbalanced('Plays chess', 'world'), '', SLUG),
      withdrawn: await guard(unbalanced('Lives in Lisbon', 'world'), '', SLUG),
      withdrawnOtherSubject: await guard(unbalanced('Lives in Lisbon', 'world'), '', OTHER),
      clean: await guard(unbalanced('Flies kites', 'world'), '', SLUG),
    };
    const refused = (section: string) => ({ code: 'invalid_params', canonical: 'invalid_fence', reason: 'withdrawn_claim_in_malformed_fence', section });
    const conflict = { code: 'revision_conflict', canonical: undefined, reason: undefined, section: undefined };
    expect(out).toEqual({ withdrawnRowUnstruck: conflict, withdrawnRowInTimeline: conflict, withdrawnRowOtherSubject: 'passed',
      purgedInBody: refused('body'), purgedInTimeline: refused('timeline'), purgedNoSubject: refused('body'),
      purgedOtherVisibility: 'passed', purgedOtherSubject: 'passed', withdrawn: refused('body'), withdrawnOtherSubject: 'passed', clean: 'passed' });
    return out;
  });

  parityTest('a small page with a facts fence imports, and a withdrawn row is struck again with its date on re-import', {
    methods: ['insertFactWithdrawal', 'getPage'], timeout: 60_000,
  }, async (raw, backend) => {
    const engine = strict(raw, backend);
    const file = pageFile(row(1, 'Prefers email', 'world') + row(2, 'Lives in Lisbon', 'world') + row(3, 'Has a garden', 'private'));
    const first = await importFromContent(engine, SLUG, file, { sourceId: SRC });
    expect(first.status).toBe('imported');
    const before = await storedFence(engine);
    expect(before.map(f => [f.row, f.claim, f.active])).toEqual([[1, 'Prefers email', true], [2, 'Lives in Lisbon', true], [3, 'Has a garden', true]]);
    await engine.insertFactWithdrawal(SRC, 'world', 'Lives in Lisbon', SLUG, T1);
    await engine.insertFactWithdrawal(SRC, 'private', 'Has a garden', OTHER, T1);
    // The source edits the page (a new row 4); its stale copy of row 2 does not bring the withdrawn claim back.
    const second = await importFromContent(engine, SLUG, file.replace('<!--- gbrain:facts:end -->', row(4, 'Flies kites', 'world').trimEnd() + '\n<!--- gbrain:facts:end -->'), { sourceId: SRC });
    expect(second.status).toBe('imported');
    const after = await storedFence(engine);
    expect(after).toEqual([
      before[0],
      { row: 2, claim: 'Lives in Lisbon', visibility: 'world', active: false, validUntil: '2026-03-01', context: 'forgotten: memory withdrawn' },
      before[2],
      { row: 4, claim: 'Flies kites', visibility: 'world', active: true, validUntil: null, context: null },
    ]);
    return { first: first.status, second: second.status, before, after };
  });
});
