/**
 * BrainEngine parity: the transaction-local settings a remote caller's write runs under, read back as the persistence
 * scopes read them (readTransactionSettings).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) readTransactionSettings,
 *    called by a remote caller with no identity and by the remote member alice-example, answers what PGLite answers in
 *    process for the same caller: the names of a write context (WRITE_CONTEXT_SETTINGS, the names persistence/context.ts reads
 *    before it applies a scope) unset in a fresh transaction, the same names after a write context is applied, a subset in a
 *    different order, a repeated name, an empty name list, a name no scope ever set, a read after the transaction ended, and a read
 *    on the engine outside any transaction.
 *  - Regression: a served answer that differs from the in-process one (a setting kept past its transaction, one transaction
 *    reading another's, names answered in another order, a remote caller's declared trust tier lost) fails the harness
 *    comparison; a refusal fails the case.
 *  - Why existing coverage misses it: doctor-acc and transaction-settings call readTransactionSettings on the arm's own engine
 *    with no remote caller (internal/docs/research/served-remote-proof-inventory.tsv).
 *  - Seam: none. Settings are applied with applyTransactionSettings inside engine.transaction; the reads run inside
 *    withRemoteCaller. A setting belongs to a transaction, not to a page or a source, so the open / private / readers split
 *    does not apply: both remote callers read the same settings. Which value an unset name reads as (null on a fresh
 *    connection, '' once a statement on that connection set it) depends on the connection, so answers fold null into '' as
 *    transaction-settings.test.ts does.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { WRITE_CONTEXT_SETTINGS } from '../../src/core/engine-sql/transaction-settings.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());

/** A remote caller with no identity, and the member alice-example (a named reader of the `readable_by` pages); privacy on for both. */
const asWorld = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: [], hidePrivate: true }, fn));
const asAlice = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, fn));
type As = typeof asWorld;

const unset = (values: Array<string | null>) => values.map(value => value ?? '');

parityTest('a remote caller reads transaction-local write settings, set, unset, reordered and after the transaction, as the in-process read does', {
  methods: ['transaction', 'applyTransactionSettings', 'readTransactionSettings'],
  timeout: 240_000,
}, async (engine: BrainEngine) => {
  const names = [...WRITE_CONTEXT_SETTINGS];
  const values = ['["default"]', 'req-remote-1', 'oauth_client', 'client-1', 'agent_written', '{"channel":"remote"}', '1'];
  const never = 'gbrain.never_set_by_a_scope';
  const read = async (tx: BrainEngine, as: As) => ({
    names: unset(await as(() => tx.readTransactionSettings(names))),
    subset: unset(await as(() => tx.readTransactionSettings([names[4]!, names[1]!]))),
    repeated: unset(await as(() => tx.readTransactionSettings([names[1]!, names[1]!, names[4]!]))),
    none: await as(() => tx.readTransactionSettings([])),
    never: unset(await as(() => tx.readTransactionSettings([never, names[2]!]))),
  });
  const answer = await engine.transaction(async tx => {
    const fresh = { world: await read(tx, asWorld), alice: await read(tx, asAlice) };
    await tx.applyTransactionSettings(names, values);
    const applied = { world: await read(tx, asWorld), alice: await read(tx, asAlice) };
    // A nested savepoint that changes the tier, then rolls back: the outer values read again.
    const rolledBack = await tx.transaction(async inner => {
      await inner.applyTransactionSettings([names[4]!], ['external_untrusted']);
      throw Object.assign(new Error('drop the savepoint'), { seen: await asAlice(() => inner.readTransactionSettings([names[4]!])) });
    }).then(() => null, (error: { seen?: unknown }) => error.seen ?? null);
    const restored = { world: await read(tx, asWorld), alice: await read(tx, asAlice) };
    return { fresh, applied, rolledBack, restored };
  });
  // After the transaction ended, on a new one and on the engine itself, nothing is left.
  const later = await engine.transaction(async tx => ({ world: await read(tx, asWorld), alice: await read(tx, asAlice) }));
  const outside = { world: unset(await asWorld(() => engine.readTransactionSettings(names))), alice: unset(await asAlice(() => engine.readTransactionSettings(names))) };
  const answers = { ...answer, later, outside };
  expect(answer.fresh.world.names).toEqual(['', '', '', '', '', '', '']);
  expect(answer.applied.world.names).toEqual(values);
  expect(answer.applied.alice.subset).toEqual(['agent_written', 'req-remote-1']);
  expect(answer.rolledBack).toEqual(['external_untrusted']);
  expect(answer.restored.world.names).toEqual(values);
  expect(later.world.names).toEqual(['', '', '', '', '', '', '']);
  expect(outside).toEqual({ world: ['', '', '', '', '', '', ''], alice: ['', '', '', '', '', '', ''] });
  return answers;
});
