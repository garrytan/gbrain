/**
 * A fact purge leaves no plaintext of the claim anywhere in the belief history, across the fact fingerprint change
 * (migration fact_fingerprint_v3) and on every engine.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: after `purge_fact` commits, no belief table row (belief_events: value, cause, prior hash, redacted fields;
 *    belief_redactions; every other belief_* table) holds the purged claim in any spelling: as written (with its
 *    U+0085), lowercased, or folded. That holds when the ledger recorded the claim under the fingerprint Postgres
 *    computed before v353 and the purge runs after the upgrade (PGLite and Postgres), and on a brain of each engine
 *    (PGLite, Postgres, Rust) whose ledger the belief batch writer filled.
 *  - Staged Rust check: the Rust store gets its belief ledger at cut 5.1g-5.3. Before that cut, the Rust arm of the
 *    parity case stops on the typed belief_ledger refusal of the history read, and the last case asserts that the Rust
 *    store refuses belief-ledger use. From 5.1g-5.3 on, the Rust arm must run the case to the end and match the
 *    reference, and the refusal case goes.
 *  - Regression: Postgres folded the locale's [[:space:]] before v353 (U+0085 kept), so the upgrade gives a claim
 *    holding U+0085 a new fingerprint. A purge that matches the ledger by the new fingerprint only leaves every event
 *    recorded under the old one readable, the purged claim included, in `gbrain history` and the belief changes feed.
 *  - Why existing coverage misses it: test/belief-ledger-fingerprint-v3.test.ts checks the events' JSON for the claim as
 *    written only, not belief_redactions or the other belief tables, not the lowercased or folded spellings, and runs
 *    the SQL engines only; the purge parity files (fact-purge-receipt-e2e) use a claim both folds agree on.
 *  - Seam: on the SQL engines, before the upgrade gbrain_fact_fingerprint is replaced by the pre-v353 fold spelled out
 *    here (the locale's [[:space:]]), then v353 runs again and the process fingerprint cache is cleared, as a restart
 *    does. The Rust store has no pre-v353 fold (it always folded the explicit list), so its case has no upgrade step.
 *    Synthetic claims only.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { detectAddonTarget } from '../../src/core/rust-engine/addon-target.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { __fingerprintCacheForTests } from '../../src/core/belief/state.ts';
import { FINGERPRINT_PUNCTUATION } from '../../src/core/facts/withdrawal-schema.ts';
import { lockedBeliefBatch } from '../../src/core/belief/writers.ts';
import { operations } from '../../src/core/operations.ts';
import { registerLocalWriter } from '../../src/core/persistence/identity.ts';
import { MIGRATIONS } from '../../src/core/schema-migrations/registry.generated.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { beliefBrain, beliefEngineCase, beliefPage, type BeliefBrain } from '../helpers/belief-ledger.ts';
import { enableBeliefCoverage, parityArms } from './harness.ts';
import { isCapabilityRefusal } from './arm-capabilities.ts';
import { openRustBrain, removeBrainDir, rustArmAddonPath } from './rust-arm.ts';

/** The purged claim: a U+0085 the two folds disagree on, and a token no other text of the brain holds. */
const CLAIM = 'Quokka\u0085keeps the vault code 4417';
const KEPT = 'Acme sells widgets';
/** Every spelling the claim may take in a ledger row: as written, lowercased, folded (U+0085 to a space), and the token. */
const SPELLINGS = [CLAIM, CLAIM.toLowerCase(), 'quokka keeps the vault code 4417', 'Quokka keeps', 'vault code 4417'];
const TOKEN = /quokka/i;
const purgeOp = operations.find(o => o.name === 'purge_fact')!;

/** The spellings of the claim `text` still holds (empty when none). */
const leaks = (text: string) => [...SPELLINGS.filter(s => text.toLowerCase().includes(s.toLowerCase())), ...(TOKEN.test(text) ? ['token'] : [])];

// ---------------------------------------------------------------------------------------------------------------
// PGLite and Postgres: the ledger records the claim before the upgrade, the purge runs after it.
// ---------------------------------------------------------------------------------------------------------------

