/**
 * C1 carry parity: doctor `sync_freshness` and a source holding an adopted skill pack (#6076), on every arm (PGLite
 * always; Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a source whose current incarnation holds a pack with a live head and no commit history is a read-only
 *    catalog: doctor counts it as a read-only skill-pack source and does not judge it as never synced. A source whose
 *    pack has only a deleted head is not adopted and is judged as never synced. doctor's status, message and details
 *    are the same literal on every arm, with no "skill-pack exemption unavailable" note.
 *  - Regression: on Rust the adopted-pack read (shared-skills/adopted-packs.ts adoptedSkillPackSourceIds) was raw
 *    SQL and refused; readOnlyCatalogPackSourceIds caught it, judged the catalog as a git source (never synced, warn)
 *    and appended "read-only skill-pack exemption unavailable (...)" to the message and details.
 *  - Rust end: the reader case is compared. The doctor case checks the doctor text on every arm, then ends on the
 *    refusals doctor swallowed on the way (endOn, DOCTOR_REFUSALS): on Rust the stopped-connector read
 *    (persistence/connector-status.ts readConnectorLastError, raw SQL) still refuses (item 0d8). The adopted-pack read
 *    must not be among them.
 *  - Why existing coverage misses it: test/doctor-sync-freshness-skill-pack-6076.test.ts runs on PGLite and Postgres
 *    only, and test/engine-parity/part6-sources-proof.test.ts compares the typed member without doctor.
 *  - Seam: none. Real engines; the pack rows are written through each backend's own fixture boundary.
 *
 * Strict: every typed `engine_capability_missing` an engine call raises during a case is recorded, even one a caller
 * swallows, and fails the case unless it is exactly the named list.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { RustEngine } from '../../src/core/rust-engine.ts';
import { addSource } from '../../src/core/sources-ops.ts';
import { checkSyncFreshness } from '../../src/commands/doctor/checks/extraction-sync.ts';
import { adoptedSkillPackSourceIds } from '../../src/core/shared-skills/adopted-packs.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const root = mkdtempSync(join(tmpdir(), 'gbrain-c1-skill-pack-'));
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

const POLICY_EPOCH = '33333333-2222-4333-8444-555555555555';

/** A typed refusal a caller swallowed: the member, with the start of its statement for raw SQL. */
interface Refusal { at: string; error: unknown }

/** The engine, with every typed refusal recorded in `errors` (a caller may swallow it), transactions included. */
function strict(engine: BrainEngine, errors: Refusal[]): BrainEngine {
  const wrap = (target: BrainEngine): BrainEngine => new Proxy(target, {
    get(next, prop, receiver) {
      const value = Reflect.get(next, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        if ((prop === 'transaction' || prop === 'transactionDirect') && typeof args[0] === 'function') {
          const run = args[0] as (tx: BrainEngine) => unknown;
          args = [(tx: BrainEngine) => run(wrap(tx)), ...args.slice(1)];
        }
        const note = (error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') {
            errors.push({ at: typeof args[0] === 'string' ? `${prop}: ${args[0].replace(/\s+/g, ' ').trim().slice(0, 48)}` : prop, error });
          }
          throw error;
        };
        try {
          const result = (value as (...a: unknown[]) => unknown).apply(target, args);
          return result instanceof Promise ? result.catch(note) : result;
        } catch (error) { return note(error); }
      };
    },
  });
  return wrap(engine);
}

/**
 * doctor sync_freshness's stopped-connector read (persistence/connector-status.ts readConnectorLastError, raw SQL),
 * which the check swallows: on Rust it refuses once per doctor call (item 0d8). These sources have no connector state.
 */
const CONNECTOR = 'executeRaw: SELECT incarnation::text,EXISTS (SELECT 1 FROM p';
const DOCTOR_REFUSALS = [CONNECTOR, CONNECTOR];

/** A pack with one head for the source's current incarnation, written through the backend's own fixture boundary. */
async function adoptPack(engine: BrainEngine, backend: string, sourceId: string, n: number, deleted: boolean): Promise<void> {
  const packId = `pack-${n}`;
  const revision = `1111111${n}-2222-4333-8444-555555555555`;
  const headRevision = `2222222${n}-2222-4333-8444-555555555555`;
  const requestId = `4444444${n}-2222-4333-8444-555555555555`;
  if (backend === 'rust') {
    const brain = (engine as RustEngine).openStore('c1-carry-skill-pack-doctor fixture').brain;
    const incarnation = (await brain.readSourceState(sourceId))?.incarnation;
    if (!incarnation) throw new Error(`fixture source ${sourceId} has no incarnation`);
    await brain.activateSharedSkillPublication(false);
    await brain.writeSharedSkillPack({ sourceId, incarnation, packId, revision, manifest: {}, manifestHash: `hash-${n}` });
    await brain.writeSharedSkillRevision({ sourceId, incarnation, packId, name: 'example-skill', revision: headRevision,
      metadata: {}, files: [], deleted, policyEpoch: POLICY_EPOCH, requestId });
    return;
  }
  const incarnation = (await engine.readSourceState(sourceId))?.incarnation;
  if (!incarnation) throw new Error(`fixture source ${sourceId} has no incarnation`);
  // Publication triggers suppressed, as in test/doctor-sync-freshness-skill-pack-6076.test.ts: turning persistence on
  // to satisfy them would make the brain managed, which changes doctor's fix wording (`--no-pull`) on SQL alone.
  await engine.transaction(async tx => {
    await tx.executeRaw('SET LOCAL session_replication_role = replica');
    await tx.executeRaw("INSERT INTO shared_skill_packs(source_id,source_incarnation,pack_id,revision,manifest,manifest_hash) VALUES ($1,$2::uuid,$3,$4::uuid,'{}'::jsonb,$5)", [sourceId, incarnation, packId, revision, `hash-${n}`]);
    await tx.executeRaw("INSERT INTO shared_skill_heads(source_id,source_incarnation,pack_id,name,revision,metadata,deleted,policy_epoch) VALUES ($1,$2::uuid,$3,'example-skill',$4::uuid,'{}'::jsonb,$5,$6::uuid)", [sourceId, incarnation, packId, headRevision, deleted, POLICY_EPOCH]);
  });
}

