/**
 * PR 1 tests for Agent Relay v2 standalone SQLite WAL store (relay-v2.sqlite):
 *  - mode-0600 / 0700 hardening, WAL sidecars, GBRAIN_HOME & worktree root separation
 *  - INSERT OR IGNORE + CAS UPDATE schema migration + downgrade/malformed refusal
 *  - path, symlink, hardlink (dev, ino), and real frozen Relay v1 fixture refusal
 *  - EXPLAIN QUERY PLAN covering-index verification (zero SCAN full-table scans)
 *  - UNIQUE(session_id, event_id) + payload_sha256 dedupe surviving compaction
 *  - rolling_snapshot_json folding & compaction-safe resync cursors
 *  - max_concurrent_sessions / max_lanes quotas & idempotent session creation
 *  - SQLite CHECK constraints (bound_session_id, worker, tailnet, cred, target, handoffs)
 *  - precise live revocation semantics (controller vs worker vs principal)
 */
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RelayV2Error } from '../src/relay-session/errors.ts';
import {
  decodeRelayV2Ed25519PublicKeyDer,
  generateRelayV2Ed25519Keypair,
  issueRelayV2Grant,
} from '../src/relay-session/grants.ts';
import {
  assertWorktreeRootOutsideRelayDir,
  RelayV2StoreSecurityError,
  resolveDefaultRelayV2DbPath,
  writePrivateTokenFile,
  resolveDefaultRelayV2Dir,
  resolveDefaultRelayV2WorktreeRoot,
} from '../src/relay-session/paths.ts';
import { openRelayV2Store, type RelayV2Store } from '../src/relay-session/store.ts';
import { RELAY_V2_SQLITE_SCHEMA_VERSION } from '../src/relay-session/types.ts';
import { withRelayDbInitLock } from '../src/relay-session/store-open.ts';
import { spawnSync } from '../src/core/spawn.ts';

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'gbrain-relay-v2-store-'));
  chmodSync(workDir, 0o700);
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function seedWorkerAndTarget(store: RelayV2Store, principalId = 'alice-example', targetId = 'macbook') {
  const workerGrant = issueRelayV2Grant(store, {
    principal_id: principalId,
    label: `worker-${targetId}`,
    role: 'worker',
    bound_target_id: targetId,
    max_isolation_level: 'os_isolated',
    worker_trust_tier: 'sandboxed',
  });
  const target = store.upsertTarget({
    target_id: targetId,
    grant_id: workerGrant.grant.grant_id,
    label: targetId,
    kind: 'remote_sandbox',
    isolation_level: 'os_isolated',
    trust_tier: 'sandboxed',
    can_enforce_approvals: true,
    allowed_workspace_roots: ['/tmp/ws'],
    drivers: ['acp-stdio'],
    harnesses: ['claude', 'codex'],
    worker_incarnation_id: 'inc-1',
    transport: 'worker_pull',
  });
  return { workerGrant, target };
}

