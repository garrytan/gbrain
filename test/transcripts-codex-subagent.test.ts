/**
 * #6741 A + #12830: Codex sub-agent and guardian_review rollout handling.
 *
 * - Non-guardian Codex sub-agent rollouts (e.g. `source: { subagent: { thread_spawn: ... } }`,
 *   `source: { subagent: 'review' }`) carry their task only as injected `response_item`
 *   role=user context, so they still import and report `subagentRollout` (not drift),
 *   never holding the `--since last` watermark.
 * - Positively identified `guardian_review` approval rollouts
 *   (`source.subagent.other === 'guardian'` or `thread_source === 'guardian_review'`)
 *   are skipped by default without tripping drift or holding `--since last`, and can
 *   be imported via explicit opt-in (`--include-guardian` or config
 *   `transcripts.codex.include_guardian = true`).
 * - Ordinary assistant-only Codex rollouts still trip `userTurnsMissing` drift and
 *   hold the watermark; ordinary Codex conversations import unchanged.
 * - Pre-existing imported guardian transcripts stay 100% untouched (zero retrospective
 *   deletion or mutation) and re-imports are idempotent.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { CODEX_INCLUDE_GUARDIAN_KEY, codexAdapter, isCodexGuardianRolloutFile } from '../src/core/transcripts/codex.ts';
import { planCodexRecovery } from '../src/core/transcripts/recover.ts';
import type { FileDiagnostics, ParsedSession } from '../src/core/transcripts/types.ts';
import { runTranscriptsIngest, type TranscriptsIngestResult } from '../src/core/transcripts/ingest.ts';
import { buildStatusRows, discoverTranscriptFiles, indexImportedSessions } from '../src/core/transcripts/discover.ts';
import { runTranscriptArchive } from '../src/core/transcripts/archive.ts';
import { fmtSummary, ingestCheckpointFingerprintInput, parseIngestArgs, runTranscripts } from '../src/commands/transcripts.ts';
import { fileReader } from '../src/core/transcripts/archive-readers.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
let dir: string;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
  dir = mkdtempSync(join(tmpdir(), 'gb-codex-subagent-'));
  return () => rmSync(dir, { recursive: true, force: true });
});

const line = (timestamp: string, type: string, payload: unknown) => JSON.stringify({ timestamp, type, payload });
const meta = (id: string, at: string, source?: unknown, extra: Record<string, unknown> = {}) =>
  line(at, 'session_meta', { id, session_id: 'root-session', timestamp: at, cwd: '/repo', cli_version: '0.159.3', ...(source === undefined ? {} : { source }), ...extra });
const injectedUser = (at: string, text: string) => line(at, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
const assistant = (at: string, text: string) => line(at, 'response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const typedUser = (at: string, text: string) => line(at, 'event_msg', { type: 'user_message', message: text });

function rollout(name: string, lines: string[]): string {
  const path = join(dir, name);
  writeFileSync(path, lines.join('\n') + '\n');
  return path;
}

/** Existing #6741 guardian fixture: subagent.other === 'guardian', task arrives only as injected user row. */
const guardian = () => rollout('rollout-guardian.jsonl', [
  meta('r-guardian', '2026-10-01T09:00:00.000Z', { subagent: { other: 'guardian' } }),
  injectedUser('2026-10-01T09:00:01.000Z', 'Review the proposed command for safety.'),
  assistant('2026-10-01T09:00:02.000Z', 'The command is safe to run.'),
]);
/** Alternate guardian shape: thread_source === 'guardian_review'. */
const guardianThreadSource = () => rollout('rollout-guardian-thread-source.jsonl', [
  meta('r-guardian-ts', '2026-10-01T09:15:00.000Z', 'exec', { thread_source: 'guardian_review' }),
  injectedUser('2026-10-01T09:15:01.000Z', 'Evaluate approval policy for shell execution.'),
  assistant('2026-10-01T09:15:02.000Z', 'Approved under policy.'),
]);
/** Legitimate non-guardian Codex sub-agent rollout (thread_spawn worker). */
const nonGuardianSubagent = () => rollout('rollout-worker-subagent.jsonl', [
  meta('r-worker', '2026-10-01T09:30:00.000Z', { subagent: { thread_spawn: { parent_thread_id: 'root-session', depth: 1 } } }),
  injectedUser('2026-10-01T09:30:01.000Z', 'Analyze the failing unit test and summarize findings.'),
  assistant('2026-10-01T09:30:02.000Z', 'The timeout came from an unawaited timer handle.'),
]);
const ordinary = () => rollout('rollout-ordinary.jsonl', [
  meta('r-ordinary', '2026-10-01T10:00:00.000Z'),
  typedUser('2026-10-01T10:00:01.000Z', 'Summarize the build log.'),
  assistant('2026-10-01T10:00:02.000Z', 'The build passed.'),
]);
const drifted = () => rollout('rollout-drift.jsonl', [
  meta('r-drift', '2026-10-01T11:00:00.000Z', 'cli'),
  assistant('2026-10-01T11:00:02.000Z', 'An answer whose user turn the parser no longer recognizes.'),
]);

