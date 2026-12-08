/**
 * Tests for GHome `resolved.json` reconciler (10-minute `undoable_until` window,
 * undo-reopen, legacy action mapping, fail-closed file safety), deterministic
 * non-LLM `OpenClawAdapter`, and `RelayListener`.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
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
import {
  normalizeGHomeDecision,
  readGHomeResolvedFile,
  reconcileResolvedEntries,
  reconcileSingleSyncEntry,
} from '../src/relay/harness/ghome-reconciler.ts';
import { buildTriageCardFromWork, OpenClawAdapter } from '../src/relay/harness/openclaw-adapter.ts';
import {
  createIpcBackedTransport,
  createStoreBackedTransport,
  loadRelayPolicyFile,
  RelayListener,
} from '../src/relay/listener.ts';
import { openSqliteRelayStore, type SqliteRelayStore } from '../src/relay/store-sqlite.ts';
import { createUpstreamIpcClient, startUpstreamIpcServer } from '../src/relay/upstream-ipc.ts';

let workDir: string;
let relayDir: string;
let ghomeDir: string;
let store: SqliteRelayStore;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'gbrain-relay-reconcile-'));
  chmodSync(workDir, 0o700);
  relayDir = join(workDir, 'relay');
  ghomeDir = join(workDir, 'ghome');
  mkdirSync(relayDir, { recursive: true, mode: 0o700 });
  mkdirSync(ghomeDir, { recursive: true, mode: 0o700 });
  store = openSqliteRelayStore(join(relayDir, 'relay.sqlite'));
});

afterEach(() => {
  store.close();
  rmSync(workDir, { recursive: true, force: true });
});

describe('readGHomeResolvedFile fail-closed safety', () => {
  test('returns unknown (never empty ok) when file is missing or corrupt JSON', () => {
    const missing = readGHomeResolvedFile(join(ghomeDir, 'resolved.json'));
    expect(missing).toEqual({ state: 'unknown', reason: 'file_missing' });

    const resolvedPath = join(ghomeDir, 'resolved.json');
    writeFileSync(resolvedPath, '{ truncated json', { mode: 0o600 });
    const corrupt = readGHomeResolvedFile(resolvedPath);
    expect(corrupt).toEqual({ state: 'unknown', reason: 'read_or_parse_failed' });
  });

  test('refuses symlinks and group/world-writable resolved.json files', () => {
    const target = join(ghomeDir, 'real-resolved.json');
    writeFileSync(target, JSON.stringify({ schema_version: 2, entries: {} }), { mode: 0o600 });
    const link = join(ghomeDir, 'resolved.json');
    symlinkSync(target, link);
    expect(readGHomeResolvedFile(link).state).toBe('unknown');

    rmSync(link);
    writeFileSync(link, JSON.stringify({ schema_version: 2, entries: {} }), { mode: 0o666 });
    chmodSync(link, 0o666);
    expect(readGHomeResolvedFile(link)).toEqual({ state: 'unknown', reason: 'file_writable_by_others' });
  });

  test('parses schema v2 entries map keyed by dedupe key', () => {
    const resolvedPath = join(ghomeDir, 'resolved.json');
    writeFileSync(
      resolvedPath,
      JSON.stringify({
        schema_version: 2,
        entries: {
          'dedupe-key-1': {
            queue_id: 'bobochang:0123456789abcdef0123456789abcdef',
            op_id: 'ghome-action-42',
            action: 'approve',
            decision: 'yes',
            resolved_at: '2026-12-07T20:00:00.000Z',
            decision_synced: false,
            undoable_until: '2026-12-07T20:10:00.000Z',
          },
        },
      }),
      { mode: 0o600 },
    );
    const res = readGHomeResolvedFile(resolvedPath);
    expect(res.state).toBe('ok');
    if (res.state === 'ok') {
      expect(res.entries).toHaveLength(1);
      expect(res.entries[0]?.op_id).toBe('ghome-action-42');
      expect(res.entries[0]?.decision).toBe('yes');
    }
  });
});

describe('normalizeGHomeDecision pinned ghome@a53ba82e mapping', () => {
  test('maps legacy approve/pass/delegate when decision omitted, rejects conflicts and explicit null', () => {
    expect(normalizeGHomeDecision({ queue_id: 'bobochang:a', action: 'approve' })).toBe('yes');
    expect(normalizeGHomeDecision({ queue_id: 'bobochang:a', action: 'pass' })).toBe('no');
    expect(normalizeGHomeDecision({ queue_id: 'bobochang:a', action: 'delegate' })).toBe('delegated');
    expect(normalizeGHomeDecision({ queue_id: 'bobochang:a', action: 'unknown' })).toBeNull();
    expect(normalizeGHomeDecision({ queue_id: 'bobochang:a', action: 'approve', decision: 'yes' })).toBe('yes');
    expect(normalizeGHomeDecision({ queue_id: 'bobochang:a', action: 'approve', decision: 'no' })).toBeNull();
    expect(normalizeGHomeDecision({ queue_id: 'bobochang:a', action: 'approve', decision: null })).toBeNull();
  });
});

describe('10-minute undoable_until reconciler + undo-reopen + OpenClawAdapter', () => {
  test('holds approval during 10-min undo window, handles undo/disappear, re-approve, then finalizes past deadline', async () => {
    const t0 = Date.parse('2026-12-07T20:00:00.000Z');
    const tok = store.mintToken({ device_id: 'ipad-leo', child_id: 'leo', role: 'kid_agent' });
    const principal = store.authenticateToken(tok.token, t0)!;

    const created = store.createMessage(
      {
        principal,
        kind: 'workflow',
        intent: 'bobochang.youtube.channel_request.v1',
        payload: { channel_id: 'UCaaaaaaaaaaaaaaaaaaaaaa', reason: 'Cool space rockets' },
        text: null,
        idempotency_key: ['idem', 'reconcile', '01'].join('-'),
        request_hash: 'hash-01',
        ttl_seconds: 3600,
        channel_title: 'Rocket Science Kids',
      },
      t0,
    );
    expect(created.kind).toBe('created');
    if (created.kind !== 'created') throw new Error('expected created');

    const adapter = new OpenClawAdapter({ ghomeDir });
    const transport = createStoreBackedTransport(store);
    const listener = new RelayListener({ transport, adapter });
    await listener.register();

    // Tick 1: pulls message, writes mode-0600 untrusted_external triage card, marks awaiting_parent
    const tick1 = await listener.runOnce(t0);
    expect(tick1.pulled).toBe(1);
    expect(tick1.triaged).toBe(1);

    const cardPath = join(ghomeDir, 'triage-inbox', `${created.op_id}.json`);
    expect(existsSync(cardPath)).toBe(true);
    expect(statSync(cardPath).mode & 0o777).toBe(0o600);
    const card = JSON.parse(readFileSync(cardPath, 'utf8'));
    expect(card.queue_id).toBe(`bobochang:${created.op_id}`);
    expect(card.untrusted_external).toBe(true);
    expect(card.inert_plain_text).toBe(true);
    expect(card.card_kind).toBe('binary_decision');
    expect(card.title).toContain('Rocket Science Kids');

    // Parent approves at t0 + 1m with undoable_until = t0 + 11m (GHome op_id differs from relay op_id!)
    const resolvedPath = join(ghomeDir, 'resolved.json');
    const resolvedAt1 = new Date(t0 + 60_000).toISOString();
    const undoUntil1 = new Date(t0 + 11 * 60_000).toISOString();
    writeFileSync(
      resolvedPath,
      JSON.stringify({
        schema_version: 2,
        entries: {
          'ghome-dedupe-1': {
            queue_id: `bobochang:${created.op_id}`,
            op_id: 'ghome-internal-op-999',
            action: 'approve',
            decision: 'yes',
            resolved_at: resolvedAt1,
            decision_synced: false,
            undoable_until: undoUntil1,
            parent_note: 'Looks educational!',
          },
        },
      }),
      { mode: 0o600 },
    );

    // Reconcile at t0 + 5m (still inside 10-min undo window!) -> observed, NOT finalized
    const passInWindow = await listener.reconcileOnce(t0 + 5 * 60_000);
    expect(passInWindow.observed).toBe(1);
    expect(passInWindow.finalized).toBe(0);
    expect(store.getMessageForChild('leo', created.output.message_id, t0 + 5 * 60_000)?.status).toBe('awaiting_parent');

    // Parent clicks Undo at t0 + 6m -> GHome removes row from resolved.json
    writeFileSync(resolvedPath, JSON.stringify({ schema_version: 2, entries: {} }), { mode: 0o600 });
    const passUndone = await listener.reconcileOnce(t0 + 6 * 60_000);
    expect(passUndone.undone).toBe(1);
    expect(passUndone.finalized).toBe(0);
    expect(store.getReconcilerState(`bobochang:${created.op_id}`)?.state).toBe('undone');
    expect(store.getMessageForChild('leo', created.output.message_id, t0 + 6 * 60_000)?.status).toBe('awaiting_parent');

    // Parent re-decides "pass" (decline) at t0 + 7m with undoable_until = t0 + 17m
    const resolvedAt2 = new Date(t0 + 7 * 60_000).toISOString();
    const undoUntil2 = new Date(t0 + 17 * 60_000).toISOString();
    writeFileSync(
      resolvedPath,
      JSON.stringify({
        schema_version: 2,
        entries: {
          'ghome-dedupe-1': {
            queue_id: `bobochang:${created.op_id}`,
            op_id: 'ghome-internal-op-1000',
            action: 'pass',
            resolved_at: resolvedAt2,
            decision_synced: false,
            undoable_until: undoUntil2,
            parent_note: 'Let us pick another channel',
          },
        },
      }),
      { mode: 0o600 },
    );

    // 1 ms before deadline: still held!
    const passBeforeMs = await listener.reconcileOnce(t0 + 17 * 60_000 - 1);
    expect(passBeforeMs.observed).toBe(1);
    expect(passBeforeMs.finalized).toBe(0);

    // At deadline: re-verified present -> finalized via CAS!
    const passFinal = await listener.reconcileOnce(t0 + 17 * 60_000);
    expect(passFinal.finalized).toBe(1);
    const finalMsg = store.getMessageForChild('leo', created.output.message_id, t0 + 17 * 60_000);
    expect(finalMsg?.status).toBe('answered');
    expect(finalMsg?.response).toEqual({
      decision: 'declined',
      channel_id: 'UCaaaaaaaaaaaaaaaaaaaaaa',
      channel_title: 'Rocket Science Kids',
      parent_note: 'Let us pick another channel',
    });

    // Idempotent second pass does nothing
    const passAgain = await listener.reconcileOnce(t0 + 18 * 60_000);
    expect(passAgain.finalized).toBe(0);
  });

  test('delegated decision stays awaiting_parent and cancelled relay messages are never revived', async () => {
    const t0 = Date.parse('2026-12-07T20:00:00.000Z');
    const tok = store.mintToken({ device_id: 'ipad-maya', child_id: 'maya', role: 'kid_agent' });
    const principal = store.authenticateToken(tok.token, t0)!;

    const c1 = store.createMessage(
      {
        principal,
        kind: 'workflow',
        intent: 'bobochang.reward.redeem.v1',
        payload: { redemption_id: 'redeem-0001', reward_id: 'extra-book', cost_stars: 10 },
        text: null,
        idempotency_key: ['idem', 'deleg', '01'].join('-'),
        request_hash: 'hash-deleg-01',
        ttl_seconds: 3600,
      },
      t0,
    );
    if (c1.kind !== 'created') throw new Error('expected created');

    const backend = createStoreBackedTransport(store);
    const pulled = store.pullUpstreamWork({ endpoint_id: 'ep-1', limit: 10, lease_ms: 60_000, nowMs: t0 });
    expect(pulled).toHaveLength(1);
    store.markUpstreamProgress({ op_id: c1.op_id, lease_epoch: pulled[0]!.lease_epoch, status: 'awaiting_parent', nowMs: t0 });

    const delOut = await reconcileSingleSyncEntry({
      backend,
      entry: {
        queue_id: `bobochang:${c1.op_id}`,
        op_id: 'ghome-del-1',
        action: 'delegate',
        decision: 'delegated',
        resolved_at: new Date(t0 + 1000).toISOString(),
        undoable_until: new Date(t0 + 2000).toISOString(),
      },
      nowMs: t0 + 60_000,
    });
    expect(delOut).toBe('delegated');
    expect(store.getMessageForChild('maya', c1.output.message_id, t0 + 60_000)?.status).toBe('awaiting_parent');

    // Child cancels message -> subsequent late approval MUST NOT revive it
    store.cancelMessage({ child_id: 'maya', message_id: c1.output.message_id, reason: 'changed mind', nowMs: t0 + 70_000 });
    const lateApprove = await reconcileResolvedEntries({
      backend,
      readResult: {
        state: 'ok',
        entries: [{
          queue_id: `bobochang:${c1.op_id}`,
          op_id: 'ghome-app-2',
          action: 'approve',
          decision: 'yes',
          resolved_at: new Date(t0 + 75_000).toISOString(),
          undoable_until: new Date(t0 + 80_000).toISOString(),
        }],
      },
      nowMs: t0 + 90_000,
    });
    expect(lateApprove.finalized).toBe(0);
    expect(lateApprove.expired_mismatch).toBe(1);
    expect(store.getMessageForChild('maya', c1.output.message_id, t0 + 90_000)?.status).toBe('cancelled');
  });

  test('crisis.alert writes urgent crisis artifact + triage card and ask_dad.note scrubs bidi/control chars', async () => {
    const t0 = Date.parse('2026-12-07T20:00:00.000Z');
    const tok = store.mintToken({ device_id: 'ipad-leo', child_id: 'leo', role: 'kid_agent' });
    const principal = store.authenticateToken(tok.token, t0)!;

    const crisis = store.createMessage(
      {
        principal,
        kind: 'workflow',
        intent: 'bobochang.crisis.alert.v1',
        payload: { flag_code: 'emergency_help', occurred_at: '2026-12-07T20:00:00.000Z' },
        text: null,
        idempotency_key: ['idem', 'crisis', '01'].join('-'),
        request_hash: 'hash-crisis-01',
        ttl_seconds: 3600,
      },
      t0,
    );
    if (crisis.kind !== 'created') throw new Error('expected created');

    const adapter = new OpenClawAdapter({ ghomeDir });
    const listener = new RelayListener({ transport: createStoreBackedTransport(store), adapter });
    await listener.register();
    const tick = await listener.runOnce(t0);
    expect(tick.triaged).toBe(1);

    const files = readdirSync(join(ghomeDir, 'triage-inbox'));
    expect(files).toContain(`crisis-${crisis.op_id}.json`);
    expect(files).toContain(`${crisis.op_id}.json`);

    // Scrubbing bidi override & control chars on ask_dad.note
    const card = buildTriageCardFromWork({
      op_id: '0123456789abcdef0123456789abcdef',
      queue_id: 'bobochang:0123456789abcdef0123456789abcdef',
      message_id: 'msg-1',
      thread_id: 'thr-1',
      lane: 'default',
      child_id: 'leo',
      device_id: 'ipad-leo',
      kind: 'workflow',
      intent: 'bobochang.ask_dad.note.v1',
      payload: { note_id: 'note-bidi-001', text: 'Hi\u202E dad\u0007 please\ncheck' },
      text: null,
      status: 'dispatched',
      lease_epoch: 1,
      lease_expires_at: new Date(t0 + 60_000).toISOString(),
      created_at: new Date(t0).toISOString(),
      expires_at: new Date(t0 + 3600_000).toISOString(),
    });
    expect(card.summary).toBe('Hi dad please check');
    expect(card.untrusted_external).toBe(true);
    expect(card.inert_plain_text).toBe(true);
  });

  function queueAndAwait(
    childId: string,
    intent: 'bobochang.youtube.channel_request.v1' | 'bobochang.chore.checkin.v1',
    payload: Record<string, unknown>,
    nowMs: number,
  ): { op_id: string; queue_id: string; message_id: string } {
    const tok = store.mintToken({ device_id: `ipad-${childId}`, child_id: childId, role: 'kid_agent' });
    const principal = store.authenticateToken(tok.token, nowMs)!;
    const retryId = `idem-${childId}-${nowMs}-${Math.random().toString(16).slice(2, 10)}`;
    const out = store.createMessage(
      {
        principal,
        kind: 'workflow',
        intent,
        payload,
        text: null,
        idempotency_key: retryId,
        request_hash: `hash-${childId}-${nowMs}`,
        ttl_seconds: 86_400,
      },
      nowMs,
    );
    expect(out.kind).toBe('created');
    const [work] = store.pullUpstreamWork({ endpoint_id: 'listener-test', limit: 10, lease_ms: 60_000, nowMs });
    expect(work).toBeTruthy();
    expect(store.markUpstreamProgress({ op_id: work!.op_id, lease_epoch: work!.lease_epoch, status: 'awaiting_parent', nowMs })).toBe(true);
    return { op_id: work!.op_id, queue_id: work!.queue_id, message_id: work!.message_id };
  }

  test('delayed approval push after parent Undo cannot reverse Undo, while a newer approval succeeds', async () => {
    const t0 = Date.parse('2026-12-07T18:00:00.000Z');
    const created = queueAndAwait('leo', 'bobochang.youtube.channel_request.v1', {
      channel_id: 'UCaaaaaaaaaaaaaaaaaaaaaa',
      reason: 'Science experiments',
    }, t0);
    const transport = createStoreBackedTransport(store);
    const resolvedPath = join(ghomeDir, 'resolved.json');

    // Gen 1: Parent approves at t0+1m (undoable until t0+11m)
    const gen1Entry = {
      queue_id: created.queue_id,
      op_id: 'ghome-gen-1',
      action: 'approve',
      decision: 'yes' as const,
      resolved_at: new Date(t0 + 60_000).toISOString(),
      undoable_until: new Date(t0 + 11 * 60_000).toISOString(),
    };
    writeFileSync(resolvedPath, JSON.stringify({ schema_version: 2, entries: { [created.queue_id]: gen1Entry } }), { mode: 0o600 });
    const pass1 = await reconcileResolvedEntries({
      backend: transport,
      readResult: readGHomeResolvedFile(resolvedPath),
      nowMs: t0 + 2 * 60_000,
    });
    expect(pass1.observed).toBe(1);

    // Parent taps Undo at t0+3m -> entry disappears from resolved.json
    writeFileSync(resolvedPath, JSON.stringify({ schema_version: 2, entries: {} }), { mode: 0o600 });
    const pass2 = await reconcileResolvedEntries({
      backend: transport,
      readResult: readGHomeResolvedFile(resolvedPath),
      nowMs: t0 + 3 * 60_000,
    });
    expect(pass2.undone).toBe(1);
    expect(store.getReconcilerState(created.queue_id)?.state).toBe('undone');

    // Delayed push of Gen 1 arrives AFTER t0+11m undo deadline: MUST be rejected!
    const delayedPush = await reconcileSingleSyncEntry({
      backend: transport,
      entry: gen1Entry,
      resolvedPath,
      nowMs: t0 + 15 * 60_000,
    });
    expect(delayedPush).toBe('ignored');
    expect(store.getMessageForChild('leo', created.message_id, t0 + 15 * 60_000)?.status).toBe('awaiting_parent');

    // A genuinely NEW Gen 2 decision (newer resolved_at & new ghome op_id) IS accepted and held in its own undo window
    const gen2Entry = {
      queue_id: created.queue_id,
      op_id: 'ghome-gen-2',
      action: 'pass',
      decision: 'no' as const,
      resolved_at: new Date(t0 + 16 * 60_000).toISOString(),
      undoable_until: new Date(t0 + 26 * 60_000).toISOString(),
    };
    writeFileSync(resolvedPath, JSON.stringify({ schema_version: 2, entries: { [created.queue_id]: gen2Entry } }), { mode: 0o600 });
    expect(await reconcileSingleSyncEntry({
      backend: transport,
      entry: gen2Entry,
      resolvedPath,
      nowMs: t0 + 17 * 60_000,
    })).toBe('observed');
    expect(await reconcileSingleSyncEntry({
      backend: transport,
      entry: gen2Entry,
      resolvedPath,
      nowMs: t0 + 27 * 60_000,
    })).toBe('finalized');
    expect(store.getMessageForChild('leo', created.message_id, t0 + 27 * 60_000)?.response).toMatchObject({ decision: 'declined' });
  });

  test('periodic reconcile does not wipe a pushed decision when resolved.json has not changed since the push', async () => {
    const transport = createStoreBackedTransport(store);
    const resolvedPath = join(ghomeDir, 'resolved.json');
    writeFileSync(resolvedPath, JSON.stringify({ schema_version: 2, entries: {} }), { mode: 0o600 });
    const fileReadBeforePush = readGHomeResolvedFile(resolvedPath);
    expect(fileReadBeforePush.state).toBe('ok');
    const staleMtime = fileReadBeforePush.state === 'ok' ? (fileReadBeforePush.mtime_ms ?? Date.now()) : Date.now();
    // Keep message creation anchored relative to the file's real mtime so the 24h TTL never drifts past wall clock.
    const t0 = staleMtime - 60_000;
    const created = queueAndAwait('leo', 'bobochang.youtube.channel_request.v1', {
      channel_id: 'UCbbbbbbbbbbbbbbbbbbbbbb',
      reason: 'Math puzzles',
    }, t0);

    // Push arrives AFTER resolved.json's mtime (GHome pushed before flushing resolved.json)
    const pushNow = staleMtime + 5_000;
    const pushed = await reconcileSingleSyncEntry({
      backend: transport,
      entry: {
        queue_id: created.queue_id,
        op_id: 'ghome-push-only-1',
        action: 'approve',
        decision: 'yes',
        resolved_at: new Date(pushNow).toISOString(),
        undoable_until: new Date(pushNow + 10 * 60_000).toISOString(),
      },
      nowMs: pushNow,
    });
    expect(pushed).toBe('observed');

    // Periodic reconcile reads unchanged resolved.json -> must NOT mark it undone
    const passDuring = await reconcileResolvedEntries({
      backend: transport,
      readResult: { state: 'ok', entries: [], mtime_ms: staleMtime },
      nowMs: pushNow + 2 * 60_000,
    });
    expect(passDuring.undone).toBe(0);
    expect(store.getReconcilerState(created.queue_id)?.state).toBe('observed');

    // Once undo deadline elapses with resolved.json still unchanged, periodic reconcile settles it
    const passAfter = await reconcileResolvedEntries({
      backend: transport,
      readResult: { state: 'ok', entries: [], mtime_ms: staleMtime },
      nowMs: pushNow + 11 * 60_000,
    });
    expect(passAfter.finalized).toBe(1);
    expect(store.getMessageForChild('leo', created.message_id, pushNow + 11 * 60_000)?.status).toBe('answered');
  });

  test('paginates >200 awaiting_parent messages across children so item #205 still reconciles', async () => {
    const t0 = Date.parse('2026-12-07T20:00:00.000Z');
    const leoTok = store.mintToken({ device_id: 'ipad-leo', child_id: 'leo', role: 'kid_agent' });
    const mayaTok = store.mintToken({ device_id: 'ipad-maya', child_id: 'maya', role: 'kid_agent' });
    const leoP = store.authenticateToken(leoTok.token, t0)!;
    const mayaP = store.authenticateToken(mayaTok.token, t0)!;

    let targetWork: { op_id: string; queue_id: string; message_id: string } | null = null;
    // Queue 150 for leo + 60 for maya = 210 awaiting_parent items (>200 page cap)
    for (let i = 0; i < 210; i++) {
      const principal = i < 150 ? leoP : mayaP;
      const bulkRetryId = `bulk-await-${i}`;
      const out = store.createMessage({
        principal,
        kind: 'workflow',
        intent: 'bobochang.chore.checkin.v1',
        payload: { rule_id: `rule-${i}`, local_date: '2026-12-07', completed_at: new Date(t0 + i * 1000).toISOString() },
        text: null,
        idempotency_key: bulkRetryId,
        request_hash: `hash-bulk-${i}`,
        ttl_seconds: 86_400,
      }, t0 + i * 1000);
      expect(out.kind).toBe('created');
      const [w] = store.pullUpstreamWork({ endpoint_id: 'listener-1', limit: 1, lease_ms: 60_000, nowMs: t0 + i * 1000 });
      expect(w).toBeTruthy();
      expect(store.markUpstreamProgress({ op_id: w!.op_id, lease_epoch: w!.lease_epoch, status: 'awaiting_parent', nowMs: t0 + i * 1000 })).toBe(true);
      if (i === 205) {
        targetWork = { op_id: w!.op_id, queue_id: w!.queue_id, message_id: w!.message_id };
      }
    }
    expect(targetWork).not.toBeNull();

    const transport = createStoreBackedTransport(store);
    const summary = await reconcileResolvedEntries({
      backend: transport,
      readResult: {
        state: 'ok',
        entries: [{
          queue_id: targetWork!.queue_id,
          op_id: 'ghome-205',
          action: 'approve',
          decision: 'yes',
          resolved_at: new Date(t0 + 300_000).toISOString(),
          undoable_until: new Date(t0 + 900_000).toISOString(),
        }],
      },
      nowMs: t0 + 1_000_000,
    });
    expect(summary.finalized).toBe(1);
    expect(store.getMessageForChild('maya', targetWork!.message_id, t0 + 20 * 60_000)?.status).toBe('answered');
  });

  test('authoritative per-child star ledger increments monotonically on chore approval and preserves balance on decline', async () => {
    const t0 = Date.parse('2026-12-07T21:00:00.000Z');
    const transport = createStoreBackedTransport(store);
    const c1 = queueAndAwait('leo', 'bobochang.chore.checkin.v1', { rule_id: 'brush-teeth', local_date: '2026-12-07', completed_at: new Date(t0).toISOString() }, t0);
    const c2 = queueAndAwait('leo', 'bobochang.chore.checkin.v1', { rule_id: 'make-bed', local_date: '2026-12-07', completed_at: new Date(t0 + 1000).toISOString() }, t0 + 1000);
    const c3 = queueAndAwait('leo', 'bobochang.chore.checkin.v1', { rule_id: 'tidy-toys', local_date: '2026-12-07', completed_at: new Date(t0 + 2000).toISOString() }, t0 + 2000);

    // Approve c1 -> total_stars: 1, balance_version: 1
    expect(await reconcileSingleSyncEntry({
      backend: transport,
      entry: { queue_id: c1.queue_id, op_id: 'g-1', decision: 'yes', resolved_at: new Date(t0).toISOString(), undoable_until: new Date(t0).toISOString() },
      nowMs: t0 + 10_000,
    })).toBe('finalized');
    expect(store.getMessageForChild('leo', c1.message_id, t0 + 10_000)?.response).toMatchObject({ accepted: true, stars_awarded: 1, balance_version: 1, total_stars: 1 });

    // Approve c2 -> total_stars: 2, balance_version: 2 (never resets to 1!)
    expect(await reconcileSingleSyncEntry({
      backend: transport,
      entry: { queue_id: c2.queue_id, op_id: 'g-2', decision: 'yes', resolved_at: new Date(t0 + 1000).toISOString(), undoable_until: new Date(t0 + 1000).toISOString() },
      nowMs: t0 + 10_000,
    })).toBe('finalized');
    expect(store.getMessageForChild('leo', c2.message_id, t0 + 10_000)?.response).toMatchObject({ accepted: true, stars_awarded: 1, balance_version: 2, total_stars: 2 });

    // Decline c3 -> preserves total_stars: 2, balance_version: 2 (never resets to 0!)
    expect(await reconcileSingleSyncEntry({
      backend: transport,
      entry: { queue_id: c3.queue_id, op_id: 'g-3', decision: 'no', resolved_at: new Date(t0 + 2000).toISOString(), undoable_until: new Date(t0 + 2000).toISOString() },
      nowMs: t0 + 10_000,
    })).toBe('finalized');
    expect(store.getMessageForChild('leo', c3.message_id, t0 + 10_000)?.response).toMatchObject({ accepted: false, stars_awarded: 0, balance_version: 2, total_stars: 2 });
  });

  test('RelayListener handles throwing adapter per-item, skips reconciler state on stale progress(), and skips pull() when offline', async () => {
    const t0 = Date.parse('2026-12-07T22:00:00.000Z');
    const tok = store.mintToken({ device_id: 'ipad-leo', child_id: 'leo', role: 'kid_agent' });
    const principal = store.authenticateToken(tok.token, t0)!;
    const retryThrow1 = ['listener', 'throw', '1'].join('-');
    const retryThrow2 = ['listener', 'after', 'throw', '2'].join('-');
    const m1 = store.createMessage({
      principal,
      kind: 'workflow',
      intent: 'bobochang.crisis.alert.v1',
      payload: { flag_code: 'emergency_help', occurred_at: new Date(t0).toISOString() },
      text: null,
      idempotency_key: retryThrow1,
      request_hash: 'h-throw-1',
      ttl_seconds: 3600,
    }, t0);
    const m2 = store.createMessage({
      principal,
      kind: 'workflow',
      intent: 'bobochang.device_check.report.v1',
      payload: { report_id: 'rep-after-throw', app_version: '1.0.0', all_passed: true, checks: [], sha256: 'a'.repeat(64) },
      text: null,
      idempotency_key: retryThrow2,
      request_hash: 'h-throw-2',
      ttl_seconds: 3600,
    }, t0 + 1000);
    expect(m1.kind === 'created' && m2.kind === 'created').toBe(true);

    // 1. Adapter throwing on item 1 fails item 1 cleanly and still processes item 2
    const throwingAdapter = {
      id: 'openclaw',
      version: '1.0.0',
      probeHealth: async () => ({ status: 'online' as const }),
      submitTriageCard: async () => { throw new Error('openclaw binary exit 1'); },
      notifyCrisisAlert: async () => { throw new Error('openclaw binary timeout'); },
      readResolvedEntries: async () => ({ state: 'unknown' as const, reason: 'file_missing' }),
      close: async () => {},
    };
    const listener1 = new RelayListener({ transport: createStoreBackedTransport(store), adapter: throwingAdapter });
    await listener1.register();
    const tick1 = await listener1.runOnce(t0 + 2000);
    expect(tick1.failed).toBe(1);
    expect(tick1.answered).toBe(1);
    expect(store.getMessageForChild('leo', (m1 as { output: { message_id: string } }).output.message_id, t0 + 2000)?.status).toBe('failed');
    expect(store.getMessageForChild('leo', (m2 as { output: { message_id: string } }).output.message_id, t0 + 2000)?.status).toBe('answered');

    // 2. When transport.progress() returns false (stale lease), listener skips upsertReconcilerState
    const retryStale3 = ['listener', 'stale', 'prog', '3'].join('-');
    const m3 = store.createMessage({
      principal,
      kind: 'workflow',
      intent: 'bobochang.youtube.channel_request.v1',
      payload: { channel_id: 'UCcccccccccccccccccccccc', reason: 'Art' },
      text: null,
      idempotency_key: retryStale3,
      request_hash: 'h-stale-3',
      ttl_seconds: 3600,
    }, t0 + 3000);
    const realTransport = createStoreBackedTransport(store);
    let upserts = 0;
    const staleProgressTransport = {
      ...realTransport,
      progress: () => false,
      upsertReconcilerState: () => { upserts++; },
    };
    const okAdapter = new OpenClawAdapter({ ghomeDir });
    const listener2 = new RelayListener({ transport: staleProgressTransport, adapter: okAdapter });
    await listener2.register();
    const tick2 = await listener2.runOnce(t0 + 4000);
    expect(tick2.triaged).toBe(0);
    expect(tick2.failed).toBe(1);
    expect(upserts).toBe(0);

    // 3. When adapter health is offline, listener reports offline and does NOT pull work
    let pulledWhenOffline = false;
    const spyTransport = {
      ...realTransport,
      pull: (opts: { endpoint_id: string; limit: number; lease_ms: number; nowMs?: number }) => {
        pulledWhenOffline = true;
        return realTransport.pull(opts);
      },
    };
    const offlineAdapter = {
      ...throwingAdapter,
      probeHealth: async () => ({ status: 'offline' as const, detail: 'triage_dir_unavailable' }),
    };
    const listener3 = new RelayListener({ transport: spyTransport, adapter: offlineAdapter });
    await listener3.register();
    const tick3 = await listener3.runOnce(t0 + 5000);
    expect(tick3.pulled).toBe(0);
    expect(pulledWhenOffline).toBe(false);
    expect(m3.kind).toBe('created');
  });

  test('Pass 2: unrelated resolved.json write does not wipe or fence out a pushed decision before it lands in file', async () => {
    const t0 = Date.parse('2026-12-07T21:00:00.000Z');
    const cardA = queueAndAwait('leo', 'bobochang.youtube.channel_request.v1', {
      channel_id: 'UCaaaaaaaaaaaaaaaaaaaaaa',
      reason: 'Science experiments',
    }, t0);
    const cardB = queueAndAwait('maya', 'bobochang.youtube.channel_request.v1', {
      channel_id: 'UCbbbbbbbbbbbbbbbbbbbbbb',
      reason: 'Music lessons',
    }, t0 + 1000);
    const transport = createStoreBackedTransport(store);
    const resolvedPath = join(ghomeDir, 'resolved.json');

    // Card A is pushed before being flushed to resolved.json
    const entryA = {
      queue_id: cardA.queue_id,
      op_id: 'ghome-a-1',
      action: 'approve',
      decision: 'yes' as const,
      resolved_at: new Date(t0 + 60_000).toISOString(),
      undoable_until: new Date(t0 + 11 * 60_000).toISOString(),
    };
    expect(await reconcileSingleSyncEntry({ backend: transport, entry: entryA, nowMs: t0 + 60_000 })).toBe('observed');

    // Card B lands in resolved.json FIRST, bumping resolved.json's mtime past A's updated_at!
    const entryB = {
      queue_id: cardB.queue_id,
      op_id: 'ghome-b-1',
      action: 'approve',
      decision: 'yes' as const,
      resolved_at: new Date(t0 + 90_000).toISOString(),
      undoable_until: new Date(t0 + 11 * 60_000 + 30_000).toISOString(),
    };
    writeFileSync(resolvedPath, JSON.stringify({ schema_version: 2, entries: { [cardB.queue_id]: entryB } }), { mode: 0o600 });
    const pass1 = await reconcileResolvedEntries({
      backend: transport,
      readResult: { state: 'ok', entries: [entryB], mtime_ms: t0 + 120_000 },
      nowMs: t0 + 120_000,
    });
    expect(pass1.undone).toBe(0);
    expect(pass1.observed).toBe(1);
    expect(store.getReconcilerState(cardA.queue_id)?.state).toBe('observed');
    expect(store.getReconcilerState(cardA.queue_id)?.undone_ghome_op_ids ?? []).not.toContain('ghome-a-1');

    // Now Card A flushes to resolved.json and the undo window expires -> Card A finalizes cleanly!
    writeFileSync(
      resolvedPath,
      JSON.stringify({ schema_version: 2, entries: { [cardA.queue_id]: entryA, [cardB.queue_id]: entryB } }),
      { mode: 0o600 },
    );
    const pass2 = await reconcileResolvedEntries({
      backend: transport,
      readResult: readGHomeResolvedFile(resolvedPath),
      nowMs: t0 + 15 * 60_000,
    });
    expect(pass2.finalized).toBe(2);
    expect(store.getMessageForChild('leo', cardA.message_id, t0 + 15 * 60_000)?.status).toBe('answered');
    expect(store.getMessageForChild('maya', cardB.message_id, t0 + 15 * 60_000)?.status).toBe('answered');
  });

  test('Pass 2: delayed Undo of Gen 1 cannot erase newer Gen 2; unknown resolvedPath defers push; push checks newest array entry', async () => {
    const t0 = Date.parse('2026-12-07T22:00:00.000Z');
    const created = queueAndAwait('leo', 'bobochang.youtube.channel_request.v1', {
      channel_id: 'UCcccccccccccccccccccccc',
      reason: 'Space docs',
    }, t0);
    const transport = createStoreBackedTransport(store);
    const resolvedPath = join(ghomeDir, 'resolved.json');

    // Gen 1 approved & undone; Gen 2 approved and held in undo window
    const gen1 = {
      queue_id: created.queue_id,
      op_id: 'ghome-old-1',
      action: 'approve',
      decision: 'yes' as const,
      resolved_at: new Date(t0 + 60_000).toISOString(),
      undoable_until: new Date(t0 + 11 * 60_000).toISOString(),
    };
    const gen1Undo = { ...gen1, undone_at: new Date(t0 + 2 * 60_000).toISOString(), status: 'undone' };
    const gen2 = {
      queue_id: created.queue_id,
      op_id: 'ghome-new-2',
      action: 'approve',
      decision: 'yes' as const,
      resolved_at: new Date(t0 + 5 * 60_000).toISOString(),
      undoable_until: new Date(t0 + 15 * 60_000).toISOString(),
    };

    expect(await reconcileSingleSyncEntry({ backend: transport, entry: gen1, nowMs: t0 + 60_000 })).toBe('observed');
    expect(await reconcileSingleSyncEntry({ backend: transport, entry: gen1Undo, nowMs: t0 + 2 * 60_000 })).toBe('undone');
    expect(await reconcileSingleSyncEntry({ backend: transport, entry: gen2, nowMs: t0 + 5 * 60_000 })).toBe('observed');

    // Redelivered Undo for Gen 1 arrives during Gen 2's window -> MUST be ignored and leave Gen 2 intact!
    expect(await reconcileSingleSyncEntry({ backend: transport, entry: gen1Undo, nowMs: t0 + 6 * 60_000 })).toBe('ignored');
    const recAfterStaleUndo = store.getReconcilerState(created.queue_id);
    expect(recAfterStaleUndo?.state).toBe('observed');
    expect(recAfterStaleUndo?.ghome_op_id).toBe('ghome-new-2');
    expect(recAfterStaleUndo?.undone_ghome_op_ids ?? []).not.toContain('ghome-new-2');

    // Push past deadline with configured --resolved-path pointing to corrupt/missing file -> MUST defer ('observed')!
    writeFileSync(resolvedPath, '{corrupt json', { mode: 0o600 });
    expect(await reconcileSingleSyncEntry({
      backend: transport,
      entry: gen2,
      resolvedPath,
      nowMs: t0 + 20 * 60_000,
    })).toBe('observed');
    expect(store.getMessageForChild('leo', created.message_id, t0 + 20 * 60_000)?.status).toBe('awaiting_parent');

    // Push verification with array resolved.json containing older approval followed by newer decline -> picks NEWEST entry!
    const gen3Decline = {
      queue_id: created.queue_id,
      op_id: 'ghome-new-3',
      action: 'pass',
      decision: 'no' as const,
      resolved_at: new Date(t0 + 18 * 60_000).toISOString(),
      undoable_until: new Date(t0 + 28 * 60_000).toISOString(),
    };
    writeFileSync(resolvedPath, JSON.stringify([gen2, gen3Decline]), { mode: 0o600 });
    expect(await reconcileSingleSyncEntry({
      backend: transport,
      entry: gen2,
      resolvedPath,
      nowMs: t0 + 20 * 60_000,
    })).toBe('undone');
    expect(store.getMessageForChild('leo', created.message_id, t0 + 20 * 60_000)?.status).toBe('awaiting_parent');

    // Duplicate push of file-confirmed decision preserves observation_source='file',
    // and push honors authoritative file's longer undoable_until deadline!
    const created2 = queueAndAwait('maya', 'bobochang.youtube.channel_request.v1', {
      channel_id: 'UCffffffffffffffffffffff',
      reason: 'History',
    }, t0);
    const fileEntry = {
      queue_id: created2.queue_id,
      op_id: 'ghome-file-1',
      action: 'approve',
      decision: 'yes' as const,
      resolved_at: new Date(t0 + 60_000).toISOString(),
      undoable_until: new Date(t0 + 11 * 60_000).toISOString(),
    };
    writeFileSync(resolvedPath, JSON.stringify({ schema_version: 2, entries: { [created2.queue_id]: fileEntry } }), { mode: 0o600 });
    expect((await reconcileResolvedEntries({ backend: transport, readResult: readGHomeResolvedFile(resolvedPath), nowMs: t0 + 2 * 60_000 })).observed).toBe(1);
    expect(store.getReconcilerState(created2.queue_id)?.observation_source).toBe('file');

    // Duplicate push with shorter undoable_until -> MUST keep observation_source='file' and defer until file's deadline!
    expect(await reconcileSingleSyncEntry({
      backend: transport,
      entry: { ...fileEntry, undoable_until: new Date(t0 + 3 * 60_000).toISOString() },
      resolvedPath,
      nowMs: t0 + 5 * 60_000,
    })).toBe('observed');
    expect(store.getReconcilerState(created2.queue_id)?.observation_source).toBe('file');
    expect(store.getMessageForChild('maya', created2.message_id, t0 + 5 * 60_000)?.status).toBe('awaiting_parent');

    // Newer generation Undo (op B, newer resolved_at) while A was observed -> accepted!
    const newerUndo = {
      queue_id: created2.queue_id,
      op_id: 'ghome-file-2',
      resolved_at: new Date(t0 + 6 * 60_000).toISOString(),
      undone_at: new Date(t0 + 6 * 60_000 + 1000).toISOString(),
      status: 'undone',
    };
    expect(await reconcileSingleSyncEntry({ backend: transport, entry: newerUndo, nowMs: t0 + 6 * 60_000 + 2000 })).toBe('undone');
    expect(store.getReconcilerState(created2.queue_id)?.undone_ghome_op_ids).toContain('ghome-file-2');
  });

  test('Pass 2: IPC reconciliation isolates malformed timestamps and secret notes so other children still finalize', async () => {
    const t0 = Date.parse('2026-12-07T23:00:00.000Z');
    const badChild = queueAndAwait('leo', 'bobochang.youtube.channel_request.v1', {
      channel_id: 'UCdddddddddddddddddddddd',
      reason: 'Robots',
    }, t0);
    const goodChild = queueAndAwait('maya', 'bobochang.youtube.channel_request.v1', {
      channel_id: 'UCeeeeeeeeeeeeeeeeeeeeee',
      reason: 'Drawing',
    }, t0 + 1000);
    const ipc = await startUpstreamIpcServer({ store, dir: relayDir, now: () => t0 + 20 * 60_000 });
    try {
      const transport = createIpcBackedTransport(createUpstreamIpcClient({ dir: relayDir }));
      const fakeKey = ['sk', 'ant', 'api03', 'A'.repeat(40)].join('-');
      const pass = await reconcileResolvedEntries({
        backend: transport,
        readResult: {
          state: 'ok',
          entries: [
            {
              queue_id: badChild.queue_id,
              op_id: 'ghome-bad-ts',
              action: 'approve',
              decision: 'yes',
              resolved_at: 'not-a-valid-rfc3339-timestamp',
              parent_note: `leaked ${fakeKey}`,
            },
            {
              queue_id: goodChild.queue_id,
              op_id: 'ghome-good-1',
              action: 'approve',
              decision: 'yes',
              resolved_at: new Date(t0 + 60_000).toISOString(),
              undoable_until: new Date(t0 + 11 * 60_000).toISOString(),
              parent_note: 'Approved for art class',
            },
          ],
        },
        nowMs: t0 + 20 * 60_000,
      });
      expect(pass.observed).toBe(1);
      expect(pass.finalized).toBe(1);
      expect(store.getReconcilerState(badChild.queue_id)?.parent_note).toBeNull();
      expect(store.getMessageForChild('maya', goodChild.message_id, t0 + 20 * 60_000)?.status).toBe('answered');
    } finally {
      await ipc.stop();
    }
  });

  test('Pass 2: configured chore stars (1..50), live ledger rewards.balance, --direct validator, and policy file validation', async () => {
    const t0 = Date.parse('2026-12-07T23:30:00.000Z');
    const policyPath = join(workDir, 'policy.json');
    writeFileSync(policyPath, JSON.stringify({
      chores: {
        leo: {
          schedule_version: 1,
          chores: [{ rule_id: 'piano-30', title: 'Practice piano 30m', stars: 7, cadence: 'daily' }],
        },
      },
      rewards: {
        leo: {
          balance_version: 0,
          total_stars: 0,
          streak_days: 0,
          available_rewards: [{ reward_id: 'lego-set', title: 'Mini Lego Kit', cost_stars: 20 }],
        },
      },
    }), { mode: 0o600 });

    const policyProvider = loadRelayPolicyFile(policyPath);
    const transport = createStoreBackedTransport(store);
    const adapter = new OpenClawAdapter({ ghomeDir });
    const listener = new RelayListener({ transport, adapter, policyProvider, defaultUndoWindowMs: 0 });
    await listener.register();

    const leoTok = store.mintToken({ device_id: 'ipad-leo', child_id: 'leo', role: 'kid_agent' });
    const leoP = store.authenticateToken(leoTok.token, t0)!;

    // 1. Triage a 7-star chore check-in -> persists chore_stars=7 -> settlement awards 7 stars (not 1!)
    const choreRetry = ['idem', 'chore', 'seven', '01'].join('-');
    const choreMsg = store.createMessage({
      principal: leoP,
      kind: 'workflow',
      intent: 'bobochang.chore.checkin.v1',
      payload: { rule_id: 'piano-30', local_date: '2026-12-07', completed_at: new Date(t0).toISOString() },
      text: null,
      idempotency_key: choreRetry,
      request_hash: 'h-chore-seven-1',
      ttl_seconds: 3600,
    }, t0);
    expect(choreMsg.kind).toBe('created');
    const tick1 = await listener.runOnce(t0 + 1000);
    expect(tick1.triaged).toBe(1);

    const choreWork = store.listAwaitingParentWork(10).find((w) => w.message_id === (choreMsg.kind === 'created' ? choreMsg.output.message_id : ''));
    expect(choreWork).toBeTruthy();
    const queueId = choreWork!.queue_id;
    expect(store.getReconcilerState(queueId)?.chore_stars).toBe(7);

    writeFileSync(
      join(ghomeDir, 'resolved.json'),
      JSON.stringify({
        schema_version: 2,
        entries: {
          [queueId]: {
            queue_id: queueId,
            op_id: 'ghome-piano-1',
            action: 'approve',
            decision: 'yes',
            resolved_at: new Date(t0 + 2000).toISOString(),
            undoable_until: new Date(t0 + 2000).toISOString(),
          },
        },
      }),
      { mode: 0o600 },
    );
    const rec = await listener.reconcileOnce(t0 + 3000);
    expect(rec.finalized).toBe(1);
    const settled = store.getMessageForChild('leo', choreWork!.message_id, t0 + 3000);
    expect(settled?.response).toEqual({
      accepted: true,
      stars_awarded: 7,
      balance_version: 1,
      total_stars: 7,
      streak_days: 1,
    });

    // 2. rewards.balance.v1 reads LIVE SQLite ledger (total_stars: 7, balance_version: 1) + policy available_rewards!
    const balRetry = ['idem', 'bal', 'live', '01'].join('-');
    const balMsg = store.createMessage({
      principal: leoP,
      kind: 'workflow',
      intent: 'bobochang.rewards.balance.v1',
      payload: {},
      text: null,
      idempotency_key: balRetry,
      request_hash: 'h-bal-live-1',
      ttl_seconds: 3600,
    }, t0 + 4000);
    const tick2 = await listener.runOnce(t0 + 5000);
    expect(tick2.answered).toBe(1);
    const balOut = store.getMessageForChild('leo', balMsg.kind === 'created' ? balMsg.output.message_id : '', t0 + 5000);
    expect(balOut?.response).toEqual({
      balance_version: 1,
      total_stars: 7,
      streak_days: 1,
      available_rewards: [{ reward_id: 'lego-set', title: 'Mini Lego Kit', cost_stars: 20 }],
    });

    // 3. --direct transport enforces full schema validation (not just secret scan)
    const devRetry = ['idem', 'direct', 'val', '01'].join('-');
    store.createMessage({
      principal: leoP,
      kind: 'workflow',
      intent: 'bobochang.device_check.report.v1',
      payload: { report_id: 'rep-bad-1', platform: 'ios', checks: [{ name: 'net', ok: true }] },
      text: null,
      idempotency_key: devRetry,
      request_hash: 'h-direct-val-1',
      ttl_seconds: 3600,
    }, t0 + 6000);
    const [devWork] = store.pullUpstreamWork({ endpoint_id: listener.endpointId, limit: 1, lease_ms: 60_000, nowMs: t0 + 6000 });
    const badDirect = await transport.respond({
      op_id: devWork!.op_id,
      message_id: devWork!.message_id,
      lease_epoch: devWork!.lease_epoch,
      status: 'answered',
      response: { unexpected_field: true },
    }, t0 + 6000);
    expect(badDirect).toEqual({ applied: false, reason: 'response_rejected' });

    // 4. loadRelayPolicyFile rejects malformed schema and secret-bearing values at load time
    const badPolicyPath = join(workDir, 'bad-policy.json');
    writeFileSync(badPolicyPath, JSON.stringify({ schedule: { leo: { wrong_field: 123 } } }), { mode: 0o600 });
    expect(() => loadRelayPolicyFile(badPolicyPath)).toThrow(/schema validation/);
  });

  test('Capy PR review fixes: atomic generation CAS fences stale finalizers after concurrent undo, and approved reward.redeem debits star ledger', async () => {
    const t0 = Date.parse('2026-12-07T23:45:00.000Z');
    const ipc = await startUpstreamIpcServer({ store, dir: relayDir, now: () => t0 + 20 * 60_000 });
    try {
      const ipcTransport = createIpcBackedTransport(createUpstreamIpcClient({ dir: relayDir }));
      const leoTok = store.mintToken({ device_id: 'ipad-leo', child_id: 'leo', role: 'kid_agent' });
      const leoP = store.authenticateToken(leoTok.token)!;

      // 1. Concurrent undo race: stale finalizer reading generation 1 is fenced atomically when Undo advances generation to 2!
      const chore = queueAndAwait('leo', 'bobochang.chore.checkin.v1', {
        rule_id: 'piano-race',
        local_date: '2026-12-07',
        completed_at: new Date(t0).toISOString(),
      }, t0);
      const approveEntry = {
        queue_id: chore.queue_id,
        op_id: 'ghome-race-1',
        action: 'approve',
        decision: 'yes' as const,
        resolved_at: new Date(t0 + 60_000).toISOString(),
        undoable_until: new Date(t0 + 11 * 60_000).toISOString(),
      };
      // Observe at gen 1 inside undo window
      expect(await reconcileSingleSyncEntry({ backend: ipcTransport, entry: approveEntry, nowMs: t0 + 2 * 60_000 })).toBe('observed');
      expect(store.getReconcilerState(chore.queue_id)?.generation).toBe(1);

      // Wrap backend so that right after reconciler A reads generation 1, a concurrent Undo advances generation to 2!
      let undoInjected = false;
      const racingBackend = {
        ...ipcTransport,
        getReconcilerState: async (queueId: string) => {
          const rec = await ipcTransport.getReconcilerState(queueId);
          if (!undoInjected && queueId === chore.queue_id && rec?.generation === 1) {
            undoInjected = true;
            await reconcileSingleSyncEntry({
              backend: ipcTransport,
              entry: { ...approveEntry, undone_at: new Date(t0 + 5 * 60_000).toISOString(), status: 'undone' },
              nowMs: t0 + 5 * 60_000,
            });
          }
          return rec;
        },
      };
      const staleRes = await reconcileSingleSyncEntry({
        backend: racingBackend,
        entry: approveEntry,
        nowMs: t0 + 15 * 60_000,
      });
      expect(staleRes).toBe('ignored');
      expect(store.getMessageForChild('leo', chore.message_id, t0 + 15 * 60_000)?.status).toBe('awaiting_parent');
      expect(store.getStarBalance('leo').total_stars).toBe(0);
      expect(store.getReconcilerState(chore.queue_id)?.state).toBe('undone');

      // 2. Approved reward.redeem atomically debits relay_star_ledger and increments balance_version while keeping flat response=null
      store.applyChoreStarAward({ child_id: 'leo', op_id: 'a'.repeat(32), stars_delta: 20, local_date: '2026-12-07', nowMs: t0 });
      expect(store.getStarBalance('leo')).toMatchObject({ total_stars: 20, balance_version: 1 });

      const redeemRetry = ['idem', 'redeem', '10stars', '01'].join('-');
      const redeemCreated = store.createMessage({
        principal: leoP,
        kind: 'workflow',
        intent: 'bobochang.reward.redeem.v1',
        payload: { redemption_id: 'red-01', reward_id: 'lego-mini', cost_stars: 10 },
        text: null,
        idempotency_key: redeemRetry,
        request_hash: 'h-redeem-10-1',
        ttl_seconds: 86_400,
      }, t0 + 1000);
      expect(redeemCreated.kind).toBe('created');
      const [redeemWork] = store.pullUpstreamWork({ endpoint_id: 'listener-test', limit: 1, lease_ms: 60_000, nowMs: t0 + 1000 });
      expect(store.markUpstreamProgress({ op_id: redeemWork!.op_id, lease_epoch: redeemWork!.lease_epoch, status: 'awaiting_parent', nowMs: t0 + 1000 })).toBe(true);

      const redeemOutcome = await reconcileSingleSyncEntry({
        backend: ipcTransport,
        entry: {
          queue_id: redeemWork!.queue_id,
          op_id: 'ghome-redeem-1',
          action: 'approve',
          decision: 'yes',
          resolved_at: new Date(t0 + 2000).toISOString(),
          undoable_until: new Date(t0 + 2000).toISOString(),
        },
        nowMs: t0 + 5000,
      });
      expect(redeemOutcome).toBe('finalized');
      const redeemMsg = store.getMessageForChild('leo', redeemWork!.message_id, t0 + 5000);
      expect(redeemMsg?.status).toBe('answered');
      expect(redeemMsg?.response).toBeNull();
      expect(store.getStarBalance('leo')).toMatchObject({ total_stars: 10, balance_version: 2 });

      // Live rewards.balance via RelayListener reflects the debited 10-star balance!
      const adapter = new OpenClawAdapter({ ghomeDir });
      const listener = new RelayListener({ transport: ipcTransport, adapter, defaultUndoWindowMs: 0 });
      await listener.register();
      const balRetry = ['idem', 'bal', 'after', 'debit'].join('-');
      const balCreated = store.createMessage({
        principal: leoP,
        kind: 'workflow',
        intent: 'bobochang.rewards.balance.v1',
        payload: {},
        text: null,
        idempotency_key: balRetry,
        request_hash: 'h-bal-after-debit',
        ttl_seconds: 86_400,
      }, t0 + 6000);
      const tickBal = await listener.runOnce(t0 + 7000);
      expect(tickBal.answered).toBe(1);
      expect(store.getMessageForChild('leo', balCreated.kind === 'created' ? balCreated.output.message_id : '', t0 + 7000)?.response).toMatchObject({
        total_stars: 10,
        balance_version: 2,
      });

      // 3. Insufficient star balance fails cleanly with insufficient_stars without going negative!
      const overRetry = ['idem', 'redeem', 'over', '01'].join('-');
      store.createMessage({
        principal: leoP,
        kind: 'workflow',
        intent: 'bobochang.reward.redeem.v1',
        payload: { redemption_id: 'red-02', reward_id: 'bike', cost_stars: 15 },
        text: null,
        idempotency_key: overRetry,
        request_hash: 'h-redeem-over-1',
        ttl_seconds: 86_400,
      }, t0 + 8000);
      const [overWork] = store.pullUpstreamWork({ endpoint_id: 'listener-test', limit: 1, lease_ms: 60_000, nowMs: t0 + 8000 });
      expect(store.markUpstreamProgress({ op_id: overWork!.op_id, lease_epoch: overWork!.lease_epoch, status: 'awaiting_parent', nowMs: t0 + 8000 })).toBe(true);
      const overOutcome = await reconcileSingleSyncEntry({
        backend: ipcTransport,
        entry: {
          queue_id: overWork!.queue_id,
          op_id: 'ghome-redeem-2',
          action: 'approve',
          decision: 'yes',
          resolved_at: new Date(t0 + 9000).toISOString(),
          undoable_until: new Date(t0 + 9000).toISOString(),
        },
        nowMs: t0 + 10_000,
      });
      expect(overOutcome).toBe('finalized');
      const overMsg = store.getMessageForChild('leo', overWork!.message_id, t0 + 10_000);
      expect(overMsg?.status).toBe('failed');
      expect(store.getStarBalance('leo')).toMatchObject({ total_stars: 10, balance_version: 2 });
    } finally {
      await ipc.stop();
    }
  });

  test('atomic finalizer writes relay_reconciler_state=finalized inside the settlement transaction so post-commit undo cannot corrupt state', async () => {
    const t0 = Date.parse('2026-12-07T16:00:00.000Z');
    const ipc = await startUpstreamIpcServer({ store, dir: relayDir, now: () => t0 + 5000 });
    try {
      const ipcTransport = createIpcBackedTransport(createUpstreamIpcClient({ dir: relayDir }));
      const leoTok = store.mintToken({ device_id: 'ipad-leo', child_id: 'leo', role: 'kid_agent' });
      const leoP = store.authenticateToken(leoTok.token)!;

      // Seed 12 stars so reward redemption debit can commit.
      store.applyChoreStarAward({ child_id: 'leo', op_id: 'b'.repeat(32), stars_delta: 12, local_date: '2026-12-07', nowMs: t0 });

      // Intercept post-commit window: inject a concurrent Undo immediately after
      // the settlement call returns, BEFORE commitDecisionForWork could ever run
      // a separate upsertReconcilerState call. Also count post-commit upserts.
      let postCommitUpserts = 0;
      const runWithPostCommitUndoRace = async (
        intent: 'bobochang.youtube.channel_request.v1' | 'bobochang.chore.checkin.v1' | 'bobochang.reward.redeem.v1',
        payload: Record<string, unknown>,
        suffix: string,
        useIpc: boolean,
      ) => {
        const created = store.createMessage(
          {
            principal: leoP,
            kind: 'workflow',
            intent,
            payload,
            text: null,
            idempotency_key: ['idem', 'atomic', suffix].join('_'),
            request_hash: `h-${suffix}`,
            ttl_seconds: 86_400,
          },
          t0 + 1000,
        );
        expect(created.kind).toBe('created');
        const [work] = store.pullUpstreamWork({ endpoint_id: 'listener-test', limit: 1, lease_ms: 60_000, nowMs: t0 + 1000 });
        expect(work).toBeDefined();
        expect(
          store.markUpstreamProgress({ op_id: work!.op_id, lease_epoch: work!.lease_epoch, status: 'awaiting_parent', nowMs: t0 + 1000 }),
        ).toBe(true);

        const base = useIpc ? ipcTransport : createStoreBackedTransport(store);
        const injectUndo = async () => {
          // Simulate a concurrent Undo arriving the instant the settlement tx commits.
          await base.upsertReconcilerState({
            queue_id: work!.queue_id,
            op_id: work!.op_id,
            message_id: work!.message_id,
            child_id: work!.child_id,
            intent,
            ghome_op_id: `ghome-undo-${suffix}`,
            decision: null,
            resolved_at: new Date(t0 + 2500).toISOString(),
            undoable_until: null,
            generation: 2,
            state: 'undone',
            delivered_at: null,
            updated_at: new Date(t0 + 2500).toISOString(),
            superseded_resolved_at: new Date(t0 + 2000).toISOString(),
            undone_ghome_op_ids: [`ghome-approve-${suffix}`],
            observation_source: 'push',
          });
        };

        const racingBackend: typeof base = {
          ...base,
          respond: async (input, nowMs) => {
            const out = await base.respond(input, nowMs);
            await injectUndo();
            return out;
          },
          respondChoreCheckin: async (input, nowMs) => {
            const out = await base.respondChoreCheckin!(input, nowMs);
            await injectUndo();
            return out;
          },
          respondRewardRedeem: async (input, nowMs) => {
            const out = await base.respondRewardRedeem!(input, nowMs);
            await injectUndo();
            return out;
          },
          upsertReconcilerState: async (record) => {
            if (record.state === 'finalized') postCommitUpserts++;
            await base.upsertReconcilerState(record);
          },
        };

        const outcome = await reconcileSingleSyncEntry({
          backend: racingBackend,
          entry: {
            queue_id: work!.queue_id,
            op_id: `ghome-approve-${suffix}`,
            action: 'approve',
            decision: 'yes',
            resolved_at: new Date(t0 + 2000).toISOString(),
            undoable_until: new Date(t0 + 2000).toISOString(),
          },
          nowMs: t0 + 5000,
        });
        expect(outcome).toBe('finalized');
        expect(store.getMessageForChild('leo', work!.message_id, t0 + 5000)?.status).toBe('answered');
        // Must ALREADY be finalized inside the tx, so the racing Undo was refused!
        expect(store.getReconcilerState(work!.queue_id)?.state).toBe('finalized');
        expect(store.listPendingReconcilerStates().some((r) => r.queue_id === work!.queue_id)).toBe(false);
      };

      await runWithPostCommitUndoRace('bobochang.youtube.channel_request.v1', { channel_id: 'UC1234567890123456789012' }, 'chan-direct', false);
      await runWithPostCommitUndoRace('bobochang.chore.checkin.v1', { rule_id: 'bed', local_date: '2026-12-07', completed_at: new Date(t0).toISOString() }, 'chore-ipc', true);
      await runWithPostCommitUndoRace('bobochang.reward.redeem.v1', { redemption_id: 'r-at-1', reward_id: 'sticker', cost_stars: 5 }, 'redeem-ipc', true);
      // Real SQLite and IPC backends committed finalized atomically inside the tx, requiring zero post-commit upserts.
      expect(postCommitUpserts).toBe(0);
      expect(store.getStarBalance('leo').total_stars).toBe(8); // 12 + 1 chore - 5 redeem = 8

      // First-seen (expected -1): if Undo lands BEFORE the settlement tx, the settlement
      // must be fenced cleanly and MUST NOT overwrite state='undone' with 'finalized'.
      const created2 = store.createMessage(
        {
          principal: leoP,
          kind: 'workflow',
          intent: 'bobochang.reward.redeem.v1',
          payload: { redemption_id: 'r-at-2', reward_id: 'book', cost_stars: 4 },
          text: null,
          idempotency_key: ['idem', 'atomic', 'preundo'].join('_'),
          request_hash: 'h-preundo',
          ttl_seconds: 86_400,
        },
        t0 + 6000,
      );
      expect(created2.kind).toBe('created');
      const [work2] = store.pullUpstreamWork({ endpoint_id: 'listener-test', limit: 1, lease_ms: 60_000, nowMs: t0 + 6000 });
      expect(store.markUpstreamProgress({ op_id: work2!.op_id, lease_epoch: work2!.lease_epoch, status: 'awaiting_parent', nowMs: t0 + 6000 })).toBe(true);

      const preUndoRacingBackend: typeof ipcTransport = {
        ...ipcTransport,
        respondRewardRedeem: async (input, nowMs) => {
          // Concurrent Undo commits BEFORE the settlement tx runs!
          await ipcTransport.upsertReconcilerState({
            queue_id: work2!.queue_id,
            op_id: work2!.op_id,
            message_id: work2!.message_id,
            child_id: work2!.child_id,
            intent: 'bobochang.reward.redeem.v1',
            ghome_op_id: 'ghome-undo-pre',
            decision: null,
            resolved_at: new Date(t0 + 7000).toISOString(),
            undoable_until: null,
            generation: 1,
            state: 'undone',
            delivered_at: null,
            updated_at: new Date(t0 + 7000).toISOString(),
            superseded_resolved_at: new Date(t0 + 6500).toISOString(),
            undone_ghome_op_ids: ['ghome-approve-pre'],
            observation_source: 'push',
          });
          return ipcTransport.respondRewardRedeem!(input, nowMs);
        },
      };
      const outcome2 = await reconcileSingleSyncEntry({
        backend: preUndoRacingBackend,
        entry: {
          queue_id: work2!.queue_id,
          op_id: 'ghome-approve-pre',
          action: 'approve',
          decision: 'yes',
          resolved_at: new Date(t0 + 6500).toISOString(),
          undoable_until: new Date(t0 + 6500).toISOString(),
        },
        nowMs: t0 + 9000,
      });
      expect(outcome2).toBe('ignored');
      expect(store.getMessageForChild('leo', work2!.message_id, t0 + 9000)?.status).toBe('awaiting_parent');
      expect(store.getReconcilerState(work2!.queue_id)?.state).toBe('undone');
      expect(store.getStarBalance('leo').total_stars).toBe(8);
    } finally {
      await ipc.stop();
    }
  });
});