describe('Relay v2 path layout, hardening & v1 alias refusal', () => {
  test('honors GBRAIN_HOME and keeps worktrees strictly outside <GBRAIN_HOME>/relay/', () => {
    const env = { GBRAIN_HOME: '/tmp/gbrain-home-v2-fixture' };
    expect(resolveDefaultRelayV2Dir(env)).toBe('/tmp/gbrain-home-v2-fixture/relay');
    expect(resolveDefaultRelayV2DbPath(env)).toBe('/tmp/gbrain-home-v2-fixture/relay/relay-v2.sqlite');
    expect(resolveDefaultRelayV2WorktreeRoot(env)).toBe('/tmp/gbrain-home-v2-fixture/relay-worktrees');

    expect(() =>
      resolveDefaultRelayV2WorktreeRoot({
        GBRAIN_HOME: workDir,
        GBRAIN_RELAY_V2_WORKTREE_ROOT: join(workDir, 'relay', 'nested-worktrees'),
      }),
    ).toThrow(RelayV2StoreSecurityError);
  });

  test('opens mode-0600 WAL store with private sidecars and refuses loose permissions without silent chmod', () => {
    const env = { GBRAIN_HOME: workDir };
    const dbPath = resolveDefaultRelayV2DbPath(env);
    const store = openRelayV2Store({ dbPath, env });
    try {
      expect(store.getSchemaVersion()).toBe(RELAY_V2_SQLITE_SCHEMA_VERSION);
      if (process.platform !== 'win32') {
        expect(statSync(join(workDir, 'relay')).mode & 0o777).toBe(0o700);
        expect(statSync(dbPath).mode & 0o777).toBe(0o600);
      }
      const files = readdirSync(join(workDir, 'relay')).sort();
      expect(files).toContain('relay-v2.sqlite');
    } finally {
      store.close();
    }

    if (process.platform !== 'win32') {
      chmodSync(dbPath, 0o644);
      expect(() => openRelayV2Store({ dbPath, env })).toThrow(RelayV2StoreSecurityError);
      // Confirm no silent chmod occurred
      expect(statSync(dbPath).mode & 0o777).toBe(0o644);

      chmodSync(dbPath, 0o600);
      const walPath = `${dbPath}-wal`;
      writeFileSync(walPath, '', { mode: 0o644 });
      chmodSync(walPath, 0o644);
      expect(() => openRelayV2Store({ dbPath, env })).toThrow(RelayV2StoreSecurityError);
    }
  });

  test('refuses malformed or future schema_version without mutating the database', () => {
    const futurePath = join(workDir, 'relay', 'future-v2.sqlite');
    const store = openRelayV2Store({ dbPath: futurePath, env: { GBRAIN_HOME: workDir } });
    store.db.run("UPDATE relay_v2_meta SET value = '99' WHERE key = 'schema_version'");
    store.close();

    expect(() => openRelayV2Store({ dbPath: futurePath, env: { GBRAIN_HOME: workDir } })).toThrow(
      /newer than this gbrain supports/,
    );

    const badPath = join(workDir, 'relay', 'malformed-v2.sqlite');
    const store2 = openRelayV2Store({ dbPath: badPath, env: { GBRAIN_HOME: workDir } });
    store2.db.run("UPDATE relay_v2_meta SET value = 'not-a-number' WHERE key = 'schema_version'");
    store2.close();

    expect(() => openRelayV2Store({ dbPath: badPath, env: { GBRAIN_HOME: workDir } })).toThrow(
      /malformed schema_version/,
    );
  });

  test('refuses direct path, symlink, symlinked parent, hardlink (dev, ino), and frozen real Relay v1 DB copy', () => {
    const env = { GBRAIN_HOME: workDir };
    const v1DbPath = join(workDir, 'relay', 'relay.sqlite');

    // Create a genuine frozen Relay v1 SQLite database via the real v1 CLI command (zero src/relay/ import).
    const mintRes = spawnSync(
      process.execPath,
      [
        '--no-env-file',
        'src/cli.ts',
        'relay',
        'token',
        'mint',
        '--device',
        'tablet-example',
        '--child',
        'alice-example',
        '--role',
        'kid_agent',
        '--db-path',
        v1DbPath,
        '--json',
      ],
      {
        cwd: join(import.meta.dir, '..'),
        env: { ...process.env, GBRAIN_HOME: workDir, GBRAIN_SKIP_STARTUP_HOOKS: '1' },
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
    expect(mintRes.status, mintRes.stderr).toBe(0);

    // Checkpoint v1 DB so we can snapshot its bytes cleanly.
    const v1Check = new Database(v1DbPath, { readwrite: true });
    v1Check.run('PRAGMA wal_checkpoint(TRUNCATE)');
    v1Check.close();
    const v1ShaBefore = createHash('sha256').update(readFileSync(v1DbPath)).digest('hex');

    // 1. Direct path to relay.sqlite
    expect(() => openRelayV2Store({ dbPath: v1DbPath, env })).toThrow(RelayV2StoreSecurityError);

    // 2. Symlink pointing to relay.sqlite
    const symPath = join(workDir, 'relay', 'alias-sym.sqlite');
    symlinkSync(v1DbPath, symPath);
    expect(() => openRelayV2Store({ dbPath: symPath, env })).toThrow(RelayV2StoreSecurityError);

    // 3. Symlinked parent directory aliasing relay.sqlite
    const symDir = join(workDir, 'relay-link');
    symlinkSync(join(workDir, 'relay'), symDir);
    expect(() => openRelayV2Store({ dbPath: join(symDir, 'relay.sqlite'), env })).toThrow(RelayV2StoreSecurityError);

    // 4. Hardlink sharing exact (dev, ino) inode with relay.sqlite
    const hardPath = join(workDir, 'relay', 'alias-hard.sqlite');
    linkSync(v1DbPath, hardPath);
    expect(() => openRelayV2Store({ dbPath: hardPath, env })).toThrow(RelayV2StoreSecurityError);

    // 5. Byte-for-byte copy of frozen v1 DB at an unrelated path/filename (different inode)
    const copiedDir = join(workDir, 'other');
    mkdirSync(copiedDir, { mode: 0o700 });
    const copiedV1Path = join(copiedDir, 'disguised-v2.sqlite');
    copyFileSync(v1DbPath, copiedV1Path);
    chmodSync(copiedV1Path, 0o600);
    const copiedBefore = createHash('sha256').update(readFileSync(copiedV1Path)).digest('hex');
    expect(() => openRelayV2Store({ dbPath: copiedV1Path, env })).toThrow(/Relay v1 database/);
    const copiedAfter = createHash('sha256').update(readFileSync(copiedV1Path)).digest('hex');
    expect(copiedAfter).toBe(copiedBefore);

    // Verify original v1 DB bytes untouched
    const v1ShaAfter = createHash('sha256').update(readFileSync(v1DbPath)).digest('hex');
    expect(v1ShaAfter).toBe(v1ShaBefore);
  });
});

describe('Relay v2 schema constraints, EXPLAIN QUERY PLAN, dedupe, compaction & quotas', () => {
  test('EXPLAIN QUERY PLAN confirms covering index usage (zero SCAN) across all hot queries', () => {
    const store = openRelayV2Store({ dbPath: ':memory:' });
    try {
      const queries: Array<{ name: string; sql: string; params: unknown[] }> = [
        {
          name: 'grants_bound_session',
          sql: 'SELECT grant_id FROM relay_v2_grants WHERE bound_session_id = ?',
          params: ['sess_1'],
        },
        {
          name: 'targets_by_grant',
          sql: 'SELECT target_id FROM relay_v2_targets WHERE grant_id = ?',
          params: ['gr_1'],
        },
        {
          name: 'sessions_lease_sweep',
          sql: 'SELECT session_id FROM relay_v2_sessions WHERE status = ? AND lease_expires_at <= ?',
          params: ['running', '2026-12-08T00:00:00Z'],
        },
        {
          name: 'sessions_grant_quota',
          sql: 'SELECT COUNT(*) FROM relay_v2_sessions WHERE grant_id = ? AND status = ?',
          params: ['gr_1', 'running'],
        },
        {
          name: 'events_compact_item',
          sql: 'SELECT seq, payload_json FROM relay_v2_session_events WHERE session_id = ? AND item_id = ? ORDER BY seq ASC',
          params: ['sess_1', 'item_1'],
        },
        {
          name: 'events_kind_filter',
          sql: 'SELECT seq FROM relay_v2_session_events WHERE session_id = ? AND kind = ? ORDER BY seq ASC',
          params: ['sess_1', 'message.complete'],
        },
        {
          name: 'event_dedupe_expiry',
          sql: 'SELECT event_id FROM relay_v2_event_dedupe WHERE expires_at <= ?',
          params: ['2026-12-08T00:00:00Z'],
        },
        {
          name: 'commands_attempt_sweep',
          sql: 'SELECT command_id FROM relay_v2_commands WHERE status = ? AND attempt_expires_at <= ?',
          params: ['leased', '2026-12-08T00:00:00Z'],
        },
        {
          name: 'handoffs_dst_epoch',
          sql: 'SELECT handoff_id FROM relay_v2_handoffs WHERE to_target_id = ? AND to_epoch = ? AND phase = ?',
          params: ['sandbox-west', 2, 'staging'],
        },
        {
          name: 'approvals_expiry_sweep',
          sql: 'SELECT approval_id FROM relay_v2_approvals WHERE status = ? AND expires_at <= ?',
          params: ['pending', '2026-12-08T00:00:00Z'],
        },
        {
          name: 'webhooks_due_sweep',
          sql: 'SELECT delivery_id FROM relay_v2_webhook_deliveries WHERE status = ? AND next_attempt_at <= ?',
          params: ['pending', '2026-12-08T00:00:00Z'],
        },
        {
          name: 'nonces_expiry_sweep',
          sql: 'SELECT nonce_hash FROM relay_v2_nonces WHERE expires_at <= ?',
          params: ['2026-12-08T00:00:00Z'],
        },
        {
          name: 'canary_lookup',
          sql: 'SELECT id FROM relay_v2_canary_runs WHERE release_sha = ? AND config_hash = ? ORDER BY id DESC LIMIT 1',
          params: ['abcdef0123456789', '0123456789abcdef'],
        },
      ];

      for (const q of queries) {
        const plan = store.explainQueryPlan(q.sql, q.params);
        const joined = plan.map((r) => r.detail).join(' | ');
        expect(joined, `${q.name}: ${joined}`).toContain('USING');
        expect(joined, `${q.name}: ${joined}`).not.toMatch(/\bSCAN\b/);
      }
    } finally {
      store.close();
    }
  });

  test('enforces bound_session_id, worker, tailnet, credential, target isolation, and one-active-handoff CHECKs', () => {
    const store = openRelayV2Store({ dbPath: ':memory:' });
    try {
      const exp = new Date(Date.now() + 86_400_000).toISOString();

      // agent_in_session taint without bound_session_id MUST fail SQLite CHECK
      expect(() =>
        store.createGrant({
          principal_id: 'alice-example',
          label: 'bad-taint-unbound',
          role: 'observer',
          token_sha256: '1'.repeat(64),
          scopes: ['session:read'],
          taint_flags: ['agent_in_session'],
          expires_at: exp,
        }),
      ).toThrow();

      // agent_in_session taint on non-observer MUST fail SQLite CHECK
      expect(() =>
        store.createGrant({
          principal_id: 'alice-example',
          label: 'bad-taint-controller',
          role: 'controller',
          token_sha256: '2'.repeat(64),
          bound_session_id: 'sess_1',
          scopes: ['session:read', 'session:control'],
          taint_flags: ['agent_in_session'],
          expires_at: exp,
        }),
      ).toThrow();

      // agent_in_session on observer WITH bound_session_id succeeds
      const okBound = store.createGrant({
        principal_id: 'alice-example',
        label: 'good-bound-observer',
        role: 'observer',
        token_sha256: '3'.repeat(64),
        bound_session_id: 'sess_1',
        scopes: ['session:read'],
        taint_flags: ['agent_in_session'],
        expires_at: exp,
      });
      expect(okBound.bound_session_id).toBe('sess_1');
      expect(store.listGrantsByBoundSession('sess_1')).toHaveLength(1);

      // Neither Bearer nor Ed25519 fails CHECK
      expect(() =>
        store.createGrant({
          principal_id: 'alice-example',
          label: 'no-cred',
          role: 'observer',
          scopes: ['session:read'],
          expires_at: exp,
        }),
      ).toThrow();

      // Worker without bound_target_id / isolation / trust_tier fails CHECK
      expect(() =>
        store.createGrant({
          principal_id: 'alice-example',
          label: 'bad-worker',
          role: 'worker',
          token_sha256: '4'.repeat(64),
          scopes: ['worker:exec'],
          expires_at: exp,
        }),
      ).toThrow();

      // Tailnet node/tag with require_route != 'tailnet' fails CHECK
      expect(() =>
        store.createGrant({
          principal_id: 'alice-example',
          label: 'bad-tailnet',
          role: 'controller',
          token_sha256: '5'.repeat(64),
          require_route: 'any',
          allowed_tailnet_tag: 'tag:dev',
          scopes: ['session:read'],
          expires_at: exp,
        }),
      ).toThrow();

      // Target with same_uid_advisory cannot claim can_enforce_approvals=1 at SQLite layer
      const { workerGrant } = seedWorkerAndTarget(store);
      expect(() =>
        store.db
          .prepare(
            `INSERT INTO relay_v2_targets (
              target_id, grant_id, label, kind, isolation_level, trust_tier,
              can_enforce_approvals, allowed_workspace_roots_json, worker_incarnation_id,
              drivers_json, harnesses_json, transport, status, last_seen_at
            ) VALUES ('bad-t', ?, 'bad', 'local_host', 'same_uid_advisory', 'owner_only', 1, '[]', 'inc', '[]', '[]', 'uds', 'online', ?)`,
          )
          .run(workerGrant.grant.grant_id, exp),
      ).toThrow();
    } finally {
      store.close();
    }
  });

  test('event dedupe (session_id, event_id) + payload_sha256 survives compaction and folds rolling_snapshot_json', () => {
    const store = openRelayV2Store({ dbPath: ':memory:' });
    try {
      const { target } = seedWorkerAndTarget(store);
      const ctrl = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        role: 'controller',
        scopes: ['session:read', 'session:control'],
      });
      const exp = new Date(Date.now() + 86_400_000).toISOString();
      const { session } = store.createSession({
        owner_principal_id: 'alice-example',
        grant_id: ctrl.grant.grant_id,
        title: 'WAL compaction test',
        harness_id: 'codex',
        driver_id: 'acp-stdio',
        lease_owner_target_id: target.target_id,
        lease_expires_at: exp,
        workspace_handle: 'my-app',
        idempotency_key: 'idem-sess-1',
        request_hash: 'h1',
        expires_at: exp,
      });

      const ts = new Date().toISOString();
      const batch = [
        { event_id: 'ev-1', kind: 'session.state' as const, ts, payload_json: JSON.stringify({ status: 'running' }) },
        { event_id: 'ev-2', kind: 'plan.update' as const, ts, payload_json: JSON.stringify({ plan: ['step 1', 'step 2'] }) },
        { event_id: 'ev-3', kind: 'message.delta' as const, ts, turn_id: 't1', item_id: 'm1', payload_json: JSON.stringify({ delta: 'Hello ' }) },
        { event_id: 'ev-4', kind: 'message.delta' as const, ts, turn_id: 't1', item_id: 'm1', payload_json: JSON.stringify({ delta: 'world' }) },
        { event_id: 'ev-5', kind: 'tool.result' as const, ts, item_id: 'tool1', payload_json: JSON.stringify({ modified_paths: ['src/auth.ts'], exit_code: 0 }) },
        { event_id: 'ev-6', kind: 'approval.requested' as const, ts, payload_json: JSON.stringify({ approval_id: 'apr_1', display_title: 'Run tests' }) },
        { event_id: 'ev-7', kind: 'message.complete' as const, ts, turn_id: 't2', item_id: 'm2', payload_json: JSON.stringify({ text: 'Done.' }) },
      ];

      // Append with maxRetainedEvents=2 -> seq 1..5 pruned into rolling_snapshot_json!
      const res = store.appendEvents(session.session_id, 1, batch, { maxRetainedEvents: 2 });
      expect(res.last_seq).toBe(7);
      expect(res.pruned_count).toBe(5);
      expect(res.min_retained_seq).toBe(6);

      // Verify rolling_snapshot_json preserved pruned state
      const updated = store.getSession(session.session_id)!;
      expect(updated.min_retained_seq).toBe(6);
      expect(updated.rolling_snapshot.as_of_seq).toBe(5);
      expect(updated.rolling_snapshot.effective_status).toBe('running');
      expect(updated.rolling_snapshot.latest_plan).toEqual(['step 1', 'step 2']);
      expect(updated.rolling_snapshot.in_progress_items['m1']?.text).toBe('Hello world');
      expect(updated.rolling_snapshot.modified_paths).toEqual(['src/auth.ts']);
      expect(updated.rolling_snapshot.last_exit_codes).toEqual([{ seq: 5, item_id: 'tool1', exit_code: 0 }]);

      // Replay pruned ev-1 with IDENTICAL payload -> deduplicated to original seq 1!
      const replaySame = store.appendEvents(session.session_id, 1, [batch[0]!], { maxRetainedEvents: 2 });
      expect(replaySame.appended).toEqual([{ event_id: 'ev-1', seq: 1, deduplicated: true }]);
      expect(replaySame.last_seq).toBe(7);

      // Replay pruned ev-1 with DIFFERENT payload -> throws relay_idempotency_conflict!
      let conflictErr: unknown;
      try {
        store.appendEvents(
          session.session_id,
          1,
          [{ event_id: 'ev-1', kind: 'session.state', ts, payload_json: JSON.stringify({ status: 'failed' }) }],
          { maxRetainedEvents: 2 },
        );
      } catch (err) {
        conflictErr = err;
      }
      expect(conflictErr).toBeInstanceOf(RelayV2Error);
      expect((conflictErr as RelayV2Error).code).toBe('relay_idempotency_conflict');
      expect((conflictErr as RelayV2Error).notAdmitted).toBe(true);

      // Compaction-safe resync when afterSeq < min_retained_seq - 1
      const latestResync = store.readSessionEvents(session.session_id, { afterSeq: 0, from: 'latest' });
      expect(latestResync.truncated).toBe(true);
      expect(latestResync.snapshot_seq).toBe(7);
      expect(latestResync.next_after_seq).toBe(7);
      expect(latestResync.snapshot?.pending_approvals['apr_1']?.display_title).toBe('Run tests');

      const minRetainedResync = store.readSessionEvents(session.session_id, { afterSeq: 0, from: 'min_retained' });
      expect(minRetainedResync.truncated).toBe(true);
      expect(minRetainedResync.events.map((e) => e.seq)).toEqual([6, 7]);
      expect(minRetainedResync.next_after_seq).toBe(7);

      // Future cursor returns empty page clamped to last_seq
      const futurePage = store.readSessionEvents(session.session_id, { afterSeq: 999 });
      expect(futurePage.truncated).toBe(false);
      expect(futurePage.events).toEqual([]);
      expect(futurePage.next_after_seq).toBe(7);
    } finally {
      store.close();
    }
  });

  test('enforces max_concurrent_sessions, max_lanes quotas, idempotency, and live revocation semantics', () => {
    const store = openRelayV2Store({ dbPath: ':memory:' });
    try {
      const { workerGrant, target } = seedWorkerAndTarget(store);
      const ctrl = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        role: 'controller',
        scopes: ['session:read', 'session:control'],
        max_concurrent_sessions: 3,
        max_lanes: 2,
      });
      const exp = new Date(Date.now() + 86_400_000).toISOString();

      const s1 = store.createSession({
        owner_principal_id: 'alice-example',
        grant_id: ctrl.grant.grant_id,
        title: 'Lane A #1',
        harness_id: 'codex',
        driver_id: 'acp-stdio',
        lease_owner_target_id: target.target_id,
        lease_expires_at: exp,
        lane: 'lane-a',
        workspace_handle: 'my-app',
        idempotency_key: 'k1',
        request_hash: 'rh1',
        expires_at: exp,
      });
      // Idempotent replay with same hash succeeds
      const s1Replay = store.createSession({
        owner_principal_id: 'alice-example',
        grant_id: ctrl.grant.grant_id,
        title: 'Lane A #1',
        harness_id: 'codex',
        driver_id: 'acp-stdio',
        lease_owner_target_id: target.target_id,
        lease_expires_at: exp,
        lane: 'lane-a',
        workspace_handle: 'my-app',
        idempotency_key: 'k1',
        request_hash: 'rh1',
        expires_at: exp,
      });
      expect(s1Replay.idempotent_replay).toBe(true);
      expect(s1Replay.session.session_id).toBe(s1.session.session_id);

      // Same idempotency_key with different request_hash -> conflict
      expect(() =>
        store.createSession({
          owner_principal_id: 'alice-example',
          grant_id: ctrl.grant.grant_id,
          title: 'Changed',
          harness_id: 'codex',
          driver_id: 'acp-stdio',
          lease_owner_target_id: target.target_id,
          lease_expires_at: exp,
          lane: 'lane-a',
          workspace_handle: 'my-app',
          idempotency_key: 'k1',
          request_hash: 'rh-DIFFERENT',
          expires_at: exp,
        }),
      ).toThrow(RelayV2Error);

      // 2nd distinct lane succeeds
      store.createSession({
        owner_principal_id: 'alice-example',
        grant_id: ctrl.grant.grant_id,
        title: 'Lane B #1',
        harness_id: 'codex',
        driver_id: 'acp-stdio',
        lease_owner_target_id: target.target_id,
        lease_expires_at: exp,
        lane: 'lane-b',
        workspace_handle: 'my-app',
        idempotency_key: 'k2',
        request_hash: 'rh2',
        expires_at: exp,
      });

      // 3rd distinct lane blocked by max_lanes=2
      let laneErr: unknown;
      try {
        store.createSession({
          owner_principal_id: 'alice-example',
          grant_id: ctrl.grant.grant_id,
          title: 'Lane C #1',
          harness_id: 'codex',
          driver_id: 'acp-stdio',
          lease_owner_target_id: target.target_id,
          lease_expires_at: exp,
          lane: 'lane-c',
          workspace_handle: 'my-app',
          idempotency_key: 'k3',
          request_hash: 'rh3',
          expires_at: exp,
        });
      } catch (err) {
        laneErr = err;
      }
      expect(laneErr).toBeInstanceOf(RelayV2Error);
      expect((laneErr as RelayV2Error).code).toBe('relay_quota_exceeded');
      expect((laneErr as RelayV2Error).reason).toBe('max_lanes');

      // Reusing an existing lane succeeds up to max_concurrent_sessions=3
      store.createSession({
        owner_principal_id: 'alice-example',
        grant_id: ctrl.grant.grant_id,
        title: 'Lane A #2',
        harness_id: 'codex',
        driver_id: 'acp-stdio',
        lease_owner_target_id: target.target_id,
        lease_expires_at: exp,
        lane: 'lane-a',
        workspace_handle: 'my-app',
        idempotency_key: 'k4',
        request_hash: 'rh4',
        expires_at: exp,
      });

      // 4th concurrent session blocked by max_concurrent_sessions=3
      let concErr: unknown;
      try {
        store.createSession({
          owner_principal_id: 'alice-example',
          grant_id: ctrl.grant.grant_id,
          title: 'Lane A #3',
          harness_id: 'codex',
          driver_id: 'acp-stdio',
          lease_owner_target_id: target.target_id,
          lease_expires_at: exp,
          lane: 'lane-a',
          workspace_handle: 'my-app',
          idempotency_key: 'k5',
          request_hash: 'rh5',
          expires_at: exp,
        });
      } catch (err) {
        concErr = err;
      }
      expect(concErr).toBeInstanceOf(RelayV2Error);
      expect((concErr as RelayV2Error).code).toBe('relay_quota_exceeded');
      expect((concErr as RelayV2Error).reason).toBe('max_concurrent_sessions');

      // Revoking controller grant WITHOUT stopSessions leaves sessions untouched
      const ctrlRevoke = store.revokeGrant(ctrl.grant.grant_id);
      expect(ctrlRevoke.revoked).toBe(true);
      expect(ctrlRevoke.stopped_sessions).toBe(0);
      expect(store.getSession(s1.session.session_id)?.status).toBe('starting');

      // Revoking worker grant immediately transitions active sessions to stopping & offlines target
      const workerRevoke = store.revokeGrant(workerGrant.grant.grant_id);
      expect(workerRevoke.revoked).toBe(true);
      expect(workerRevoke.offlined_targets).toBe(1);
      expect(workerRevoke.stopped_sessions).toBe(3);
      expect(store.getTarget(target.target_id)?.status).toBe('offline');
      expect(store.getSession(s1.session.session_id)?.status).toBe('stopping');
    } finally {
      store.close();
    }
  });

  test('R147 regressions: redacted events store zero raw bytes, payload_sha256 is authoritative, bound_session_id is observer-only, token files are atomic & leave no orphaned grant', () => {
    const store = openRelayV2Store({ dbPath: ':memory:' });
    try {
      const { target } = seedWorkerAndTarget(store);
      const ctrl = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        role: 'controller',
        scopes: ['session:read', 'session:control'],
      });
      const exp = new Date(Date.now() + 86_400_000).toISOString();

      expect(() =>
        issueRelayV2Grant(store, {
          principal_id: 'alice-example',
          role: 'controller',
          bound_session_id: 'sess_1',
        }),
      ).toThrow(/bound_session_id/);
      expect(() =>
        store.createGrant({
          principal_id: 'alice-example',
          label: 'bad-bound-ctrl',
          role: 'controller',
          token_sha256: '7'.repeat(64),
          bound_session_id: 'sess_1',
          scopes: ['session:read'],
          expires_at: exp,
        }),
      ).toThrow();

      expect(() =>
        store.createGrant({
          principal_id: 'alice-example',
          label: 'bad-exp',
          role: 'observer',
          token_sha256: '8'.repeat(64),
          scopes: ['session:read'],
          expires_at: 'not-a-timestamp',
        }),
      ).toThrow(/Invalid expires_at/);

      const kp = generateRelayV2Ed25519Keypair();
      expect(decodeRelayV2Ed25519PublicKeyDer(kp.publicKeyB64Url)).not.toBeNull();
      const lastChar = kp.publicKeyB64Url[42]!;
      const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
      const flippedChar = alphabet[(alphabet.indexOf(lastChar) ^ 1) & 63]!;
      const nonCanonicalPub = kp.publicKeyB64Url.slice(0, 42) + flippedChar;
      expect(decodeRelayV2Ed25519PublicKeyDer(nonCanonicalPub)).toBeNull();

      const { session } = store.createSession({
        owner_principal_id: 'alice-example',
        grant_id: ctrl.grant.grant_id,
        title: 'Redaction check',
        harness_id: 'codex',
        driver_id: 'acp-stdio',
        lease_owner_target_id: target.target_id,
        lease_expires_at: exp,
        workspace_handle: 'app',
        idempotency_key: 'red-k1',
        request_hash: 'red-rh1',
        expires_at: exp,
      });
      store.appendEvents(session.session_id, 1, [
        {
          event_id: 'ev_redacted_1',
          kind: 'message.delta',
          ts: new Date().toISOString(),
          redacted: true,
          payload_json: JSON.stringify({ text: 'SUPER_SECRET_NEVER_PERSIST' }),
        },
      ]);
      const rawRow = store.db
        .prepare('SELECT redacted, payload_json, bytes FROM relay_v2_session_events WHERE session_id = ? AND event_id = ?')
        .get(session.session_id, 'ev_redacted_1') as { redacted: number; payload_json: string | null; bytes: number };
      expect(rawRow.redacted).toBe(1);
      expect(rawRow.payload_json).toBeNull();
      expect(rawRow.bytes).toBe(0);

      expect(() =>
        store.db
          .prepare(
            'INSERT INTO relay_v2_session_events (session_id, seq, event_id, payload_sha256, lease_epoch, ts, kind, redacted, payload_json, bytes) VALUES (?, 99, ?, ?, 1, ?, ?, 1, ?, 15)',
          )
          .run(session.session_id, 'ev_bad_red', 'a'.repeat(64), exp, 'message.delta', '{"secret":true}'),
      ).toThrow();

      expect(() =>
        store.appendEvents(session.session_id, 1, [
          {
            event_id: 'ev_forged_sha',
            kind: 'message.delta',
            ts: new Date().toISOString(),
            payload_json: '{"text":"hello"}',
            payload_sha256: '0'.repeat(64),
          },
        ]),
      ).toThrow(RelayV2Error);

      // Red-team fix: appendEvents enforces lease_epoch fencing
      let epochErr: unknown;
      try {
        store.appendEvents(session.session_id, 99, [
          {
            event_id: 'ev_stale_epoch',
            kind: 'message.delta',
            ts: new Date().toISOString(),
            payload_json: '{"text":"stale"}',
          },
        ]);
      } catch (err) {
        epochErr = err;
      }
      expect(epochErr).toBeInstanceOf(RelayV2Error);
      expect((epochErr as RelayV2Error).code).toBe('relay_epoch_mismatch');
      expect(store.getSession(session.session_id)?.last_seq).toBe(1);

      // Red-team fix: sweepExpiredEventDedupe preserves dedupe rows for retained events,
      // and even on a ledger miss appendEvents consults retained relay_v2_session_events
      const quietAppend = store.appendEvents(session.session_id, 1, [
        {
          event_id: 'ev_quiet_1',
          kind: 'message.delta',
          ts: new Date().toISOString(),
          payload_json: '{"text":"quiet"}',
        },
      ]);
      expect(quietAppend.appended[0]?.seq).toBe(2);
      const farFutureIso = new Date(Date.now() + 7 * 86_400_000).toISOString();
      expect(store.sweepExpiredEventDedupe(farFutureIso)).toBe(0);
      store.db
        .prepare('DELETE FROM relay_v2_event_dedupe WHERE session_id = ? AND event_id = ?')
        .run(session.session_id, 'ev_quiet_1');
      const retryBatch = store.appendEvents(session.session_id, 1, [
        {
          event_id: 'ev_quiet_1',
          kind: 'message.delta',
          ts: new Date().toISOString(),
          payload_json: '{"text":"quiet"}',
        },
        {
          event_id: 'ev_quiet_2',
          kind: 'message.delta',
          ts: new Date().toISOString(),
          payload_json: '{"text":"after"}',
        },
      ]);
      expect(retryBatch.appended).toEqual([
        { event_id: 'ev_quiet_1', seq: 2, deduplicated: true },
        { event_id: 'ev_quiet_2', seq: 3, deduplicated: false },
      ]);

      // Step 11 fixes: upsertTarget enforces worker grant isolation ceiling, createSession enforces allowlists/expiry,
      // appendEvents rejects non-object JSON, message.complete preserves delta text, from='min_retained' matches snapshot_seq
      const advisoryWorker = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        role: 'worker',
        bound_target_id: 't-adv',
        max_isolation_level: 'same_uid_advisory',
        worker_trust_tier: 'sandboxed',
      });
      expect(() =>
        store.upsertTarget({
          target_id: 't-adv',
          grant_id: advisoryWorker.grant.grant_id,
          label: 'Escalated',
          kind: 'local_host',
          isolation_level: 'os_isolated',
          trust_tier: 'sandboxed',
          can_enforce_approvals: true,
          allowed_workspace_roots: ['/tmp/ws'],
          worker_incarnation_id: 'inc-adv',
          transport: 'uds',
        }),
      ).toThrow(/isolation_level/);

      const restrictedCtrl = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        role: 'controller',
        scopes: ['session:read', 'session:control'],
        allowed_targets: ['only-this-target'],
        allowed_harnesses: ['claude'],
      });
      expect(() =>
        store.createSession({
          owner_principal_id: 'alice-example',
          grant_id: restrictedCtrl.grant.grant_id,
          title: 'Off-allowlist',
          harness_id: 'codex',
          driver_id: 'acp-stdio',
          lease_owner_target_id: target.target_id,
          lease_expires_at: exp,
          workspace_handle: 'app',
          idempotency_key: 'off-allow-k1',
          request_hash: 'off-allow-rh1',
          expires_at: exp,
        }),
      ).toThrow(/not authorized/);

      expect(() =>
        store.appendEvents(session.session_id, 1, [
          {
            event_id: 'ev_json_null',
            kind: 'session.state',
            ts: new Date().toISOString(),
            payload_json: 'null',
          },
        ]),
      ).toThrow(/JSON object/);

      // Delta text preserved when message.complete carries {} and compacted
      store.appendEvents(
        session.session_id,
        1,
        [
          { event_id: 'ev_d1', kind: 'message.delta', item_id: 'item_x', turn_id: 'turn_x', ts: new Date().toISOString(), payload_json: '{"delta":"hello "}' },
          { event_id: 'ev_d2', kind: 'message.delta', item_id: 'item_x', turn_id: 'turn_x', ts: new Date().toISOString(), payload_json: '{"delta":"world"}' },
          { event_id: 'ev_c1', kind: 'message.complete', item_id: 'item_x', turn_id: 'turn_x', ts: new Date().toISOString(), payload_json: '{}' },
        ],
        { maxRetainedEvents: 1 },
      );
      const latestSnap = store.readSessionEvents(session.session_id, { afterSeq: 0, from: 'latest' });
      expect(latestSnap.snapshot?.last_messages_by_turn['turn_x']?.text).toBe('hello world');

      // Pass 4 fixes: upsertTarget checks current clock (not backdated last_seen_at),
      // enforces worker_allowed_roots & worker_allowed_drivers; createSession enforces can_enforce_approvals;
      // appendEvents checks lease_expires_at & enforces write-boundary sanitization
      const scopedWorker = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        role: 'worker',
        bound_target_id: 't-scoped',
        max_isolation_level: 'same_uid_advisory',
        worker_trust_tier: 'standard',
        worker_allowed_roots: ['/tmp/allowed'],
        worker_allowed_drivers: ['acp-stdio'],
        ttl_seconds: 60,
        now: new Date('2026-01-01T00:00:00Z'),
      });
      expect(() =>
        store.upsertTarget({
          target_id: 't-scoped',
          grant_id: scopedWorker.grant.grant_id,
          label: 'Backdated expired',
          kind: 'local_host',
          isolation_level: 'same_uid_advisory',
          trust_tier: 'standard',
          can_enforce_approvals: false,
          allowed_workspace_roots: ['/tmp/allowed'],
          worker_incarnation_id: 'inc-s1',
          transport: 'uds',
          last_seen_at: '2026-01-01T00:00:10Z',
          now: new Date('2026-01-01T01:00:00Z'),
        }),
      ).toThrow(/expired/);
      expect(() =>
        store.upsertTarget({
          target_id: 't-scoped',
          grant_id: scopedWorker.grant.grant_id,
          label: 'Disallowed root',
          kind: 'local_host',
          isolation_level: 'same_uid_advisory',
          trust_tier: 'standard',
          can_enforce_approvals: false,
          allowed_workspace_roots: ['/tmp/other'],
          worker_incarnation_id: 'inc-s2',
          transport: 'uds',
          now: new Date('2026-01-01T00:00:10Z'),
        }),
      ).toThrow(/worker_allowed_roots/);
      expect(() =>
        store.upsertTarget({
          target_id: 't-scoped',
          grant_id: scopedWorker.grant.grant_id,
          label: 'Disallowed driver',
          kind: 'local_host',
          isolation_level: 'same_uid_advisory',
          trust_tier: 'standard',
          can_enforce_approvals: false,
          allowed_workspace_roots: ['/tmp/allowed'],
          drivers: ['raw-pty'],
          worker_incarnation_id: 'inc-s3',
          transport: 'uds',
          now: new Date('2026-01-01T00:00:10Z'),
        }),
      ).toThrow(/worker_allowed_drivers/);

      const advTarget = store.upsertTarget({
        target_id: 't-adv',
        grant_id: advisoryWorker.grant.grant_id,
        label: 'Advisory only',
        kind: 'local_host',
        isolation_level: 'same_uid_advisory',
        trust_tier: 'sandboxed',
        can_enforce_approvals: false,
        allowed_workspace_roots: ['/tmp/ws'],
        drivers: ['acp-stdio'],
        harnesses: ['codex'],
        worker_incarnation_id: 'inc-adv-ok',
        transport: 'uds',
      });
      let enforceErr: unknown;
      try {
        store.createSession({
          owner_principal_id: 'alice-example',
          grant_id: ctrl.grant.grant_id,
          title: 'Needs enforced approvals',
          harness_id: 'codex',
          driver_id: 'acp-stdio',
          lease_owner_target_id: advTarget.target_id,
          lease_expires_at: exp,
          require_enforced_approvals: true,
          workspace_handle: 'app',
          idempotency_key: 'enf-k1',
          request_hash: 'enf-rh1',
          expires_at: exp,
        });
      } catch (err) {
        enforceErr = err;
      }
      expect(enforceErr).toBeInstanceOf(RelayV2Error);
      expect((enforceErr as RelayV2Error).code).toBe('relay_target_cannot_enforce_approvals');

      // Expired lease cannot append events even at matching epoch
      expect(() =>
        store.appendEvents(
          session.session_id,
          1,
          [{ event_id: 'ev_exp_lease', kind: 'message.delta', ts: new Date().toISOString(), payload_json: '{"text":"late"}' }],
          { now: new Date(Date.now() + 3 * 86_400_000) },
        ),
      ).toThrow(RelayV2Error);

      // Unsanitized secret payload is automatically fail-closed redacted at write boundary
      const synthTok = ['gbrain_rs', '1234567890abcdef'.repeat(4)].join('_');
      store.appendEvents(session.session_id, 1, [
        {
          event_id: 'ev_unredacted_secret',
          kind: 'message.delta',
          ts: new Date().toISOString(),
          payload_json: JSON.stringify({ text: 'leaked ' + synthTok }),
        },
      ]);
      const secRow = store.db
        .prepare('SELECT redacted, payload_json, bytes FROM relay_v2_session_events WHERE session_id = ? AND event_id = ?')
        .get(session.session_id, 'ev_unredacted_secret') as { redacted: number; payload_json: string | null; bytes: number };
      expect(secRow.redacted).toBe(1);
      expect(secRow.payload_json).toBeNull();
      expect(secRow.bytes).toBe(0);

      // Pass 5 fixes:
      // 1. Root '/' worktree overlaps relay dir
      expect(() => assertWorktreeRootOutsideRelayDir('/', '/private/relay')).toThrow(RelayV2StoreSecurityError);

      // 2. Empty worker_allowed_roots=[] denies all roots (not unrestricted)
      const emptyRootWorker = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        role: 'worker',
        bound_target_id: 't-empty-roots',
        max_isolation_level: 'same_uid_advisory',
        worker_trust_tier: 'standard',
        worker_allowed_roots: [],
      });
      expect(() =>
        store.upsertTarget({
          target_id: 't-empty-roots',
          grant_id: emptyRootWorker.grant.grant_id,
          label: 'Empty root allowlist',
          kind: 'local_host',
          isolation_level: 'same_uid_advisory',
          trust_tier: 'standard',
          can_enforce_approvals: false,
          allowed_workspace_roots: ['/tmp/ws'],
          worker_incarnation_id: 'inc-er',
          transport: 'uds',
        }),
      ).toThrow(/worker_allowed_roots/);

      // 3. createSession rejects secret-bearing workspace_meta & offline/revoked target
      expect(() =>
        store.createSession({
          owner_principal_id: 'alice-example',
          grant_id: ctrl.grant.grant_id,
          title: 'Secret meta',
          harness_id: 'codex',
          driver_id: 'acp-stdio',
          lease_owner_target_id: target.target_id,
          lease_expires_at: exp,
          workspace_handle: 'app',
          workspace_meta: { repo: `https://user:${['gbrain_rs', '1234567890abcdef'.repeat(4)].join('_')}@example.com/repo.git` },
          idempotency_key: 'sec-meta-k1',
          request_hash: 'sec-meta-rh1',
          expires_at: exp,
        }),
      ).toThrow(RelayV2Error);

      // 4. payload_sha256 supplied still persists sanitized workspace-rewritten JSON;
      //    split-chunk secret across message.delta is redacted during snapshot fold
      const rawWsPayload = JSON.stringify({ path: '/work/app/src/index.ts' });
      const rawWsSha = createHash('sha256').update(rawWsPayload).digest('hex');
      store.appendEvents(
        session.session_id,
        1,
        [{ event_id: 'ev_ws_sha', kind: 'message.delta', ts: new Date().toISOString(), payload_json: rawWsPayload, payload_sha256: rawWsSha }],
        { sanitizeOpts: { env: {}, allowedWorkspaceRoots: ['/work/app'] } },
      );
      const wsRow = store.db
        .prepare('SELECT payload_json FROM relay_v2_session_events WHERE session_id = ? AND event_id = ?')
        .get(session.session_id, 'ev_ws_sha') as { payload_json: string };
      expect(wsRow.payload_json).toContain('<workspace>/src/index.ts');
      expect(wsRow.payload_json).not.toContain('/work/app/');

      const splitHalfA = ['gbrain_rs', '1234567890'].join('_');
      const splitHalfB = '0a1b2c3d4e5f0a1b2c3d4e5f0a1b';
      store.appendEvents(
        session.session_id,
        1,
        [
          { event_id: 'ev_split_1', kind: 'message.delta', item_id: 'item_split', turn_id: 'turn_split', ts: new Date().toISOString(), payload_json: JSON.stringify({ delta: splitHalfA }) },
          { event_id: 'ev_split_2', kind: 'message.delta', item_id: 'item_split', turn_id: 'turn_split', ts: new Date().toISOString(), payload_json: JSON.stringify({ delta: splitHalfB }) },
          { event_id: 'ev_split_3', kind: 'message.complete', item_id: 'item_split', turn_id: 'turn_split', ts: new Date().toISOString(), payload_json: '{}' },
        ],
        { maxRetainedEvents: 1, sanitizeOpts: { env: {} } },
      );
      const splitSnap = store.readSessionEvents(session.session_id, { afterSeq: 0, from: 'latest' });
      expect(splitSnap.snapshot?.last_messages_by_turn['turn_split']?.text).toBe('[redacted]');

      // Secret-bearing envelope field (item_id) refused before SQLite insert even when redacted=true
      expect(() =>
        store.appendEvents(session.session_id, 1, [
          {
            event_id: 'ev_bad_env_1',
            item_id: 'item:' + synthTok,
            kind: 'message.delta',
            ts: new Date().toISOString(),
            redacted: true,
            payload_json: null,
          },
        ]),
      ).toThrow(RelayV2Error);

      // 5. Revoked/offline target rejected by createSession + revokePrincipalGrants cascades to approvals/webhooks
      const nowStr = new Date().toISOString();
      store.db
        .prepare(
          `INSERT INTO relay_v2_approvals (
             approval_id, session_id, lease_epoch, worker_incarnation_id, event_seq, native_request_id,
             action_kind, canonical_action_json, canonical_action_sha256, risk_tier,
             display_title, display_summary, status, created_at, expires_at
           ) VALUES ('apr_1', ?, 1, 'inc-1', 1, 'req_1', 'command', '{}', ?, 'high', 'Run cmd', 'desc', 'pending', ?, ?)`,
        )
        .run(session.session_id, 'a'.repeat(64), nowStr, exp);
      store.db
        .prepare(
          `INSERT INTO relay_v2_webhooks (webhook_id, grant_id, url, secret_plain, event_kinds_json, status, created_at, expires_at)
           VALUES ('wh_1', ?, 'https://example.com/hook', 'sec', '["*"]', 'active', ?, ?)`,
        )
        .run(ctrl.grant.grant_id, nowStr, exp);
      store.db
        .prepare(
          `INSERT INTO relay_v2_webhook_deliveries (delivery_id, webhook_id, session_id, event_seq, payload_json, status, attempts, next_attempt_at, created_at)
           VALUES ('del_1', 'wh_1', ?, 1, '{}', 'pending', 0, ?, ?)`,
        )
        .run(session.session_id, nowStr, nowStr);
      const prinRev = store.revokePrincipalGrants('alice-example');
      expect(prinRev.revoked_grants).toBeGreaterThan(0);
      expect(store.db.prepare("SELECT status FROM relay_v2_approvals WHERE approval_id = 'apr_1'").get()).toEqual({ status: 'cancelled' });
      expect(store.db.prepare("SELECT status FROM relay_v2_webhooks WHERE webhook_id = 'wh_1'").get()).toEqual({ status: 'disabled' });
      expect(store.db.prepare("SELECT status FROM relay_v2_webhook_deliveries WHERE delivery_id = 'del_1'").get()).toEqual({ status: 'dlq' });

      const existingTok = join(workDir, 'existing-tok.txt');
      writeFileSync(existingTok, 'keep-me\n', { mode: 0o600 });
      const grantsBefore = store.listGrants({ include_revoked: true }).length;
      expect(() =>
        issueRelayV2Grant(store, {
          principal_id: 'alice-example',
          role: 'observer',
          out_token_file: existingTok,
        }),
      ).toThrow(RelayV2StoreSecurityError);
      expect(store.listGrants({ include_revoked: true }).length).toBe(grantsBefore);
      expect(readFileSync(existingTok, 'utf8')).toBe('keep-me\n');

      if (process.platform !== 'win32') {
        const sharedDir = join(workDir, 'non-sticky-shared');
        mkdirSync(sharedDir, { mode: 0o777 });
        chmodSync(sharedDir, 0o777);
        expect(() => writePrivateTokenFile(join(sharedDir, 'tok'), 'secret\n')).toThrow(RelayV2StoreSecurityError);
      }
    } finally {
      store.close();
    }
  });

  test('Pass-10 security & correctness regressions: foreign DB refusal, pubkey reissuance, cross-delta split secret redaction, target downgrade/meta/capability enforcement, live plan, strict canary expiry & compaction hysteresis', () => {
    // 1. Populated unrelated SQLite DB is refused read-only without changing journal_mode or installing v2 tables
    const appDir = join(workDir, 'other-app');
    mkdirSync(appDir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') chmodSync(appDir, 0o700);
    const appDbPath = join(appDir, 'notes.sqlite');
    const appDb = new Database(appDbPath, { create: true, readwrite: true });
    appDb.run('PRAGMA journal_mode = DELETE');
    appDb.run('CREATE TABLE app_notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
    appDb.run("INSERT INTO app_notes (body) VALUES ('private note')");
    appDb.close();
    if (process.platform !== 'win32') chmodSync(appDbPath, 0o600);
    const beforeBytes = readFileSync(appDbPath);

    expect(() => openRelayV2Store({ dbPath: appDbPath, env: { GBRAIN_HOME: workDir } })).toThrow(RelayV2StoreSecurityError);

    // Also refuse DB containing only a user VIEW or a table named sqliteData (LIKE '_' wildcard edge case)
    const viewDbPath = join(appDir, 'view-only.sqlite');
    const viewDb = new Database(viewDbPath, { create: true, readwrite: true });
    viewDb.run('CREATE VIEW v_only AS SELECT 1 AS n');
    viewDb.close();
    if (process.platform !== 'win32') chmodSync(viewDbPath, 0o600);
    expect(() => openRelayV2Store({ dbPath: viewDbPath, env: { GBRAIN_HOME: workDir } })).toThrow(RelayV2StoreSecurityError);

    const sqliteDataPath = join(appDir, 'sqlite-data.sqlite');
    const sdDb = new Database(sqliteDataPath, { create: true, readwrite: true });
    sdDb.run('CREATE TABLE sqliteData (id INTEGER PRIMARY KEY)');
    sdDb.close();
    if (process.platform !== 'win32') chmodSync(sqliteDataPath, 0o600);
    expect(() => openRelayV2Store({ dbPath: sqliteDataPath, env: { GBRAIN_HOME: workDir } })).toThrow(RelayV2StoreSecurityError);
    const afterBytes = readFileSync(appDbPath);
    expect(Buffer.compare(beforeBytes, afterBytes)).toBe(0);
    const verifyApp = new Database(appDbPath, { readonly: true });
    try {
      const tblStmt = verifyApp.prepare("SELECT name FROM sqlite_master WHERE type='table'");
      const tables = (tblStmt.all() as Array<{ name: string }>).map((r) => r.name);
      tblStmt.finalize();
      expect(tables).toEqual(['app_notes']);
      const jmStmt = verifyApp.prepare('PRAGMA journal_mode');
      const jmode = jmStmt.get() as { journal_mode: string };
      jmStmt.finalize();
      expect(jmode.journal_mode.toLowerCase()).toBe('delete');
    } finally {
      verifyApp.close();
    }

    const store = openRelayV2Store({ dbPath: ':memory:' });
    try {
      const { workerGrant, target } = seedWorkerAndTarget(store, 'alice-example', 'box-sec');
      const ctrl = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        label: 'ctrl-sec',
        role: 'controller',
        scopes: ['session:read', 'session:control', 'session:approve'],
      });
      const exp = new Date(Date.now() + 86_400_000).toISOString();

      // 2. Reissuing an Ed25519 grant for the same pubkey succeeds after revocation AND after expiry without deleting audit rows
      const kp = generateRelayV2Ed25519Keypair();
      const t0 = new Date('2026-01-01T00:00:00Z');
      const g1 = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        label: 'ed-v1',
        role: 'observer',
        authMode: 'ed25519',
        ed25519_pubkey_b64url: kp.publicKeyB64Url,
        ttl_seconds: 3600,
        now: t0,
      });
      // Active duplicate still refused
      expect(() =>
        issueRelayV2Grant(store, {
          principal_id: 'alice-example',
          label: 'ed-dup',
          role: 'observer',
          authMode: 'ed25519',
          ed25519_pubkey_b64url: kp.publicKeyB64Url,
          ttl_seconds: 3600,
          now: new Date(t0.getTime() + 1000),
        }),
      ).toThrow();
      // After revocation -> reissuance succeeds and historical row stays intact
      store.revokeGrant(g1.grant.grant_id, { now: new Date(t0.getTime() + 2000) });
      const g2 = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        label: 'ed-v2',
        role: 'observer',
        authMode: 'ed25519',
        ed25519_pubkey_b64url: kp.publicKeyB64Url,
        ttl_seconds: 60,
        now: new Date(t0.getTime() + 3000),
      });
      expect(g2.grant.grant_id).not.toBe(g1.grant.grant_id);
      expect(store.getGrantById(g1.grant.grant_id)?.revoked_at).not.toBeNull();
      expect(store.getGrantByPubkey(kp.publicKeyB64Url)?.grant_id).toBe(g2.grant.grant_id);
      // After expiry (without manual revocation) -> reissuance retires expired row and succeeds
      const g3 = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        label: 'ed-v3',
        role: 'observer',
        authMode: 'ed25519',
        ed25519_pubkey_b64url: kp.publicKeyB64Url,
        ttl_seconds: 3600,
        now: new Date(t0.getTime() + 120_000),
      });
      expect(g3.grant.grant_id).not.toBe(g2.grant.grant_id);
      expect(store.getGrantById(g2.grant.grant_id)?.revoked_at).not.toBeNull();
      expect(store.getGrantByPubkey(kp.publicKeyB64Url)?.grant_id).toBe(g3.grant.grant_id);

      // 3. upsertTarget rejects credential-bearing meta before SQLite insert
      const synthTok = ['gbrain_rs', '9876543210abcdef'.repeat(4)].join('_');
      expect(() =>
        store.upsertTarget({
          target_id: target.target_id,
          grant_id: workerGrant.grant.grant_id,
          label: 'clean-label',
          kind: 'remote_sandbox',
          isolation_level: 'os_isolated',
          trust_tier: 'sandboxed',
          can_enforce_approvals: true,
          allowed_workspace_roots: ['/tmp/ws'],
          drivers: ['acp-stdio'],
          harnesses: ['claude', 'codex'],
          worker_incarnation_id: 'inc-meta-bad',
          transport: 'worker_pull',
          meta: { leak: synthTok },
        }),
      ).toThrow(RelayV2Error);
      expect(JSON.stringify(store.listTargets())).not.toContain(synthTok);

      // 4. createSession enforces target advertised drivers & harnesses
      expect(() =>
        store.createSession({
          owner_principal_id: 'alice-example',
          grant_id: ctrl.grant.grant_id,
          title: 'Unsupported driver',
          harness_id: 'codex',
          driver_id: 'unadvertised-driver',
          lease_owner_target_id: target.target_id,
          lease_expires_at: exp,
          workspace_handle: 'app',
          idempotency_key: 'bad-drv-1',
          request_hash: 'bad-drv-rh1',
          expires_at: exp,
        }),
      ).toThrow(/does not advertise driver/);
      expect(() =>
        store.createSession({
          owner_principal_id: 'alice-example',
          grant_id: ctrl.grant.grant_id,
          title: 'Unsupported harness',
          harness_id: 'unadvertised-harness',
          driver_id: 'acp-stdio',
          lease_owner_target_id: target.target_id,
          lease_expires_at: exp,
          workspace_handle: 'app',
          idempotency_key: 'bad-hrn-1',
          request_hash: 'bad-hrn-rh1',
          expires_at: exp,
        }),
      ).toThrow(/does not advertise harness/);

      // 5. Worker re-registration cannot downgrade approval enforcement under an active require_enforced_approvals session
      const { session } = store.createSession({
        owner_principal_id: 'alice-example',
        grant_id: ctrl.grant.grant_id,
        title: 'Strict approval session',
        harness_id: 'codex',
        driver_id: 'acp-stdio',
        lease_owner_target_id: target.target_id,
        lease_expires_at: exp,
        require_enforced_approvals: true,
        workspace_handle: 'app',
        idempotency_key: 'enforced-s1',
        request_hash: 'enforced-rh1',
        expires_at: exp,
      });
      let downgradeErr: unknown;
      try {
        store.upsertTarget({
          target_id: target.target_id,
          grant_id: workerGrant.grant.grant_id,
          label: 'Downgraded',
          kind: 'remote_sandbox',
          isolation_level: 'same_uid_advisory',
          trust_tier: 'sandboxed',
          can_enforce_approvals: false,
          allowed_workspace_roots: ['/tmp/ws'],
          drivers: ['acp-stdio'],
          harnesses: ['claude', 'codex'],
          worker_incarnation_id: 'inc-downgrade',
          transport: 'worker_pull',
        });
      } catch (err) {
        downgradeErr = err;
      }
      expect(downgradeErr).toBeInstanceOf(RelayV2Error);
      expect((downgradeErr as RelayV2Error).code).toBe('relay_target_cannot_enforce_approvals');

      // 6. Invalid timestamp runs envelope secret scan first and never echoes unscanned event_id
      let secretEvErr: unknown;
      try {
        store.appendEvents(session.session_id, 1, [
          {
            event_id: 'ev:' + synthTok,
            kind: 'message.delta',
            ts: 'not-a-timestamp',
            payload_json: '{"delta":"ok"}',
          },
        ]);
      } catch (err) {
        secretEvErr = err;
      }
      expect(secretEvErr).toBeInstanceOf(RelayV2Error);
      expect((secretEvErr as RelayV2Error).code).toBe('relay_secret_blocked');
      expect(String(secretEvErr)).not.toContain(synthTok);

      let benignTsErr: unknown;
      try {
        store.appendEvents(session.session_id, 1, [
          {
            event_id: 'benign-id-must-not-echo',
            kind: 'message.delta',
            ts: 'not-a-timestamp',
            payload_json: '{"delta":"ok"}',
          },
        ]);
      } catch (err) {
        benignTsErr = err;
      }
      expect(String(benignTsErr)).not.toContain('benign-id-must-not-echo');

      // 7. Split credential across deltas NEVER persists to SQLite/readSessionEvents (both intra-batch AND cross-batch, before compaction!)
      const partA = ['gbrain_rs', '1112223334'].join('_');
      const partB = '0a1b2c3d4e5f0a1b2c3d4e5f0a1b';
      store.appendEvents(
        session.session_id,
        1,
        [
          { event_id: 'ev_intra_1', kind: 'message.delta', item_id: 'it_intra', turn_id: 't_intra', ts: new Date().toISOString(), payload_json: JSON.stringify({ delta: partA }) },
          { event_id: 'ev_intra_2', kind: 'message.delta', item_id: 'it_intra', turn_id: 't_intra', ts: new Date().toISOString(), payload_json: JSON.stringify({ delta: partB }) },
        ],
        { maxRetainedEvents: 100, sanitizeOpts: { env: {} } },
      );
      const intraFeed = store.readSessionEvents(session.session_id, { afterSeq: 0 });
      const intraJoined = intraFeed.events.map((e) => e.payload_json ?? '').join('');
      expect(intraJoined).not.toContain(partA);
      expect(intraJoined).not.toContain(partB);
      expect(intraFeed.events.filter((e) => e.item_id === 'it_intra').every((e) => e.redacted && e.payload_json === null)).toBe(true);

      // Cross-batch split: batch 1 stores benign-looking prefix, batch 2 completes secret -> BOTH batch 1 & batch 2 redacted!
      const crossA = ['gbrain_rs', '5556667778'].join('_');
      const crossB = '5f4e3d2c1b0a5f4e3d2c1b0a5f4e';
      store.appendEvents(
        session.session_id,
        1,
        [{ event_id: 'ev_cross_1', kind: 'message.delta', item_id: 'it_cross', turn_id: 't_cross', ts: new Date().toISOString(), payload_json: JSON.stringify({ delta: crossA }) }],
        { maxRetainedEvents: 100, sanitizeOpts: { env: {} } },
      );
      store.appendEvents(
        session.session_id,
        1,
        [{ event_id: 'ev_cross_2', kind: 'message.delta', item_id: 'it_cross', turn_id: 't_cross', ts: new Date().toISOString(), payload_json: JSON.stringify({ delta: crossB }) }],
        { maxRetainedEvents: 100, sanitizeOpts: { env: {} } },
      );
      const crossFeed = store.readSessionEvents(session.session_id, { afterSeq: 0 });
      const crossEvents = crossFeed.events.filter((e) => e.item_id === 'it_cross');
      expect(crossEvents.length).toBe(2);
      expect(crossEvents.every((e) => e.redacted && e.payload_json === null)).toBe(true);
      const crossJoined = crossFeed.events.map((e) => e.payload_json ?? '').join('');
      expect(crossJoined).not.toContain(crossA);
      expect(crossJoined).not.toContain(crossB);

      // Identical retry of redacted cross-delta batch deduplicates cleanly (no false event_payload_mismatch)
      const retryCross = store.appendEvents(
        session.session_id,
        1,
        [{ event_id: 'ev_cross_1', kind: 'message.delta', item_id: 'it_cross', turn_id: 't_cross', ts: new Date().toISOString(), payload_json: JSON.stringify({ delta: crossA }) }],
        { maxRetainedEvents: 100, sanitizeOpts: { env: {} } },
      );
      expect(retryCross.appended[0]?.deduplicated).toBe(true);

      // >256 1-char deltas still page back to detect cross-batch split credential
      const padEvents = Array.from({ length: 260 }, (_, i) => ({
        event_id: `ev_pad_${i}`,
        kind: 'message.delta' as const,
        item_id: 'it_paged',
        turn_id: 't_paged',
        ts: new Date().toISOString(),
        payload_json: JSON.stringify({ delta: i === 0 ? ['gbrain_rs', '7778889990'].join('_') : ' ' }),
      }));
      store.appendEvents(session.session_id, 1, padEvents, { maxRetainedEvents: 500, sanitizeOpts: { env: {} } });
      store.appendEvents(
        session.session_id,
        1,
        [{ event_id: 'ev_pad_tail', kind: 'message.delta', item_id: 'it_paged', turn_id: 't_paged', ts: new Date().toISOString(), payload_json: JSON.stringify({ delta: 'a' }) }],
        { maxRetainedEvents: 500, sanitizeOpts: { env: {} } },
      );

      // Impossible calendar date 2026-02-30 rejected by strict ISO parser
      expect(() =>
        store.appendEvents(session.session_id, 1, [
          { event_id: 'ev_feb30', kind: 'message.delta', ts: '2026-02-30T00:00:00Z', payload_json: '{"delta":"x"}' },
        ]),
      ).toThrow(/invalid timestamp/);

      // 8. Live plan.update immediately updates getSession().latest_plan (before compaction) and survives pruning of older plans
      store.appendEvents(
        session.session_id,
        1,
        [{ event_id: 'ev_plan_1', kind: 'plan.update', ts: new Date().toISOString(), payload_json: JSON.stringify({ plan: { step: 1, title: 'First plan' } }) }],
        { maxRetainedEvents: 100 },
      );
      expect(store.getSession(session.session_id)?.latest_plan).toEqual({ step: 1, title: 'First plan' });
      store.appendEvents(
        session.session_id,
        1,
        [{ event_id: 'ev_plan_2', kind: 'plan.update', ts: new Date().toISOString(), payload_json: JSON.stringify({ plan: { step: 2, title: 'Current plan' } }) }],
        { maxRetainedEvents: 100 },
      );
      expect(store.getSession(session.session_id)?.latest_plan).toEqual({ step: 2, title: 'Current plan' });
      // Compaction of ev_plan_1 must NOT overwrite newer ev_plan_2
      store.compactSessionEvents(session.session_id, { maxRetainedEvents: 1 });
      expect(store.getSession(session.session_id)?.latest_plan).toEqual({ step: 2, title: 'Current plan' });

      // 9. Compaction hysteresis: crossing maxRetainedEvents=20 prunes down to 18 (90%) so the next append does not re-compact
      const batch21 = Array.from({ length: 21 }, (_, i) => ({
        event_id: `ev_hyst_${i}`,
        kind: 'message.delta' as const,
        ts: new Date().toISOString(),
        payload_json: JSON.stringify({ delta: `line-${i}\n` }),
      }));
      const hyst1 = store.appendEvents(session.session_id, 1, batch21, { maxRetainedEvents: 20 });
      expect(hyst1.pruned_count).toBeGreaterThanOrEqual(3);
      const hyst2 = store.appendEvents(
        session.session_id,
        1,
        [{ event_id: 'ev_hyst_next', kind: 'message.delta', ts: new Date().toISOString(), payload_json: JSON.stringify({ delta: 'no-compact\n' }) }],
        { maxRetainedEvents: 20 },
      );
      expect(hyst2.pruned_count).toBe(0);

      // 10. Strict ISO-8601 canary expiry: malformed 'unknown' rejected on write AND denied on admission query
      expect(() =>
        store.recordCanaryRun({
          release_sha: 'sha-malformed',
          driver_digests: {},
          trust_mode: 'loopback',
          config_hash: 'cfg-malformed',
          passed: true,
          owner_brain_reads: 0,
          cross_profile_leaks: 0,
          sentinel_bytes_leaked: 0,
          checks: [],
          recorded_at: new Date().toISOString(),
          expires_at: 'unknown',
        }),
      ).toThrow(/ISO-8601/);
      store.db
        .prepare(
          `INSERT INTO relay_v2_canary_runs (
            release_sha, driver_digests_json, trust_mode, config_hash, passed,
            owner_brain_reads, cross_profile_leaks, sentinel_bytes_leaked,
            expires_at, receipt_json, recorded_at
          ) VALUES ('sha-malformed', '{}', 'loopback', 'cfg-malformed', 1, 0, 0, 0, 'unknown', '{}', ?)`,
        )
        .run(new Date().toISOString());
      expect(
        store.getValidCanaryReceipt({ release_sha: 'sha-malformed', config_hash: 'cfg-malformed' }),
      ).toBeNull();
      // Legacy row with malformed recorded_at also denied on admission
      store.db
        .prepare(
          `INSERT INTO relay_v2_canary_runs (
            release_sha, driver_digests_json, trust_mode, config_hash, passed,
            owner_brain_reads, cross_profile_leaks, sentinel_bytes_leaked,
            expires_at, receipt_json, recorded_at
          ) VALUES ('sha-bad-rec', '{}', 'loopback', 'cfg-bad-rec', 1, 0, 0, 0, ?, '{}', 'unknown')`,
        )
        .run(new Date(Date.now() + 3_600_000).toISOString());
      expect(
        store.getValidCanaryReceipt({ release_sha: 'sha-bad-rec', config_hash: 'cfg-bad-rec' }),
      ).toBeNull();

      // 11. Post-compaction split secret across two later deltas still triggers snapshot+delta redaction
      const { session: snapSession } = store.createSession({
        owner_principal_id: 'alice-example',
        grant_id: ctrl.grant.grant_id,
        title: 'Snapshot Split Test',
        harness_id: 'codex',
        driver_id: 'acp-stdio',
        lease_owner_target_id: target.target_id,
        lease_expires_at: exp,
        workspace_handle: 'app',
        idempotency_key: 'snap-split-s1',
        request_hash: 'snap-split-rh1',
        expires_at: exp,
      });
      const snapNeedle = 'SNAPSPLIT_SECRET_TOKEN_9876543210';
      store.appendEvents(
        snapSession.session_id,
        1,
        [
          {
            event_id: 'ev_snap_p1',
            item_id: 'it_snap',
            kind: 'message.delta',
            ts: new Date().toISOString(),
            payload_json: JSON.stringify({ delta: snapNeedle.slice(0, 12) }),
          },
          {
            event_id: 'ev_snap_pad1',
            item_id: 'it_other',
            kind: 'message.delta',
            ts: new Date().toISOString(),
            payload_json: JSON.stringify({ delta: 'pad1' }),
          },
          {
            event_id: 'ev_snap_pad2',
            item_id: 'it_other',
            kind: 'message.delta',
            ts: new Date().toISOString(),
            payload_json: JSON.stringify({ delta: 'pad2' }),
          },
        ],
        { maxRetainedEvents: 1, sanitizeOpts: { env: {}, extraNeedles: [snapNeedle] } },
      );
      // Now ev_snap_p1 is compacted into snapshot.in_progress_items['it_snap'].text!
      // A later batch with 2 deltas (first clean, second completing snapNeedle) must still detect & redact!
      store.appendEvents(
        snapSession.session_id,
        1,
        [
          {
            event_id: 'ev_snap_p2',
            item_id: 'it_snap',
            kind: 'message.delta',
            ts: new Date().toISOString(),
            payload_json: JSON.stringify({ delta: snapNeedle.slice(12, 22) }),
          },
          {
            event_id: 'ev_snap_p3',
            item_id: 'it_snap',
            kind: 'message.delta',
            ts: new Date().toISOString(),
            payload_json: JSON.stringify({ delta: snapNeedle.slice(22) }),
          },
        ],
        { sanitizeOpts: { env: {}, extraNeedles: [snapNeedle] } },
      );
      const snapAfter = store.getSession(snapSession.session_id)!;
      expect(snapAfter.min_retained_seq).toBeGreaterThan(1);
      expect(snapAfter.rolling_snapshot.in_progress_items['it_snap']?.text).toBe('[redacted]');
      const snapEvents = store.readSessionEvents(snapSession.session_id, { afterSeq: snapAfter.min_retained_seq - 1 }).events;
      expect(snapEvents.find((e) => e.event_id === 'ev_snap_p2')?.redacted).toBe(true);
      expect(snapEvents.find((e) => e.event_id === 'ev_snap_p3')?.redacted).toBe(true);

      // 12. Lookback honors message.complete boundaries so separate itemless messages never bleed together
      const { session: boundarySession } = store.createSession({
        owner_principal_id: 'alice-example',
        grant_id: ctrl.grant.grant_id,
        title: 'Boundary Test',
        harness_id: 'codex',
        driver_id: 'acp-stdio',
        lease_owner_target_id: target.target_id,
        lease_expires_at: exp,
        workspace_handle: 'app',
        idempotency_key: 'boundary-s1',
        request_hash: 'boundary-rh1',
        expires_at: exp,
      });
      store.appendEvents(
        boundarySession.session_id,
        1,
        [
          {
            event_id: 'ev_b1_d',
            kind: 'message.delta',
            ts: new Date().toISOString(),
            payload_json: JSON.stringify({ delta: 'Morning' }),
          },
          {
            event_id: 'ev_b1_c',
            kind: 'message.complete',
            ts: new Date().toISOString(),
            payload_json: JSON.stringify({ text: 'Morning' }),
          },
        ],
        { sanitizeOpts: { env: {}, extraNeedles: ['MorningPages'] } },
      );
      store.appendEvents(
        boundarySession.session_id,
        1,
        [
          {
            event_id: 'ev_b2_d',
            kind: 'message.delta',
            ts: new Date().toISOString(),
            payload_json: JSON.stringify({ delta: 'Pages' }),
          },
        ],
        { sanitizeOpts: { env: {}, extraNeedles: ['MorningPages'] } },
      );
      const bEvents = store.readSessionEvents(boundarySession.session_id, { afterSeq: 0 }).events;
      expect(bEvents.find((e) => e.event_id === 'ev_b1_d')?.redacted).toBe(false);
      expect(bEvents.find((e) => e.event_id === 'ev_b2_d')?.redacted).toBe(false);

      // 13. Explicit replacement message.complete({ text: 'Morning' }) after delta('Morning') is NOT concatenated as 'MorningMorning'
      const replSession = store.createSession({
        owner_principal_id: 'alice-example',
        grant_id: ctrl.grant.grant_id,
        title: 'Replacement Complete Test',
        harness_id: 'codex',
        driver_id: 'acp-stdio',
        lease_owner_target_id: target.target_id,
        lease_expires_at: exp,
        workspace_handle: 'app',
        idempotency_key: 'repl-complete-s1',
        request_hash: 'repl-complete-rh1',
        expires_at: exp,
      }).session;
      store.appendEvents(
        replSession.session_id,
        1,
        [
          {
            event_id: 'ev_repl_d',
            item_id: 'it_repl',
            kind: 'message.delta',
            ts: new Date().toISOString(),
            payload_json: JSON.stringify({ delta: 'Morning' }),
          },
          {
            event_id: 'ev_repl_c',
            item_id: 'it_repl',
            kind: 'message.complete',
            ts: new Date().toISOString(),
            payload_json: JSON.stringify({ text: 'Morning' }),
          },
        ],
        { sanitizeOpts: { env: {}, extraNeedles: ['MorningMorning'] } },
      );
      const replEvents = store.readSessionEvents(replSession.session_id, { afterSeq: 0 }).events;
      expect(replEvents.find((e) => e.event_id === 'ev_repl_d')?.redacted).toBe(false);
      expect(replEvents.find((e) => e.event_id === 'ev_repl_c')?.redacted).toBe(false);

      // 14. Null-payload message.complete clears in_progress_items on compaction, and literal "[redacted]" clean text is preserved
      const nullCompleteSession = store.createSession({
        owner_principal_id: 'alice-example',
        grant_id: ctrl.grant.grant_id,
        title: 'Null Complete & Literal Redacted Test',
        harness_id: 'codex',
        driver_id: 'acp-stdio',
        lease_owner_target_id: target.target_id,
        lease_expires_at: exp,
        workspace_handle: 'app',
        idempotency_key: 'null-comp-s1',
        request_hash: 'null-comp-rh1',
        expires_at: exp,
      }).session;
      store.appendEvents(
        nullCompleteSession.session_id,
        1,
        [
          {
            event_id: 'ev_nc_1',
            item_id: 'it_nc',
            kind: 'message.delta',
            ts: new Date().toISOString(),
            payload_json: JSON.stringify({ delta: 'Morning' }),
          },
          {
            event_id: 'ev_nc_2',
            item_id: 'it_nc',
            kind: 'message.complete',
            ts: new Date().toISOString(),
            payload_json: null,
          },
          {
            event_id: 'ev_lit_1',
            item_id: 'it_lit',
            kind: 'message.delta',
            ts: new Date().toISOString(),
            payload_json: JSON.stringify({ delta: '[redacted]' }),
          },
          {
            event_id: 'ev_lit_2',
            item_id: 'it_lit',
            kind: 'message.delta',
            ts: new Date().toISOString(),
            payload_json: JSON.stringify({ delta: ' continues' }),
          },
          {
            event_id: 'ev_nc_pad',
            item_id: 'it_pad',
            kind: 'message.delta',
            ts: new Date().toISOString(),
            payload_json: JSON.stringify({ delta: 'pad' }),
          },
        ],
        { maxRetainedEvents: 1, sanitizeOpts: { env: {}, extraNeedles: ['MorningPages'] } },
      );
      const ncAfter = store.getSession(nullCompleteSession.session_id)!;
      expect(ncAfter.rolling_snapshot.in_progress_items['it_nc']).toBeUndefined();
      expect(ncAfter.rolling_snapshot.in_progress_items['it_lit']?.text).toBe('[redacted] continues');
      expect(ncAfter.rolling_snapshot.in_progress_items['it_lit']?.redacted).toBe(false);

      // 15. Direct appendEvents detects a >16 KiB split JWT (~17.5 KiB) across two deltas using detector-aware overlap
      const bigJwtSession = store.createSession({
        owner_principal_id: 'alice-example',
        grant_id: ctrl.grant.grant_id,
        title: 'Big Split JWT Test',
        harness_id: 'codex',
        driver_id: 'acp-stdio',
        lease_owner_target_id: target.target_id,
        lease_expires_at: exp,
        workspace_handle: 'app',
        idempotency_key: 'big-jwt-s1',
        request_hash: 'big-jwt-rh1',
        expires_at: exp,
      }).session;
      const jwtH = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT', p: 'a'.repeat(1000) })).toString('base64url');
      const jwtP = Buffer.from(JSON.stringify({ sub: 'u1', b: 'b'.repeat(12_000) })).toString('base64url');
      const jwtFull = `${jwtH}.${jwtP}.${'S'.repeat(64)}`;
      expect(jwtFull.length).toBeGreaterThan(16_384);
      store.appendEvents(
        bigJwtSession.session_id,
        1,
        [
          {
            event_id: 'ev_bjwt_1',
            item_id: 'it_bjwt',
            kind: 'message.delta',
            ts: new Date().toISOString(),
            payload_json: JSON.stringify({ delta: jwtFull.slice(0, jwtFull.lastIndexOf('.')) }),
          },
          {
            event_id: 'ev_bjwt_2',
            item_id: 'it_bjwt',
            kind: 'message.delta',
            ts: new Date().toISOString(),
            payload_json: JSON.stringify({ delta: jwtFull.slice(jwtFull.lastIndexOf('.')) }),
          },
        ],
        { sanitizeOpts: { env: {}, extraNeedles: [jwtFull] } },
      );
      const bjwtEvents = store.readSessionEvents(bigJwtSession.session_id, { afterSeq: 0 }).events;
      expect(bjwtEvents.every((e) => e.redacted && e.payload_json === null)).toBe(true);

      // 16. Kernel-enforced withRelayDbInitLock fails fast on non-file directory or unreadable file, and survives SIGKILL with zero lockout
      const lockDirCase = join(workDir, 'lock-dir-case.sqlite');
      mkdirSync(`${lockDirCase}.init.lock`, { mode: 0o700 });
      expect(() => withRelayDbInitLock(lockDirCase, () => 'never')).toThrow(RelayV2StoreSecurityError);

      if (process.platform !== 'win32' && process.getuid?.() !== 0) {
        const unreadCase = join(workDir, 'lock-unread-case.sqlite');
        const unreadLock = `${unreadCase}.init.lock`;
        writeFileSync(unreadLock, '', { mode: 0o600 });
        chmodSync(unreadLock, 0o000);
        try {
          expect(() => withRelayDbInitLock(unreadCase, () => 'never')).toThrow(RelayV2StoreSecurityError);
        } finally {
          chmodSync(unreadLock, 0o600);
        }
      }

      const crashCase = join(workDir, 'lock-crash-case.sqlite');
      const crashLockPath = `${crashCase}.init.lock`;
      // Spawn a child that acquires BEGIN IMMEDIATE on crashLockPath then dies via SIGKILL; kernel releases lock immediately
      const crashProc = spawnSync(process.execPath, [
        '-e',
        `import { Database } from "bun:sqlite"; const d = new Database(${JSON.stringify(crashLockPath)}, { create: true, readwrite: true }); d.run("BEGIN IMMEDIATE"); process.kill(process.pid, "SIGKILL");`,
      ]);
      expect(crashProc.status !== 0 || crashProc.signal === 'SIGKILL').toBe(true);
      if (process.platform !== 'win32') chmodSync(crashLockPath, 0o600);
      expect(withRelayDbInitLock(crashCase, () => 'recovered')).toBe('recovered');

      // 17. Compaction completion text matches staging: {delta:'bye'} appends ('hellobye') and {text:''} replaces ('')
      const compTextSess = store.createSession({
        owner_principal_id: 'alice-example',
        grant_id: ctrl.grant.grant_id,
        title: 'Completion Text Rules',
        harness_id: 'codex',
        driver_id: 'acp-stdio',
        lease_owner_target_id: target.target_id,
        lease_expires_at: exp,
        workspace_handle: 'app',
        idempotency_key: 'comp-text-s1',
        request_hash: 'comp-text-rh1',
        expires_at: exp,
      }).session;
      store.appendEvents(
        compTextSess.session_id,
        1,
        [
          { event_id: 'ev_ct_1', item_id: 'it_ct1', turn_id: 'turn_delta_comp', kind: 'message.delta', ts: new Date().toISOString(), payload_json: JSON.stringify({ delta: 'hello' }) },
          { event_id: 'ev_ct_2', item_id: 'it_ct1', turn_id: 'turn_delta_comp', kind: 'message.complete', ts: new Date().toISOString(), payload_json: JSON.stringify({ delta: 'bye' }) },
          { event_id: 'ev_ct_3', item_id: 'it_ct2', turn_id: 'turn_empty_comp', kind: 'message.delta', ts: new Date().toISOString(), payload_json: JSON.stringify({ delta: 'hello' }) },
          { event_id: 'ev_ct_4', item_id: 'it_ct2', turn_id: 'turn_empty_comp', kind: 'message.complete', ts: new Date().toISOString(), payload_json: JSON.stringify({ text: '' }) },
          { event_id: 'ev_ct_pad', item_id: 'it_ct_pad', kind: 'message.delta', ts: new Date().toISOString(), payload_json: JSON.stringify({ delta: 'pad' }) },
        ],
        { maxRetainedEvents: 1, sanitizeOpts: { env: {} } },
      );
      const ctSnap = store.getSession(compTextSess.session_id)!.rolling_snapshot;
      expect(ctSnap.last_messages_by_turn['turn_delta_comp']?.text).toBe('hellobye');
      expect(ctSnap.last_messages_by_turn['turn_empty_comp']?.text).toBe('');

      // 18. Standalone compactSessionEvents preserves configured >32 KiB needle overlap from session sanitizeOpts
      const longNeedle40k = 'LONG40K_' + 'Q'.repeat(40_000) + '_END';
      const standaloneCompSess = store.createSession({
        owner_principal_id: 'alice-example',
        grant_id: ctrl.grant.grant_id,
        title: 'Standalone Compaction Overlap',
        harness_id: 'codex',
        driver_id: 'acp-stdio',
        lease_owner_target_id: target.target_id,
        lease_expires_at: exp,
        workspace_handle: 'app',
        idempotency_key: 'stand-comp-s1',
        request_hash: 'stand-comp-rh1',
        expires_at: exp,
      }).session;
      store.appendEvents(
        standaloneCompSess.session_id,
        1,
        [
          { event_id: 'ev_sc_1', item_id: 'it_sc', kind: 'message.delta', ts: new Date().toISOString(), payload_json: JSON.stringify({ delta: longNeedle40k.slice(0, 39_500) }) },
          { event_id: 'ev_sc_pad', item_id: 'it_sc_pad', kind: 'message.delta', ts: new Date().toISOString(), payload_json: JSON.stringify({ delta: 'pad' }) },
        ],
        { maxRetainedEvents: 100, sanitizeOpts: { env: {}, extraNeedles: [longNeedle40k] } },
      );
      store.compactSessionEvents(standaloneCompSess.session_id, { maxRetainedEvents: 1 });
      const scSnap = store.getSession(standaloneCompSess.session_id)!.rolling_snapshot;
      expect(scSnap.in_progress_items['it_sc']?.text.length).toBe(39_500);
      // Completing tail after standalone compaction still triggers redaction
      store.appendEvents(
        standaloneCompSess.session_id,
        1,
        [
          { event_id: 'ev_sc_2', item_id: 'it_sc', kind: 'message.delta', ts: new Date().toISOString(), payload_json: JSON.stringify({ delta: longNeedle40k.slice(39_500) }) },
        ],
        { sanitizeOpts: { env: {}, extraNeedles: [longNeedle40k] } },
      );
      const scAfter = store.getSession(standaloneCompSess.session_id)!;
      expect(scAfter.rolling_snapshot.in_progress_items['it_sc']?.redacted).toBe(true);

      // 19. Multiply hard-linked custom DB aliases are refused before initialization
      const hlDir = join(workDir, 'hardlink-custom');
      mkdirSync(hlDir, { recursive: true, mode: 0o700 });
      if (process.platform !== 'win32') chmodSync(hlDir, 0o700);
      const hlA = join(hlDir, 'alias-a.sqlite');
      const hlB = join(hlDir, 'alias-b.sqlite');
      writeFileSync(hlA, '', { mode: 0o600 });
      linkSync(hlA, hlB);
      expect(() => openRelayV2Store({ dbPath: hlA, env: { GBRAIN_HOME: workDir } })).toThrow(RelayV2StoreSecurityError);
      expect(() => openRelayV2Store({ dbPath: hlB, env: { GBRAIN_HOME: workDir } })).toThrow(RelayV2StoreSecurityError);

      // 20. Rejected stale-epoch append never overwrites cached session sanitizeOpts; hard-linked -shm refused before ro inspect
      expect(() =>
        store.appendEvents(
          standaloneCompSess.session_id,
          999,
          [{ event_id: 'ev_stale_epoch', kind: 'message.delta', ts: new Date().toISOString(), payload_json: '{"delta":"x"}' }],
          { sanitizeOpts: { env: {}, extraNeedles: [] } },
        ),
      ).toThrow();
      const afterStaleAppend = store.appendEvents(
        standaloneCompSess.session_id,
        1,
        [{ event_id: 'ev_still_redacts', kind: 'message.delta', ts: new Date().toISOString(), payload_json: JSON.stringify({ delta: longNeedle40k }) }],
      );
      const stillRedactedEv = store
        .readSessionEvents(standaloneCompSess.session_id, { afterSeq: afterStaleAppend.min_retained_seq - 1 })
        .events.find((e) => e.event_id === 'ev_still_redacts');
      expect(stillRedactedEv?.redacted).toBe(true);
      expect(stillRedactedEv?.payload_json).toBeNull();

      const shmDb = join(hlDir, 'shm-hl.sqlite');
      const shmSeed = openRelayV2Store({ dbPath: shmDb, env: { GBRAIN_HOME: workDir } });
      shmSeed.close();
      const shmPath = `${shmDb}-shm`;
      const shmLink = join(hlDir, 'shm-alias');
      writeFileSync(shmPath, 'UNCHANGED_SHM', { mode: 0o600 });
      linkSync(shmPath, shmLink);
      expect(() => openRelayV2Store({ dbPath: shmDb, env: { GBRAIN_HOME: workDir } })).toThrow(RelayV2StoreSecurityError);
      expect(readFileSync(shmLink, 'utf8')).toBe('UNCHANGED_SHM');
    } finally {
      store.close();
    }
  });
});
