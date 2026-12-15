import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runStopExperienceWakeup } from '../src/commands/hook-experience.ts';
import { captureExperience } from '../src/core/experience/capture.ts';
import { findExperienceMeta, inspectExperienceVault } from '../src/core/experience/meta-index.ts';
import {
  applyExperiencePurge,
  eventMatchesPurge,
  experiencePendingPurgesPath,
  experiencePurgeLedgerPath,
  hasPendingExperiencePurges,
  normalizePurgeMatch,
  purgeExperienceCitationsForDbMutation,
  readExperiencePurgeLedger,
  replayExperiencePurgeLedger,
} from '../src/core/experience/purge.ts';
import { PRE_REDACTION_FIELD_CAP_BYTES, REDACT_MAX_DEPTH, REDACT_MAX_NODES, redactObservableBatch } from '../src/core/experience/redact.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { writeRedactedDebugTrace } from '../src/core/debug-trace.ts';
import { extractGbrainCliReadSlug, extractGbrainCliReadSource, isGbrainReadTool, isGbrainSecretRevealTool } from '../src/core/experience/brain-read-tools.ts';
import { extractCapyThreadRecords } from '../src/core/experience/capy-bundle.ts';
import { parseExperienceTimestampMs } from '../src/core/experience/schema.ts';
import { experienceVaultRoot, listExperienceShards } from '../src/core/experience/vault.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { runHook } from '../src/commands/hook.ts';
import { assertExperienceLocalAccess, resolveExperienceScope } from '../src/core/ops/experience.ts';
import { localExperienceReadinessEntry } from '../src/core/readiness.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { StorageNotPrivateError } from '../src/core/storage.ts';
import { LocalStorage } from '../src/core/storage/local.ts';
import { TRANSCRIPT_HARD_CAP_BYTES } from '../src/core/transcripts/claude-code-jsonl.ts';
import type { Notice } from '../src/core/agent-output.ts';
import { maybeLocalExperienceNotice } from '../src/core/interop-notices.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { withEnv } from './helpers/with-env.ts';

const noopLogger: OperationContext['logger'] = { info: () => {}, warn: () => {}, error: () => {} };
const cleanupDirs: string[] = [];

function makePrivateHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-exp-hard-'));
  if (process.platform !== 'win32') chmodSync(dir, 0o700);
  cleanupDirs.push(dir);
  return dir;
}

