/** Public effect receipts must read stored effects on all engines, not raw SQL on Rust. Existing helper-only
 * worker tests miss these public receipt consumers. Real request/effect rows cover empty and unknown requests,
 * kind ordering, committed links counts and invalid-target filtering, and queued/committed Git state.
 * The SQL capture pins the old public helper's ORDER BY kind (without silently adopting the typed member's COLLATE C).
 */
import { expect, test, afterAll } from 'bun:test';
import { resetGateway } from '../../src/core/ai/gateway.ts';
afterAll(() => resetGateway());
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { gitReceiptState, publicEffectsForRequest } from '../../src/core/persistence/effect-journal.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { wrapShadowEngine } from '../../src/shadow/wrapper.ts';
import { newMirrorCounters } from '../../src/shadow/mirror.ts';
import type { Invalidation } from '../../src/shadow/invalidations.ts';
import { followerEffect } from './shadow-follower-effect.ts';
const { arms, resetArm } = parityArms(testBackends());
const WRITER = 'c0480000-0000-4000-8000-000000000041';
const REQUEST = 'c0480000-0000-4000-8000-000000000042';
const UNKNOWN = 'c0480000-0000-4000-8000-000000000043';
const TOKEN = 'c0480000-0000-4000-8000-000000000044';
const HOST = 'c0480000-0000-4000-8000-000000000045';
const PUBLIC_SQL = 'SELECT kind,state,error_code,outcome,recovery IS NOT NULL AS recovering FROM persistence_effects WHERE request_id=$1::uuid ORDER BY kind';
const GIT_SQL = "SELECT state,error_code,outcome,recovery IS NOT NULL AS recovering FROM persistence_effects WHERE request_id=$1::uuid AND kind='git' ORDER BY id DESC LIMIT 1";
async function seed(engine: BrainEngine, requestId = REQUEST, kinds = ['links', 'git', 'embedding']) {
  const source = (await engine.readSourceMembership('default'))!;
  const keys = ['brain', `principal:local_cli:${WRITER}`];
  await engine.lockPersistenceCounters(keys);
  const row = await engine.insertWriteRequest({ principalKind: 'local_cli', principalId: WRITER, requestId, operation: 'put_page',
    sourceId: 'default', sourceIncarnation: source.incarnation, slug: 'notes/receipt', pageId: null, worktreeId: null, topologyGeneration: null,
    digest: 'd'.repeat(64), intent: { kind: 'put_page' }, authority: { scopes: ['write'] }, intentBytes: 100, terminalReservation: 4096,
    targetKind: 'page', protocolVersion: 1, admitterVersion: 'parity', admitterHostId: null, counterKeys: keys, clientRequestId: null,
    state: 'queued', deferredRefreshId: null });
  await engine.transaction(tx => tx.insertPublicationEffects({ requestId: row.id, sourceId: 'default', sourceIncarnation: source.incarnation,
    worktreeId: null, revision: null, effects: kinds.map(kind => ({ kind, data: {} })) as never }));
  return row.id;
}
for (const backend of [...testBackends(), ...(process.env.GBRAIN_TEST_RUST_ARM === '1' ? ['rust'] : [])]) {
  test(`public effect receipt ${backend}: queued, settled, unknown and shadow SELECT effects`, async () => {
    const arm = arms().find(a => a.backend === backend)!; await resetArm(arm); const engine = arm.engine;
    expect(await publicEffectsForRequest(engine, UNKNOWN)).toEqual([]);
    expect(await gitReceiptState(engine, UNKNOWN)).toBeNull();
    const id = await seed(engine);
    expect(await publicEffectsForRequest(engine, id)).toEqual((['embedding', 'git', 'links'] as const).map(kind => ({ kind, state: 'queued' })));
    expect(await gitReceiptState(engine, id)).toEqual({ git_state: 'queued' });
    for (let i = 0; i < 3; i++) {
      const next = await engine.selectClaimableEffect<{ id: string; kind: string }>(HOST, []);
      expect(next).not.toBeNull();
      const claim = await engine.stampEffectClaim({ id: next!.id, token: TOKEN, ownerJson: '{}' });
      expect(claim).not.toBeNull();
      await engine.completeEffectRow({ id: next!.id, token: TOKEN, outcomeJson: JSON.stringify(next!.kind === 'git'
        ? { git: 'committed', commit: 'a'.repeat(40) } : next!.kind === 'links'
          ? { links: 'committed', added: 2, removed: 1, skipped_targets: [{ slug: 'bad/slug', reason: 'invalid_slug' }, { slug: 'private', reason: 'other' }] } : {}) });
    }
    expect(await gitReceiptState(engine, id)).toEqual({ git_state: 'committed', git_commit: 'a'.repeat(40) });
    expect(await publicEffectsForRequest(engine, id)).toEqual([{ kind: 'embedding', state: 'committed' }, { kind: 'git', state: 'committed' },
      { kind: 'links', state: 'committed', added: 2, removed: 1, invalid_targets: [{ slug: 'bad/slug', reason: 'invalid_slug' }] }]);
    const batches: Array<{ items: Invalidation[] }> = [];
    const shadow = wrapShadowEngine(engine, { counters: newMirrorCounters(), offer() {}, active: () => true } as never,
      { sampleRate: 0, follow: { sink: { publish: (b: { items: Invalidation[] }) => batches.push(b) } } } as never) as BrainEngine;
    await publicEffectsForRequest(shadow, id); await gitReceiptState(shadow, id);
    if (backend !== 'rust') { await shadow.executeRaw(PUBLIC_SQL, [id]); await shadow.executeRaw(GIT_SQL, [id]); }
    await new Promise(resolve => setImmediate(resolve)); expect(batches).toEqual([]);
    const plans = { receipts: ['persistence_effects', 'pages'] };
    expect(await followerEffect(batches, plans)).toEqual(await followerEffect([], plans));
  }, 60_000);
}