/** The pre-v353 fingerprint: Postgres's locale [[:space:]] fold. */
const LEGACY_FINGERPRINT = `CREATE OR REPLACE FUNCTION gbrain_fact_fingerprint(claim TEXT) RETURNS TEXT LANGUAGE SQL IMMUTABLE STRICT AS $fn$
  SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(
    pg_catalog.regexp_replace(pg_catalog.translate(pg_catalog.lower(claim), '${FINGERPRINT_PUNCTUATION.replace(/'/g, "''")}',
    '${' '.repeat([...FINGERPRINT_PUNCTUATION].length)}'), '[[:space:]]+', ' ', 'g'), '\\.(?=[. ]|$)', ' ', 'g'), ' +', ' ', 'g'), ' '), 'UTF8')), 'hex')
$fn$`;

const clearCache = () => { const c = __fingerprintCacheForTests(); c.fingerprints.clear(); c.streams.clear(); };
afterEach(clearCache);

/** The upgrade: v353 again, then a fresh process's empty fingerprint cache. */
async function upgrade(b: BeliefBrain): Promise<void> {
  const migration = MIGRATIONS.find(m => m.name === 'fact_fingerprint_v3');
  expect(migration?.version).toBe(353);
  await b.engine.runMigration(migration!.version, migration!.sql);
  clearCache();
}

/** Every belief_* table and, per table, the spellings of the claim its rows still hold (whole row as text). */
async function beliefTableLeaks(engine: BrainEngine): Promise<Record<string, string[]>> {
  const tables = (await engine.executeRaw<{ t: string }>(
    `SELECT tablename AS t FROM pg_catalog.pg_tables WHERE schemaname = current_schema() AND tablename LIKE 'belief\\_%' ORDER BY tablename`)).map(r => r.t);
  expect(tables).toContain('belief_events');
  expect(tables).toContain('belief_redactions');
  const out: Record<string, string[]> = {};
  for (const t of tables) {
    const rows = await engine.executeRaw<{ row: string }>(`SELECT x::text AS row FROM ${t} x`);
    const found = [...new Set(rows.flatMap(r => leaks(r.row)))];
    if (found.length) out[t] = found;
  }
  return out;
}

const slug = 'companies/acme-example';

async function purgeFact(b: BeliefBrain, claim: string): Promise<Record<string, unknown>> {
  const [row] = await b.engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE source_id = $1 AND fact = $2 AND expired_at IS NULL ORDER BY id LIMIT 1', [b.sourceId, claim]);
  expect(row).toBeDefined();
  const dry = await purgeOp.handler(b.ctx, { id: Number(row!.id), dry_run: true }) as Record<string, any>;
  return await purgeOp.handler(b.ctx, { id: Number(row!.id), confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id: randomUUID() }) as Record<string, unknown>;
}

