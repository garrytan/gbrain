/**
 * C1 carry parity: the persistence journal members a fresh Rust brain's write reaches, on every arm (PGLite always;
 * Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts): publication effects, effect completion and
 * the effect guard, the coordinated write context, and the publication journal store.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: each member returns the same value on every arm, with a positive effect and a control in each case.
 *  - Regression: on a Rust brain each member stopped with a typed `engine_capability_missing`, so the write that
 *    reached it stopped.
 *  - Why existing coverage misses it: no parity case reached these members, and the families' parity files count a
 *    Rust refusal as an expected stop.
 *  - Seam: none. Real engines, typed members; the effect states (no typed read on Rust yet) are read through the
 *    typed member on the SQL arms and the native store on the Rust arm. Generated ids are compared by relation.
 *
 * Strict: a typed `engine_capability_missing` anywhere in a case is a failure, and the completion check below proves
 * every selected arm reached every member (the harness records only the calls outside `transactionDirect`, so each
 * case's `methods` lists those; the completion check covers the calls inside it).
 */
import { afterAll, describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { QueuedPublicationEffect } from '../../src/core/engine-sql/persistence-journal.ts';
import { WRITE_CONTEXT_SETTINGS } from '../../src/core/engine-sql/transaction-settings.ts';
import type { RecoveryRecord } from '../../src/core/persistence/model.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['insertPublicationEffects', 'completeEffectRow', 'lockEffectGuard', 'setWriteContext', 'publicationJournalStore',
  'declarePersistence', 'stampWriteClaim', 'readWriteRequestById', 'lockWriteRequest'] as const;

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

const KEYS = ['principal:local_cli:parity-writer', 'brain'];
const TOKEN = 'c0000000-0000-4000-8000-0000000000c1';
const HOST = 'e0000000-0000-4000-8000-0000000000e1';
const MISSING = 'f0000000-0000-4000-8000-0000000000ff';
const uuidRefusal = (run: () => Promise<unknown>) =>
  run().then(() => 'answered', (e: Error) => /invalid input syntax for type uuid/.exec(String(e.message))?.[0] ?? String(e.message));

/** Admits one queued request outside a transaction; returns its journal id. */
async function admit(engine: BrainEngine, requestId: string): Promise<string> {
  const source = await engine.readSourceMembership('default');
  await engine.lockPersistenceCounters(KEYS);
  return (await engine.insertWriteRequest({
    principalKind: 'local_cli', principalId: 'parity-writer', requestId, operation: 'put_page', sourceId: 'default',
    sourceIncarnation: source!.incarnation, pageId: null, slug: 'notes/parity-example', worktreeId: null, topologyGeneration: null,
    digest: 'd'.repeat(64), intent: { kind: 'put_page', slug: 'notes/parity-example' }, authority: { scopes: ['write'] }, intentBytes: 100,
    terminalReservation: 4096, targetKind: 'page', protocolVersion: 1, admitterVersion: 'parity', admitterHostId: null, counterKeys: KEYS,
    clientRequestId: null, state: 'queued', deferredRefreshId: null,
  })).id;
}

/** Queues `effects` for request `requestId` in a declared persistence transaction; the kinds inserted. */
async function queue(engine: BrainEngine, requestId: string, effects: QueuedPublicationEffect[], revision: string | null = null): Promise<string[]> {
  const incarnation = (await engine.readSourceMembership('default'))!.incarnation;
  return engine.transactionDirect(async tx => {
    await tx.declarePersistence();
    return tx.insertPublicationEffects({ requestId, revision, sourceId: 'default', sourceIncarnation: incarnation, worktreeId: null, effects });
  });
}

/** A request's effects (kind, state, outcome): the typed read on the SQL arms, the native store on the Rust arm. */
async function effectsOf(engine: BrainEngine, backend: string, id: string): Promise<Array<{ kind: string; state: string; outcome: unknown }>> {
  const rows = backend === 'rust'
    ? await (engine as unknown as RustEngine).openStore('readRequestEffects').brain.readRequestEffects(id, null) as Array<{ kind: string; state: string; outcome: unknown }>
    : await engine.readRequestEffects(id);
  return rows.map(r => ({ kind: r.kind, state: r.state, outcome: r.outcome ?? null }));
}