test('public and Git receipt SQL retain their exact old statements and request parameter', async () => {
  const { readRequestEffects } = await import('../../src/core/engine-sql/persistence-effect-scans.ts');
  const seen: unknown[] = [];
  const exec = { executeRaw: async (sql: string, params: unknown[]) => { seen.push({ sql, params }); return []; } };
  await readRequestEffects(exec as never, REQUEST, 'public');
  await readRequestEffects(exec as never, REQUEST, 'git');
  await readRequestEffects(exec as never, REQUEST);
  expect(seen).toEqual([{ sql: PUBLIC_SQL, params: [REQUEST] }, { sql: GIT_SQL, params: [REQUEST] },
    { sql: PUBLIC_SQL + ' COLLATE "C"', params: [REQUEST] }]);
});

for (const backend of [...testBackends(), ...(process.env.GBRAIN_TEST_RUST_ARM === '1' ? ['rust'] : [])]) {
  test(`verified stdio remember receipt ${backend}: a committed write polls through the operation dispatcher`, async () => {
    const arm = arms().find(a => a.backend === backend)!; await resetArm(arm); const engine = arm.engine;
    const { configureGateway } = await import('../../src/core/ai/gateway.ts');
    const { LEGACY_EMBEDDING_CONFIG } = await import('../helpers/legacy-embedding-config.ts');
    const { registerLocalWriter } = await import('../../src/core/persistence/identity.ts');
    const { dispatchToolCall } = await import('../../src/mcp/dispatch.ts');
    const { disposePersistenceConsumer } = await import('../../src/core/persistence/service.ts');
    configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
    const opts = { remote: true, transport: 'stdio' as const, sourceId: 'default',
      config: { engine: engine.kind, embedding_disabled: true }, writeWaitMs: 3000 };
    try {
      await registerLocalWriter(engine, 'stdio');
      const written = await dispatchToolCall(engine, 'remember', { request_id: REQUEST, fact: 'Alice prefers jasmine tea',
        entity: 'people/alice-example', content_origin: 'user_said', provenance: 'test' }, opts);
      expect(written.isError, JSON.stringify(written)).not.toBe(true);
      const poll = await dispatchToolCall(engine, 'get_write_request', { request_id: REQUEST }, opts);
      expect(poll.isError, JSON.stringify(poll)).not.toBe(true);
      const receipt = JSON.parse((poll.content[0] as { text: string }).text);
      expect(receipt.state).toBe('committed');
      expect(receipt.request_id).toBe(REQUEST);
      expect(receipt.effects).toEqual([]);
    } finally { await disposePersistenceConsumer(engine); }
  }, 60_000);
}