for (const engineCase of testBackends().map(beliefEngineCase)) {
  describe(`a purge after the fingerprint upgrade leaves no plaintext in belief history (${engineCase.name})`, () => {
    test('the claim recorded before v353 is gone from every belief table after the purge', () => beliefBrain(async b => {
      await b.engine.executeRaw(LEGACY_FINGERPRINT); clearCache();
      await b.put(slug, beliefPage({ facts: [KEPT] }));
      await b.put(slug, beliefPage({ facts: [KEPT, { claim: CLAIM, confidence: '0.6' }] }));
      await b.put(slug, beliefPage({ facts: [KEPT, { claim: CLAIM, confidence: '0.7' }, { claim: 'Acme owns a vault', context: `Per ${CLAIM}.` }] }));
      // The history holds the claim before the purge (else the check below proves nothing).
      expect((await beliefTableLeaks(b.engine)).belief_events).toContain(CLAIM);
      await upgrade(b);
      const done = await purgeFact(b, CLAIM);
      expect(done.state).toBe('committed');
      expect(await beliefTableLeaks(b.engine)).toEqual({});
    }, { managed: true, databaseUrl: engineCase.databaseUrl }), 300_000);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Every engine (PGLite, Postgres, Rust with GBRAIN_TEST_RUST_ARM=1): the belief batch writer fills the ledger, purge_fact
// runs, and the history read through typed members holds no spelling of the claim.
// ---------------------------------------------------------------------------------------------------------------

const { parityTest } = parityArms(testBackends());
const SRC = 'default';
const SLUG = 'people/acme-founder-example';
const REQUEST = '6f9619ff-8b86-4d01-b42d-00cf4fc96353';

const contextFor = (engine: BrainEngine) => ({ engine, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId: SRC,
  logger: { info() {}, warn() {}, error() {} } }) as unknown as OperationContext;

/** The source's whole belief history (every event, value and redaction marks) as text. */
async function historyText(engine: BrainEngine): Promise<{ text: string; events: number }> {
  const rows = await engine.readBeliefHistoryRows({ sourceId: SRC, slug: null, subjectKey: null, afterId: 0, limit: 1000, recordedAfter: null,
    recordedUntil: null, subjectKeys: null, beforeId: null, descending: false });
  return { text: JSON.stringify(rows, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)), events: rows.length };
}

describe('engine parity: a purge leaves no plaintext of the claim in belief history', () => {
  parityTest('purge_fact on a ledger the belief writer filled leaves no spelling of the claim in the history', {
    methods: ['readBeliefHistoryRows', 'listFactsSince'],
    timeout: 300_000,
  }, async (engine, backend) => {
    await registerLocalWriter(engine, 'cli');
    // Staged check: until the Rust store has a belief ledger (cut 5.1g-5.3), the Rust arm stops here on the typed
    // belief_ledger refusal, before the fixture below refuses it too.
    expect((await historyText(engine)).events).toBe(0);
    await enableBeliefCoverage(engine, backend, SRC);
    await engine.putPage(SLUG, { type: 'person', title: 'Acme Founder Example', compiled_truth: 'Notes about the Acme founder.', timeline: '' } as never);
    // The ledger's own writer records each claim as a fact event (and the third row's context, which quotes the claim).
    const write = (fact: string, context: string | null = null) => engine.transaction(tx => lockedBeliefBatch(tx, { sourceId: SRC, slugs: [SLUG], op: 'test_write', remote: false },
      () => tx.insertFact({ fact, entity_slug: SLUG, visibility: 'world', source: 'test', context, embedding: null } as never, { source_id: SRC })));
    await write(KEPT);
    await write(CLAIM);
    await write('Owns a vault', `per ${CLAIM}`);
    const before = await historyText(engine);
    // The history holds the claim before the purge (else the check below proves nothing).
    expect(leaks(before.text)).toContain(CLAIM);
    const facts = await engine.listFactsSince(SRC, new Date(0), { activeOnly: true, limit: 100 } as never);
    const target = facts.find(f => f.fact === CLAIM);
    expect(target).toBeDefined();
    const ctx = contextFor(engine);
    const dry = await purgeOp.handler(ctx, { id: Number(target!.id), all_subjects: true, dry_run: true }) as Record<string, unknown>;
    const done = await purgeOp.handler(ctx, { id: Number(target!.id), all_subjects: true, confirm: dry.confirm_token,
      expected_revision: dry.expected_revision, request_id: REQUEST }) as Record<string, unknown>;
    expect(done.state).toBe('committed');
    const after = await historyText(engine);
    expect(leaks(after.text)).toEqual([]);
    return { leaksBefore: leaks(before.text), leaksAfter: leaks(after.text), recorded: before.events > 0 };
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Rust, before its belief ledger lands (cut 5.1g-5.3): belief-ledger use refuses explicitly, so no case can pass by skipping.
// ---------------------------------------------------------------------------------------------------------------

const HAVE_ADDON = detectAddonTarget() !== null && existsSync(rustArmAddonPath());

describe('the Rust store refuses belief-ledger use until its ledger lands', () => {
  test.skipIf(!HAVE_ADDON)('the history read refuses with belief_ledger, and the coverage fixture refuses too', async () => {
    const brain = await openRustBrain();
    try {
      const engine = brain.engine as unknown as BrainEngine;
      const read = await historyText(engine).then(() => null, (error: unknown) => error);
      expect(isCapabilityRefusal(read, 'belief_ledger')).toBe(true);
      await expect(enableBeliefCoverage(engine, 'rust', SRC)).rejects.toThrow(/the Rust store has no belief ledger/);
    } finally {
      await brain.engine.disconnect();
      removeBrainDir(brain.dir);
    }
  }, 60_000);
});
