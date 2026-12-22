import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, linkSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import {
  createRelayAuditSink,
  createSqliteAuditWriter,
  readSqliteAuditRecords,
  verifyAuditReceiptChain,
  type RelayAuditRecord,
} from '../src/mcp/audit-receipts.ts';
import {
  createRelayStore,
  RelayStoreError,
  type RelayStore,
} from '../src/mcp/relay-store.ts';
import {
  containsRelayL1Token,
  normalizePeerAgentId,
  RELAY_L1_MAX_PARTICIPANTS_PER_GRANT,
  RELAY_L1_MAX_SCAN_DEPTH,
  tightenRelayDbPerms,
} from '../src/mcp/relay-store-schema.ts';
import {
  generateOpaqueId128,
  hashBearerToken,
  ScopedAttemptBudget,
} from '../src/mcp/scope-middleware.ts';

const L1_PREFIX = 'gbrain_l1_';
const tmpDirs: string[] = [];
const openStores: RelayStore[] = [];

function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-relay-l1-grants-'));
  tmpDirs.push(dir);
  return dir;
}

function trackStore(store: RelayStore): RelayStore {
  openStores.push(store);
  return store;
}

afterEach(() => {
  while (openStores.length > 0) {
    try { openStores.pop()!.close(); } catch {}
  }
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('RelayStore hardened SQLite lifecycle, permissions, and isolation', () => {
  test('enforces 0700 dir / 0600 db perms, refuses symlinks/hardlinks/foreign DBs, and preserves monotonic revocation across restart', async () => {
    const dir = makeTmpDir();
    const dbPath = join(dir, 'isolated', 'relay-l1.sqlite');
    const auditPath = join(dir, 'isolated', 'audit.sqlite');
    const hmacSecret = 'test-hmac-secret-32bytes-minimum-key';
    const auditSink = createRelayAuditSink({
      writer: createSqliteAuditWriter(auditPath),
      maxBatchSize: 1,
      flushIntervalMs: 10,
      hmacSecret,
    });

    const ns = generateOpaqueId128();
    const store1 = trackStore(createRelayStore({ dbPath, auditSink }));
    const issued = store1.issueGrant({
      namespace_id: ns,
      agent_id: 'worker-01',
      worker_id: 'worker-01',
      run_id: 'run-restart-1',
      assignment_id: 'asgn-01',
      allowed_source_ids: ['synth-botany'],
      ttl_ms: 120_000,
    });
    expect(issued.token).toMatch(/^gbrain_l1_[0-9a-f]{64}$/);
    expect(issued.grant.grant_id).toMatch(/^[0-9a-f]{32}$/);
    expect(issued.grant.status).toBe('active');

    const tokenSha = hashBearerToken(issued.token!);
    const lookup1 = await store1.grantStore.lookupByTokenSha256(tokenSha);
    expect(lookup1?.grant_id).toBe(issued.grant.grant_id);
    expect(lookup1?.run_id).toBe('run-restart-1');
    expect(lookup1?.assignment_id).toBe('asgn-01');
    expect(lookup1?.worker_id).toBe('worker-01');

    if (process.platform !== 'win32') {
      expect(statSync(join(dir, 'isolated')).mode & 0o777).toBe(0o700);
      expect(statSync(dbPath).mode & 0o777).toBe(0o600);
    }

    const abortCtrl = new AbortController();
    store1.registerWaitAbort(issued.grant.grant_id, abortCtrl);
    const rev = store1.revokeGrant(issued.grant.grant_id, { reason: 'operator-revoke' });
    expect(rev.revoked).toBe(true);
    expect(rev.already_revoked).toBe(false);
    expect(abortCtrl.signal.aborted).toBe(true);

    // Second revoke is idempotent
    const rev2 = store1.revokeGrant(issued.grant.grant_id);
    expect(rev2.already_revoked).toBe(true);
    expect(rev2.revoked_at_ms).toBe(rev.revoked_at_ms);

    store1.close();
    await auditSink.close();

    // Verify audit chain persisted cleanly with HMAC
    const auditRows = readSqliteAuditRecords(auditPath, { runId: 'run-restart-1' });
    expect(auditRows.length).toBeGreaterThanOrEqual(3);
    expect(verifyAuditReceiptChain(auditRows, { hmacSecret }).ok).toBe(true);

    // Reopen fresh store: monotonic revocation survives restart & stale putGrant
    const store2 = trackStore(createRelayStore({ dbPath }));
    const lookup2 = await store2.grantStore.lookupByTokenSha256(tokenSha);
    expect(lookup2?.revoked_at_ms).toBe(rev.revoked_at_ms);

    store2.putGrant({
      ...lookup2!,
      revoked_at_ms: null,
      expires_at_ms: Date.now() + 600_000,
    });
    const afterStalePut = await store2.grantStore.lookupByTokenSha256(tokenSha);
    expect(afterStalePut?.revoked_at_ms).toBe(rev.revoked_at_ms);

    // Symlink refusal
    const linkPath = join(dir, 'symlink-relay.sqlite');
    symlinkSync(dbPath, linkPath);
    expect(() => createRelayStore({ dbPath: linkPath })).toThrow(RelayStoreError);

    // Forbidden hardlink inode refusal
    const hardlinkPath = join(dir, 'hardlink-relay.sqlite');
    linkSync(dbPath, hardlinkPath);
    expect(() => createRelayStore({ dbPath: hardlinkPath, forbiddenDbPaths: [dbPath] })).toThrow(RelayStoreError);

    // Reserved relay-v2.sqlite / relay.sqlite refusal
    expect(() => createRelayStore({ dbPath: join(dir, 'relay-v2.sqlite') })).toThrow(RelayStoreError);
    expect(() => createRelayStore({ dbPath: join(dir, 'relay.sqlite') })).toThrow(RelayStoreError);

    // Foreign marker table refusal
    const v1Path = join(dir, 'custom-v1.sqlite');
    const v1Db = new Database(v1Path, { create: true });
    v1Db.exec('CREATE TABLE relay_tokens (id TEXT PRIMARY KEY)');
    v1Db.close();
    expect(() => createRelayStore({ dbPath: v1Path })).toThrow(RelayStoreError);
  });
});

describe('RelayStore grant policy, idempotency, pagination, and peer ID validation', () => {
  test('validates peer IDs and rejects 5th tools, non-string tools, read_only=false, allow_owner_only, __all__, admin-token collision, and conflicts', () => {
    for (const bad of ['', '   ', 'worker\u200b-1', 'worker\x00-1', 'worker 1', 'a'.repeat(129)]) {
      expect(() => normalizePeerAgentId(bad)).toThrow(RelayStoreError);
    }

    const adminToken = 'A'.repeat(48);
    const adminHash = hashBearerToken(adminToken);
    const budget = new ScopedAttemptBudget();
    const store = trackStore(createRelayStore({ dbPath: ':memory:', adminTokenSha256: adminHash, budget }));
    const ns = generateOpaqueId128();

    for (const bad of [
      { allowed_tools: ['search', 'resolve_skills'], allowed_source_ids: ['src-a'] },
      { allowed_tools: ['list_skills'], allowed_source_ids: ['src-a'] },
      { allowed_tools: ['put_page'], allowed_source_ids: ['src-a'] },
      { allowed_tools: ['relay_audit'], allowed_source_ids: ['src-a'] },
      { allowed_tools: [Symbol('bad-tool') as unknown as string], allowed_source_ids: ['src-a'] },
      { allowed_tools: [{ toString() { throw new Error('boom'); } } as unknown as string], allowed_source_ids: ['src-a'] },
      { allowed_tools: [], allowed_source_ids: ['src-a'] },
      { allowed_tools: ['search'], allowed_source_ids: ['src-a'], read_only: false },
      { allowed_tools: ['search'], allowed_source_ids: ['src-a'], allow_owner_only: true },
      { allowed_tools: ['search'], allowed_source_ids: ['src-a'], allowed_slug_prefixes: ['public/'] },
      { allowed_tools: ['search'], allowed_source_ids: ['__all__'] },
      { allowed_tools: ['search'], allowed_source_ids: [] },
      { allowed_tools: ['search'], allowed_source_ids: ['src-a'], ttl_ms: 0 },
      { allowed_tools: ['search'], allowed_source_ids: ['src-a'], ttl_ms: 99_999_999 },
    ]) {
      expect(() => store.issueGrant({
        namespace_id: ns,
        agent_id: 'worker-policy',
        ...bad,
      })).toThrow(RelayStoreError);
    }

    // Admin token hash collision refused in putGrant
    expect(() => store.putGrant({
      grant_id: 'g-admin-collide',
      token_sha256: adminHash,
      namespace_id: ns,
      agent_id: 'worker-1',
      allowed_tools: ['search'],
      allowed_source_ids: ['src-a'],
      read_only: true,
      allow_owner_only: false,
      expires_at_ms: Date.now() + 60_000,
      revoked_at_ms: null,
    })).toThrow(RelayStoreError);

    // Idempotent issueGrant replay returns token: null; mismatched params throw IDEMPOTENCY_CONFLICT
    const first = store.issueGrant({
      namespace_id: ns,
      agent_id: 'worker-idem',
      allowed_source_ids: ['src-a'],
      idempotency_key: 'idem-1',
    });
    expect(first.idempotent_replay).toBe(false);
    expect(first.token).toBeTruthy();

    const replay = store.issueGrant({
      namespace_id: ns,
      agent_id: 'worker-idem',
      allowed_source_ids: ['src-a'],
      idempotency_key: 'idem-1',
    });
    expect(replay.idempotent_replay).toBe(true);
    expect(replay.token).toBeNull();
    expect(replay.grant.grant_id).toBe(first.grant.grant_id);

    let conflictErr: unknown;
    try {
      store.issueGrant({
        namespace_id: ns,
        agent_id: 'worker-idem',
        allowed_source_ids: ['src-b'],
        idempotency_key: 'idem-1',
      });
    } catch (e) { conflictErr = e; }
    expect(conflictErr).toBeInstanceOf(RelayStoreError);
    expect((conflictErr as RelayStoreError).code).toBe('IDEMPOTENCY_CONFLICT');
    expect(store.stats().rejections.idempotency_conflict).toBe(1);

    // Cursor pagination over multiple grants
    for (let i = 0; i < 4; i++) {
      store.issueGrant({ namespace_id: ns, agent_id: `worker-pg-${i}`, allowed_source_ids: ['src-a'] });
    }
    const p1 = store.listGrantsPage({ namespace_id: ns, limit: 2 });
    expect(p1.grants).toHaveLength(2);
    expect(p1.has_more).toBe(true);
    expect(p1.next_cursor).toBeTruthy();
    const p2 = store.listGrantsPage({ namespace_id: ns, limit: 2, cursor: p1.next_cursor! });
    expect(p2.grants).toHaveLength(2);
    expect(p2.grants[0]!.grant_id).not.toBe(p1.grants[0]!.grant_id);
    expect(() => store.listGrantsPage({ cursor: 'not-valid-base64!!!' })).toThrow(RelayStoreError);
  });
});

describe('Fail-closed L1 secret scanning (B1a) and sanitized SECRET_BLOCKED audit records (B2)', () => {
  test('B1a: containsRelayL1Token and assertCleanPayload fail closed on depth-34 token, excessive depth, cycles, non-plain objects, symbols, and throwing getters', () => {
    const fakeL1 = L1_PREFIX + 'a'.repeat(64);
    let nested34: unknown = fakeL1;
    for (let i = 0; i < 34; i++) nested34 = { n: nested34 };
    expect(containsRelayL1Token(nested34)).toBe(true);

    // Clean object past MAX_SCAN_DEPTH fails closed
    let cleanDeep: unknown = 'benign';
    for (let i = 0; i < RELAY_L1_MAX_SCAN_DEPTH + 2; i++) cleanDeep = { n: cleanDeep };
    expect(containsRelayL1Token(cleanDeep)).toBe(true);

    // Cyclic object fails closed
    const cyc: Record<string, unknown> = { ok: 'yes' };
    cyc.self = cyc;
    expect(containsRelayL1Token(cyc)).toBe(true);

    // Non-plain containers, Symbol keys, array expando, and throwing getters fail closed
    expect(containsRelayL1Token(new Map([['k', fakeL1]]))).toBe(true);
    expect(containsRelayL1Token(Buffer.from(fakeL1))).toBe(true);
    expect(containsRelayL1Token({ [Symbol('s')]: fakeL1 })).toBe(true);
    const expando = ['safe'] as unknown[] & { secret?: string };
    expando.secret = fakeL1;
    expect(containsRelayL1Token(expando)).toBe(true);
    const getterTrap = Object.defineProperty({}, 'x', {
      enumerable: true,
      get() { throw new Error('getter-trap'); },
    });
    expect(containsRelayL1Token(getterTrap)).toBe(true);

    // Normal shallow clean object passes
    expect(containsRelayL1Token({ namespace_id: 'ns1', allowed_source_ids: ['src-a'], count: 3 })).toBe(false);

    // RelayStore.assertCleanPayload rejects depth-34 gbrain_l1_ with SECRET_BLOCKED
    const store = trackStore(createRelayStore({ dbPath: ':memory:' }));
    let blocked = false;
    try {
      store.assertCleanPayload(nested34, {
        namespace_id: 'ns1',
        agent_id: 'worker-a',
        tool: 'admin/payload/check',
      });
    } catch (e) {
      blocked = e instanceof RelayStoreError && e.code === 'SECRET_BLOCKED';
    }
    expect(blocked).toBe(true);
    expect(store.stats().rejections.secret_blocked).toBe(1);
  });

  test('B2: SECRET_BLOCKED audit records sanitize grant_id, run_id, namespace_id, agent_id, worker_id, and assignment_id', async () => {
    const records: RelayAuditRecord[] = [];
    const sink = createRelayAuditSink({
      writer: { writeBatch: (b) => { records.push(...b); } },
      flushIntervalMs: 5,
    });
    const store = trackStore(createRelayStore({ dbPath: ':memory:', auditSink: sink }));
    const fakeL1 = L1_PREFIX + 'b'.repeat(64);
    const fakePat = 'ghp_' + 'Z'.repeat(36);

    expect(() => store.issueGrant({
      namespace_id: 'ns1',
      agent_id: 'worker-a',
      grant_id: fakeL1,
      run_id: fakeL1,
      assignment_id: fakePat,
      allowed_source_ids: ['src-a'],
    })).toThrow(RelayStoreError);

    // Also test revokeGrant when grant_id contains a raw L1 token and reason carries a secret
    expect(() => store.revokeGrant(fakeL1, { reason: `leaked ${fakeL1}` })).toThrow(RelayStoreError);

    await sink.close();
    expect(records).toHaveLength(2);
    const dump = JSON.stringify(records);
    expect(dump).not.toContain(fakeL1);
    expect(dump).not.toContain(fakePat);
    expect(records[0]!.code).toBe('SECRET_BLOCKED');
    expect(records[0]!.grant_id).toBe('redacted');
    expect(records[0]!.run_id).toBeUndefined();
    expect(records[0]!.assignment_id).toBeUndefined();
    expect(records[1]!.code).toBe('SECRET_BLOCKED');
    expect(records[1]!.grant_id).toBe('redacted');
  });

  test('issueGrant idempotency_key rejects mismatched grant_id or ttl_ms with IDEMPOTENCY_CONFLICT', () => {
    const store = trackStore(createRelayStore({ dbPath: ':memory:' }));
    const ns = generateOpaqueId128();
    const first = store.issueGrant({
      namespace_id: ns,
      agent_id: 'worker-idem',
      allowed_source_ids: ['src-a'],
      grant_id: 'grant-idem-1',
      ttl_ms: 60_000,
      idempotency_key: 'idem-grant-ttl',
    });
    expect(first.idempotent_replay).toBe(false);

    // Exact replay succeeds
    const replay = store.issueGrant({
      namespace_id: ns,
      agent_id: 'worker-idem',
      allowed_source_ids: ['src-a'],
      grant_id: 'grant-idem-1',
      ttl_ms: 60_000,
      idempotency_key: 'idem-grant-ttl',
    });
    expect(replay.idempotent_replay).toBe(true);
    expect(replay.token).toBeNull();

    // Mismatched grant_id -> 409 IDEMPOTENCY_CONFLICT
    let code1 = '';
    try {
      store.issueGrant({
        namespace_id: ns,
        agent_id: 'worker-idem',
        allowed_source_ids: ['src-a'],
        grant_id: 'grant-idem-2',
        ttl_ms: 60_000,
        idempotency_key: 'idem-grant-ttl',
      });
    } catch (e) {
      if (e instanceof RelayStoreError) code1 = e.code;
    }
    expect(code1).toBe('IDEMPOTENCY_CONFLICT');

    // Mismatched ttl_ms -> 409 IDEMPOTENCY_CONFLICT
    let code2 = '';
    try {
      store.issueGrant({
        namespace_id: ns,
        agent_id: 'worker-idem',
        allowed_source_ids: ['src-a'],
        grant_id: 'grant-idem-1',
        ttl_ms: 120_000,
        idempotency_key: 'idem-grant-ttl',
      });
    } catch (e) {
      if (e instanceof RelayStoreError) code2 = e.code;
    }
    expect(code2).toBe('IDEMPOTENCY_CONFLICT');
  });

  test('grant_id rejects dot-segments and slashes across issueGrant, putGrant, getGrant, and revokeGrant', () => {
    const store = trackStore(createRelayStore({ dbPath: ':memory:' }));
    const ns = generateOpaqueId128();
    for (const badId of ['.', '..', 'team/grant-1', 'a/b']) {
      expect(() => store.issueGrant({
        namespace_id: ns,
        agent_id: 'w1',
        allowed_source_ids: ['src-a'],
        grant_id: badId,
      })).toThrow(RelayStoreError);
      expect(() => store.getGrant(badId)).toThrow(RelayStoreError);
      expect(() => store.revokeGrant(badId)).toThrow(RelayStoreError);
      expect(() => store.putGrant({
        grant_id: badId,
        token_sha256: 'a'.repeat(64),
        namespace_id: ns,
        agent_id: 'w1',
        worker_id: 'w1',
        allowed_tools: ['search'],
        allowed_source_ids: ['src-a'],
        read_only: true,
        allow_owner_only: false,
        expires_at_ms: Date.now() + 60_000,
        revoked_at_ms: null,
      })).toThrow(RelayStoreError);
    }
  });

  test('putGrant validates expires_at_ms/caps, enforces token rotation floor across restart, and listGrantsPage filters work', async () => {
    const dir = makeTmpDir();
    const dbPath = join(dir, 'rotate-filter.sqlite');
    let nowMs = 1_700_000_000_000;
    const store1 = createRelayStore({ dbPath, now: () => nowMs });
    const ns = generateOpaqueId128();

    const issued = store1.issueGrant({
      namespace_id: ns,
      agent_id: 'Worker-Alpha',
      allowed_source_ids: ['src-a'],
      ttl_ms: 60_000,
    });
    const oldSha = hashBearerToken(issued.token!);
    const original = (await store1.grantStore.lookupByTokenSha256(oldSha))!;

    // Invalid expires_at_ms & out-of-range caps rejected with RelayStoreError INVALID_INPUT
    expect(() => store1.putGrant({ ...original, expires_at_ms: Number.NaN })).toThrow(RelayStoreError);
    expect(() => store1.putGrant({ ...original, expires_at_ms: 0 })).toThrow(RelayStoreError);
    expect(() => store1.putGrant({ ...original, max_reads: 999_999 })).toThrow(RelayStoreError);
    expect(() => store1.putGrant({ ...original, read_timeout_ms: 1 })).toThrow(RelayStoreError);

    // Token rotation: old token enters relay_l1_revoked_tokens, new token stays active across restart
    const newSha = 'c'.repeat(64);
    store1.putGrant({ ...original, token_sha256: newSha });
    const oldAfterRotate = await store1.grantStore.lookupByTokenSha256(oldSha);
    expect(oldAfterRotate?.revoked_at_ms).not.toBeNull();
    expect((await store1.grantStore.lookupByTokenSha256(newSha))?.revoked_at_ms).toBeNull();

    // Additional grants for filter coverage: one revoked, one short-lived expired
    const rev = store1.issueGrant({ namespace_id: ns, agent_id: 'Worker-Alpha', allowed_source_ids: ['src-a'], ttl_ms: 60_000 });
    store1.revokeGrant(rev.grant.grant_id);
    const shortLived = store1.issueGrant({ namespace_id: ns, agent_id: 'Worker-Beta', allowed_source_ids: ['src-a'], ttl_ms: 5_000 });
    nowMs += 10_000;

    // Close & reopen to verify durability of rotated floor + filters
    store1.close();
    const store2 = trackStore(createRelayStore({ dbPath, now: () => nowMs }));
    expect((await store2.grantStore.lookupByTokenSha256(oldSha))?.revoked_at_ms).not.toBeNull();
    expect((await store2.grantStore.lookupByTokenSha256(newSha))?.revoked_at_ms).toBeNull();

    // Case-folded agent_id filter
    const alphaAll = store2.listGrantsPage({ namespace_id: ns, agent_id: 'worker-alpha' });
    expect(alphaAll.grants.map(g => g.grant_id).sort()).toEqual([issued.grant.grant_id, rev.grant.grant_id].sort());

    // include_revoked=false excludes revoked grant
    const alphaActive = store2.listGrantsPage({ namespace_id: ns, agent_id: 'worker-alpha', include_revoked: false });
    expect(alphaActive.grants.map(g => g.grant_id)).toEqual([issued.grant.grant_id]);

    // include_expired=false excludes expired short-lived grant
    const nonExpired = store2.listGrantsPage({ namespace_id: ns, include_expired: false, include_revoked: false });
    expect(nonExpired.grants.map(g => g.grant_id)).toEqual([issued.grant.grant_id]);
    expect(nonExpired.grants.some(g => g.grant_id === shortLived.grant.grant_id)).toBe(false);
  });

  test('P2-3 & validation parity: stale/expired putGrant replay preserves active rotated token, clears idempotency_key, enforces allow_owner_only/participants/tools, and skips symlinks in tightenRelayDbPerms', async () => {
    const dir = makeTmpDir();
    let nowMs = 1_750_000_000_000;
    const store = trackStore(createRelayStore({ dbPath: ':memory:', now: () => nowMs }));
    const ns = generateOpaqueId128();

    const rotateIdem = 'idem-rot-1';
    const issued = store.issueGrant({
      namespace_id: ns,
      agent_id: 'w-rotate',
      allowed_source_ids: ['src-a'],
      idempotency_key: rotateIdem,
      ttl_ms: 120_000,
    });
    const t1Sha = hashBearerToken(issued.token!);
    const g1 = (await store.grantStore.lookupByTokenSha256(t1Sha))!;
    const t2Sha = '2'.repeat(64);
    const t3ExpiredSha = '3'.repeat(64);

    // Rotate G1 from T1 -> T2 (T1 revoked, T2 active, idempotency_key cleared)
    store.putGrant({ ...g1, token_sha256: t2Sha });
    expect((await store.grantStore.lookupByTokenSha256(t2Sha))?.revoked_at_ms).toBeNull();
    expect((await store.grantStore.lookupByTokenSha256(t1Sha))?.revoked_at_ms).not.toBeNull();

    // Replay stale revoked T1 into putGrant: MUST NOT revoke T2 or overwrite active row
    const afterStaleT1 = store.putGrant({ ...g1, token_sha256: t1Sha });
    expect(afterStaleT1.token_sha256).toBe(t2Sha);
    expect((await store.grantStore.lookupByTokenSha256(t2Sha))?.revoked_at_ms).toBeNull();
    expect((await store.grantStore.lookupByTokenSha256(t1Sha))?.revoked_at_ms).not.toBeNull();

    // Replay already-expired T3 into putGrant: MUST NOT revoke T2 or overwrite active row
    store.putGrant({ ...g1, token_sha256: t3ExpiredSha, expires_at_ms: nowMs - 1_000 });
    expect((await store.grantStore.lookupByTokenSha256(t2Sha))?.revoked_at_ms).toBeNull();
    expect((await store.grantStore.lookupByTokenSha256(t3ExpiredSha))?.revoked_at_ms).not.toBeNull();

    // Because putGrant cleared idempotency_key/request_hash on conflict, reusing rotateIdem mints a fresh grant instead of returning mutated G1
    const freshWithSameKey = store.issueGrant({
      namespace_id: ns,
      agent_id: 'w-rotate',
      allowed_source_ids: ['src-a'],
      idempotency_key: rotateIdem,
      ttl_ms: 120_000,
    });
    expect(freshWithSameKey.idempotent_replay).toBe(false);
    expect(freshWithSameKey.grant.grant_id).not.toBe(issued.grant.grant_id);

    // Non-false allow_owner_only rejected in both issueGrant and putGrant
    for (const badOwnerOnly of ['true', 'false', 1, 0, null] as unknown as boolean[]) {
      expect(() => store.issueGrant({
        namespace_id: ns,
        agent_id: 'w-bad-oo',
        allowed_source_ids: ['src-a'],
        allow_owner_only: badOwnerOnly,
      })).toThrow(RelayStoreError);
      expect(() => store.putGrant({
        ...g1,
        token_sha256: '4'.repeat(64),
        allow_owner_only: badOwnerOnly,
      })).toThrow(RelayStoreError);
    }

    // allowed_participants cap & invalid peer entries rejected in both issueGrant and putGrant; putGrant rejects empty allowed_tools
    const tooManyParticipants = Array.from({ length: RELAY_L1_MAX_PARTICIPANTS_PER_GRANT + 1 }, (_, i) => `peer-${i}`);
    expect(() => store.issueGrant({
      namespace_id: ns,
      agent_id: 'w-part',
      allowed_source_ids: ['src-a'],
      allowed_participants: tooManyParticipants,
    })).toThrow(RelayStoreError);
    expect(() => store.putGrant({
      ...g1,
      token_sha256: '5'.repeat(64),
      allowed_participants: tooManyParticipants,
    })).toThrow(RelayStoreError);
    expect(() => store.putGrant({
      ...g1,
      token_sha256: '6'.repeat(64),
      allowed_participants: ['bad\x00peer'],
    })).toThrow(RelayStoreError);
    expect(() => store.putGrant({
      ...g1,
      token_sha256: '7'.repeat(64),
      allowed_tools: [],
    })).toThrow(RelayStoreError);

    // tightenRelayDbPerms skips symlinks without altering the target's mode
    if (process.platform !== 'win32') {
      const target = join(dir, 'target-perm.bin');
      writeFileSync(target, 'keep');
      chmodSync(target, 0o644);
      const sym = join(dir, 'sym-db.sqlite');
      symlinkSync(target, sym);
      tightenRelayDbPerms(sym);
      expect(statSync(target).mode & 0o777).toBe(0o644);
    }
  });

  test('expired putGrant replay against grant with future scheduled revocation never resurrects expired token', async () => {
    let nowMs = 1_750_000_000_000;
    const store = trackStore(createRelayStore({ dbPath: ':memory:', now: () => nowMs }));
    const ns = generateOpaqueId128();
    const issued = store.issueGrant({
      namespace_id: ns,
      agent_id: 'w-future-rev',
      allowed_source_ids: ['src-a'],
      ttl_ms: 60_000,
    });
    const liveSha = hashBearerToken(issued.token!);
    const liveGrant = (await store.grantStore.lookupByTokenSha256(liveSha))!;

    // Schedule a future revocation on the live grant
    store.revokeGrant(issued.grant.grant_id, { revokedAtMs: nowMs + 30_000 });

    // Replay an already-expired token under the same grant_id
    const expiredSha = '8'.repeat(64);
    store.putGrant({
      ...liveGrant,
      token_sha256: expiredSha,
      expires_at_ms: nowMs - 1_000,
      revoked_at_ms: null,
    });

    const lookedUp = await store.grantStore.lookupByTokenSha256(expiredSha);
    expect(lookedUp).not.toBeNull();
    expect(lookedUp!.revoked_at_ms).toBe(nowMs - 1_000);
    expect(lookedUp!.expires_at_ms).toBe(nowMs - 1_000);
    expect(lookedUp!.allowed_tools).toEqual([]);
    expect(lookedUp!.allowed_source_ids).toEqual([]);
    expect((await store.grantStore.lookupByTokenSha256(liveSha))!.revoked_at_ms).toBe(nowMs + 30_000);

    // Backward clock skew after rotation: future tombstone in relay_l1_revoked_tokens clamps to 0 on lookup and stays 0 across same-id & new-id putGrant replay
    const rotatedSha = '9'.repeat(64);
    store.putGrant({ ...liveGrant, token_sha256: rotatedSha, expires_at_ms: nowMs + 120_000, revoked_at_ms: null });
    nowMs -= 10_000; // simulate backward clock skew so liveSha's revoked_at_ms in relay_l1_revoked_tokens is > nowMs
    const directFutureTombstone = await store.grantStore.lookupByTokenSha256(liveSha);
    expect(directFutureTombstone).not.toBeNull();
    expect(directFutureTombstone!.revoked_at_ms).toBe(0);
    expect(directFutureTombstone!.expires_at_ms).toBe(0);
    expect(directFutureTombstone!.allowed_tools).toEqual([]);

    store.putGrant({ ...liveGrant, token_sha256: liveSha, expires_at_ms: nowMs + 120_000, revoked_at_ms: null });
    const afterSkewLive = await store.grantStore.lookupByTokenSha256(rotatedSha);
    expect(afterSkewLive?.revoked_at_ms).toBe(1_750_000_030_000);
    const afterSkewDead = await store.grantStore.lookupByTokenSha256(liveSha);
    expect(afterSkewDead).not.toBeNull();
    expect(afterSkewDead!.revoked_at_ms).toBe(0);
    expect(afterSkewDead!.expires_at_ms).toBe(0);
    expect(afterSkewDead!.allowed_tools).toEqual([]);

    // Replaying a rotated-out dead token under a brand-new grant_id during backward clock skew must also clamp to 0
    const rotated2 = store.issueGrant({ namespace_id: ns, agent_id: 'w-future-rev-2', allowed_source_ids: ['src-a'], ttl_ms: 60_000 });
    const oldSha2 = hashBearerToken(rotated2.token!);
    const g2 = (await store.grantStore.lookupByTokenSha256(oldSha2))!;
    store.putGrant({ ...g2, token_sha256: 'a'.repeat(64) });
    nowMs -= 10_000;
    store.putGrant({ ...g2, grant_id: 'new-grant-id-after-skew', token_sha256: oldSha2, expires_at_ms: nowMs + 120_000, revoked_at_ms: null });
    nowMs -= 1_000;
    const replayedNewGrant = await store.grantStore.lookupByTokenSha256(oldSha2);
    expect(replayedNewGrant).not.toBeNull();
    expect(replayedNewGrant!.revoked_at_ms).toBe(0);
  });
});
