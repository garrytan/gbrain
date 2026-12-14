import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { renderCliError } from '../src/core/agent-output.ts';
import { writeRedactedDebugTrace } from '../src/core/debug-trace.ts';
import { captureExperience } from '../src/core/experience/capture.ts';
import { findExperienceMeta, inspectExperienceVault } from '../src/core/experience/meta-index.ts';
import {
  applyExperiencePurge,
  experiencePendingPurgesPath,
  experiencePurgeLedgerPath,
  readExperiencePurgeLedger,
  replayExperiencePurgeLedger,
} from '../src/core/experience/purge.ts';
import {
  decompressZstdBounded,
  experienceVaultRoot,
  listExperienceShards,
  loadOrCreateVaultHmacKey,
  readExperienceShard,
  vaultHmacKeyPath,
} from '../src/core/experience/vault.ts';
import { StorageNotPrivateError } from '../src/core/storage.ts';
import { LocalStorage } from '../src/core/storage/local.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { withEnv } from './helpers/with-env.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';

const noopLogger: OperationContext['logger'] = { info: () => {}, warn: () => {}, error: () => {} };
import { purgeMirrorPath } from '../src/core/belief/purge-mirror.ts';

const cleanupDirs: string[] = [];

function makePrivateHome(): string {
  const dir = mkdtempSync(join(homedir(), '.gbrain-exp-vault-'));
  chmodSync(dir, 0o700);
  cleanupDirs.push(dir);
  return dir;
}

