/**
 * C1 carry parity: a connector source whose last runs ended on an error reads STOPPED (#6831), on every arm (PGLite
 * always; Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: readConnectorLastError (persistence/connector-status.ts) returns the recorded failure of a live
 *    connector-kind source, STOPPED after CONNECTOR_STOPPED_RUNS failed runs in a row; a recovery_required failure with
 *    no retained publication is settled history, not a stop (#9968); a non-connector source and a connector source
 *    with no recorded failure give null. doctor sync_freshness names a STOPPED source with the same status, message
 *    and details on every arm.
 *  - Regression: on Rust the read was raw SQL (sources row with a correlated EXISTS, then the op_checkpoints state
 *    row) and refused; doctor's stoppedConnectorIssues .catch swallowed it, so a Rust brain never reported STOPPED.
 *  - Rust end: the connector state row is managed persistence (op_checkpoints `managed-connector-state`, read and
 *    written by the named statements connector_state_row / connector_state_put, which a user's Rust brain holds on
 *    managed_persistence). The reader and doctor cases lift that hold on the Rust arm, as
 *    managed-sync-statements-direct.test.ts does, and are compared. The third case keeps the hold: a non-connector
 *    source reads null with no refusal (the doctor path of every non-connector source), and a connector source ends
 *    on the managed_persistence refusal (refused).
 *  - Why existing coverage misses it: test/connector-purged-item-6831.test.ts and
 *    test/connector-recovery-deadline-9968.test.ts run on PGLite and Postgres only.
 *  - Seam: none. Real engines; sources come from the harness fixture and the state row is written with the
 *    connector's own named statement (connector_state_put), which every arm runs.
 *
 * Strict: every typed `engine_capability_missing` an engine call raises during a case is recorded, even one a caller
 * swallows, and fails the case.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { checkSyncFreshness } from '../../src/commands/doctor/checks/extraction-sync.ts';
import { connectorRows, type ConnectorExec } from '../../src/core/engine-sql/managed-connector-statements.ts';
import { CONNECTOR_STATE_OP, connectorStateKey, type ConnectorRunFailure } from '../../src/core/persistence/connector-state.ts';
import { readConnectorLastError } from '../../src/core/persistence/connector-status.ts';
import { createSource, parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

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

const AT = '2026-03-04T05:06:07.000Z';

/** The connector state row of `sourceId`'s current incarnation, holding `failure` as its last run failure. */
async function recordFailure(engine: BrainEngine, sourceId: string, failure: ConnectorRunFailure): Promise<void> {
  const incarnation = (await engine.readSourceIncarnation(sourceId))?.incarnation;
  if (!incarnation) throw new Error(`fixture source ${sourceId} has no incarnation`);
  const state = { version: 1, last_failure: failure };
  const rows = await connectorRows(engine as ConnectorExec, 'connector_state_put',
    [CONNECTOR_STATE_OP, connectorStateKey(sourceId, incarnation), JSON.stringify([state]), null, null, null]);
  if (rows.length !== 1) throw new Error(`fixture state row for ${sourceId} was not written`);
}

/**
 * Four sources: a GitHub source stopped on a failed item, a Google source whose recovery_required failure has no
 * retained publication behind it, a plain source with a state row anyway, and a GitHub source with no state row.
 */
async function fourSources(engine: BrainEngine, backend: Parameters<typeof createSource>[1]): Promise<void> {
  await createSource(engine, backend, 'gh', { kind: 'github', gh_handle: 'example' }, '/srv/brain/gh');
  await createSource(engine, backend, 'mail', { kind: 'google', g_account: 'alice@example.com' }, '/srv/brain/mail');
  await createSource(engine, backend, 'plain', {}, '/srv/brain/plain');
  await createSource(engine, backend, 'quiet', { kind: 'github', gh_handle: 'example' }, '/srv/brain/quiet');
  await recordFailure(engine, 'gh', { code: 'storage_error', message: 'write failed: disk full', slug: 'issues/example-1',
    request_id: '55555555-2222-4333-8444-555555555555', at: AT, consecutive: 3 });
  await recordFailure(engine, 'mail', { code: 'recovery_required', message: 'publication needs recovery', slug: null,
    request_id: null, at: AT, consecutive: 4 });
  await recordFailure(engine, 'plain', { code: 'storage_error', message: 'not a connector', slug: null, request_id: null, at: AT, consecutive: 5 });
}

