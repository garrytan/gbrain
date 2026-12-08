/**
 * BrainEngine parity — a fact purge of a claim that holds a whitespace character the pre-v353 Postgres fold and the
 * current fold disagree on (U+0085, U+1680), on a source that records belief events.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on PGLite, Postgres and Rust, the claim's recorded fact events carry the brain's current fingerprint,
 *    `purge_fact` commits, every one of those events loses its value and is marked purged, no event keeps the claim's
 *    text, and the whole belief_events chain after the purge is the same on every engine.
 *  - Regression: the claims a purge passes (`claims`, belief/purge.ts redactPurgedKeys) reach the Rust store as
 *    `legacyClaims`, which it does not match (belief_purge_ledger.rs); a Rust fold that differed from the SQL fold for
 *    these characters would leave the claim's history unredacted on Rust while PGLite and Postgres redacted it.
 *  - Why existing coverage misses it: test/belief-ledger-fingerprint-v3.test.ts runs PGLite and Postgres only
 *    (test/helpers/belief-ledger.ts has no Rust arm), and the purge parity files (belief-purge-ledger,
 *    fact-purge-receipt-e2e) use ASCII claims only. A Rust store cannot hold an event under the pre-v353 fingerprint:
 *    nothing copies belief_* rows into it (the shadow seed reports them as a gap that refuses a swap, an engine
 *    migration refuses a brain with belief events, a Rust restore takes Rust archives only), and its fold has matched
 *    the current list since it first landed. So this file pins the purge on the current fingerprint.
 *  - Seam: none. Real engines; rows are seeded through typed members and the production ledger enable path, and the
 *    recorded fingerprints are read through the page purge's typed inventory read (listLifetimeClaimEvents).
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { operations } from '../../src/core/operations.ts';
import { registerLocalWriter } from '../../src/core/persistence/identity.ts';
import { enableBeliefCoverage, parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const SRC = 'default';
const SLUG = 'companies/acme-example';
const KEPT = 'Acme sells widgets';
const CLAIMS = [['U+0085', 'Next\u0085line claim of Acme'], ['U+1680', 'Ogham\u1680space claim of Acme']] as const;
const purge = operations.find((o) => o.name === 'purge_fact')!;

const fence = (rows: string[]) => `<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
${rows.join('\n')}
<!--- gbrain:facts:end -->`;
const row = (n: number, claim: string) => `| ${n} | ${claim} | fact | 1.0 | world | medium | 2026-01-01 |  | chat |  |`;

const contextFor = (engine: BrainEngine) => ({ engine, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId: SRC,
  logger: { info() {}, warn() {}, error() {} } }) as unknown as OperationContext;

/** The source's belief_events chain: per event in id order its kind, type, purged flag and value (uuids folded). */
async function chain(engine: BrainEngine): Promise<string[]> {
  const rows = await engine.readBeliefHistoryRows({ sourceId: SRC, slug: null, subjectKey: null, afterId: 0, limit: 1000, recordedAfter: null,
    recordedUntil: null, subjectKeys: null, beforeId: null, descending: false });
  return rows.map(r => [r.subject_kind, r.event_type, r.purged, JSON.stringify(typeof r.value === 'string' ? JSON.parse(r.value as string) : r.value ?? null)]
    .map(String).join('|').replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>').replace(/"f\d+"/g, '"f<id>"'));
}

async function purgeClaim(engine: BrainEngine, backend: ParityBackend, claim: string) {
  await registerLocalWriter(engine, 'cli');
  const page = await engine.putPage(SLUG, { type: 'company', title: 'Acme Example', timeline: '',
    compiled_truth: `# Acme Example\n\n## Facts\n\n${fence([row(1, KEPT), row(2, claim)])}\n` } as never);
  await engine.insertFacts([KEPT, claim].map(fact => ({ fact, entity_slug: SLUG, kind: 'fact', visibility: 'world', source: 'chat' })) as never, { source_id: SRC });
  await enableBeliefCoverage(engine, backend, SRC);
  const facts = await engine.listFactsSince(SRC, new Date(0), { activeOnly: false, limit: 100 } as never);
  const target = facts.find(f => f.fact === claim)!;
  const factHash = (await engine.loadPurgeTarget(Number(target.id), SRC))!.fact_hash;
  // The claim's recorded events with their fingerprints (the page purge's own inventory read).
  const lifetimes = await engine.listPageBeliefLifetimes(SRC, SLUG, Number(page.id));
  const before = (await engine.listLifetimeClaimEvents(SRC, lifetimes, 0)).filter(e => e.claim === claim);
  const ctx = contextFor(engine);
  const dry = await purge.handler(ctx, { id: Number(target.id), all_subjects: true, dry_run: true }) as Record<string, unknown>;
  const done = await purge.handler(ctx, { id: Number(target.id), all_subjects: true, confirm: dry.confirm_token, expected_revision: dry.expected_revision,
    request_id: crypto.randomUUID() }) as Record<string, unknown>;
  const after = await chain(engine);
  return {
    state: done.state,
    recorded: before.length,
    // The recorded events carry the fingerprint the purge names (the fact row's own).
    fingerprints: before.map(r => typeof r.claim_fp === 'string' && r.claim_fp === factHash),
    plaintext: after.some(line => line.includes(claim.slice(0, 9))),
    chain: after,
  };
}

describe('engine parity: a fact purge of a claim the two whitespace folds disagree on', () => {
  for (const [label, claim] of CLAIMS) {
    parityTest(`purge_fact redacts every recorded event of a ${label} claim and leaves the same ledger`, {
      methods: ['putPage', 'insertFacts', 'listFactsSince', 'transaction', 'loadPurgeTarget', 'planFactPurgeIds', 'insertFactPurge', 'deletePurgedFacts',
        'redactPurgedBeliefKeys', 'listBeliefCarrierEvents', 'readBeliefHistoryRows', 'listPageBeliefLifetimes', 'listLifetimeClaimEvents'],
      timeout: 300_000,
    }, async (engine, backend) => {
      const got = await purgeClaim(engine, backend, claim);
      expect(got.state).toBe('committed');
      expect(got.recorded).toBeGreaterThan(0);
      expect(got.fingerprints.every(Boolean)).toBe(true);
      expect(got.plaintext).toBe(false);
      return got;
    });
  }
});