describe('engine parity: C1 carry journal members', () => {
  parityTest('insertPublicationEffects inserts in queue order, skips a gated effect while auto-linking is off and keeps a kind already queued', {
    methods: ['transactionDirect', 'setConfig', 'readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest'],
  }, async (raw, backend) => {
    const engine = strict(raw, backend);
    const page = { slug: 'notes/parity', page_id: 1 };
    const revision = 'e0000000-0000-4000-8000-0000000000e1';
    const first = await admit(engine, 'b0000000-0000-4000-8000-0000000000b1');
    const queued = await queue(engine, first, [{ kind: 'embedding', data: page }, { kind: 'facts-backstop', data: { ...page, visibility: 'private' } },
      { kind: 'links', data: { ...page, range: { from: 0, to: 4 } }, gated: true }], revision);
    const again = await queue(engine, first, [{ kind: 'embedding', data: { ...page, retry: true } }], revision);
    await engine.setConfig('mcp.remote_auto_links', ' OFF ');
    const remoteOff = await queue(engine, await admit(engine, 'b0000000-0000-4000-8000-0000000000b2'), [{ kind: 'links', data: page, gated: true }, { kind: 'embedding', data: page }]);
    await engine.setConfig('mcp.remote_auto_links', 'true');
    await engine.setConfig('auto_link', 'No');
    const autoLinkOff = await queue(engine, await admit(engine, 'b0000000-0000-4000-8000-0000000000b3'), [{ kind: 'links', data: page, gated: true }, { kind: 'git', data: page }], revision);
    await engine.setConfig('auto_link', 'yes');
    const switchesOn = await queue(engine, await admit(engine, 'b0000000-0000-4000-8000-0000000000b4'), [{ kind: 'links', data: page, gated: true }], revision);
    const answers = { queued, again, remoteOff, autoLinkOff, switchesOn };
    expect(answers).toEqual({ queued: ['embedding', 'facts-backstop', 'links'], again: [], remoteOff: ['embedding'], autoLinkOff: ['git'], switchesOn: ['links'] });
    return answers;
  });

  parityTest('completeEffectRow commits a claimed effect with its outcome once, leaves the other effect queued, and the effect guard finds no owner', {
    methods: ['completeEffectRow', 'lockEffectGuard', 'transactionDirect', 'readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest'],
  }, async (raw, backend) => {
    const engine = strict(raw, backend);
    const id = await admit(engine, 'b0000000-0000-4000-8000-0000000000b5');
    await queue(engine, id, [{ kind: 'embedding', data: { slug: 'notes/parity', page_id: 1 } }, { kind: 'git', data: { relative_path: 'notes/parity.md' } }]);
    const claimed = await engine.transactionDirect(async tx => {
      await tx.declarePersistence();
      const candidate = await tx.selectClaimableEffect<{ id: string | number; kind: string }>(HOST, []);
      return tx.stampEffectClaim<{ id: string | number; kind: string; execution_token: string }>({ id: candidate!.id, token: TOKEN, ownerJson: '{}' });
    });
    const before = await effectsOf(raw, backend, id);
    await engine.completeEffectRow({ id: claimed!.id, token: claimed!.execution_token, outcomeJson: JSON.stringify({ embedding: 'skipped', reason: 'parity' }) });
    await engine.completeEffectRow({ id: claimed!.id, token: claimed!.execution_token, outcomeJson: JSON.stringify({ embedding: 'again' }) });
    const after = await effectsOf(raw, backend, id);
    const guard = { none: await engine.lockEffectGuard(null), missing: await engine.lockEffectGuard(MISSING), malformed: await uuidRefusal(() => engine.lockEffectGuard('not-a-uuid')) };
    const answers = { claimedKind: claimed!.kind, before, after, guard };
    expect(answers).toEqual({
      claimedKind: 'embedding',
      before: [{ kind: 'embedding', state: 'running', outcome: null }, { kind: 'git', state: 'queued', outcome: null }],
      after: [{ kind: 'embedding', state: 'committed', outcome: { embedding: 'skipped', reason: 'parity' } }, { kind: 'git', state: 'queued', outcome: null }],
      guard: { none: null, missing: null, malformed: 'invalid input syntax for type uuid' },
    });
    return answers;
  });

  parityTest('setWriteContext sets a coordinated write context and nests a second one inside it', {
    methods: ['transaction', 'setWriteContext', 'readTransactionSettings'],
  }, async (raw, backend) => {
    const engine = strict(raw, backend);
    const names = [...WRITE_CONTEXT_SETTINGS];
    const read = async (tx: BrainEngine) => (await tx.readTransactionSettings(names)).map(value => value ?? '');
    const input = (over: Partial<Parameters<BrainEngine['setWriteContext']>[0]>) => ({
      sourceIds: ['default'], requestId: 'req-outer', principalKind: 'agent', principalId: 'agent-1', tier: '', origin: '', ...over });
    const strip = (r: { brainId: string | null; previous: string[] }) => ({ identity: typeof r.brainId === 'string' && r.brainId !== '', previous: r.previous });
    const inside = await engine.transaction(async (tx) => {
      const outer = strip(await tx.setWriteContext(input({})));
      const afterOuter = await read(tx);
      const lowered = strip(await tx.setWriteContext(input({ sourceIds: ['default', 'notes'], requestId: 'req-inner', principalKind: 'cli',
        principalId: 'cli-1', tier: 'agent_written', origin: '{"channel":"cli"}' })));
      const afterLowered = await read(tx);
      // A higher tier does not raise the enclosing one; the declared origin still replaces the enclosing origin.
      await tx.setWriteContext(input({ tier: 'user_confirmed', origin: '{"kind":"owner"}' }));
      const afterNotRaised = await read(tx);
      // A lower tier lowers it; no declared origin keeps the enclosing one.
      await tx.setWriteContext(input({ tier: 'external_untrusted' }));
      const afterLower = await read(tx);
      // No declared tier leaves both trust settings as they are.
      await tx.setWriteContext(input({ origin: '{"kind":"ignored"}' }));
      const afterUndeclared = await read(tx);
      return { outer, afterOuter, lowered, afterLowered, afterNotRaised, afterLower, afterUndeclared };
    });
    const later = await engine.transaction((tx) => read(tx));
    const answers = { ...inside, later };
    const outerActor = ['req-outer', 'agent', 'agent-1'];
    expect(answers).toEqual({
      outer: { identity: true, previous: ['', '', '', '', '', '', ''] },
      afterOuter: ['["default"]', ...outerActor, '', '', '1'],
      lowered: { identity: true, previous: ['["default"]', ...outerActor, '', '', '1'] },
      afterLowered: ['["default","notes"]', ...outerActor, 'agent_written', '{"channel":"cli"}', '1'],
      afterNotRaised: ['["default"]', ...outerActor, 'agent_written', '{"kind":"owner"}', '1'],
      afterLower: ['["default"]', ...outerActor, 'external_untrusted', '{"kind":"owner"}', '1'],
      afterUndeclared: ['["default"]', ...outerActor, 'external_untrusted', '{"kind":"owner"}', '1'],
      later: ['', '', '', '', '', '', ''],
    });
    return answers;
  });

  parityTest('the publication journal store reads nothing on a brain with no worktree, records a running request\'s recovery and stamps its publication start', {
    methods: ['publicationJournalStore', 'transaction', 'stampWriteClaim', 'readWriteRequestById', 'lockWriteRequest', 'readSourceMembership',
      'lockPersistenceCounters', 'insertWriteRequest'],
  }, async (raw, backend) => {
    const engine = strict(raw, backend);
    const id = await admit(engine, 'b0000000-0000-4000-8000-0000000000b6');
    const stamped = await engine.stampWriteClaim(id, TOKEN, 60_000, JSON.stringify({ phase: 'parity' }));
    const recovery: RecoveryRecord = { version: 3, target: 'pages', root: 'brain', ownerEpoch: '1', attempt: 'a1', files: [] };
    const answers = await engine.transaction(async (tx) => {
      const journal = await tx.publicationJournalStore();
      const empty = {
        heldBehindImport: await journal.heldBehindImport('default', 'notes/parity-example', 1),
        recoveryBlocker: await journal.recoveryBlocker(MISSING, id),
        ownerPath: await journal.ownerPath(MISSING),
        shareWorktreeOwner: await journal.shareWorktreeOwner(MISSING),
      };
      await journal.shareWorktree(MISSING);
      await journal.lockSource('default');
      await journal.stagingDurability();
      const locked = await tx.lockWriteRequest(id);
      const recorded = { held: await journal.recordRecovery({ id, executionToken: TOKEN, recovery, bytes: 40, keys: KEYS }, true),
        otherToken: await journal.recordRecovery({ id, executionToken: 'c0000000-0000-4000-8000-0000000000c2', recovery, bytes: 40, keys: KEYS }, true) };
      const started = await journal.markPublicationStarted(id);
      const missing = await journal.markPublicationStarted(MISSING);
      return { empty, locked: locked?.state ?? null, recorded, started: started ? { state: started.state, stamped: started.publication_started } : null, missing };
    });
    const row = await engine.readWriteRequestById(id);
    const out = { stamped: stamped?.passed_sync ?? null, ...answers, recovery: row?.recovery ?? null };
    expect(out).toEqual({
      stamped: false,
      empty: { heldBehindImport: null, recoveryBlocker: false, ownerPath: null, shareWorktreeOwner: null },
      locked: 'running',
      recorded: { held: true, otherToken: false },
      started: { state: 'running', stamped: true },
      missing: null,
      recovery,
    });
    return out;
  });
});