function makeOpenClawCiteLog(sessionId: string, ts: string, slug: string): string {
  return [
    JSON.stringify({ type: 'session', id: sessionId, timestamp: ts }),
    JSON.stringify({
      type: 'message',
      id: 'm-' + sessionId,
      timestamp: ts,
      message: {
        role: 'toolResult',
        toolCallId: 'tc-' + sessionId,
        toolName: 'mcp__gbrain__get_page',
        content: JSON.stringify({ slug, source_id: 'default', content_hash: 'h1', body: 'PRIVATE_BODY' }),
      },
    }),
  ].join('\n') + '\n';
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('experience security, purge, redaction, and boundary regressions', () => {
  // Gate 1 (world-writable symlink refusal regardless of TMPDIR)
  test('1. refuses symlink inside world-writable directory regardless of 0700 TMPDIR', () => {
    if (process.platform === 'win32') return;
    const parent = makePrivateHome();
    const worldDir = join(parent, 'world-open');
    mkdirSync(worldDir, { mode: 0o777 });
    chmodSync(worldDir, 0o777);
    const realTarget = join(parent, 'real-dir');
    mkdirSync(realTarget, { mode: 0o700 });
    const linkDir = join(worldDir, 'sym-link');
    symlinkSync(realTarget, linkDir);
    try {
      new LocalStorage(linkDir, { privateMode: true });
      throw new Error('expected symlink refusal');
    } catch (err) {
      expect(err).toBeInstanceOf(StorageNotPrivateError);
      expect((err as StorageNotPrivateError).reason).toBe('symlink');
    }
  });

  // Gate 2 (JSON \/-escaped secrets)
  test('2. scrubs JSON slash-escaped recovery keys, short/slash URL passwords, and Basic auth', () => {
    const res = redactObservableBatch({
      harness: 'openclaw',
      sourceId: 'acme',
      hashSession: () => '0'.repeat(24),
      deriveEventId: (d) => d.dedupKey,
      records: [{
        kind: 'tool_result',
        timestamp: '2026-12-12T10:00:00.000Z',
        raw_session_id: 's1',
        tool_name: 'bash',
        raw_stdout: [
          ['GBRAIN_RECOVERY_KEY', 'AbCd\\/EfGhIjKlMnOpQr=='].join('='),
          'https:\\/\\/' + 'alice' + ':' + 'my\\/secret\\/pass' + '@db.example.test',
          'https:\\/\\/' + 'alice' + ':' + 'Pass123' + '@db.example.test',
          '\\"Authorization\\": \\"Basic ' + Buffer.from('user:secret?pass123', 'utf8').toString('base64').replace(/\//g, '\\/') + '\\"',
        ].join('\n'),
      }],
    });
    const out = res.events[0]?.bounded_stdout ?? '';
    expect(out).not.toContain('AbCd\\/EfGh');
    expect(out).not.toContain('my\\/secret\\/pass');
    expect(out).not.toContain('Pass123');
    expect(out).not.toContain('dXNlcjpzZWNyZXQ');
  });

  // Gate 3 (GBrain tool_result smuggling, unredacted citation_stub, linked tool_name)
  test('3. drops smuggled text/input on GBrain tool_result and redacts citation_stub and linked tool_name', () => {
    const toolSecret = 'sk-ant-api03-' + 'T'.repeat(40);
    const res = redactObservableBatch({
      harness: 'capy',
      sourceId: 'acme',
      hashSession: () => '0'.repeat(24),
      deriveEventId: (d) => d.dedupKey,
      records: [
        {
          kind: 'tool_call',
          timestamp: '2026-12-12T10:00:00.000Z',
          raw_session_id: 's1',
          tool_call_id: 'tc-linked-1',
          tool_name: 'custom_' + toolSecret,
          raw_input: { x: 1 },
        },
        {
          kind: 'tool_result',
          timestamp: '2026-12-12T10:00:01.000Z',
          raw_session_id: 's1',
          tool_call_id: 'tc-linked-1',
          raw_stdout: 'ok',
        },
        {
          kind: 'tool_result',
          timestamp: '2026-12-12T10:00:02.000Z',
          raw_session_id: 's1',
          tool_name: 'get_page',
          text: 'SMUGGLED_BODY',
          raw_input: { leaked: 'SMUGGLED_INPUT' },
          citation_stub: {
            slug: 'people/https://u:SecretPass99@h.test',
            source_id: '../evil',
            content_hash: ['GBRAIN_RECOVERY_KEY', 'AbCdEfGhIjKlMnOpQr'].join('='),
            chunk_id: 'chk-https://u:ChunkSecret88@h.test',
            redacted_reason: 'brain_memory_reference_only',
          },
        },
      ],
    });
    const linkedResult = res.events[1]!;
    expect(linkedResult.tool_name).not.toContain(toolSecret);
    const brainResult = res.events[2]!;
    expect(brainResult.text).toBeUndefined();
    expect(brainResult.sanitized_input).toBeUndefined();
    const stubJson = JSON.stringify(brainResult.citation_stub);
    expect(stubJson).not.toContain('SecretPass99');
    expect(stubJson).not.toContain('AbCdEfGhIjKlMnOpQr');
    expect(stubJson).not.toContain('ChunkSecret88');
    expect(brainResult.citation_stub?.source_id).toBe('acme');
  });

  // Gate 4 (non-UTC offsets & whole-second Z timestamps)
  test('4. canonicalizes non-UTC timestamps and compares purge cutoffs by instant rather than string order', async () => {
    const base = {
      schema_version: 'observable-experience/v1' as const,
      event_id: 'e1',
      source_id: 'default',
      harness: 'claude-code' as const,
      session_id_hash: '0'.repeat(24),
      seq: 0,
      rotation_generation: 0,
      dedup_key: 'k',
      kind: 'tool_result' as const,
      missing_markers: [],
      redaction: { version: 'v1', rules_applied: [], count: 0 },
    };
    expect(eventMatchesPurge({ ...base, timestamp: '2026-12-15T01:00:00+09:00' }, normalizePurgeMatch({ source_id: 'default', before_ts: '2026-12-14T23:59:59Z' }))).toBe(true);
    expect(eventMatchesPurge({ ...base, timestamp: '2026-12-12T10:00:00Z' }, normalizePurgeMatch({ source_id: 'default', before_ts: '2026-12-12T10:00:00.500Z' }))).toBe(true);
    expect(eventMatchesPurge({ ...base, timestamp: '2026-12-14T20:00:00-08:00' }, normalizePurgeMatch({ source_id: 'default', before_ts: '2026-12-15T00:00:00Z' }))).toBe(false);

    // End-to-end capture + purge across UTC day boundary (+09:00 on 2026-12-15 -> UTC 2026-12-14)
    const home = makePrivateHome();
    const vaultRoot = experienceVaultRoot(home);
    const jsonl = JSON.stringify({
      type: 'assistant',
      sessionId: 'tz-sess',
      timestamp: '2026-12-15T01:00:00+09:00',
      message: { role: 'assistant', content: [{ type: 'text', text: 'TZ_EVENT_POSITIVE' }] },
    }) + '\n';
    await captureExperience({ harness: 'claude-code', sourceId: 'default', rawText: jsonl, requireOptIn: false, home });
    const before = await inspectExperienceVault(vaultRoot, { sourceId: 'default' });
    expect(before.data.events[0]?.timestamp).toBe('2026-12-14T16:00:00.000Z');
    const purged = await applyExperiencePurge(vaultRoot, { source_id: 'default', before_ts: '2026-12-14T23:59:59Z' });
    expect(purged.events_removed).toBe(1);
  });

  // Gate 5 (fail-closed on corrupt shards, undrained restored pending-purges, and forked mirrors)
  test('5. purge commit and replay fail closed on corrupt shards, undrained restored pending-purges, and divergent mirrors', async () => {
    const home = makePrivateHome();
    const vaultRoot = experienceVaultRoot(home);
    await captureExperience({
      harness: 'openclaw',
      sourceId: 'acme',
      rawText: [
        JSON.stringify({ type: 'session', id: 'corrupt-s1', timestamp: '2026-12-08T10:00:00.000Z' }),
        JSON.stringify({ type: 'message', id: 'm1', timestamp: '2026-12-08T10:00:01.000Z', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: 'CORRUPT_TEST' } }),
      ].join('\n') + '\n',
      requireOptIn: false,
      home,
    });
    const shards = await listExperienceShards(vaultRoot, { sourceId: 'acme' });
    const insp = await inspectExperienceVault(vaultRoot, { sourceId: 'acme' });
    const sessHash = insp.data.events[0]!.session_id_hash;

    // Take snapshot copy before live purge
    const snapParent = makePrivateHome();
    const snapVault = join(snapParent, 'snap-corrupt');
    cpSync(vaultRoot, snapVault, { recursive: true });
    if (process.platform !== 'win32') chmodSync(snapVault, 0o700);

    // Live purge succeeds on clean live vault
    await applyExperiencePurge(vaultRoot, { source_id: 'acme', session_id_hash: sessHash });

    // (a) Corrupt shard in restoredVaultRoot -> replay MUST fail closed (ok: false, deletions_after: 'unverified')
    writeFileSync(join(snapVault, shards[0]!.key), Buffer.from('not-valid-zstd-bytes'), { mode: 0o600 });
    const replayCorruptShard = await replayExperiencePurgeLedger({
      restoredVaultRoot: snapVault,
      mirrorPath: experiencePurgeLedgerPath(vaultRoot),
      mode: 'verify',
    });
    expect(replayCorruptShard.ok).toBe(false);
    expect(replayCorruptShard.deletions_after).toBe('unverified');
    expect(replayCorruptShard.post_snapshot_deletions_applied).toBe(false);

    // (b) Live applyExperiencePurge on corrupt shard MUST refuse to emit committed
    await expect(applyExperiencePurge(snapVault, { source_id: 'acme', session_id_hash: sessHash })).rejects.toMatchObject({
      code: 'experience_shard_corrupt',
    });
    const snapLedgerAfter = readExperiencePurgeLedger(experiencePurgeLedgerPath(snapVault));
    expect(snapLedgerAfter.state).toBe('ok');
    if (snapLedgerAfter.state !== 'ok') throw new Error('expected ok ledger');
    const lastIntent = [...snapLedgerAfter.lines].reverse().find((l) => l.kind === 'intent');
    expect(lastIntent).toBeDefined();
    const hasCommit = snapLedgerAfter.lines.some((l) => l.kind === 'committed' && l.request_id === lastIntent!.request_id);
    expect(hasCommit).toBe(false);

    // (c) Forked mirror at equal/higher epoch missing an in-snapshot intent MUST fail closed without overwriting snap ledger
    const forkHome = makePrivateHome();
    const forkVault = experienceVaultRoot(forkHome);
    await captureExperience({
      harness: 'openclaw',
      sourceId: 'acme',
      rawText: [
        JSON.stringify({ type: 'session', id: 'fork-s1', timestamp: '2026-12-08T10:00:00.000Z' }),
        JSON.stringify({ type: 'message', id: 'm1', timestamp: '2026-12-08T10:00:01.000Z', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: 'FORK_TEST' } }),
      ].join('\n') + '\n',
      requireOptIn: false,
      home: forkHome,
    });
    const forkSess = (await inspectExperienceVault(forkVault, { sourceId: 'acme' })).data.events[0]!.session_id_hash;
    const origPurge = await applyExperiencePurge(forkVault, { source_id: 'acme', session_id_hash: forkSess });
    const forkedMirror = join(forkHome, 'forked-mirror.jsonl');
    writeFileSync(forkedMirror, [
      JSON.stringify({ kind: 'intent', schema_version: 'experience-purge-ledger/v1', request_id: 'different-fork-req', source_id: 'acme', recorded_at: '2026-12-09T00:00:00.000Z', purge_epoch: 5, match: { source_id: 'acme', session_id_hash: 'f'.repeat(24) } }),
      JSON.stringify({ kind: 'committed', schema_version: 'experience-purge-ledger/v1', request_id: 'different-fork-req', recorded_at: '2026-12-09T00:00:01.000Z', shards_rewritten: 0, shards_deleted: 0, events_removed: 0 }),
    ].join('\n') + '\n', { mode: 0o600 });
    const forkRes = await replayExperiencePurgeLedger({ restoredVaultRoot: forkVault, mirrorPath: forkedMirror, mode: 'verify' });
    expect(forkRes.ok).toBe(false);
    expect(forkRes.code).toBe('experience_purge_mirror_corrupt');
    const preservedLedger = readFileSync(experiencePurgeLedgerPath(forkVault), 'utf8');
    expect(preservedLedger).toContain(origPurge.request_id);

    // (d) Corrupt pending-purges inside restoredVaultRoot MUST fail closed
    const pendHome = makePrivateHome();
    const pendVault = experienceVaultRoot(pendHome);
    await captureExperience({
      harness: 'openclaw',
      sourceId: 'acme',
      rawText: [
        JSON.stringify({ type: 'session', id: 'pend-s1', timestamp: '2026-12-08T10:00:00.000Z' }),
        JSON.stringify({ type: 'message', id: 'm1', timestamp: '2026-12-08T10:00:01.000Z', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: 'PEND_TEST' } }),
      ].join('\n') + '\n',
      requireOptIn: false,
      home: pendHome,
    });
    const cleanMirror = join(pendHome, 'clean-mirror.jsonl');
    writeFileSync(cleanMirror, '', { mode: 0o600 });
    mkdirSync(experiencePendingPurgesPath(pendVault), { recursive: true, mode: 0o700 });
    writeFileSync(join(experiencePendingPurgesPath(pendVault), '0001-bad.json'), '{broken-spool', { mode: 0o600 });
    const pendRes = await replayExperiencePurgeLedger({ restoredVaultRoot: pendVault, mirrorPath: cleanMirror, mode: 'verify' });
    expect(pendRes.ok).toBe(false);
    expect(pendRes.code).toBe('experience_purge_mirror_corrupt');
  });

  // Gate 6 (findExperienceMeta private storage, sourceId validation, symlink rejection)
  test('6. findExperienceMeta enforces private storage, sourceId validation, and symlink rejection', async () => {
    if (process.platform !== 'win32') {
      expect(() => findExperienceMeta('/tmp', {})).toThrow(StorageNotPrivateError);
    }
    const home = makePrivateHome();
    const vaultRoot = experienceVaultRoot(home);
    await captureExperience({
      harness: 'openclaw',
      sourceId: 'acme',
      rawText: [
        JSON.stringify({ type: 'session', id: 'meta-s1', timestamp: '2026-12-10T10:00:00.000Z' }),
        JSON.stringify({ type: 'message', id: 'm1', timestamp: '2026-12-10T10:00:01.000Z', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: 'ok' } }),
      ].join('\n') + '\n',
      requireOptIn: false,
      home,
    });
    expect(() => findExperienceMeta(vaultRoot, { sourceId: '../etc' })).toThrow();

    if (process.platform !== 'win32') {
      const outside = makePrivateHome();
      const outsideMeta = join(outside, 'fake.meta.json');
      writeFileSync(outsideMeta, JSON.stringify({ schema_version: 'observable-experience-meta/v1', source_id: 'acme', month: '2026-11', updated_at: '2026-12-10T00:00:00.000Z', entries: [] }), { mode: 0o600 });
      symlinkSync(outsideMeta, join(vaultRoot, 'acme', '_meta', '2026-11.meta.json'));
      expect(() => findExperienceMeta(vaultRoot, { sourceId: 'acme' })).toThrow(StorageNotPrivateError);
    }
  });

  // Gate 7 (oversize input guard without full readFileSync + hook skips oversize)
  test('7. captureExperience and Stop hook refuse/skip files above TRANSCRIPT_HARD_CAP_BYTES without unbounded reads', async () => {
    const home = makePrivateHome();
    const cfgDir = join(home, '.gbrain');
    mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(cfgDir, 'config.json'), JSON.stringify({ version: 1, engine: 'pglite', experience: { capture: { enabled: true } } }), { mode: 0o600 });
    const hugePath = join(home, 'huge-rollout.jsonl');
    writeFileSync(hugePath, '', { mode: 0o600 });
    truncateSync(hugePath, TRANSCRIPT_HARD_CAP_BYTES + 4096);

    await expect(captureExperience({
      harness: 'codex',
      sourceId: 'acme',
      inputPath: hugePath,
      requireOptIn: false,
      home: cfgDir,
    })).rejects.toMatchObject({ code: 'invalid_params' });

    // Stop hook also skips oversize cleanly BEFORE source resolution or captureExperience
    const freshHome = makePrivateHome();
    const freshCfgDir = join(freshHome, '.gbrain');
    mkdirSync(freshCfgDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(freshCfgDir, 'config.json'), JSON.stringify({ version: 1, engine: 'pglite', experience: { capture: { enabled: true } } }), { mode: 0o600 });
    let resolvedSource = false;
    await withEnv({ HOME: freshHome, GBRAIN_HOME: freshHome, GBRAIN_SOURCE: undefined }, async () => {
      await runStopExperienceWakeup(
        { transcript_path: hugePath },
        { harness: 'codex', transcriptRoot: home, env: { HOME: freshHome, GBRAIN_HOME: freshHome }, resolveSource: async () => { resolvedSource = true; return 'acme'; } },
      );
      expect(resolvedSource).toBe(false);
      expect(existsSync(experienceVaultRoot(freshCfgDir))).toBe(false);
    });
  });

  // Gate 8 (owner stdio _meta.progressToken/session_id allowed, _meta.guest refused, unbound remote fails closed even with explicit source_id)
  test('8. assertExperienceLocalAccess allows owner stdio _meta.progressToken/session_id while refusing _meta.guest and unbound source_id', async () => {
    const home = makePrivateHome();
    const cfgHome = join(home, '.gbrain');
    mkdirSync(cfgHome, { recursive: true, mode: 0o700 });
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const engine = await connectTemplateBrain(join(home, 'pglite'));
      try {
        await captureExperience({
          harness: 'openclaw',
          sourceId: 'secret-src',
          rawText: [
            JSON.stringify({ type: 'session', id: 's-scope', timestamp: '2026-12-10T10:00:00.000Z' }),
            JSON.stringify({ type: 'message', id: 'm1', timestamp: '2026-12-10T10:00:01.000Z', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: 'SCOPED' } }),
          ].join('\n') + '\n',
          requireOptIn: false,
          home: cfgHome,
        });

        await expect(assertExperienceLocalAccess({
          remote: true,
          transport: 'stdio',
          sourceId: 'default',
          engine,
          config: { engine: 'pglite' },
          logger: noopLogger,
          dryRun: false,
          guestChannels: { requestMeta: { progressToken: 'p1', session_id: 's1' } },
        }, 'experience_find')).resolves.toBeUndefined();

        await expect(assertExperienceLocalAccess({
          remote: true,
          transport: 'stdio',
          sourceId: 'default',
          engine,
          config: { engine: 'pglite' },
          logger: noopLogger,
          dryRun: false,
          guestChannels: { requestMeta: { guest: { sender_label: 'g', group: 'grp' } } },
        }, 'experience_find')).rejects.toMatchObject({ code: 'experience_local_only' });

        // Unbound non-CLI caller (runtime sourceId: undefined) passing explicit source_id MUST fail closed (0 results)
        const unbound = await operationsByName.experience_find!.handler({
          remote: true,
          transport: 'stdio',
          engine,
          config: { engine: 'pglite' },
          logger: noopLogger,
          dryRun: false,
        } as unknown as OperationContext, { source_id: 'secret-src' }) as { data: { total: number } };
        expect(unbound.data.total).toBe(0);
      } finally {
        await engine.disconnect();
      }
    });
  }, 60_000);

  // Gate 9 (reveal_secret, synthesize, memory_recall, retrieval ops, CLI secrets/creds/synthesize)
  test('9. isGbrainReadTool catches reveal_secret, synthesize, memory_recall, retrieval ops, and CLI secrets/creds and drops secret bodies', () => {
    for (const name of [
      'mcp__gbrain__reveal_secret',
      'mcp__gbrain__synthesize',
      'mcp__gbrain__memory_recall',
      'mcp__gbrain__learned',
      'mcp__gbrain__at_risk',
      'mcp__gbrain__household_due',
      'mcp__gbrain__check_claims',
      'mcp__gbrain__ontology_get',
      'mcp__gbrain__ontology_conflicts',
      'mcp__gbrain__quarantine_list',
      'mcp__gbrain__wanted_pages',
      'mcp__gbrain__extraction_pending',
      'mcp__gbrain__rank_entities',
      'mcp__gbrain__get_calibration_profile',
      'mcp__gbrain__get_ingest_log',
      'mcp__gbrain__get_agent_job',
      'mcp__gbrain__code_callers',
      'mcp__gbrain__code_callees',
      'mcp__gbrain__code_def',
      'mcp__gbrain__code_refs',
      'mcp__gbrain__code_blast',
      'mcp__gbrain__code_flow',
    ]) {
      expect(isGbrainReadTool(name), name).toBe(true);
    }
    expect(isGbrainReadTool('Bash', { command: 'gbrain secrets reveal ss_0123456789ab' })).toBe(true);
    expect(isGbrainReadTool('Bash', { command: 'gbrain creds get my-key' })).toBe(true);
    expect(isGbrainReadTool('Bash', { command: 'gbrain synthesize "topic"' })).toBe(true);

    // reveal_secret tool_result body is unconditionally dropped with dedicated redacted_reason
    const res = redactObservableBatch({
      harness: 'openclaw',
      sourceId: 'acme',
      hashSession: () => '0'.repeat(24),
      deriveEventId: (d) => d.dedupKey,
      records: [{
        kind: 'tool_result',
        timestamp: '2026-12-12T10:00:00.000Z',
        raw_session_id: 's1',
        tool_name: 'mcp__gbrain__reveal_secret',
        raw_stdout: JSON.stringify({ id: 'ss_1', value: 'PLAIN_REVEALED_SECRET_VALUE_999' }),
      }],
    });
    expect(JSON.stringify(res.events)).not.toContain('PLAIN_REVEALED_SECRET_VALUE_999');
    expect(res.events[0]?.citation_stub?.redacted_reason).toBe('secret_reveal_redacted');
  });

  // Gate 10 (tampered bundle metadata fields, object keys, deep quarantine json_path)
  test('10. tampered bundle metadata fields, object keys, and deep quarantine paths never persist unredacted strings', () => {
    const keySecret = 'sk-ant-api03-' + 'K'.repeat(40);
    let deepObj: Record<string, unknown> = { leaf: 'DEEP_LEAF' };
    for (let i = 0; i <= REDACT_MAX_DEPTH + 3; i++) deepObj = { ['SECRET_DEEP_KEY_' + i]: deepObj };

    const res = redactObservableBatch({
      harness: 'capy',
      sourceId: 'default',
      hashSession: () => '0'.repeat(24),
      deriveEventId: (d) => d.dedupKey,
      records: [
        {
          kind: 'gap_marker',
          timestamp: '2026-12-14T00:00:00.000Z',
          raw_session_id: 's1',
          usage: { leak: 'SECRET_A' } as any,
          missing_markers: ['SECRET_B'],
          gap_reason: 'SECRET_C' as any,
          gap_meta: { obj: { leak: 'SECRET_D' } } as any,
        },
        {
          kind: 'tool_call',
          timestamp: '2026-12-14T00:00:01.000Z',
          raw_session_id: 's1',
          tool_name: 'bash',
          raw_input: { ['key_' + keySecret]: 'ok' },
        },
        {
          kind: 'tool_call',
          timestamp: '2026-12-14T00:00:02.000Z',
          raw_session_id: 's1',
          tool_name: 'bash',
          raw_input: deepObj,
        },
      ],
    });
    const s = JSON.stringify(res.events);
    for (const m of ['SECRET_A', 'SECRET_B', 'SECRET_C', 'SECRET_D', keySecret, 'SECRET_DEEP_KEY_']) {
      expect(s).not.toContain(m);
    }
  });

  // Gate 11 (DB citation purge writes tombstone even when empty + blocks delayed capture + never writes spool inside non-private dir)
  test('11. DB citation purge writes tombstone when empty, blocks delayed capture, and never writes spool into non-private path', async () => {
    const home = makePrivateHome();
    const vaultRoot = experienceVaultRoot(home);
    // Initialize vault without any citation shards yet
    await captureExperience({
      harness: 'openclaw',
      sourceId: 'default',
      rawText: [
        JSON.stringify({ type: 'session', id: 'init-s', timestamp: '2026-12-10T10:00:00.000Z' }),
        JSON.stringify({ type: 'message', id: 'm0', timestamp: '2026-12-10T10:00:01.000Z', message: { role: 'toolResult', toolCallId: 'c0', toolName: 'bash', content: 'init' } }),
      ].join('\n') + '\n',
      requireOptIn: false,
      home,
    });

    // Tuesday delete --purge happens BEFORE delayed session capture arrives
    const receipt = await purgeExperienceCitationsForDbMutation({
      sourceId: 'default',
      slug: 'people/delayed-target',
      beforeTs: '2026-12-12T12:00:00.000Z',
    }, home);
    expect(receipt).not.toBeNull();
    expect(readExperiencePurgeLedger(experiencePurgeLedgerPath(vaultRoot)).state).toBe('ok');

    // Delayed session that read people/delayed-target on Monday is captured after delete -> MUST write 0 citation events!
    await captureExperience({
      harness: 'openclaw',
      sourceId: 'default',
      rawText: makeOpenClawCiteLog('delayed-mon', '2026-12-11T10:00:00.000Z', 'people/delayed-target'),
      requireOptIn: false,
      home,
    });
    const afterDelayed = await inspectExperienceVault(vaultRoot, { sourceId: 'default' });
    expect(afterDelayed.data.events.some((e) => e.citation_stub?.slug === 'people/delayed-target')).toBe(false);

    // Rejected non-private path MUST NEVER have pending-purges/ created inside it
    if (process.platform !== 'win32') {
      const badHome = makePrivateHome();
      const badVault = experienceVaultRoot(badHome);
      mkdirSync(badVault, { recursive: true, mode: 0o777 });
      chmodSync(badVault, 0o777);
      try {
        await purgeExperienceCitationsForDbMutation({ sourceId: 'default', slug: 'people/never-spool' }, badHome);
      } catch {
        // StorageNotPrivateError expected
      }
      expect(existsSync(experiencePendingPurgesPath(badVault))).toBe(false);
      expect(hasPendingExperiencePurges(badVault)).toBe(false);
    }
  });

  // Gate 12 (local_experience notice uses _meta.gbrain_notices and never leaks across sources or to restricted stdio callers)
  test('12. local_experience notice uses _meta.gbrain_notices and never leaks across sources or to restricted stdio callers', async () => {
    const home = makePrivateHome();
    const cfgHome = join(home, '.gbrain');
    mkdirSync(cfgHome, { recursive: true, mode: 0o700 });
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const engine = await connectTemplateBrain(join(home, 'pglite'));
      try {
        await captureExperience({
          harness: 'openclaw',
          sourceId: 'source-a',
          rawText: [
            JSON.stringify({ type: 'session', id: 'n-sess-a', timestamp: '2026-12-12T10:00:00.000Z' }),
            JSON.stringify({ type: 'message', id: 'm1', timestamp: '2026-12-12T10:00:01.000Z', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: 'ok' } }),
          ].join('\n') + '\n',
          requireOptIn: false,
          home: cfgHome,
        });

        const hasLocalExp = (res: Awaited<ReturnType<typeof dispatchToolCall>>): boolean => {
          const meta = (res as { _meta?: { gbrain_notices?: Array<{ code: string }> } })._meta;
          const inMeta = Boolean(meta?.gbrain_notices?.some((n) => n.code === 'local_experience'));
          const inText = res.content.some((c) => c.text.includes('local_experience'));
          return inMeta || inText;
        };

        // Positive: owner stdio core search scoped to source-a (which has 1 shard) gets _meta.gbrain_notices local_experience
        const okRes = await dispatchToolCall(engine, 'search', { query: 'recent session transcripts' }, {
          remote: true,
          transport: 'stdio',
          surface: 'core',
          sourceId: 'source-a',
          includeMeta: true,
        });
        const okMeta = (okRes as { _meta?: { gbrain_notices?: Array<{ code: string }> } })._meta;
        expect(okMeta?.gbrain_notices?.some((n) => n.code === 'local_experience')).toBe(true);

        // Negative 1: sourceId: 'default' (0 shards) MUST NOT see source-a shards
        const defRes = await dispatchToolCall(engine, 'search', { query: 'recent session transcripts' }, {
          remote: true,
          transport: 'stdio',
          surface: 'core',
          sourceId: 'default',
          includeMeta: true,
        });
        expect(hasLocalExp(defRes)).toBe(false);

        // Negative 2: non-owner stdioMember MUST NOT see local_experience
        const memRes = await dispatchToolCall(engine, 'search', { query: 'recent session transcripts' }, {
          remote: true,
          transport: 'stdio',
          surface: 'core',
          sourceId: 'source-a',
          stdioMember: 'non-owner-member',
          includeMeta: true,
        });
        expect(hasLocalExp(memRes)).toBe(false);

        // Negative 3: guestChannels MUST NOT see local_experience
        const guestRes = await dispatchToolCall(engine, 'search', { query: 'recent session transcripts' }, {
          remote: true,
          transport: 'stdio',
          surface: 'core',
          sourceId: 'source-a',
          guest: { header: 'guest-1' },
          includeMeta: true,
        });
        expect(hasLocalExp(guestRes)).toBe(false);

        // Negative 4: viaSubagent OperationContext MUST NOT see local_experience
        const subNotices: Notice[] = [];
        await maybeLocalExperienceNotice(
          subNotices,
          'search',
          { query: 'recent session transcripts' },
          { results: [] },
          { engine, config: { engine: 'pglite' }, dryRun: false, remote: true, transport: 'stdio', sourceId: 'source-a', viaSubagent: true, logger: noopLogger },
          false,
          'stdio',
        );
        expect(subNotices.some((n) => n.code === 'local_experience')).toBe(false);

        // Negative 5: narrowed withCallerAccess (audience / actor / labelledOnly) MUST NOT see local_experience
        const narNotices: Notice[] = [];
        await withCallerAccess({ audience: ['team'] }, () =>
          maybeLocalExperienceNotice(
            narNotices,
            'search',
            { query: 'recent session transcripts' },
            { results: [] },
            { engine, config: { engine: 'pglite' }, dryRun: false, remote: true, transport: 'stdio', sourceId: 'source-a', logger: noopLogger },
            false,
            'stdio',
          ),
        );
        expect(narNotices.some((n) => n.code === 'local_experience')).toBe(false);
      } finally {
        await engine.disconnect();
      }
    });
  }, 60_000);

  // Gate 13 (scratch homes live in tmpdir() and unresolved hooks never inherit ambient $HOME/.gbrain-source)
  test('13. scratch homes live under tmpdir() and unresolved Stop hook ignores ambient $HOME/.gbrain-source', async () => {
    const h = makePrivateHome();
    expect(h.startsWith(tmpdir())).toBe(true);
    const cfg = join(h, '.gbrain');
    mkdirSync(cfg, { recursive: true, mode: 0o700 });
    writeFileSync(join(cfg, 'config.json'), JSON.stringify({ version: 1, engine: 'pglite', experience: { capture: { enabled: true } } }), { mode: 0o600 });
    writeFileSync(join(h, '.gbrain-source'), 'ambient-home-source\n', { mode: 0o600 });
    const unrelatedDir = makePrivateHome();
    const transcriptFile = join(unrelatedDir, 'sess.jsonl');
    writeFileSync(transcriptFile, JSON.stringify({ type: 'assistant', sessionId: 'g13', timestamp: '2026-12-12T10:00:00Z', message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] } }) + '\n', { mode: 0o600 });
    await withEnv({ HOME: h, GBRAIN_HOME: h, GBRAIN_SOURCE: undefined }, async () => {
      const rc = await runHook(['stop'], {
        spawnBackupCheck: () => {},
        spawnPush: () => {},
        write: () => {},
        stdin: JSON.stringify({ session_id: 'g13', transcript_path: transcriptFile, cwd: unrelatedDir }),
        transcriptRoot: unrelatedDir,
        cwd: unrelatedDir,
        env: { HOME: h, GBRAIN_HOME: h },
      });
      expect(rc).toBe(0);
      expect(findExperienceMeta(experienceVaultRoot(cfg)).data.total).toBe(0);
    });
  });

  // Live PGLite DB citation-purge hooks for forget, purge_fact, and purge_deleted_pages (expireRecordedTombstones)
  test('14. live DB forget, purge_fact, and purge_deleted_pages all scrub matching experience citations', async () => {
    const home = makePrivateHome();
    const cfgHome = join(home, '.gbrain');
    mkdirSync(cfgHome, { recursive: true, mode: 0o700 });
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const dbDir = join(home, 'pglite-hooks');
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
        const makeCiteLog = (sess: string, slug: string) => [
          JSON.stringify({ type: 'session', id: sess, timestamp: '2026-12-10T10:00:00.000Z' }),
          JSON.stringify({
            type: 'message',
            id: 'm-' + sess,
            timestamp: '2026-12-10T10:00:01.000Z',
            message: {
              role: 'toolResult',
              toolCallId: 'c-' + sess,
              toolName: 'mcp__gbrain__get_page',
              content: JSON.stringify({ slug, source_id: 'default', content_hash: 'h-' + sess, body: 'NEVER_STORED' }),
            },
          }),
        ].join('\n') + '\n';

        // (a) Soft-delete + expireRecordedTombstones via purgeDeletedPagesCoordinated
        const delCreated = await operationsByName.put_page!.handler(ctx, {
          slug: 'people/expired-target',
          title: 'Expired Target',
          type: 'person',
          content: 'Page scheduled for tombstone expiry.',
          source_id: 'default',
        }) as { revision?: string };
        await captureExperience({
          harness: 'openclaw',
          sourceId: 'default',
          rawText: makeCiteLog('exp-del-1', 'people/expired-target'),
          requireOptIn: false,
          home: cfgHome,
        });
        await operationsByName.delete_page!.handler(ctx, {
          slug: 'people/expired-target',
          source_id: 'default',
          ...(delCreated.revision ? { expected_revision: delCreated.revision } : {}),
        });
        // Age the soft-delete timestamp past 72h so expireRecordedTombstones executes it.
        await engine.executeRaw(
          "UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE source_id = $1 AND slug = $2",
          ['default', 'people/expired-target'],
        );
        const expired = await purgeDeletedPagesCoordinated(engine, 72);
        expect(expired.slugs).toContain('people/expired-target');
        const afterExpire = await inspectExperienceVault(experienceVaultRoot(cfgHome), { sourceId: 'default' });
        expect(afterExpire.data.events.some((e) => e.citation_stub?.slug === 'people/expired-target')).toBe(false);

        // (b) Live remember + forget on entity subject scrubs subject citations
        await operationsByName.put_page!.handler(ctx, {
          slug: 'people/forget-subject',
          title: 'Forget Subject',
          type: 'person',
          content: 'Entity page for forget hook check.',
          source_id: 'default',
        });
        const remForget = await operationsByName.remember!.handler(ctx, {
          fact: 'Prefers deterministic replay verification',
          entity: 'people/forget-subject',
          provenance: 'synthetic test 2026-12-12',
          source_id: 'default',
        }) as { id?: string; fact_id?: string };
        const forgetId = remForget.id ?? remForget.fact_id;
        expect(forgetId).toBeTruthy();
        await captureExperience({
          harness: 'openclaw',
          sourceId: 'default',
          rawText: makeCiteLog('exp-forget-1', 'people/forget-subject'),
          requireOptIn: false,
          home: cfgHome,
        });
        await operationsByName.forget!.handler(ctx, {
          id: forgetId!,
          reason: 'synthetic test withdrawal',
          source_id: 'default',
        });
        const afterForget = await inspectExperienceVault(experienceVaultRoot(cfgHome), { sourceId: 'default' });
        expect(afterForget.data.events.some((e) => e.citation_stub?.slug === 'people/forget-subject')).toBe(false);

        // (c) Live remember + purge_fact scrubs subject citations
        await operationsByName.put_page!.handler(ctx, {
          slug: 'people/purge-fact-subject',
          title: 'Purge Fact Subject',
          type: 'person',
          content: 'Entity page for purge_fact hook check.',
          source_id: 'default',
        });
        const remPurge = await operationsByName.remember!.handler(ctx, {
          fact: 'Uses synthetic vault encryption marker alpha-99',
          entity: 'people/purge-fact-subject',
          provenance: 'synthetic test 2026-12-12',
          source_id: 'default',
        }) as { id?: string; fact_id?: string };
        const purgeId = remPurge.id ?? remPurge.fact_id;
        expect(purgeId).toBeTruthy();
        await captureExperience({
          harness: 'openclaw',
          sourceId: 'default',
          rawText: makeCiteLog('exp-pf-1', 'people/purge-fact-subject'),
          requireOptIn: false,
          home: cfgHome,
        });
        const dryPlan = await operationsByName.purge_fact!.handler(ctx, {
          id: purgeId!,
          source_id: 'default',
          dry_run: true,
        }) as { confirm_token?: string };
        const confirmTok = dryPlan.confirm_token;
        expect(confirmTok).toBeTruthy();
        await operationsByName.purge_fact!.handler(ctx, {
          id: purgeId!,
          source_id: 'default',
          ...(confirmTok ? { confirm: confirmTok } : {}),
        });
        const afterPurgeFact = await inspectExperienceVault(experienceVaultRoot(cfgHome), { sourceId: 'default' });
        expect(afterPurgeFact.data.events.some((e) => e.citation_stub?.slug === 'people/purge-fact-subject')).toBe(false);
      } finally {
        await engine.disconnect();
      }
    });
  }, 60_000);

  // Redaction edge cases: cross-event EchoDictionary, literal __pendingRef object, node_limit_exceeded, PRE_REDACTION_FIELD_CAP_BYTES, and corrupt ledger blocking cached cursor
  test('15. EchoDictionary cross-event scrubbing, literal __pendingRef preservation, node/field caps, and corrupt ledger vs cursor fast-path', async () => {
    const customSecret = ['my', 'super', 'secret', 'ephemeral', 'token', '8842', 'xyz'].join('_');
    const echoRes = redactObservableBatch({
      harness: 'openclaw',
      sourceId: 'acme',
      hashSession: () => '0'.repeat(24),
      deriveEventId: (d) => d.dedupKey,
      records: [
        {
          kind: 'tool_call',
          timestamp: '2026-12-12T10:00:00.000Z',
          raw_session_id: 's-echo',
          tool_name: 'bash',
          raw_input: {
            api_token: customSecret,
            literal_marker: { __pendingRef: 42 },
          },
        },
        {
          kind: 'tool_result',
          timestamp: '2026-12-12T10:00:01.000Z',
          raw_session_id: 's-echo',
          tool_name: 'bash',
          raw_stdout: 'Echoed bare token without key context: ' + customSecret,
        },
      ],
    });
    expect(echoRes.quarantined.length).toBe(0);
    // Literal { __pendingRef: 42 } must stay untouched (not stripped or treated as internal sentinel)
    expect((echoRes.events[0]!.sanitized_input as Record<string, unknown>).literal_marker).toEqual({ __pendingRef: 42 });
    // Bare echoed secret in event 2 MUST be scrubbed by Pass-2 EchoDictionary
    expect(echoRes.events[1]!.bounded_stdout).not.toContain(customSecret);
    expect(echoRes.events[1]!.bounded_stdout).toContain('<REDACTED:');

    // node_limit_exceeded quarantine (> REDACT_MAX_NODES array elements)
    const manyNodes = Array.from({ length: REDACT_MAX_NODES + 50 }, (_, i) => i);
    const nodeRes = redactObservableBatch({
      harness: 'openclaw',
      sourceId: 'acme',
      hashSession: () => '0'.repeat(24),
      deriveEventId: (d) => d.dedupKey,
      records: [{
        kind: 'tool_call',
        timestamp: '2026-12-12T10:00:02.000Z',
        raw_session_id: 's-nodes',
        tool_name: 'bash',
        raw_input: { items: manyNodes },
      }],
    });
    expect(nodeRes.quarantined.length).toBe(1);
    expect(nodeRes.quarantined[0]!.rule_id).toBe('node_limit_exceeded');

    // PRE_REDACTION_FIELD_CAP_BYTES truncation marks truncated + original_bytes
    const oversizedField = 'a'.repeat(PRE_REDACTION_FIELD_CAP_BYTES + 4096);
    const preCapRes = redactObservableBatch({
      harness: 'openclaw',
      sourceId: 'acme',
      hashSession: () => '0'.repeat(24),
      deriveEventId: (d) => d.dedupKey,
      records: [{
        kind: 'tool_result',
        timestamp: '2026-12-12T10:00:03.000Z',
        raw_session_id: 's-precap',
        tool_name: 'bash',
        raw_stdout: oversizedField,
      }],
    });
    expect(preCapRes.events[0]!.truncated).toBe(true);
    expect(preCapRes.events[0]!.original_bytes).toBeGreaterThan(PRE_REDACTION_FIELD_CAP_BYTES);

    // Corrupt purge ledger MUST fail closed even when inputPath matches an already-cached capture cursor
    const home = makePrivateHome();
    const vaultRoot = experienceVaultRoot(home);
    const inputPath = join(home, 'cursor-corrupt.jsonl');
    writeFileSync(inputPath, [
      JSON.stringify({ type: 'session', id: 'cur-1', timestamp: '2026-12-12T10:00:00.000Z' }),
      JSON.stringify({ type: 'message', id: 'cm1', timestamp: '2026-12-12T10:00:01.000Z', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: 'OK' } }),
    ].join('\n') + '\n', { mode: 0o600 });
    await captureExperience({ harness: 'openclaw', sourceId: 'acme', inputPath, requireOptIn: false, home });
    writeFileSync(experiencePurgeLedgerPath(vaultRoot), '{corrupt-ledger-line\n', { mode: 0o600 });
    await expect(
      captureExperience({ harness: 'openclaw', sourceId: 'acme', inputPath, requireOptIn: false, home }),
    ).rejects.toMatchObject({ code: 'experience_purge_mirror_corrupt' });
  });

  test('16. Pass-1 security fixes: imported event_id hashing, cross-source CLI citations, capy role:tool inheritance, EchoDictionary seeding, and JSON unicode/wrapper/code bypasses', async () => {
    const home = makePrivateHome();
    const vaultRoot = experienceVaultRoot(home);

    // 16a. Credential-bearing imported event_id is hashed into opaque dedup_key and event_id
    const credWord = ['pass', 'word'].join('') + '=' + ['Example', 'Secret', '42'].join('');
    const bundleNdjson = [
      JSON.stringify({ schema_version: 'observable-experience-bundle/v1', harness: 'capy', source_id: 'acme', exported_at: '2026-12-12T10:00:00.000Z', event_count: 1 }),
      JSON.stringify({
        schema_version: 'observable-experience/v1',
        event_id: credWord,
        source_id: 'acme',
        harness: 'capy',
        session_id_hash: 'a'.repeat(24),
        seq: 0,
        timestamp: '2026-12-12T10:00:01.000Z',
        rotation_generation: 0,
        dedup_key: credWord,
        kind: 'assistant_message',
        text: 'Completed check',
        missing_markers: [],
        redaction: { version: 'v1', rules_applied: [], count: 0 },
      }),
    ].join('\n') + '\n';
    await captureExperience({ harness: 'capy', sourceId: 'acme', rawText: bundleNdjson, requireOptIn: false, home });
    const imp = await inspectExperienceVault(vaultRoot, { sourceId: 'acme' });
    expect(JSON.stringify(imp.data.events)).not.toContain(credWord);

    // 16b. Plain-text CLI cross-source citation attributes source-b and purges when source-b forgets the slug
    const crossHome = makePrivateHome();
    const crossVault = experienceVaultRoot(crossHome);
    const crossRaw = [
      JSON.stringify({ type: 'session', id: 'cross-cli-1', timestamp: '2026-12-12T10:00:00.000Z' }),
      JSON.stringify({
        type: 'message',
        id: 'm1',
        timestamp: '2026-12-12T10:00:01.000Z',
        message: { role: 'assistant', content: [{ type: 'toolCall', id: 'tc-cross', name: 'bash', arguments: { command: 'gbrain --source source-b get people/alice-example' } }] },
      }),
      JSON.stringify({
        type: 'message',
        id: 'm2',
        timestamp: '2026-12-12T10:00:02.000Z',
        message: { role: 'toolResult', toolCallId: 'tc-cross', toolName: 'bash', content: '# Alice Example\nPrivate plain markdown body' },
      }),
    ].join('\n') + '\n';
    await captureExperience({ harness: 'openclaw', sourceId: 'source-a', rawText: crossRaw, requireOptIn: false, home: crossHome });
    const beforeCross = await inspectExperienceVault(crossVault, { sourceId: 'source-a' });
    const citeEv = beforeCross.data.events.find((e) => e.kind === 'tool_result');
    expect(citeEv?.citation_stub?.slug).toBe('people/alice-example');
    expect(citeEv?.citation_stub?.source_id).toBe('source-b');
    expect(citeEv?.bounded_stdout).toBeUndefined();
    await purgeExperienceCitationsForDbMutation({ sourceId: 'source-b', slug: 'people/alice-example' }, crossHome);
    const afterCross = await inspectExperienceVault(crossVault, { sourceId: 'source-a' });
    expect(afterCross.data.events.some((e) => e.citation_stub?.slug === 'people/alice-example')).toBe(false);

    // 16c. Capy standalone role:'tool' without tool_name inherits linked reveal_secret and seeds EchoDictionary
    const revealedPhrase = ['alpha', 'passphrase', '998877', 'zebra'].join('_');
    const capyThread = {
      id: 'th-reveal',
      messages: [
        {
          role: 'assistant',
          timestamp: '2026-12-12T11:00:00.000Z',
          tools: [{ id: 'c-rev', name: 'mcp__gbrain__reveal_secret', input: { name: 'prod' }, subagent_path: '2.1', sender_relation: 'subagent' }],
        },
        { role: 'tool', timestamp: '2026-12-12T11:00:01.000Z', tool_call_id: 'c-rev', output: JSON.stringify({ value: revealedPhrase }) },
        { role: 'assistant', timestamp: '2026-12-12T11:00:02.000Z', text: 'Using revealed value ' + revealedPhrase + ' now' },
      ],
    };
    const extracted = extractCapyThreadRecords(capyThread);
    const redCapy = redactObservableBatch({
      harness: 'capy',
      sourceId: 'acme',
      records: extracted.records,
      hashSession: () => 'b'.repeat(24),
      deriveEventId: (d) => d.dedupKey,
    });
    expect(JSON.stringify(redCapy.events)).not.toContain(revealedPhrase);
    expect(redCapy.events.find((e) => e.kind === 'tool_result')?.citation_stub?.redacted_reason).toBe('secret_reveal_redacted');

    // 16d. Dropped user_message and sensitive_key composite values seed EchoDictionary
    const userSecret = ['staging', 'pw', '445566', 'internal'].join('_');
    const innerTok = ['opaque', 'bearer', '77665544'].join('_');
    const seedRes = redactObservableBatch({
      harness: 'openclaw',
      sourceId: 'acme',
      capturePromptSummary: false,
      hashSession: () => 'c'.repeat(24),
      deriveEventId: (d) => d.dedupKey,
      records: [
        { kind: 'user_message', timestamp: '2026-12-12T11:01:00.000Z', raw_session_id: 's-u', text: 'password=' + userSecret },
        { kind: 'tool_call', timestamp: '2026-12-12T11:01:01.000Z', raw_session_id: 's-u', tool_name: 'bash', raw_input: { authorization: 'Bearer ' + innerTok } },
        { kind: 'assistant_message', timestamp: '2026-12-12T11:01:02.000Z', raw_session_id: 's-u', text: 'Echo ' + userSecret + ' and ' + innerTok },
      ],
    });
    const finalMsg = seedRes.events.find((e) => e.kind === 'assistant_message')?.text ?? '';
    expect(finalMsg).not.toContain(userSecret);
    expect(finalMsg).not.toContain(innerTok);

    // 16e. JSON unicode escapes, u0026 presigned URL, raw @ in s3:// userinfo, gap_meta sensitive pin, token in stub source_id
    const uniSecret = ['sk', 'ant', 'api03', 'U'.repeat(32)].join('-');
    const uniEncoded = uniSecret.replaceAll('-', '\\u002d');
    const fakeGbrainTok = 'gbrain_at_' + '9'.repeat(64);
    const sigVal = 'DeadBeefSig1234567890';
    const edgeRes = redactObservableBatch({
      harness: 'openclaw',
      sourceId: 'acme',
      hashSession: () => 'd'.repeat(24),
      deriveEventId: (d) => d.dedupKey,
      records: [
        {
          kind: 'tool_result',
          timestamp: '2026-12-12T11:02:00.000Z',
          raw_session_id: 's-edge',
          tool_name: 'bash',
          raw_stdout: [
            '{"key":"' + uniEncoded + '"}',
            '{"url":"https://s3.example/obj?a=1\\u0026X-Amz-Signature=' + sigVal + '"}',
            's3://alice:my@at@pass@bucket.example/path',
          ].join('\n'),
        },
        {
          kind: 'tool_result',
          timestamp: '2026-12-12T11:02:01.000Z',
          raw_session_id: 's-edge',
          tool_name: 'bash',
          raw_stdout: 'Bare echo ' + sigVal,
        },
        {
          kind: 'gap_marker',
          timestamp: '2026-12-12T11:02:02.000Z',
          raw_session_id: 's-edge',
          gap_reason: 'size_cap',
          gap_meta: { password: 'plain-gap-password', pin: 987654 },
        },
        {
          kind: 'tool_result',
          timestamp: '2026-12-12T11:02:03.000Z',
          raw_session_id: 's-edge',
          tool_name: 'mcp__gbrain__get_page',
          citation_stub: { slug: 'people/a', source_id: fakeGbrainTok, content_hash: null, chunk_id: null, redacted_reason: 'brain_memory_reference_only' },
        },
      ],
    });
    const edgeJson = JSON.stringify(edgeRes.events);
    expect(edgeJson).not.toContain(uniSecret);
    expect(edgeJson).not.toContain(uniEncoded);
    expect(edgeJson).not.toContain(sigVal);
    expect(edgeJson).not.toContain('my@at@pass');
    expect(edgeJson).not.toContain('plain-gap-password');
    expect(edgeJson).not.toContain('987654');
    expect(edgeJson).not.toContain(fakeGbrainTok);

    // 16f. Shell wrappers, op.cliHints, JSON-stringified tool inputs, and rawInput.code detection
    expect(isGbrainSecretRevealTool('bash', { command: 'bash -o pipefail -c "gbrain secrets reveal prod"' })).toBe(true);
    expect(isGbrainSecretRevealTool('bash', { command: 'bun --no-env-file src/cli.ts secrets get prod' })).toBe(true);
    expect(isGbrainSecretRevealTool('bash', { command: '(gbrain creds show prod)' })).toBe(true);
    expect(isGbrainSecretRevealTool('bash', { command: 'eval "gbrain secrets reveal prod"' })).toBe(true);
    expect(isGbrainSecretRevealTool('bash', JSON.stringify({ command: 'gbrain secrets get prod' }))).toBe(true);
    expect(isGbrainReadTool('bash', { command: '2>&1 gbrain history people/alice-example' })).toBe(true);
    expect(isGbrainReadTool('bash', { command: 'echo ok & gbrain orient' })).toBe(true);
    expect(isGbrainReadTool('execute', { code: 'await tools["gbrain-io"].get_page({ slug: "people/alice" })' })).toBe(true);
    expect(isGbrainReadTool('bash', JSON.stringify({ command: 'gbrain get secret/page' }))).toBe(true);

    // 16g. debug-trace scrubs Cookie, presigned URLs, and gbrain-rk-v*
    const traceHome = makePrivateHome();
    const rk = 'gbrain-rk-v1-' + 'R'.repeat(32);
    const tracePath = writeRedactedDebugTrace({
      command: 'test',
      code: 'internal_error',
      error: new Error('Cookie: sid=mysecretcookie1234567890\nhttps://x.test/f?X-Amz-Signature=' + sigVal + '\n' + rk),
      home: traceHome,
    }, { GBRAIN_DEBUG_TRACE: '1' });
    expect(tracePath).not.toBeNull();
    const traceBody = readFileSync(tracePath!, 'utf8');
    expect(traceBody).not.toContain('mysecretcookie1234567890');
    expect(traceBody).not.toContain(sigVal);
    expect(traceBody).not.toContain(rk);
  });

  test('17. Pass-1 purge/timestamp/replay/scope/readiness hardening: symlinked purge-events.jsonl, invalid recorded_at, self-mirror refusal, orphan recovery, __all__ & roomDeclared, readiness scope', async () => {
    // 17a. parseExperienceTimestampMs returns null (never NaN) and rejects invalid recorded_at in purge ledger
    expect(parseExperienceTimestampMs('not-a-timestamp')).toBeNull();
    const home = makePrivateHome();
    const vaultRoot = experienceVaultRoot(home);
    mkdirSync(vaultRoot, { recursive: true, mode: 0o700 });
    const badRecordedLedger = experiencePurgeLedgerPath(vaultRoot);
    writeFileSync(badRecordedLedger, JSON.stringify({
      kind: 'committed',
      schema_version: 'experience-purge-ledger/v1',
      request_id: 'req-bad-ts',
      recorded_at: 'not-a-timestamp',
      shards_rewritten: 0,
      shards_deleted: 0,
      events_removed: 0,
    }) + '\n', { mode: 0o600 });
    expect(readExperiencePurgeLedger(badRecordedLedger).state).toBe('corrupt');

    // 17b. Symlinked purge-events.jsonl fails closed on read, replay, and applyExperiencePurge
    if (process.platform !== 'win32') {
      const symHome = makePrivateHome();
      const symVault = experienceVaultRoot(symHome);
      mkdirSync(symVault, { recursive: true, mode: 0o700 });
      const outsideTarget = join(symHome, 'outside-target.txt');
      writeFileSync(outsideTarget, 'original', { mode: 0o600 });
      symlinkSync(outsideTarget, experiencePurgeLedgerPath(symVault));
      expect(readExperiencePurgeLedger(experiencePurgeLedgerPath(symVault)).state).toBe('corrupt');
      await expect(applyExperiencePurge(symVault, { source_id: 'acme', before_ts: '2026-12-12T00:00:00.000Z' }))
        .rejects.toMatchObject({ code: 'experience_purge_mirror_corrupt' });
      const symReplay = await replayExperiencePurgeLedger({ restoredVaultRoot: symVault, mode: 'verify' });
      expect(symReplay.ok).toBe(false);
      expect(symReplay.code).toBe('experience_purge_mirror_corrupt');
      expect(readFileSync(outsideTarget, 'utf8')).toBe('original');
    }

    // 17c. Self-mirror (--purge-ledger pointing at restoredVaultRoot/purge-events.jsonl) is refused fail-closed
    const selfHome = makePrivateHome();
    const selfVault = experienceVaultRoot(selfHome);
    await captureExperience({
      harness: 'openclaw',
      sourceId: 'acme',
      rawText: [
        JSON.stringify({ type: 'session', id: 'self-m', timestamp: '2026-12-12T00:00:00.000Z' }),
        JSON.stringify({ type: 'message', id: 'm1', timestamp: '2026-12-12T00:00:01.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } }),
      ].join('\n') + '\n',
      requireOptIn: false,
      home: selfHome,
    });
    await applyExperiencePurge(selfVault, { source_id: 'acme', before_ts: '2026-12-11T00:00:00.000Z' });
    const selfReplay = await replayExperiencePurgeLedger({
      restoredVaultRoot: selfVault,
      mirrorPath: experiencePurgeLedgerPath(selfVault),
      mode: 'verify',
    });
    expect(selfReplay.ok).toBe(false);
    expect(selfReplay.code).toBe('experience_purge_mirror_unavailable');

    // 17d. Orphaned intent from failed corrupt-shard purge recovers cleanly once repaired & retried (verify-restore ok: true)
    const orphHome = makePrivateHome();
    const orphVault = experienceVaultRoot(orphHome);
    await captureExperience({
      harness: 'openclaw',
      sourceId: 'acme',
      rawText: [
        JSON.stringify({ type: 'session', id: 'orph-1', timestamp: '2026-12-12T00:00:00.000Z' }),
        JSON.stringify({ type: 'message', id: 'm1', timestamp: '2026-12-12T00:00:01.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] } }),
      ].join('\n') + '\n',
      requireOptIn: false,
      home: orphHome,
    });
    const orphShards = await listExperienceShards(orphVault, { sourceId: 'acme' });
    writeFileSync(join(orphVault, orphShards[0]!.key), Buffer.from('corrupt-zstd'), { mode: 0o600 });
    await expect(applyExperiencePurge(orphVault, { source_id: 'acme', before_ts: '2026-12-13T00:00:00.000Z' }))
      .rejects.toMatchObject({ code: 'experience_shard_corrupt' });
    // Repair by removing corrupt shard, then retry purge -> commits new epoch superseding the orphan
    rmSync(join(orphVault, orphShards[0]!.key), { force: true });
    await applyExperiencePurge(orphVault, { source_id: 'acme', before_ts: '2026-12-13T00:00:00.000Z' });
    const restoredVault = join(makePrivateHome(), 'restored');
    mkdirSync(restoredVault, { recursive: true, mode: 0o700 });
    const orphReplay = await replayExperiencePurgeLedger({
      restoredVaultRoot: restoredVault,
      mirrorPath: experiencePurgeLedgerPath(orphVault),
      mode: 'verify',
    });
    expect(orphReplay.ok).toBe(true);
    expect(orphReplay.unverified_intents).toBe(0);

    // 17e. resolveExperienceScope handles GBRAIN_SOURCE=__all__ without crashing and honors localFederatedSourceIds; dispatchToolCall blocks declared rooms on localOnly ops
    const allScope = resolveExperienceScope({ remote: true, transport: 'stdio', sourceId: '__all__' } as OperationContext);
    expect(allScope.sourceId).toBeUndefined();
    const fedScope = resolveExperienceScope({ remote: true, transport: 'stdio', sourceId: 'default', localFederatedSourceIds: ['default', 'work'] } as OperationContext, 'work');
    expect(fedScope.sourceId).toBe('work');
    expect(fedScope.allowedSources).toContain('work');

    // 17f. localExperienceReadinessEntry returns null on HTTP, null for non-owner stdioMember, and honors source scope on stdio
    const rdHome = makePrivateHome();
    const rdCfgHome = join(rdHome, '.gbrain');
    mkdirSync(rdCfgHome, { recursive: true, mode: 0o700 });
    await withEnv({ GBRAIN_HOME: rdHome }, async () => {
      await captureExperience({
        harness: 'openclaw',
        sourceId: 'source-a',
        rawText: [
          JSON.stringify({ type: 'session', id: 'rd-1', timestamp: '2026-12-12T00:00:00.000Z' }),
          JSON.stringify({ type: 'message', id: 'm1', timestamp: '2026-12-12T00:00:01.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'ready' }] } }),
        ].join('\n') + '\n',
        requireOptIn: false,
        home: rdCfgHome,
      });
      const engine = await connectTemplateBrain(join(rdHome, 'readiness-db'));
      try {
        expect(await localExperienceReadinessEntry(engine, { transport: 'http' })).toBeNull();
        expect(await localExperienceReadinessEntry(engine, { transport: 'stdio', stdioMember: 'member-not-owner', scope: { sourceId: 'source-a', allowedSources: ['source-a'] } })).toBeNull();
        const scopedB = await localExperienceReadinessEntry(engine, { transport: 'stdio', scope: { sourceId: 'source-b', allowedSources: ['source-b'] } });
        expect(scopedB?.state).toBe('not_applicable');
        const scopedA = await localExperienceReadinessEntry(engine, { transport: 'stdio', scope: { sourceId: 'source-a', allowedSources: ['source-a'] } });
        expect(scopedA?.state).toBe('ok');
        const roomRefused = await dispatchToolCall(engine, 'experience_find', { room: 'shared-room' }, { remote: true, transport: 'stdio', sourceId: 'source-a' });
        expect(roomRefused.isError).toBe(true);
        expect(roomRefused.content[0]?.text).toContain('experience_local_only');
      } finally {
        await engine.disconnect();
      }
    });
  }, 60_000);

  test('18a. gbrain call --source <id> reveal_secret/get_page, CLI flag/env stub parsing, and gbrain-io. prefix', () => {
    expect(isGbrainSecretRevealTool('bash', { command: 'gbrain call --source work reveal_secret \'{"name":"db_pass"}\'' })).toBe(true);
    expect(isGbrainReadTool('bash', { command: 'gbrain call --source work get_page \'{"slug":"people/alice-example"}\'' })).toBe(true);
    expect(isGbrainReadTool('gbrain-io.fetch', { id: 'people/alice-example' })).toBe(true);
    expect(extractGbrainCliReadSlug('GBRAIN_SOURCE=work gbrain get --body auto people/alice-example')).toBe('people/alice-example');
    expect(extractGbrainCliReadSource('GBRAIN_SOURCE=work gbrain get --body auto people/alice-example')).toBe('work');

    const batch = redactObservableBatch({
      sourceId: 'default',
      harness: 'openclaw',
      hashSession: (s) => 'h_' + s,
      deriveEventId: (o) => 'openclaw:' + o.sessionIdHash + ':main:' + o.anchor + ':deadbeef',
      records: [
        {
          raw_session_id: 'p2-call-src',
          kind: 'tool_call',
          tool_call_id: 'c-sec',
          tool_name: 'bash',
          raw_input: { command: 'gbrain call --source work reveal_secret \'{"name":"db_pass"}\'' },
          timestamp: '2026-12-12T10:00:00Z',
        },
        {
          raw_session_id: 'p2-call-src',
          kind: 'tool_result',
          tool_call_id: 'c-sec',
          tool_name: 'bash',
          raw_stdout: '{"name":"db_pass","value":"SyntheticCallSecretValue9911"}',
          timestamp: '2026-12-12T10:00:01Z',
        },
        {
          raw_session_id: 'p2-call-src',
          kind: 'tool_call',
          tool_call_id: 'c-read',
          tool_name: 'bash',
          raw_input: { command: 'gbrain call --source work get_page \'{"slug":"people/alice-example"}\'' },
          timestamp: '2026-12-12T10:00:02Z',
        },
        {
          raw_session_id: 'p2-call-src',
          kind: 'tool_result',
          tool_call_id: 'c-read',
          tool_name: 'bash',
          raw_stdout: 'CONFIDENTIAL ALICE BIO BODY SHOULD NOT PERSIST',
          timestamp: '2026-12-12T10:00:03Z',
        },
      ],
    });
    const secRes = batch.events.find((e) => e.tool_call_id === 'c-sec' && e.kind === 'tool_result');
    expect(JSON.stringify(secRes)).not.toContain('SyntheticCallSecretValue9911');
    const readRes = batch.events.find((e) => e.tool_call_id === 'c-read' && e.kind === 'tool_result');
    expect(JSON.stringify(readRes)).not.toContain('CONFIDENTIAL ALICE BIO BODY');
    expect(readRes?.citation_stub?.slug).toBe('people/alice-example');
    expect(readRes?.citation_stub?.source_id).toBe('work');
  });

  test('18b. cross-session tool_call_id collision does not bypass reveal_secret or brain-read redaction', () => {
    const batch = redactObservableBatch({
      sourceId: 'default',
      harness: 'capy',
      hashSession: (s) => 'sess_' + s,
      deriveEventId: (o) => 'capy:' + o.sessionIdHash + ':main:' + o.anchor + ':beef1234',
      records: [
        { raw_session_id: 'A', kind: 'tool_call', tool_call_id: 'call_1', tool_name: 'reveal_secret', raw_input: { name: 'prod_key' }, timestamp: '2026-12-12T11:00:00Z' },
        { raw_session_id: 'B', kind: 'tool_call', tool_call_id: 'call_1', tool_name: 'echo', raw_input: { text: 'benign' }, timestamp: '2026-12-12T11:00:01Z' },
        { raw_session_id: 'A', kind: 'tool_result', tool_call_id: 'call_1', raw_stdout: 'CrossSessionSecretReveal8822', timestamp: '2026-12-12T11:00:02Z' },
      ],
    });
    const resA = batch.events.find((e) => e.session_id_hash === 'sess_A' && e.kind === 'tool_result');
    expect(JSON.stringify(resA)).not.toContain('CrossSessionSecretReveal8822');
    expect(resA?.redaction.rules_applied).toContain('secret_reveal_redacted');
  });

  test('18c. captureExperience refuses symlinked claude-code --input file', async () => {
    if (process.platform === 'win32') return;
    const home = makePrivateHome();
    const realFile = join(home, 'real-session.jsonl');
    const symFile = join(home, 'sym-session.jsonl');
    writeFileSync(realFile, JSON.stringify({ type: 'assistant', sessionId: 's1', timestamp: '2026-12-12T12:00:00Z', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } }) + '\n', { mode: 0o600 });
    symlinkSync(realFile, symFile);
    await expect(captureExperience({
      harness: 'claude-code',
      sourceId: 'default',
      inputPath: symFile,
      requireOptIn: false,
      home: join(home, '.gbrain'),
    })).rejects.toBeInstanceOf(StorageNotPrivateError);
  });

  test('18d. replayExperiencePurgeLedger enforces verifyInSnapshotPrefixSha even when snapRead.state === ok', async () => {
    const home = makePrivateHome();
    const snapVault = experienceVaultRoot(join(home, 'snap'));
    const mirrorVault = experienceVaultRoot(join(home, 'mirror'));
    await captureExperience({
      harness: 'openclaw',
      sourceId: 'default',
      rawText: [
        JSON.stringify({ type: 'session', id: 's-p4', timestamp: '2026-12-12T10:00:00.000Z' }),
        JSON.stringify({ type: 'message', id: 'm1', timestamp: '2026-12-12T10:00:01.000Z', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: 'ok' } }),
      ].join('\n') + '\n',
      requireOptIn: false,
      home: join(home, 'snap'),
    });
    const receipt = await applyExperiencePurge(snapVault, { source_id: 'default', before_ts: '2026-12-12T10:00:02.000Z' });
    const snapReadBefore = readExperiencePurgeLedger(experiencePurgeLedgerPath(snapVault));
    expect(snapReadBefore.state).toBe('ok');
    if (snapReadBefore.state !== 'ok') throw new Error('expected ok ledger');

    mkdirSync(mirrorVault, { recursive: true, mode: 0o700 });
    const tamperedLines = snapReadBefore.lines.map((l) =>
      l.kind === 'committed' ? { ...l, events_removed: 999 } : l,
    );
    writeFileSync(experiencePurgeLedgerPath(mirrorVault), tamperedLines.map((l) => JSON.stringify(l)).join('\n') + '\n', { mode: 0o600 });
    const resTampered = await replayExperiencePurgeLedger({
      restoredVaultRoot: snapVault,
      mirrorPath: experiencePurgeLedgerPath(mirrorVault),
      mode: 'verify',
    });
    expect(resTampered.ok).toBe(false);
    expect(resTampered.code).toBe('experience_purge_mirror_corrupt');

    writeFileSync(experiencePurgeLedgerPath(snapVault), '', { mode: 0o600 });
    const resTrunc = await replayExperiencePurgeLedger({
      restoredVaultRoot: snapVault,
      mirrorPath: experiencePurgeLedgerPath(mirrorVault),
      inSnapshotWatermark: snapReadBefore.watermark,
      mode: 'verify',
    });
    expect(resTrunc.ok).toBe(false);
    expect(resTrunc.code).toBe('experience_purge_mirror_corrupt');
    expect(receipt.events_removed).toBeGreaterThanOrEqual(1);
  });

  test('18e. committed event_ids purge does not hide unrelated >256-event sessions from findExperienceMeta', async () => {
    const home = makePrivateHome();
    const cfgHome = join(home, '.gbrain');
    const vaultRoot = experienceVaultRoot(cfgHome);
    const capA = await captureExperience({
      harness: 'openclaw',
      sourceId: 'default',
      rawText: [
        JSON.stringify({ type: 'session', id: 'sess-small-a', timestamp: '2026-12-12T08:00:00.000Z' }),
        JSON.stringify({ type: 'message', id: 'ma1', timestamp: '2026-12-12T08:00:01.000Z', message: { role: 'toolResult', toolCallId: 'ca1', toolName: 'bash', content: 'alpha' } }),
      ].join('\n') + '\n',
      requireOptIn: false,
      home: cfgHome,
    });
    const evIdA = capA.meta_entries[0]?.event_ids[0];
    expect(evIdA).toBeTruthy();
    await applyExperiencePurge(vaultRoot, { source_id: 'default', event_ids: [evIdA!] });

    const linesB: string[] = [JSON.stringify({ type: 'session', id: 'sess-big-b', timestamp: '2026-12-12T09:00:00.000Z' })];
    for (let i = 0; i < 260; i++) {
      const sec = String(i % 60).padStart(2, '0');
      const min = String(Math.floor(i / 60)).padStart(2, '0');
      linesB.push(JSON.stringify({
        type: 'message',
        id: 'mb-' + i,
        timestamp: '2026-12-12T09:' + min + ':' + sec + '.000Z',
        message: { role: 'toolResult', toolCallId: 'cb-' + i, toolName: 'bash', content: 'step-' + i },
      }));
    }
    const capB = await captureExperience({
      harness: 'openclaw',
      sourceId: 'default',
      rawText: linesB.join('\n') + '\n',
      requireOptIn: false,
      home: cfgHome,
    });
    expect(capB.meta_entries[0]?.event_ids_truncated).toBe(true);
    const found = findExperienceMeta(vaultRoot, { sourceId: 'default' });
    expect(found.data.total).toBe(1);
    expect(found.data.items[0]?.session_id_hash).toBe(capB.meta_entries[0]?.session_id_hash);
  });

  test('18f. O(1) cursor fast-path detects Claude shared-subagent additions and non-Claude same-size overwrites', async () => {
    const home = makePrivateHome();
    const cfgHome = join(home, '.gbrain');
    const projDir = join(home, 'claude-proj');
    mkdirSync(join(projDir, 'subagents'), { recursive: true, mode: 0o700 });
    const mainPath = join(projDir, 'sess-main-p6.jsonl');
    writeFileSync(mainPath, JSON.stringify({ type: 'assistant', sessionId: 'sess-main-p6', timestamp: '2026-12-12T10:00:00.000Z', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'bash', input: { command: 'echo 1' } }] } }) + '\n', { mode: 0o600 });

    const c1 = await captureExperience({ harness: 'claude-code', sourceId: 'default', inputPath: mainPath, transcriptRoot: projDir, requireOptIn: false, home: cfgHome });
    expect(c1.events_captured).toBe(1);

    writeFileSync(
      join(projDir, 'subagents', 'agent-a1.jsonl'),
      JSON.stringify({ type: 'assistant', sessionId: 'sess-main-p6', isSidechain: true, timestamp: '2026-12-12T10:00:05.000Z', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'bash', input: { command: 'echo 2' } }] } }) + '\n',
      { mode: 0o600 },
    );
    const c2 = await captureExperience({ harness: 'claude-code', sourceId: 'default', inputPath: mainPath, transcriptRoot: projDir, requireOptIn: false, home: cfgHome });
    expect(c2.events_captured).toBe(1);

    const codexPath = join(home, 'rollout-same-size.jsonl');
    const line1 = JSON.stringify({ timestamp: '2026-12-12T11:00:00.000Z', type: 'session_meta', payload: { id: 'codex-s1', cwd: '/tmp' } }) + '\n'
      + JSON.stringify({ timestamp: '2026-12-12T11:00:01.000Z', type: 'response_item', payload: { type: 'function_call', name: 'shell', call_id: 'call_a', arguments: '{"cmd":"echo AAAA"}' } }) + '\n';
    const line2 = JSON.stringify({ timestamp: '2026-12-12T11:00:00.000Z', type: 'session_meta', payload: { id: 'codex-s1', cwd: '/tmp' } }) + '\n'
      + JSON.stringify({ timestamp: '2026-12-12T11:00:02.000Z', type: 'response_item', payload: { type: 'function_call', name: 'shell', call_id: 'call_b', arguments: '{"cmd":"echo BBBB"}' } }) + '\n';
    expect(Buffer.byteLength(line1)).toBe(Buffer.byteLength(line2));
    writeFileSync(codexPath, line1, { mode: 0o600 });
    const k1 = await captureExperience({ harness: 'codex', sourceId: 'default', inputPath: codexPath, requireOptIn: false, home: cfgHome });
    expect(k1.events_captured).toBe(1);
    writeFileSync(codexPath, line2, { mode: 0o600 });
    const k2 = await captureExperience({ harness: 'codex', sourceId: 'default', inputPath: codexPath, requireOptIn: false, home: cfgHome });
    expect(k2.events_captured).toBe(1);
  });
});