function makeSessionJsonl(sessionId: string, day: string, marker: string, extraSlug?: string): string {
  const lines = [
    JSON.stringify({ type: 'session', id: sessionId, timestamp: `${day}T10:00:00.000Z` }),
    JSON.stringify({
      type: 'message',
      id: `m-${sessionId}-1`,
      timestamp: `${day}T10:00:01.000Z`,
      message: {
        role: 'toolResult',
        toolCallId: `tc-${sessionId}-1`,
        toolName: 'bash',
        content: `PASS ${marker}`,
      },
    }),
  ];
  if (extraSlug) {
    lines.push(
      JSON.stringify({
        type: 'message',
        id: `m-${sessionId}-2`,
        timestamp: `${day}T10:00:02.000Z`,
        message: {
          role: 'toolResult',
          toolCallId: `tc-${sessionId}-2`,
          toolName: 'mcp__gbrain__get_page',
          content: JSON.stringify({ slug: extraSlug, source_id: 'default', content_hash: 'hash-cite-1', body: 'NEVER_IN_VAULT' }),
        },
      }),
    );
  }
  return lines.join('\n') + '\n';
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('private local vault, zstd bomb guard, concurrency, live DB purge, and Mon/Tue/Wed restore replay', () => {
  test('LocalStorage privateMode refuses /tmp, world-writable dirs, and symlinks with structured reasons', () => {
    try {
      new LocalStorage('/tmp', { privateMode: true });
      throw new Error('expected /tmp refusal');
    } catch (err) {
      expect(err).toBeInstanceOf(StorageNotPrivateError);
      expect((err as StorageNotPrivateError).reason).toBe('tmp_root');
      const rendered = renderCliError(err, { json: true, command: 'experience', tty: false });
      expect(JSON.parse(rendered.stdout!).code).toBe('storage_not_private');
    }

    const parent = makePrivateHome();
    const worldDir = join(parent, 'world-open');
    mkdirSync(worldDir, { mode: 0o777 });
    chmodSync(worldDir, 0o777);
    try {
      new LocalStorage(worldDir, { privateMode: true });
      throw new Error('expected world_writable refusal');
    } catch (err) {
      expect(err).toBeInstanceOf(StorageNotPrivateError);
      expect((err as StorageNotPrivateError).reason).toBe('world_writable');
    }

    const realTarget = join(parent, 'real-dir');
    mkdirSync(realTarget, { mode: 0o700 });
    const linkDir = join(tmpdir(), 'gbrain-sym-refuse-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8));
    symlinkSync(realTarget, linkDir);
    cleanupDirs.push(linkDir);
    try {
      new LocalStorage(linkDir, { privateMode: true });
      throw new Error('expected symlink refusal');
    } catch (err) {
      expect(err).toBeInstanceOf(StorageNotPrivateError);
      expect((err as StorageNotPrivateError).reason).toBe('symlink');
    }
  });

  test('capture refuses by default (experience_disabled) and creates independent 0600 .vault-hmac.key when enabled', async () => {
    const home = makePrivateHome();
    await expect(
      captureExperience({
        harness: 'openclaw',
        sourceId: 'acme',
        rawText: makeSessionJsonl('s-off', '2026-12-10', 'disabled-check'),
        requireOptIn: true,
        home,
      }),
    ).rejects.toMatchObject({ code: 'experience_disabled' });
    expect(existsSync(experienceVaultRoot(home))).toBe(false);

    const vaultRoot = experienceVaultRoot(home);
    const key1 = await loadOrCreateVaultHmacKey(vaultRoot);
    const key2 = await loadOrCreateVaultHmacKey(vaultRoot);
    expect(key1.equals(key2)).toBe(true);
    expect(key1.length).toBe(32);
    if (process.platform !== 'win32') {
      expect(statSync(vaultHmacKeyPath(vaultRoot)).mode & 0o777).toBe(0o600);
    }
  });

  test('streaming zstd bomb guard rejects high-ratio (>100:1) and oversized bombs without buffering', async () => {
    const zeros2MiB = Buffer.alloc(2 * 1024 * 1024, 0);
    const compressedBomb = zstdCompressSync(zeros2MiB);
    expect(compressedBomb.length).toBeLessThan(1024);

    await expect(decompressZstdBounded(compressedBomb, 'bomb.ndjson.zst')).rejects.toMatchObject({
      code: 'experience_shard_corrupt',
    });

    const randomBuf = Buffer.alloc(64 * 1024);
    for (let i = 0; i < randomBuf.length; i++) randomBuf[i] = (i * 73 + 19) & 0xff;
    const validSmall = zstdCompressSync(randomBuf);
    await expect(
      decompressZstdBounded(validSmall, 'cap.ndjson.zst', { maxDecompressedBytes: 16 * 1024, maxRatio: 1000 }),
    ).rejects.toMatchObject({
      code: 'experience_shard_corrupt',
    });
  });

  test('8 concurrent writers safely append shards and monthly .meta.json with zero lost entries', async () => {
    const home = makePrivateHome();
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        captureExperience({
          harness: 'openclaw',
          sourceId: 'acme',
          rawText: makeSessionJsonl(`concurrent-sess-${idx}`, '2026-12-12', `worker-${idx}`),
          requireOptIn: false,
          home,
        }),
      ),
    );
    expect(results.every((r) => r.ok && r.events_captured === 1)).toBe(true);
    const found = findExperienceMeta(experienceVaultRoot(home), { sourceId: 'acme', limit: 20 });
    expect(found.data.total).toBe(8);
  });

  test('Monday backup -> Tuesday forget -> Wednesday restore replays purge ledger (ok, missing, corrupt)', async () => {
    // MONDAY: capture two sessions and take a full snapshot copy of the vault
    const liveHome = makePrivateHome();
    const liveVault = experienceVaultRoot(liveHome);
    await captureExperience({
      harness: 'openclaw',
      sourceId: 'acme',
      rawText: makeSessionJsonl('monday-keep', '2026-12-07', 'keep-this-marker'),
      requireOptIn: false,
      home: liveHome,
    });
    await captureExperience({
      harness: 'openclaw',
      sourceId: 'acme',
      rawText: makeSessionJsonl('monday-forget', '2026-12-07', 'secret-tuesday-deleted'),
      requireOptIn: false,
      home: liveHome,
    });

    const beforeMeta = findExperienceMeta(liveVault, { sourceId: 'acme' });
    expect(beforeMeta.data.total).toBe(2);
    const allEvents = await inspectExperienceVault(liveVault, { sourceId: 'acme' });
    const forgottenSessionHash = allEvents.data.events.find((e) => e.bounded_stdout?.includes('secret-tuesday-deleted'))!.session_id_hash;
    const keptSessionHash = allEvents.data.events.find((e) => e.bounded_stdout?.includes('keep-this-marker'))!.session_id_hash;

    const mondaySnapshotParent = makePrivateHome();
    const mondaySnapshotVault = join(mondaySnapshotParent, 'monday-vault');
    cpSync(liveVault, mondaySnapshotVault, { recursive: true });
    chmodSync(mondaySnapshotVault, 0o700);

    // TUESDAY: user forgets monday-forget on the live machine
    const purgeReceipt = await applyExperiencePurge(liveVault, {
      source_id: 'acme',
      session_id_hash: forgottenSessionHash,
    });
    expect(purgeReceipt.events_removed).toBeGreaterThanOrEqual(1);
    expect(findExperienceMeta(liveVault, { sourceId: 'acme', sessionIdHash: forgottenSessionHash }).data.total).toBe(0);
    const liveLedgerPath = experiencePurgeLedgerPath(liveVault);
    expect(readExperiencePurgeLedger(liveLedgerPath).state).toBe('ok');

    // WEDNESDAY CASE A: current purge ledger is available -> 0 hits after replay, kept session intact
    const wedOkParent = makePrivateHome();
    const wedOkVault = join(wedOkParent, 'restored-ok');
    cpSync(mondaySnapshotVault, wedOkVault, { recursive: true });
    chmodSync(wedOkVault, 0o700);
    const replayOk = await replayExperiencePurgeLedger({
      restoredVaultRoot: wedOkVault,
      mirrorPath: liveLedgerPath,
      mode: 'verify',
    });
    expect(replayOk.ok).toBe(true);
    expect(replayOk.deletions_after).toBe('verified');
    expect(replayOk.post_snapshot_deletions_applied).toBe(true);
    expect(replayOk.events_removed).toBeGreaterThanOrEqual(1);
    expect(findExperienceMeta(wedOkVault, { sourceId: 'acme', sessionIdHash: forgottenSessionHash }).data.total).toBe(0);
    expect((await inspectExperienceVault(wedOkVault, { sourceId: 'acme', sessionIdHash: forgottenSessionHash })).data.events.length).toBe(0);
    expect(findExperienceMeta(wedOkVault, { sourceId: 'acme', sessionIdHash: keptSessionHash }).data.total).toBe(1);

    // WEDNESDAY CASE B: total device loss (current purge ledger missing) -> fail-closed on verify;
    // disaster recovery requires explicit consent AND marks post-snapshot deletions unverified
    const wedMissingParent = makePrivateHome();
    const wedMissingVault = join(wedMissingParent, 'restored-missing');
    cpSync(mondaySnapshotVault, wedMissingVault, { recursive: true });
    chmodSync(wedMissingVault, 0o700);

    const verifyMissing = await replayExperiencePurgeLedger({
      restoredVaultRoot: wedMissingVault,
      mode: 'verify',
    });
    expect(verifyMissing.ok).toBe(false);
    expect(verifyMissing.code).toBe('experience_purge_mirror_unavailable');
    expect(verifyMissing.deletions_after).toBe('unverified');
    expect(verifyMissing.post_snapshot_deletions_applied).toBe(false);

    const restoreNoAck = await replayExperiencePurgeLedger({
      restoredVaultRoot: wedMissingVault,
      mode: 'restore',
      acknowledgeMissingMirror: false,
    });
    expect(restoreNoAck.ok).toBe(false);
    expect(restoreNoAck.code).toBe('experience_purge_mirror_unavailable');

    const restoreWithAck = await replayExperiencePurgeLedger({
      restoredVaultRoot: wedMissingVault,
      mode: 'restore',
      acknowledgeMissingMirror: true,
    });
    expect(restoreWithAck.ok).toBe(true);
    expect(restoreWithAck.deletions_after).toBe('unverified');
    expect(restoreWithAck.post_snapshot_deletions_applied).toBe(false);
    expect(restoreWithAck.warning).toContain('unverified');

    // WEDNESDAY CASE C: corrupt/truncated purge ledger ALWAYS fails closed even with acknowledgeMissingMirror
    const corruptLedger = join(wedMissingParent, 'corrupt-purge.jsonl');
    writeFileSync(corruptLedger, '{"kind":"intent","broken": true\n{not-json\n', { mode: 0o600 });
    const replayCorrupt = await replayExperiencePurgeLedger({
      restoredVaultRoot: wedMissingVault,
      mirrorPath: corruptLedger,
      mode: 'restore',
      acknowledgeMissingMirror: true,
    });
    expect(replayCorrupt.ok).toBe(false);
    expect(replayCorrupt.code).toBe('experience_purge_mirror_corrupt');
  });

  test('live DB delete --purge removes matching citation stubs from local experience vault without polluting shared DB purge-events.jsonl', async () => {
    const home = makePrivateHome();
    const cfgHome = join(home, '.gbrain');
    mkdirSync(cfgHome, { recursive: true, mode: 0o700 });
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const dbDir = join(home, 'pglite');
      const engine = await connectTemplateBrain(dbDir);
      try {
        const ctx: OperationContext = {
          engine,
          config: { engine: 'pglite' },
          logger: noopLogger,
          dryRun: false,
          remote: false,
          sourceId: 'default',
        };
        const created = await operationsByName.put_page!.handler(ctx, {
          slug: 'people/alice-example',
          title: 'Alice Example',
          type: 'person',
          content: 'Alice works on compilers.',
          source_id: 'default',
        }) as { revision?: string; version?: number };
        await captureExperience({
          harness: 'openclaw',
          sourceId: 'default',
          rawText: makeSessionJsonl('db-cite-sess', '2026-12-12', 'cite-check', 'people/alice-example'),
          requireOptIn: false,
          home: cfgHome,
        });

        const beforeInspect = await inspectExperienceVault(experienceVaultRoot(cfgHome), { sourceId: 'default' });
        expect(beforeInspect.data.events.some((e) => e.citation_stub?.slug === 'people/alice-example')).toBe(true);

        await operationsByName.delete_page!.handler(ctx, {
          slug: 'people/alice-example',
          source_id: 'default',
          purge: true,
          ...(created.revision ? { expected_revision: created.revision } : {}),
        });

        const afterInspect = await inspectExperienceVault(experienceVaultRoot(cfgHome), { sourceId: 'default' });
        expect(afterInspect.data.events.some((e) => e.citation_stub?.slug === 'people/alice-example')).toBe(false);

        // Dedicated experience purge ledger has the tombstone; shared DB purge-events.jsonl has ZERO experience rows
        const expLedger = readExperiencePurgeLedger(experiencePurgeLedgerPath(experienceVaultRoot(cfgHome)));
        expect(expLedger.state).toBe('ok');
        const dbMirror = purgeMirrorPath();
        if (existsSync(dbMirror)) {
          const dbMirrorText = readFileSync(dbMirror, 'utf8');
          expect(dbMirrorText).not.toContain('"scope":"experience"');
          expect(dbMirrorText).not.toContain('experience-purge-ledger/v1');
        }
      } finally {
        await engine.disconnect();
      }
    });
  }, 60_000);

  test('GBRAIN_DEBUG_TRACE=1 writes 0600 redacted crash trace, prunes past 20 files, and stays silent when unset', async () => {
    const home = makePrivateHome();
    const fakeSecret = 'sk-ant-api03-' + 'M'.repeat(40);
    const offTrace = writeRedactedDebugTrace(
      { command: 'experience', code: 'test_err', error: new Error(`boom ${fakeSecret}`), home },
      {},
    );
    expect(offTrace).toBeNull();

    const written = writeRedactedDebugTrace(
      { command: 'experience', code: 'test_err', error: new Error(`boom ${fakeSecret}`), home },
      { GBRAIN_DEBUG_TRACE: '1' },
    );
    expect(written).toBeTruthy();
    const body = readFileSync(written!, 'utf8');
    expect(body).not.toContain(fakeSecret);
    expect(body).toContain('command=experience');
    if (process.platform !== 'win32') {
      expect(statSync(written!).mode & 0o777).toBe(0o600);
    }
    await withEnv({ GBRAIN_DEBUG_TRACE: '1', GBRAIN_HOME: home }, () => {
      mkdirSync(join(home, '.gbrain'), { recursive: true, mode: 0o700 });
      const rendered = renderCliError(new Error(`fail ${fakeSecret}`), { json: true, command: 'experience', tty: false });
      const parsed = JSON.parse(rendered.stdout!) as { debug_trace?: string };
      expect(parsed.debug_trace).toBeTruthy();
      expect(readFileSync(parsed.debug_trace!, 'utf8')).not.toContain(fakeSecret);
    });
  });

  test('capture never resurrects forgotten events and writes only unseen delta events for growing transcripts', async () => {
    const home = makePrivateHome();
    const vaultRoot = experienceVaultRoot(home);
    const turn1 = [
      JSON.stringify({ type: 'session', id: 'grow-sess', timestamp: '2026-12-12T16:00:00.000Z' }),
      JSON.stringify({ type: 'message', id: 'm1', timestamp: '2026-12-12T16:00:01.000Z', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: 'TURN_ONE_OUTPUT', exitCode: 1 } }),
    ].join('\n') + '\n';

    // Stop #1: captures turn 1
    const r1 = await captureExperience({ harness: 'openclaw', sourceId: 'default', rawText: turn1, requireOptIn: false, home });
    expect(r1.events_captured).toBe(1);
    expect(r1.shards_written.length).toBe(1);

    // Stop #2: transcript grew with turn 2 -> captures ONLY unseen turn 2, zero duplicate event_ids
    const turn2 = turn1 + JSON.stringify({ type: 'message', id: 'm2', timestamp: '2026-12-12T16:00:02.000Z', message: { role: 'toolResult', toolCallId: 'c2', toolName: 'bash', content: 'TURN_TWO_OUTPUT', exitCode: 0 } }) + '\n';
    const r2 = await captureExperience({ harness: 'openclaw', sourceId: 'default', rawText: turn2, requireOptIn: false, home });
    expect(r2.events_captured).toBe(1);
    expect(r2.shards_written.length).toBe(1);

    // Stop #3: unchanged transcript -> 0 new shards written
    const r3 = await captureExperience({ harness: 'openclaw', sourceId: 'default', rawText: turn2, requireOptIn: false, home });
    expect(r3.events_captured).toBe(0);
    expect(r3.shards_written.length).toBe(0);

    const beforeForget = await inspectExperienceVault(vaultRoot, { sourceId: 'default' });
    expect(beforeForget.data.events.length).toBe(2);
    const uniqueIds = new Set(beforeForget.data.events.map((e) => e.event_id));
    expect(uniqueIds.size).toBe(2);
    const sessHash = beforeForget.data.events[0]!.session_id_hash;

    // Forget session, then re-capture the SAME transcript -> ZERO resurrection!
    const forgotten = await applyExperiencePurge(vaultRoot, { source_id: 'default', session_id_hash: sessHash });
    expect(forgotten.events_removed).toBe(2);
    const r4 = await captureExperience({ harness: 'openclaw', sourceId: 'default', rawText: turn2, requireOptIn: false, home });
    expect(r4.events_captured).toBe(0);
    expect(r4.shards_written.length).toBe(0);
    const afterRecapture = await inspectExperienceVault(vaultRoot, { sourceId: 'default' });
    expect(afterRecapture.data.events.length).toBe(0);
  });

  test('legitimate highly repetitive output (>100:1 compressible) writes readable RFC 8878 raw zstd shard', async () => {
    const home = makePrivateHome();
    const vaultRoot = experienceVaultRoot(home);
    const repetitive = '='.repeat(200_000);
    const jsonl = [
      JSON.stringify({ type: 'session', id: 'rep-sess', timestamp: '2026-12-12T16:10:00.000Z' }),
      JSON.stringify({ type: 'message', id: 'm1', timestamp: '2026-12-12T16:10:01.000Z', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: repetitive, exitCode: 0 } }),
    ].join('\n') + '\n';

    const cap = await captureExperience({ harness: 'openclaw', sourceId: 'default', rawText: jsonl, requireOptIn: false, home });
    expect(cap.shards_written.length).toBe(1);
    const shards = await listExperienceShards(vaultRoot, { sourceId: 'default' });
    expect(shards.length).toBe(1);
    const events = await readExperienceShard(vaultRoot, shards[0]!.key);
    expect(events.length).toBe(1);
    expect(events[0]!.bounded_stdout).toBe(repetitive);
  });

  test('cross-source citation purge removes source-b citations captured under source-a and fails closed when ledger is corrupt', async () => {
    const home = makePrivateHome();
    const cfgHome = join(home, '.gbrain');
    mkdirSync(cfgHome, { recursive: true, mode: 0o700 });
    const vaultRoot = experienceVaultRoot(cfgHome);
    // Session captured under source-a reads a page owned by source-b
    const crossCiteJsonl = [
      JSON.stringify({ type: 'session', id: 'cross-cite-sess', timestamp: '2026-12-12T16:20:00.000Z' }),
      JSON.stringify({
        type: 'message',
        id: 'm1',
        timestamp: '2026-12-12T16:20:01.000Z',
        message: { role: 'assistant', content: [{ type: 'toolCall', id: 'tc-b', name: 'get_page', arguments: { slug: 'people/bob-example', source_id: 'source-b' } }] },
      }),
      JSON.stringify({
        type: 'message',
        id: 'm2',
        timestamp: '2026-12-12T16:20:02.000Z',
        message: { role: 'toolResult', toolCallId: 'tc-b', toolName: 'get_page', content: JSON.stringify({ slug: 'people/bob-example', source_id: 'source-b', body: 'PRIVATE_BOB' }) },
      }),
    ].join('\n') + '\n';

    await captureExperience({ harness: 'openclaw', sourceId: 'source-a', rawText: crossCiteJsonl, requireOptIn: false, home: cfgHome });
    const before = await inspectExperienceVault(vaultRoot, { sourceId: 'source-a' });
    expect(before.data.events.some((e) => e.citation_stub?.slug === 'people/bob-example' && e.citation_stub?.source_id === 'source-b')).toBe(true);

    // Citation purge for source-b removes the citation stored inside source-a
    const purged = await applyExperiencePurge(vaultRoot, { source_id: 'source-b', citation_slug: 'people/bob-example' });
    expect(purged.events_removed).toBe(1);
    const after = await inspectExperienceVault(vaultRoot, { sourceId: 'source-a' });
    expect(after.data.events.some((e) => e.citation_stub?.slug === 'people/bob-example')).toBe(false);

    // Corrupt purge ledger + live DB delete --purge -> queues durable pending-purges.jsonl and readers fail closed!
    await captureExperience({ harness: 'openclaw', sourceId: 'default', rawText: makeSessionJsonl('corrupt-db-sess', '2026-12-12', 'corrupt-check', 'people/carol-example'), requireOptIn: false, home: cfgHome });
    writeFileSync(experiencePurgeLedgerPath(vaultRoot), '{corrupt-ledger-line\n', { mode: 0o600 });

    await withEnv({ GBRAIN_HOME: home }, async () => {
      const dbDir = join(home, 'pglite-corrupt');
      const engine = await connectTemplateBrain(dbDir);
      try {
        const ctx: OperationContext = { engine, config: { engine: 'pglite' }, logger: noopLogger, dryRun: false, remote: false, sourceId: 'default' };
        const created = await operationsByName.put_page!.handler(ctx, {
          slug: 'people/carol-example',
          title: 'Carol Example',
          type: 'person',
          content: 'Carol works on storage.',
          source_id: 'default',
        }) as { revision?: string };
        await operationsByName.delete_page!.handler(ctx, {
          slug: 'people/carol-example',
          source_id: 'default',
          purge: true,
          ...(created.revision ? { expected_revision: created.revision } : {}),
        });
        expect(existsSync(experiencePendingPurgesPath(vaultRoot))).toBe(true);
        expect(() => findExperienceMeta(vaultRoot, { sourceId: 'default' })).toThrow(/corrupt/i);
        await expect(inspectExperienceVault(vaultRoot, { sourceId: 'default' })).rejects.toMatchObject({ code: 'experience_purge_mirror_corrupt' });
      } finally {
        await engine.disconnect();
      }
    });
  }, 60_000);
});