for (const backend of [...testBackends(), ...(process.env.GBRAIN_TEST_RUST_ARM === '1' ? ['rust'] : [])]) {
  test(`public receipt states ${backend}: every public kind and Git outcome retains its JSON bytes`, async () => {
    const arm = arms().find(a => a.backend === backend)!; await resetArm(arm); const engine = arm.engine;
    const scenarios = [
      { state: 'committed', outcome: { git: 'committed' }, git: { git_state: 'committed' }, public: { state: 'committed' } },
      { state: 'committed', outcome: { git: 'superseded', reason: 'newer_write' }, git: { git_state: 'superseded', git_reason: 'newer_write' }, public: { state: 'committed', reason: 'newer_write' } },
      { state: 'committed', outcome: { git: 'skipped', reason: 'db_only', push: 'skipped' }, git: { git_state: 'skipped', git_reason: 'db_only' }, public: { state: 'skipped', reason: 'db_only', push: 'skipped' } },
      { state: 'failed', reason: 'push_failed', git: { git_state: 'failed', git_reason: 'push_failed' }, public: { state: 'failed', reason: 'push_failed' } },
      { state: 'queued', reason: 'push_failed', git: { git_state: 'retrying', git_reason: 'push_failed' }, public: { state: 'queued', reason: 'push_failed' } },
      { state: 'running', git: { git_state: 'running' }, public: { state: 'running' } },
    ];
    for (const [i, scenario] of scenarios.entries()) {
      const id = await seed(engine, `c0480000-0000-4000-8000-${String(i + 200).padStart(12, '0')}`, ['git']);
      const candidate = await engine.selectClaimableEffect<{ id: string }>(HOST, []);
      expect(candidate).not.toBeNull();
      await engine.stampEffectClaim({ id: candidate!.id, token: TOKEN, ownerJson: '{}' });
      if (scenario.state === 'committed') await engine.completeEffectRow({ id: candidate!.id, token: TOKEN, outcomeJson: JSON.stringify(scenario.outcome) });
      if (scenario.state === 'failed') await engine.failEffectRow({ id: candidate!.id, token: TOKEN, reason: scenario.reason! });
      if (scenario.state === 'queued') await engine.retryEffectRow({ id: candidate!.id, token: TOKEN, reason: scenario.reason!, delayMs: 3_600_000 });
      expect(JSON.stringify(await gitReceiptState(engine, id))).toBe(JSON.stringify(scenario.git));
      expect(JSON.stringify(await publicEffectsForRequest(engine, id))).toBe(JSON.stringify([{ kind: 'git', ...scenario.public }]));
    }
    const id = await seed(engine, UNKNOWN, ['withdrawal-mirror', 'links', 'git', 'facts-backstop', 'embedding']);
    expect((await publicEffectsForRequest(engine, id)).map(row => row.kind)).toEqual(['embedding', 'facts-backstop', 'git', 'links', 'withdrawal-mirror']);
    // Complete this request's effects by their claimable rows. Other requests are deferred or held by a live claim.
    for (let i = 0; i < 5; i++) {
      const candidate = await engine.selectClaimableEffect<{ id: string; kind: string }>(HOST, []);
      expect(candidate).not.toBeNull();
      await engine.stampEffectClaim({ id: candidate!.id, token: TOKEN, ownerJson: '{}' });
      await engine.completeEffectRow({ id: candidate!.id, token: TOKEN, outcomeJson: JSON.stringify(candidate!.kind === 'facts-backstop' ? { facts: 'queued' } : {}) });
    }
    expect(JSON.stringify(await publicEffectsForRequest(engine, id))).toBe(JSON.stringify([
      { kind: 'embedding', state: 'committed' }, { kind: 'facts-backstop', state: 'dispatched' }, { kind: 'git', state: 'committed' },
      { kind: 'links', state: 'committed' }, { kind: 'withdrawal-mirror', state: 'committed' },
    ]));
    await expect(publicEffectsForRequest(engine, 'not-a-uuid')).rejects.toThrow();
    await expect(gitReceiptState(engine, 'not-a-uuid')).rejects.toThrow();
  }, 60_000);
  test(`receipt SQL ${backend}: the actual facade preserves default, public and Git statement bytes`, async () => {
    if (backend === 'rust') return;
    const arm = arms().find(a => a.backend === backend)!; await resetArm(arm); const engine = arm.engine;
    const slot = backend === 'pglite' ? 'engineSql' : 'autocommitSql';
    const own = Object.getOwnPropertyDescriptor(engine, slot);
    const base = (engine as unknown as Record<string, unknown>)[slot] as Record<string, (...args: never[]) => unknown>;
    const seen: unknown[] = [];
    const wrapped = new Proxy(base, { get(target, key) {
      if (key === 'executeRaw') return (sql: string, params: unknown[], ...rest: never[]) => {
        seen.push({ sql, params }); return target.executeRaw(sql as never, params as never, ...rest);
      };
      const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value;
    } });
    Object.defineProperty(engine, slot, { configurable: true, get: () => wrapped });
    try { await engine.readRequestEffects(UNKNOWN); await publicEffectsForRequest(engine, UNKNOWN); await gitReceiptState(engine, UNKNOWN); }
    finally { if (own) Object.defineProperty(engine, slot, own); else delete (engine as unknown as Record<string, unknown>)[slot]; }
    expect(seen).toEqual([{ sql: PUBLIC_SQL + ' COLLATE "C"', params: [UNKNOWN] }, { sql: PUBLIC_SQL, params: [UNKNOWN] }, { sql: GIT_SQL, params: [UNKNOWN] }]);
  }, 60_000);
}