/** What a user reads from doctor sync_freshness for the named sources. */
async function freshness(engine: BrainEngine, sourceIds: string[]) {
  const check = await checkSyncFreshness(engine, { sourceIds });
  return { status: check.status, message: check.message, details: check.details };
}

/** Two sources: a catalog pack with a live head, and a pack whose only head is deleted. */
async function twoPacks(raw: BrainEngine, engine: BrainEngine, backend: string): Promise<void> {
  await addSource(engine, { id: 'catalog', localPath: mkdtempSync(join(root, `catalog-${backend}-`)), federated: true });
  await addSource(engine, { id: 'retired', localPath: mkdtempSync(join(root, `retired-${backend}-`)), federated: true });
  await adoptPack(raw, backend, 'catalog', 1, false);
  await adoptPack(raw, backend, 'retired', 2, true);
}

/** Refusals a case checked (the exact list) before it rethrew one; see guarded. */
const checked = new WeakSet<object>();

/** A doctor case's body: a typed refusal that escapes before the case checked where doctor stopped fails as an ordinary failure. */
async function guarded<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing' && !checked.has(error as object)) {
      throw new Error(`a typed refusal escaped before the case checked where doctor stopped: ${(error as Error).message}`);
    }
    throw error;
  }
}

/** `result` when no caller swallowed a typed refusal, else the first of them; the refusals must be exactly `expected`. */
function endOn<T>(errors: Refusal[], expected: string[], result: T): T {
  if (errors.length === 0) return result;
  expect(errors.map(e => e.at)).toEqual(expected);
  checked.add(errors[0]!.error as object);
  throw errors[0]!.error;
}

describe('c1 carry: doctor sync_freshness and an adopted skill pack', () => {
  parityTest('the adopted-pack reader counts a pack with a live head and not one whose only head is deleted', { methods: ['listAdoptedSkillPackSourceIds'], timeout: 60000 }, async (raw, backend) => {
    const errors: Refusal[] = [];
    const engine = strict(raw, errors);
    await twoPacks(raw, engine, backend);
    const adopted = [...await adoptedSkillPackSourceIds(engine)].sort();
    expect(adopted).toEqual(['catalog']);
    expect(errors.map(e => e.at)).toEqual([]);
    return { adopted };
  });

  parityTest('doctor counts an adopted catalog pack as read-only and judges a pack with only a deleted head as never synced', { methods: ['listAdoptedSkillPackSourceIds', 'readDoctorSources'], timeout: 60000 }, async (raw, backend) => guarded(async () => {
    const errors: Refusal[] = [];
    const engine = strict(raw, errors);
    await twoPacks(raw, engine, backend);
    const catalog = await freshness(engine, ['catalog']);
    const both = await freshness(engine, ['catalog', 'retired']);
    const result = { catalog, both };
    // doctor, whole for the catalog: the same verdict, text and details on every arm, with no exemption note.
    expect(result.catalog).toEqual({ status: 'ok',
      message: 'No upstream-synced sources. 1 read-only skill-pack source(s): no commits to sync.',
      details: { unchanged_count: 0, synced_recently_count: 0, stale_count: 0, read_only_pack_count: 1 } });
    // The deleted-head pack is not adopted: that source is judged as never synced; the catalog stays exempt.
    expect({ status: result.both.status, message: result.both.message, counts: { ...result.both.details, no_successful_sync: undefined } as Record<string, unknown>,
      unsynced: (result.both.details?.no_successful_sync as unknown[] | undefined)?.length })
      .toEqual({ status: 'fail',
        message: "Source 'retired': no successful sync recorded; no attempt recorded; run `gbrain sync --source retired`. 1 read-only skill-pack source(s): no commits to sync",
        counts: { code: 'sync_no_successful_sync', no_successful_sync: undefined, read_only_pack_count: 1, stale_count: 1, synced_recently_count: 0, unchanged_count: 0 },
        unsynced: 1 });
    expect(JSON.stringify(result)).not.toContain('exemption unavailable');
    return endOn(errors, DOCTOR_REFUSALS, result);
  }));
});

// Carry alone: the reader case is compared. The doctor case checks on Rust the same doctor text as on PGLite, then ends
// on the refusals in DOCTOR_REFUSALS (the stopped-connector read, item 0d8). A Rust adopted-pack read that refuses
// again fails both cases; a doctor that runs clean moves this pin to two compared.
test('the Rust arm compares the reader case and stops the doctor case where its comment names', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-skill-pack-doctor.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 1, refused: 1, diverged: 0 });
});