async function drain(gen: AsyncGenerator<ParsedSession, FileDiagnostics>) {
  const sessions: ParsedSession[] = [];
  let step = await gen.next();
  while (!step.done) { sessions.push(step.value); step = await gen.next(); }
  return { sessions, diag: step.value };
}

async function ingestSinceLast(extraArgs: string[] = []): Promise<TranscriptsIngestResult> {
  const out: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((...args: unknown[]) => { out.push(args.map(String).join(' ')); });
  try {
    await withEnv({ GBRAIN_HOME: dir, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () =>
      runTranscripts(engine, ['ingest', dir, '--format', 'codex', '--source', 'default', '--since', 'last', '--json', '--quiet', ...extraArgs]));
  } finally {
    log.mockRestore();
  }
  return JSON.parse(out.join('\n')) as TranscriptsIngestResult;
}

describe('#6741 A + #12830: Codex sub-agent and guardian_review rollout policy', () => {
  test('non-guardian sub-agent rollout reports subagentRollout (not drift) and still imports by default', async () => {
    const { sessions, diag } = await drain(codexAdapter.parse(nonGuardianSubagent()));
    expect(sessions.map(s => s.messages.map(m => m.role))).toEqual([['assistant']]);
    expect(diag.userTurnsMissing).toBeUndefined();
    expect(diag.subagentRollout).toBe(true);
    expect(diag.guardianReviewSkipped).toBeUndefined();
  });

  test('guardian_review rollouts are skipped by default without tripping drift, and import on explicit opt-in', async () => {
    for (const makePath of [guardian, guardianThreadSource]) {
      const path = makePath();
      const skipped = await drain(codexAdapter.parse(path));
      expect(skipped.sessions).toEqual([]);
      expect(skipped.diag.expectedEmpty).toBe(true);
      expect(skipped.diag.guardianReviewSkipped).toBe(true);
      expect(skipped.diag.userTurnsMissing).toBeUndefined();
      expect(skipped.diag.truncated).toBe(false);

      const included = await drain(codexAdapter.parse(path, { includeGuardian: true }));
      expect(included.sessions).toHaveLength(1);
      expect(included.sessions[0]!.messages.map(m => m.role)).toEqual(['assistant']);
      expect(included.diag.userTurnsMissing).toBeUndefined();
      expect(included.diag.subagentRollout).toBe(true);
      expect(included.diag.guardianReviewSkipped).toBeUndefined();
    }
  });

  test('a non-sub-agent assistant-only rollout is still flagged userTurnsMissing', async () => {
    const { diag } = await drain(codexAdapter.parse(drifted()));
    expect(diag.userTurnsMissing).toBe(true);
    expect(diag.subagentRollout).toBeUndefined();
    expect(diag.guardianReviewSkipped).toBeUndefined();
  });

  test('--since last skips guardian cleanly, imports non-guardian subagent + ordinary, advances watermark, and holds on real drift', async () => {
    guardian();
    guardianThreadSource();
    nonGuardianSubagent();
    ordinary();

    const first = await ingestSinceLast();
    expect(first).toMatchObject({
      cleanScan: true,
      driftFiles: 0,
      subagentRollouts: 1,
      guardianReviewSkipped: 2,
      sessionsImported: 2,
    });
    expect(first.files.find(f => f.path.endsWith('rollout-guardian.jsonl'))).toMatchObject({
      drift: false,
      guardianReviewSkipped: true,
    });
    expect(first.files.find(f => f.path.endsWith('rollout-worker-subagent.jsonl'))).toMatchObject({
      drift: false,
      subagentRollout: true,
    });

    // Watermark advanced past imported sessions; skipped guardian files do NOT hold watermark or trigger rescans.
    const second = await ingestSinceLast();
    expect(second).toMatchObject({
      cleanScan: true,
      driftFiles: 0,
      guardianReviewSkipped: 2,
      sessionsFiltered: 2,
      sessionsImported: 0,
    });

    // Explicit --include-guardian uses its own checkpoint scope and imports the guardian rollouts.
    const optedIn = await ingestSinceLast(['--include-guardian']);
    expect(optedIn).toMatchObject({
      cleanScan: true,
      driftFiles: 0,
      subagentRollouts: 3,
      guardianReviewSkipped: 0,
      sessionsImported: 4,
    });
    // Re-running with --include-guardian is idempotent and advances its watermark too.
    const optedInSecond = await ingestSinceLast(['--include-guardian']);
    expect(optedInSecond).toMatchObject({
      cleanScan: true,
      driftFiles: 0,
      sessionsFiltered: 4,
      sessionsImported: 0,
    });

    // Real drift file STILL holds the default watermark.
    drifted();
    const third = await ingestSinceLast();
    expect(third).toMatchObject({ cleanScan: false, driftFiles: 1, subagentRollouts: 1, guardianReviewSkipped: 2 });
    const fourth = await ingestSinceLast();
    expect(fourth).toMatchObject({ sessionsFiltered: 2, sessionsImported: 1, cleanScan: false });
  }, 120_000);

  test('config transcripts.codex.include_guardian enables guardian import without CLI flag', async () => {
    guardian();
    ordinary();
    await engine.setConfig(CODEX_INCLUDE_GUARDIAN_KEY, 'true');
    const res = await ingestSinceLast();
    expect(res).toMatchObject({ cleanScan: true, driftFiles: 0, subagentRollouts: 1, guardianReviewSkipped: 0, sessionsImported: 2 });
  }, 120_000);

  test('existing imported guardian transcripts are left 100% untouched and re-imports are idempotent', async () => {
    guardian();
    ordinary();

    // Simulate pre-existing brain where the guardian rollout was already imported.
    const seeded = await ingestSinceLast(['--include-guardian']);
    expect(seeded.sessionsImported).toBe(2);
    const [before] = await engine.executeRaw<{
      id: number;
      slug: string;
      compiled_truth: string;
      frontmatter: Record<string, unknown>;
      knowledge_revision: string;
      updated_at: string;
      deleted_at: string | null;
    }>(
      `SELECT id, slug, compiled_truth, frontmatter, knowledge_revision::text AS knowledge_revision,
              updated_at::text AS updated_at, deleted_at::text AS deleted_at
         FROM pages
        WHERE frontmatter->'transcript_import'->>'session_id' = 'r-guardian'`,
    );
    expect(before).toBeDefined();
    expect(before!.deleted_at).toBeNull();

    // Default ingest (guardian skipped) must NEVER delete or mutate the existing guardian transcript page.
    const defaultRun = await ingestSinceLast();
    expect(defaultRun).toMatchObject({ cleanScan: true, driftFiles: 0, guardianReviewSkipped: 1, sessionsImported: 1 });
    expect(defaultRun.pages.imported).toBe(0);
    expect(defaultRun.pages.skipped).toBe(1);

    const [afterDefault] = await engine.executeRaw<typeof before>(
      `SELECT id, slug, compiled_truth, frontmatter, knowledge_revision::text AS knowledge_revision,
              updated_at::text AS updated_at, deleted_at::text AS deleted_at
         FROM pages WHERE id = $1`,
      [before!.id],
    );
    expect(afterDefault).toEqual(before);

    // Explicit re-import without --since last is idempotent (content-hash skip, zero mutations).
    const out: string[] = [];
    const log = spyOn(console, 'log').mockImplementation((...args: unknown[]) => { out.push(args.map(String).join(' ')); });
    try {
      await withEnv({ GBRAIN_HOME: dir, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () =>
        runTranscripts(engine, ['ingest', dir, '--format', 'codex', '--source', 'default', '--include-guardian', '--json', '--quiet']));
    } finally {
      log.mockRestore();
    }
    const reimport = JSON.parse(out.join('\n')) as TranscriptsIngestResult;
    expect(reimport.pages.imported).toBe(0);
    expect(reimport.pages.skipped).toBe(2);
    const [afterReimport] = await engine.executeRaw<typeof before>(
      `SELECT id, slug, compiled_truth, frontmatter, knowledge_revision::text AS knowledge_revision,
              updated_at::text AS updated_at, deleted_at::text AS deleted_at
         FROM pages WHERE id = $1`,
      [before!.id],
    );
    expect(afterReimport).toEqual(before);
  }, 120_000);

  test('archive fileReader skips guardian rollouts by default and includes them when opted in', async () => {
    guardian();
    nonGuardianSubagent();
    ordinary();
    const reader = fileReader({ format: 'codex', root: dir, extension: '.jsonl' });
    const dayOf = (ts: string) => ts.slice(0, 10);

    const defaultIds: string[] = [];
    for await (const entry of reader.scan!({ dayOf })) defaultIds.push(entry.sessionId);
    expect(defaultIds.sort()).toEqual(['r-ordinary', 'r-worker']);

    const optedInIds: string[] = [];
    let loadedGuardianCount = 0;
    for await (const entry of reader.scan!({ dayOf, includeGuardian: true })) {
      optedInIds.push(entry.sessionId);
      if (entry.sessionId === 'r-guardian') {
        const loaded = await entry.load();
        expect(loaded?.session.messages.length).toBeGreaterThan(0);
        loadedGuardianCount++;
      }
    }
    expect(optedInIds.sort()).toEqual(['r-guardian', 'r-ordinary', 'r-worker']);
    expect(loadedGuardianCount).toBe(1);

    const archDefault = await runTranscriptArchive(engine, {
      mode: 'backfill',
      from: '2026-10-01',
      to: '2026-10-01',
      dryRun: true,
      readers: [reader],
      now: new Date('2026-10-10T00:00:00Z'),
    });
    expect(archDefault.days.filter(d => d.harness === 'codex')).toHaveLength(2);

    await engine.setConfig(CODEX_INCLUDE_GUARDIAN_KEY, 'true');
    const archOptIn = await runTranscriptArchive(engine, {
      mode: 'backfill',
      from: '2026-10-01',
      to: '2026-10-01',
      dryRun: true,
      readers: [reader],
      now: new Date('2026-10-10T00:00:00Z'),
    });
    expect(archOptIn.days.filter(d => d.harness === 'codex')).toHaveLength(3);
  });

  test('discoverTranscriptFiles, status gap table, and programmatic runTranscriptsIngest respect guardian policy', async () => {
    const guardianPath = rollout('rollout-2026-10-01-r-guardian.jsonl', [
      meta('r-guardian', '2026-10-01T09:00:00.000Z', { subagent: { other: 'guardian' } }),
      injectedUser('2026-10-01T09:00:01.000Z', 'Review the pending shell command.'),
      assistant('2026-10-01T09:00:02.000Z', 'Low risk: read-only git status.'),
    ]);
    const workerPath = rollout('rollout-2026-10-01-r-worker.jsonl', [
      meta('r-worker', '2026-10-01T09:30:00.000Z', { subagent: { thread_spawn: { parent_thread_id: 'root-session', depth: 1 } } }),
      injectedUser('2026-10-01T09:30:01.000Z', 'Analyze the failing unit test and summarize findings.'),
      assistant('2026-10-01T09:30:02.000Z', 'The timeout came from an unawaited timer handle.'),
    ]);
    const ordinaryPath = rollout('rollout-2026-10-01-r-ordinary.jsonl', [
      meta('r-ordinary', '2026-10-01T10:00:00.000Z', 'cli'),
      typedUser('2026-10-01T10:00:01.000Z', 'Hello there'),
      assistant('2026-10-01T10:00:02.000Z', 'Hi back.'),
    ]);

    const defaultFound = discoverTranscriptFiles([{ format: 'codex', root: dir, extension: '.jsonl' }]);
    expect(defaultFound.map(f => f.path).sort()).toEqual([ordinaryPath, workerPath].sort());

    const optedFound = discoverTranscriptFiles([{ format: 'codex', root: dir, extension: '.jsonl' }], { includeGuardian: true });
    expect(optedFound.map(f => f.path).sort()).toEqual([guardianPath, ordinaryPath, workerPath].sort());

    // After default ingest, status gap table reports 0 waiting files (no phantom guardian gap).
    await ingestSinceLast();
    const rows = buildStatusRows(defaultFound, await indexImportedSessions(engine, 'default'));
    expect(rows.find(r => r.format === 'codex')).toMatchObject({ found: 2, importedSessions: 2, gapFiles: 0 });

    // Programmatic runTranscriptsIngest honors config transcripts.codex.include_guardian without CLI wrapper,
    // while explicit includeGuardian: false overrides config.
    await engine.setConfig(CODEX_INCLUDE_GUARDIAN_KEY, 'true');
    const progOn = await runTranscriptsIngest(engine, { paths: [guardianPath], sourceId: 'default', format: 'codex', dryRun: true });
    expect(progOn).toMatchObject({ guardianReviewSkipped: 0, sessionsImported: 1 });
    const progOverrideOff = await runTranscriptsIngest(engine, {
      paths: [guardianPath],
      sourceId: 'default',
      format: 'codex',
      dryRun: true,
      includeGuardian: false,
    });
    expect(progOverrideOff).toMatchObject({ guardianReviewSkipped: 1, sessionsImported: 0 });

    // Oversized (>8 KiB) guardian session_meta with base_instructions must still be detected,
    // while missing, empty, malformed JSON, and non-session_meta files fail closed to false.
    const bigPad = 'x'.repeat(16_384);
    const oversizedGuardian = rollout('rollout-big-guardian.jsonl', [
      meta('r-big-guardian', '2026-10-01T09:05:00.000Z', { subagent: { other: 'guardian' } }, { base_instructions: bigPad }),
      assistant('2026-10-01T09:05:01.000Z', 'Approved.'),
    ]);
    const oversizedOrdinary = rollout('rollout-big-ordinary.jsonl', [
      meta('r-big-ordinary', '2026-10-01T09:06:00.000Z', 'cli', { base_instructions: bigPad }),
      typedUser('2026-10-01T09:06:01.000Z', 'Hello'),
    ]);
    expect(isCodexGuardianRolloutFile(oversizedGuardian)).toBe(true);
    expect(isCodexGuardianRolloutFile(oversizedOrdinary)).toBe(false);
    expect(isCodexGuardianRolloutFile(join(dir, 'does-not-exist.jsonl'))).toBe(false);
    expect(isCodexGuardianRolloutFile(rollout('empty.jsonl', []))).toBe(false);
    expect(isCodexGuardianRolloutFile(rollout('malformed.jsonl', ['{not valid json']))).toBe(false);
    expect(isCodexGuardianRolloutFile(rollout('non-meta.jsonl', [assistant('2026-10-01T09:00:00.000Z', 'hi')]))).toBe(false);

    // planCodexRecovery skips guardian rollouts by default and scans them when opted in.
    await engine.setConfig(CODEX_INCLUDE_GUARDIAN_KEY, 'false');
    await ingestSinceLast(['--include-guardian']);
    const planDefault = await planCodexRecovery(engine, { sourceId: 'default', rolloutPaths: [guardianPath] });
    expect(planDefault.still_userless.some(s => s.session_id === 'r-guardian')).toBe(false);
    const planOptIn = await planCodexRecovery(engine, { sourceId: 'default', rolloutPaths: [guardianPath], includeGuardian: true });
    expect(planOptIn.still_userless.some(s => s.session_id === 'r-guardian')).toBe(true);
  }, 120_000);

  test('CLI arg parsing, checkpoint fingerprint isolation, and scan summary formatting', () => {
    const parsedDefault = parseIngestArgs([dir]);
    expect('error' in parsedDefault || 'help' in parsedDefault).toBe(false);
    if (!('error' in parsedDefault) && !('help' in parsedDefault)) expect(parsedDefault.includeGuardian).toBeUndefined();

    const parsedFlag = parseIngestArgs([dir, '--include-guardian']);
    expect('error' in parsedFlag || 'help' in parsedFlag).toBe(false);
    if (!('error' in parsedFlag) && !('help' in parsedFlag)) expect(parsedFlag.includeGuardian).toBe(true);

    // Default omits includeGuardian key so existing watermarks are preserved; opt-in isolates its scope.
    const baseFp = ingestCheckpointFingerprintInput({ sourceId: 'default', pathspec: dir, format: 'codex', version: 1 });
    const falseFp = ingestCheckpointFingerprintInput({ sourceId: 'default', pathspec: dir, format: 'codex', version: 1, includeGuardian: false });
    const trueFp = ingestCheckpointFingerprintInput({ sourceId: 'default', pathspec: dir, format: 'codex', version: 1, includeGuardian: true });
    expect(falseFp).toEqual(baseFp);
    expect(trueFp).toEqual({ ...baseFp, includeGuardian: true });

    const summary = fmtSummary({ files: [], pages: { imported: 0, skipped: 2, errored: 0, planned: 0, pending: 0 }, sessionsSeen: 2, sessionsImported: 2,
      sessionsFiltered: 0, sessionsErrored: 0, sessionsPending: 0, sessionsSkippedNoTimestamp: 0, redactions: 0, imperatives: 0, partsDeleted: 0, driftFiles: 0,
      subagentRollouts: 3, guardianReviewSkipped: 2, truncatedFiles: 0, erroredFiles: 0, slugsTouched: [], cleanScan: true, maxSessionTs: '' });
    expect(summary).toContain('3 sub-agent rollouts (no user turns by design)');
    expect(summary).toContain('2 Codex guardian_review rollout(s) skipped by default (pass --include-guardian to import)');
    expect(summary).not.toContain('DRIFT WARNING');
  });
});