/** On the Rust arm, the managed_persistence hold lifted (managed-sync-statements-direct.test.ts); other arms unchanged. */
function serveManaged(engine: BrainEngine, backend: string): void {
  if (backend !== 'rust') return;
  const rust = engine as unknown as RustEngine;
  Object.defineProperty(rust, 'capabilities', { value: new Set([...rust.capabilities, 'managed_persistence']), configurable: true });
}

describe('c1 carry: a stopped connector source', () => {
  parityTest('readConnectorLastError reads a stopped connector, a settled recovery failure, and nothing for the rest', { methods: ['listSourceRecords', 'readSourceIncarnation', 'readRetainedSources'], timeout: 60000 }, async (raw, backend) => {
    const errors: Refusal[] = [];
    serveManaged(raw, backend);
    const engine = strict(raw, errors);
    await fourSources(raw, backend);
    const read = async (id: string) => readConnectorLastError(engine, id);
    const result = { gh: await read('gh'), mail: await read('mail'), plain: await read('plain'), quiet: await read('quiet'), unknown: await read('missing') };
    expect({ gh: result.gh?.stopped, mail: [result.mail?.stopped, result.mail?.recovery_settled], plain: result.plain, quiet: result.quiet, unknown: result.unknown })
      .toEqual({ gh: true, mail: [false, true], plain: null, quiet: null, unknown: null });
    expect(result.gh?.fix.argv).toEqual(['gbrain', 'write-request', '--', '55555555-2222-4333-8444-555555555555']);
    expect(errors.map(e => e.at)).toEqual([]);
    return result;
  });

  parityTest('doctor sync_freshness names a stopped connector source', { methods: ['listSourceRecords', 'readSourceIncarnation', 'readRetainedSources'], timeout: 60000 }, async (raw, backend) => {
    const errors: Refusal[] = [];
    serveManaged(raw, backend);
    const engine = strict(raw, errors);
    await fourSources(raw, backend);
    const check = await checkSyncFreshness(engine, { sourceIds: ['gh', 'mail'] });
    const result = { status: check.status, message: check.message, details: check.details };
    // doctor, whole: gh is STOPPED (its last good sync is missing, so a failure); mail's settled recovery failure is no
    // stop, and mail is judged only as never synced.
    expect({ status: result.status, message: result.message, counts: { ...result.details, no_successful_sync: undefined } as Record<string, unknown>,
      unsynced: (result.details?.no_successful_sync as Array<{ source_id: string }> | undefined)?.map(e => e.source_id) })
      .toEqual({ status: 'fail',
        message: "Source 'gh' is STOPPED: its last 3 connector syncs ended on storage_error at issues/example-1 (last 2026-03-04 05:06), so nothing from it is imported; inspect with `gbrain write-request -- 55555555-2222-4333-8444-555555555555`; Source 'mail': no successful sync recorded; no attempt recorded; run `gbrain sync --source mail`. Run `gbrain sync --source <id>` for each stale source",
        counts: { unchanged_count: 0, synced_recently_count: 0, stale_count: 2, code: 'sync_no_successful_sync', no_successful_sync: undefined },
        unsynced: ['mail'] });
    expect(errors.map(e => e.at)).toEqual([]);
    return result;
  });

  parityTest('with the managed hold on, a non-connector source reads nothing and a connector source stops on the hold', { methods: ['listSourceRecords', 'readSourceIncarnation', 'readRetainedSources'], timeout: 60000 }, async (raw, backend) => {
    const errors: Refusal[] = [];
    const engine = strict(raw, errors);
    await createSource(raw, backend, 'plain', {}, '/srv/brain/plain');
    await createSource(raw, backend, 'quiet', { kind: 'github', gh_handle: 'example' }, '/srv/brain/quiet');
    const plain = await readConnectorLastError(engine, 'plain');
    expect({ plain, refusals: errors.map(e => e.at) }).toEqual({ plain: null, refusals: [] });
    // SQL: no state row, null. Rust: the state read is managed persistence, held on a user's brain.
    const quiet = await readConnectorLastError(engine, 'quiet');
    return { plain, quiet };
  });
});

// Carry alone: the reader and doctor cases (hold lifted) are compared; the held case stops on managed_persistence.
// A connector read that refuses on anything else fails the cases; serving managed mode to users moves this pin.
test('the Rust arm compares the stopped-connector cases and stops the held case on managed persistence', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-connector-stopped.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 2, refused: 1, diverged: 0 });
});