for (const backend of [...testBackends(), ...(process.env.GBRAIN_TEST_RUST_ARM === '1' ? ['rust'] : [])]) {
  test(`recovering receipt ${backend}: native-return seam and SQL stored recovery`, async () => {
    const arm = arms().find(a => a.backend === backend)!; await resetArm(arm); const engine = arm.engine;
    const id = await seed(engine, REQUEST, ['git']);
    const expectedGit = JSON.stringify({ git_state: 'recovering' });
    const expectedPublic = JSON.stringify([{ kind: 'git', state: 'recovering', reason: 'push_failed' }]);
    if (backend !== 'rust') {
      await engine.transaction(async tx => {
        const { declarePersistenceProtocol } = await import('../../src/core/persistence/protocol.ts');
        await declarePersistenceProtocol(tx);
        await tx.executeRaw("UPDATE persistence_effects SET recovery=$2::text::jsonb,error_code='push_failed' WHERE request_id=$1::uuid", [id, JSON.stringify({ step: 'fixture' })]);
      });
      expect(JSON.stringify(await gitReceiptState(engine, id))).toBe(expectedGit);
      expect(JSON.stringify(await publicEffectsForRequest(engine, id))).toBe(expectedPublic);
    }
    const row = { kind: 'git', state: 'running', error_code: 'push_failed', outcome: null, recovering: true };
    if (backend === 'rust') {
      // Rust has no effect-recovery writer. Only replace the existing native method's return:
      // the real TS store-member adapter and both real formatters still execute.
      const { brain } = (engine as unknown as import('../../src/core/rust-engine.ts').RustEngine).openStore('readRequestEffects');
      const original = brain.readRequestEffects; const seen: unknown[] = [];
      brain.readRequestEffects = async (...args: unknown[]) => { seen.push(args); return [{ ...row }]; };
      try {
        expect(JSON.stringify(await gitReceiptState(engine, id))).toBe(expectedGit);
        expect(JSON.stringify(await publicEffectsForRequest(engine, id))).toBe(expectedPublic);
        expect(seen).toEqual([[id, 'git'], [id, undefined]]);
      } finally { brain.readRequestEffects = original; }
    } else {
      // The equivalent SQL-driver return seam uses the same row fixture and the real typed facade.
      const slot = backend === 'pglite' ? 'engineSql' : 'autocommitSql';
      const own = Object.getOwnPropertyDescriptor(engine, slot);
      const base = (engine as unknown as Record<string, unknown>)[slot] as Record<string, unknown>;
      const wrapped = new Proxy(base, { get(target, key) {
        if (key === 'executeRaw') return async () => [{ ...row }];
        const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value;
      } });
      Object.defineProperty(engine, slot, { configurable: true, get: () => wrapped });
      try {
        expect(JSON.stringify(await gitReceiptState(engine, id))).toBe(expectedGit);
        expect(JSON.stringify(await publicEffectsForRequest(engine, id))).toBe(expectedPublic);
      } finally { if (own) Object.defineProperty(engine, slot, own); else delete (engine as unknown as Record<string, unknown>)[slot]; }
    }
  }, 60_000);
}
