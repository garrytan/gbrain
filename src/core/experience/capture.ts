/**
 * Unified local observable experience capture pipeline.
 *
 * Feeds extended single-source parsers (OpenClaw, Claude Code incl. isSidechain subagent,
 * Codex) and portable Capy/contract bundles through two-pass leaf redaction,
 * retry linkage, immutable LocalStorage(privateMode) shard writes (fsync + dir flush),
 * kernel-locked monthly .meta.json updates, and post-fsync cursor advancement.
 */
import { createHash } from 'node:crypto';
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { StorageNotPrivateError } from '../storage.ts';
import { configDir, loadConfig, type GBrainConfig } from '../config.ts';
import { opError } from '../ops/contract.ts';
import { assertValidSourceId as validateSourceId } from '../source-id.ts';
import { parseClaudeObservableLines, parseClaudeObservableSessionFile, TRANSCRIPT_HARD_CAP_BYTES } from '../transcripts/claude-code-jsonl.ts';
import { isRepeatedCodexUserTurn, mapCodexLine } from '../transcripts/codex.ts';
import { mapOpenclawLine } from '../transcripts/openclaw.ts';
import { extractCapyThreadRecords, parseExperienceBundleNdjson } from './capy-bundle.ts';
import { appendMonthlyMetaEntries, summarizeShardForMeta, type ExperienceMetaEntryV1 } from './meta-index.ts';
import {
  drainPendingExperiencePurgesUnlocked,
  eventMatchesPurge,
  experienceVaultMutationLockPath,
  hasPendingExperiencePurges,
  loadActiveExperienceTombstonesSync,
} from './purge.ts';
import { redactObservableBatch, type QuarantineRecord } from './redact.ts';
import {
  canonicalizeExperienceTimestamp,
  CONTRACT_CONFORMANCE_HARNESSES,
  EXPERIENCE_BUNDLE_VERSION,
  type ExperienceHarness,
  type ObservableExperienceEventV1,
  type RawObservableRecord,
} from './schema.ts';
import {
  advanceCaptureCursor,
  decompressZstdBounded,
  deriveExperienceEventId,
  experienceVaultRoot,
  hashExperienceSessionId,
  listExperienceShards,
  loadOrCreateVaultHmacKey,
  openExperienceVaultStorage,
  readCaptureCursor,
  readRegularFileNoFollow,
  tryLstatExperience,
  readExperienceShard,
  splitEventsForShardCap,
  withExperienceLock,
  writeExperienceShard,
  ZSTD_MAX_DECOMPRESSED_BYTES,
} from './vault.ts';

function defaultCursorKey(inputPath: string): string {
  return basename(inputPath) + '-' + createHash('sha256').update(inputPath).digest('hex').slice(0, 12);
}

export function isExperienceCaptureEnabled(cfg: GBrainConfig | null | undefined): boolean {
  return cfg?.experience?.capture?.enabled === true;
}

function parseOpenclawObservableLines(raw: string, filePath?: string, repo?: string): RawObservableRecord[] {
  const records: RawObservableRecord[] = [];
  let sessionId = filePath ? basename(filePath).split('.jsonl')[0] || 'unknown' : 'unknown';
  let parentSessionId: string | undefined;
  let cwd = repo;
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: unknown;
    try { entry = JSON.parse(trimmed); } catch { continue; }
    const mapped = mapOpenclawLine(entry, { includeObservableEvents: true, sessionId, parentSessionId, repo: cwd });
    if (mapped.kind === 'session') {
      if (mapped.id) sessionId = mapped.id;
      if (mapped.parentSessionId) parentSessionId = mapped.parentSessionId;
      if (mapped.cwd && !cwd) cwd = mapped.cwd;
      continue;
    }
    if (mapped.observableEvents?.length) records.push(...mapped.observableEvents);
  }
  return records;
}

function parseCodexObservableLines(raw: string, filePath?: string, repo?: string): RawObservableRecord[] {
  const records: RawObservableRecord[] = [];
  let sessionId = filePath ? basename(filePath, '.jsonl') : 'unknown';
  let parentSessionId: string | undefined;
  let harnessVersion: string | undefined;
  let cwd = repo;
  let hasHeader = false;
  let prevMsg: { role: string; text: string } | undefined;
  let pendingDroppedHidden = 0;
  let pendingDroppedInternal = 0;
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: unknown;
    try { entry = JSON.parse(trimmed); } catch { continue; }
    const mapped = mapCodexLine(entry, { includeObservableEvents: true, sessionId, parentSessionId, harnessVersion, repo: cwd });
    if (mapped.kind === 'session') {
      if (hasHeader) continue;
      hasHeader = true;
      if (mapped.sessionId) sessionId = mapped.sessionId;
      if (mapped.parentSessionId) parentSessionId = mapped.parentSessionId;
      if (mapped.cliVersion) harnessVersion = mapped.cliVersion;
      if (mapped.cwd && !cwd) cwd = mapped.cwd;
      continue;
    }
    if (mapped.kind === 'skip' && mapped.droppedExcluded) {
      pendingDroppedHidden += mapped.droppedExcluded.hidden_reasoning;
      pendingDroppedInternal += mapped.droppedExcluded.internal_prompts;
      continue;
    }
    if (mapped.kind === 'user' && isRepeatedCodexUserTurn(prevMsg, mapped.message.text)) continue;
    if (mapped.kind === 'user' || mapped.kind === 'assistant') prevMsg = mapped.message;
    if (mapped.observableEvents?.length) {
      if (pendingDroppedHidden > 0 || pendingDroppedInternal > 0) {
        const first = mapped.observableEvents[0]!;
        first.dropped_excluded_blocks = {
          hidden_reasoning: (first.dropped_excluded_blocks?.hidden_reasoning ?? 0) + pendingDroppedHidden,
          internal_prompts: (first.dropped_excluded_blocks?.internal_prompts ?? 0) + pendingDroppedInternal,
        };
        pendingDroppedHidden = 0;
        pendingDroppedInternal = 0;
      }
      records.push(...mapped.observableEvents);
    }
  }
  return records;
}

function linkRetries(events: ObservableExperienceEventV1[]): void {
  const lastFailedCallBySig = new Map<string, string>();
  const callSigById = new Map<string, { eventId: string; sig: string }>();
  for (const ev of events) {
    if (ev.kind === 'tool_call' && ev.tool_name) {
      const sig = ev.session_id_hash + ':' + ev.tool_name + ':' + JSON.stringify(ev.sanitized_input ?? null).slice(0, 256);
      const priorFailedId = lastFailedCallBySig.get(sig);
      if (priorFailedId) ev.retry_of_event_id = priorFailedId;
      if (ev.tool_call_id) callSigById.set(ev.session_id_hash + ':' + ev.tool_call_id, { eventId: ev.event_id, sig });
    } else if (ev.kind === 'tool_result' && ev.tool_call_id) {
      const call = callSigById.get(ev.session_id_hash + ':' + ev.tool_call_id);
      if (!call) continue;
      const failed = ev.ok === false || (typeof ev.exit_status === 'number' && ev.exit_status !== 0);
      if (failed) lastFailedCallBySig.set(call.sig, call.eventId);
      else if (ev.ok === true) lastFailedCallBySig.delete(call.sig);
    }
  }
}

export interface CaptureExperienceInput {
  harness: ExperienceHarness;
  sourceId: string;
  /** Raw UTF-8 input text (JSONL, JSON, or bundle NDJSON), or use inputPath. */
  rawText?: string;
  /** Explicit local file path to parse (synthetic fixture or confined hook transcript). */
  inputPath?: string;
  /** Optional logical file key for cursor advancement. */
  cursorKey?: string;
  repo?: string;
  dryRun?: boolean;
  /** Bypass config opt-in check only for explicit synthetic tests or already-verified opt-in callers. */
  requireOptIn?: boolean;
  /** Override experience.capture.capture_prompt_summary (defaults to config value, false by default). */
  capturePromptSummary?: boolean;
  /** Pinned transcript root for confining sibling subagent file discovery. */
  transcriptRoot?: string;
  /** Optional cooperative wall-clock deadline (epoch ms); aborts cleanly before shard writes if exceeded. */
  deadlineAt?: number;
  home?: string;
}

export interface CaptureExperienceResult {
  ok: boolean;
  dry_run: boolean;
  source_id: string;
  harness: ExperienceHarness;
  events_captured: number;
  shards_written: string[];
  shards_deduplicated: number;
  total_redactions: number;
  quarantined: QuarantineRecord[];
  meta_entries: ExperienceMetaEntryV1[];
  cursor_advanced: boolean;
}

async function readInputText(input: CaptureExperienceInput): Promise<{ text: string; byteLength: number }> {
  if (input.rawText !== undefined) {
    const byteLength = Buffer.byteLength(input.rawText, 'utf8');
    if (byteLength > TRANSCRIPT_HARD_CAP_BYTES) {
      throw opError(
        'invalid_params',
        'Experience capture input exceeds size cap (' + byteLength + ' bytes > ' + TRANSCRIPT_HARD_CAP_BYTES + ' bytes).',
        'Split or bound the transcript before capturing.',
      );
    }
    return { text: input.rawText, byteLength };
  }
  if (!input.inputPath || !existsSync(input.inputPath)) {
    throw opError('invalid_params', 'Experience capture requires an existing --input file or --stdin.', 'Pass --input <path> or pipe input via --stdin.');
  }
  const isZst = input.inputPath.endsWith('.zst');
  const cap = isZst ? ZSTD_MAX_DECOMPRESSED_BYTES : TRANSCRIPT_HARD_CAP_BYTES;
  const rawBuf = readRegularFileNoFollow(input.inputPath, cap);
  if (isZst) {
    const decompressed = await decompressZstdBounded(rawBuf, input.inputPath);
    return { text: decompressed.toString('utf8'), byteLength: rawBuf.byteLength };
  }
  return { text: rawBuf.toString('utf8'), byteLength: rawBuf.byteLength };
}

function loadCaptureConfig(homeOverride?: string): GBrainConfig | null {
  if (homeOverride) {
    const cfgPath = join(homeOverride, 'config.json');
    if (!existsSync(cfgPath)) return null;
    try {
      return JSON.parse(readFileSync(cfgPath, 'utf8')) as GBrainConfig;
    } catch { // silent-read-ok: missing or malformed config.json fails closed to opt-in capture disabled
      return null;
    }
  }
  return loadConfig();
}

function enforceCaptureAllowlists(cfg: GBrainConfig | null, harness: ExperienceHarness, sourceId: string): void {
  const cap = cfg?.experience?.capture;
  if (!cap) return;
  if (Array.isArray(cap.harnesses) && cap.harnesses.length > 0 && !cap.harnesses.includes(harness)) {
    throw opError(
      'experience_disabled',
      'Experience capture is not enabled for harness ' + harness + ' (allowed: ' + cap.harnesses.join(', ') + '); nothing was captured.',
      'Enable this harness with gbrain experience on --harnesses ...',
    );
  }
  if (Array.isArray(cap.sources) && cap.sources.length > 0 && !cap.sources.includes(sourceId)) {
    throw opError(
      'experience_disabled',
      'Experience capture is not enabled for source ' + sourceId + '; nothing was captured.',
      'Add ' + sourceId + ' to experience.capture.sources in config.json.',
    );
  }
}

function isStrictPrebuiltBundleHeader(firstLine: string, harness: ExperienceHarness): boolean {
  if (harness !== 'capy' && !CONTRACT_CONFORMANCE_HARNESSES.has(harness)) return false;
  if (!firstLine.startsWith('{')) return false;
  try {
    const parsed = JSON.parse(firstLine) as Record<string, unknown>;
    return Boolean(parsed && typeof parsed === 'object' && parsed.schema_version === EXPERIENCE_BUNDLE_VERSION);
  } catch {
    return false;
  }
}

function bundleEventToRawRecord(ev: ObservableExperienceEventV1, idx: number, repo?: string): RawObservableRecord {
  return {
    kind: ev.kind,
    timestamp: ev.timestamp,
    raw_session_id: ev.session_id_hash,
    ...(ev.parent_session_id_hash ? { raw_parent_session_id: ev.parent_session_id_hash } : {}),
    ...(ev.captain_id_hash ? { raw_captain_id: ev.captain_id_hash } : {}),
    ...(ev.subagent_path ? { subagent_path: ev.subagent_path } : {}),
    ...(ev.sender_relation ? { sender_relation: ev.sender_relation } : {}),
    ...(ev.run_id ? { run_id: ev.run_id } : {}),
    ...(ev.harness_version ? { harness_version: ev.harness_version } : {}),
    ...(repo ? { repo } : {}),
    ...(ev.text !== undefined ? { text: ev.text } : {}),
    ...(ev.tool_call_id !== undefined ? { tool_call_id: ev.tool_call_id } : {}),
    ...(ev.tool_name !== undefined ? { tool_name: ev.tool_name } : {}),
    ...(ev.sanitized_input !== undefined ? { raw_input: ev.sanitized_input } : {}),
    ...(ev.bounded_stdout !== undefined ? { raw_stdout: ev.bounded_stdout } : {}),
    ...(ev.bounded_stderr !== undefined ? { raw_stderr: ev.bounded_stderr } : {}),
    ...(ev.citation_stub ? { citation_stub: ev.citation_stub } : {}),
    ...(ev.citation_stubs ? { citation_stubs: ev.citation_stubs } : {}),
    ...(ev.exit_status !== undefined ? { exit_status: ev.exit_status } : {}),
    ...(ev.ok !== undefined ? { ok: ev.ok } : {}),
    ...(ev.truncated ? { truncated: ev.truncated } : {}),
    ...(ev.truncation_reason ? { truncation_reason: ev.truncation_reason } : {}),
    ...(ev.original_bytes !== undefined ? { original_bytes: ev.original_bytes } : {}),
    ...(ev.artifact_ref ? { artifact_ref: ev.artifact_ref } : {}),
    ...(ev.gap_reason ? { gap_reason: ev.gap_reason } : {}),
    ...(ev.gap_meta ? { gap_meta: ev.gap_meta } : {}),
    ...(ev.model ? { model: ev.model } : {}),
    ...(ev.usage ? { usage: ev.usage } : {}),
    missing_markers: [...ev.missing_markers],
    ...(ev.dropped_excluded_blocks ? { dropped_excluded_blocks: ev.dropped_excluded_blocks } : {}),
    rotation_generation: ev.rotation_generation,
    stream: 'bundle',
    // Always hash imported event_id into an opaque anchor so credential-bearing identifiers can never bypass redaction.
    anchor: 'imp-' + createHash('sha256').update(ev.event_id || ('b-' + idx), 'utf8').digest('hex').slice(0, 20),
  };
}

const HOOK_SYNC_PARSE_MAX_BYTES = 12 * 1024 * 1024;

function sampleRegularFileHeadTailHash(inputPath: string, size: number): string | null {
  const flags = fsConstants.O_RDONLY
    | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0)
    | (typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0);
  let fd: number;
  try {
    fd = openSync(inputPath, flags);
  // silent-read-ok: returning null disables the O(1) stat fast-path and forces a full confined read
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size !== size) return null;
    const h = createHash('sha256');
    const win = 4096;
    const headLen = Math.min(size, win);
    if (headLen > 0) {
      const buf = Buffer.allocUnsafe(headLen);
      const n = readSync(fd, buf, 0, headLen, 0);
      h.update(buf.subarray(0, n));
    }
    if (size > win) {
      const tailLen = Math.min(size - win, win);
      const buf = Buffer.allocUnsafe(tailLen);
      const n = readSync(fd, buf, 0, tailLen, size - tailLen);
      h.update(buf.subarray(0, n));
    }
    return h.digest('hex').slice(0, 16);
  // silent-read-ok: returning null disables the O(1) stat fast-path and forces a full confined read
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

function computeRegularFileStatFingerprint(inputPath: string): { size: number; fingerprint: string } | null {
  try {
    const st = lstatSync(inputPath, { bigint: true });
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const size = Number(st.size);
    const sample = sampleRegularFileHeadTailHash(inputPath, size);
    if (sample === null) return null;
    const raw = 'reg:' + st.size + ':' + st.mtimeNs + ':' + st.ctimeNs + ':' + st.ino + ':' + sample;
    return { size, fingerprint: createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 24) };
  // silent-read-ok: returning null disables the O(1) stat fast-path and forces a full confined read
  } catch {
    return null;
  }
}

function computeClaudeStatFingerprint(inputPath: string): { size: number; fingerprint: string } | null {
  try {
    const st = lstatSync(inputPath, { bigint: true });
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const size = Number(st.size);
    const mainSample = sampleRegularFileHeadTailHash(inputPath, size);
    if (mainSample === null) return null;
    const parts = ['main:' + st.size + ':' + st.mtimeNs + ':' + mainSample];
    const stemDir = inputPath.endsWith('.jsonl') ? inputPath.slice(0, -'.jsonl'.length) : '';
    const subDirs: Array<{ tag: string; dir: string }> = [
      ...(stemDir ? [{ tag: 'stem', dir: join(stemDir, 'subagents') }] : []),
      { tag: 'shared', dir: join(dirname(inputPath), 'subagents') },
    ];
    for (const { tag, dir } of subDirs) {
      if (!existsSync(dir)) continue;
      const dStat = lstatSync(dir);
      if (dStat.isSymbolicLink() || !dStat.isDirectory()) return null;
      for (const name of readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort()) {
        const subPath = join(dir, name);
        const sst = lstatSync(subPath, { bigint: true });
        if (sst.isSymbolicLink() || !sst.isFile()) return null;
        parts.push(tag + ':' + name + ':' + sst.size + ':' + sst.mtimeNs);
      }
    }
    return { size, fingerprint: createHash('sha256').update(parts.join('|'), 'utf8').digest('hex').slice(0, 24) };
  // silent-read-ok: returning null disables the O(1) stat fast-path and forces a full transcript read
  } catch {
    return null;
  }
}

export async function captureExperience(input: CaptureExperienceInput): Promise<CaptureExperienceResult> {
  validateSourceId(input.sourceId);
  const home = input.home ?? configDir();
  const cfg = loadCaptureConfig(input.home);
  if (input.requireOptIn !== false && !isExperienceCaptureEnabled(cfg)) {
    throw opError('experience_disabled', 'Local observable experience capture is off by default; nothing was captured.', 'Enable opt-in capture with `gbrain experience on` first.');
  }
  enforceCaptureAllowlists(cfg, input.harness, input.sourceId);
  const allowPromptSummary = input.capturePromptSummary ?? (cfg?.experience?.capture?.capture_prompt_summary === true);

  const vaultRoot = experienceVaultRoot(home);
  // Validate private vault root (refusing symlinks/world-writable dirs) BEFORE reading any cursor or state file.
  if (tryLstatExperience(vaultRoot) !== null) {
    openExperienceVaultStorage(vaultRoot);
  }

  const directFile = input.rawText === undefined && Boolean(input.inputPath) && !input.inputPath!.endsWith('.zst');
  const directClaudeFile = input.harness === 'claude-code' && directFile;
  const fileStat = directFile && input.inputPath
    ? (directClaudeFile ? computeClaudeStatFingerprint(input.inputPath) : computeRegularFileStatFingerprint(input.inputPath))
    : null;

  // Fast O(1) cursor check for unchanged input files (main+subagents for Claude Code; size+mtime+head/tail hash for other harnesses).
  // Always validate vault privacy + purge ledger health + empty pending spool before short-circuiting.
  if (!input.dryRun && directFile && input.inputPath && fileStat) {
    const fileKey = input.cursorKey ?? defaultCursorKey(input.inputPath);
    const cur = readCaptureCursor(vaultRoot, input.sourceId, input.harness);
    const prevFile = cur.files[fileKey];
    const unchanged = Boolean(
      prevFile &&
      prevFile.stat_fingerprint &&
      prevFile.stat_fingerprint === fileStat.fingerprint &&
      (directClaudeFile || (prevFile.offset_bytes === fileStat.size && prevFile.offset_bytes > 0)),
    );
    if (unchanged) {
      openExperienceVaultStorage(vaultRoot);
      loadActiveExperienceTombstonesSync(vaultRoot);
      if (!hasPendingExperiencePurges(vaultRoot)) {
        return {
          ok: true,
          dry_run: false,
          source_id: input.sourceId,
          harness: input.harness,
          events_captured: 0,
          shards_written: [],
          shards_deduplicated: 1,
          total_redactions: 0,
          quarantined: [],
          meta_entries: [],
          cursor_advanced: false,
        };
      }
    }
  }

  // Bounded hook-wakeup latency guard: never start multi-second sync parsing of huge transcripts under a tight hook deadline.
  if (input.deadlineAt !== undefined && !input.dryRun) {
    const approxSize = directFile
      ? (fileStat?.size ?? (input.inputPath ? (tryLstatExperience(input.inputPath)?.size ?? 0) : 0))
      : (input.rawText !== undefined ? Buffer.byteLength(input.rawText, 'utf8') : (input.inputPath ? (tryLstatExperience(input.inputPath)?.size ?? 0) : 0));
    if (Date.now() >= input.deadlineAt || approxSize > HOOK_SYNC_PARSE_MAX_BYTES) {
      return {
        ok: true,
        dry_run: false,
        source_id: input.sourceId,
        harness: input.harness,
        events_captured: 0,
        shards_written: [],
        shards_deduplicated: 0,
        total_redactions: 0,
        quarantined: [],
        meta_entries: [],
        cursor_advanced: false,
      };
    }
  }

  const hmacKey = await loadOrCreateVaultHmacKey(vaultRoot);
  // Avoid double full-file reads for claude-code direct file capture; parseClaudeObservableSessionFile enforces size cap and reads once.
  let text = '';
  let byteLength = 0;
  if (directClaudeFile) {
    if (!input.inputPath) {
      throw opError('invalid_params', 'Experience capture requires an existing --input file or --stdin.', 'Pass --input <path> or pipe input via --stdin.');
    }
    const mainSt = tryLstatExperience(input.inputPath);
    if (mainSt === null) {
      throw opError('invalid_params', 'Experience capture requires an existing --input file or --stdin.', 'Pass --input <path> or pipe input via --stdin.');
    }
    if (mainSt.isSymbolicLink() || !mainSt.isFile()) {
      throw new StorageNotPrivateError(input.inputPath, 'refusing symlinked or non-regular Claude transcript input', 'symlink');
    }
    byteLength = mainSt.size;
    if (byteLength > TRANSCRIPT_HARD_CAP_BYTES) {
      throw opError(
        'invalid_params',
        'Experience capture input exceeds size cap (' + byteLength + ' bytes > ' + TRANSCRIPT_HARD_CAP_BYTES + ' bytes).',
        'Split or bound the transcript before capturing.',
      );
    }
  } else {
    const loaded = await readInputText(input);
    text = loaded.text;
    byteLength = loaded.byteLength;
  }

  let events: ObservableExperienceEventV1[] = [];
  let quarantined: QuarantineRecord[] = [];
  let totalRedactions = 0;
  let effectiveHarness: ExperienceHarness = input.harness;
  let resolvedRepo = input.repo;

  const firstLine = directClaudeFile ? '' : (text.split('\n', 1)[0]?.trim() ?? '');
  const isPrebuiltBundle = !directClaudeFile && isStrictPrebuiltBundleHeader(firstLine, input.harness);

  if (isPrebuiltBundle) {
    const bundle = parseExperienceBundleNdjson(text);
    effectiveHarness = bundle.header.harness;
    enforceCaptureAllowlists(cfg, effectiveHarness, input.sourceId);
    // NEVER trust pre-baked redaction/caps/citation claims on imported bundles:
    // re-run every imported bundle event through full leaf redaction, byte caps, citation enforcement, and quarantine.
    const rawFromBundle = bundle.events.map((ev, idx) => bundleEventToRawRecord(ev, idx, input.repo));
    const reRedacted = redactObservableBatch({
      harness: effectiveHarness,
      sourceId: input.sourceId,
      records: rawFromBundle,
      capturePromptSummary: allowPromptSummary,
      hashSession: (rawId) => (/^[0-9a-f]{16,64}$/.test(rawId) ? rawId : hashExperienceSessionId(hmacKey, effectiveHarness, rawId)),
      deriveEventId: (d) => deriveExperienceEventId(hmacKey, d),
    });
    events = reRedacted.events;
    quarantined = reRedacted.quarantined;
    totalRedactions = reRedacted.totalRedactions;
  } else {
    let rawRecords: RawObservableRecord[];
    if (input.harness === 'openclaw') {
      rawRecords = parseOpenclawObservableLines(text, input.inputPath, input.repo);
    } else if (input.harness === 'codex') {
      rawRecords = parseCodexObservableLines(text, input.inputPath, input.repo);
    } else if (input.harness === 'claude-code') {
      rawRecords = input.inputPath && !input.rawText && !input.inputPath.endsWith('.zst')
        ? parseClaudeObservableSessionFile(input.inputPath, {
            repo: input.repo,
            includeSubagents: true,
            ...(input.transcriptRoot ? { transcriptRoot: input.transcriptRoot } : {}),
          }).records
        : parseClaudeObservableLines(text, { filePath: input.inputPath, repo: input.repo }).records;
    } else if (input.harness === 'capy') {
      let parsedJson: unknown;
      try { parsedJson = JSON.parse(text); } catch {
        throw opError('invalid_params', 'Capy capture input is neither an observable-experience-bundle/v1 NDJSON file nor valid thread JSON.', 'Export a bundle with gbrain experience export-capy-bundle or pass valid tools.thread.get JSON.');
      }
      rawRecords = extractCapyThreadRecords(parsedJson, { repo: input.repo }).records;
    } else {
      throw opError('invalid_params', 'Harness ' + input.harness + ' is contract-conformance only in v1; pass an observable-experience-bundle/v1 NDJSON fixture.', 'Export or supply a bundle with schema_version observable-experience-bundle/v1.');
    }
    if (!resolvedRepo) {
      const inferred = rawRecords.find((r) => typeof r.repo === 'string' && r.repo.trim())?.repo?.trim();
      if (inferred) resolvedRepo = inferred;
    }
    const redacted = redactObservableBatch({
      harness: effectiveHarness,
      sourceId: input.sourceId,
      records: rawRecords,
      capturePromptSummary: allowPromptSummary,
      hashSession: (rawId) => hashExperienceSessionId(hmacKey, effectiveHarness, rawId),
      deriveEventId: (d) => deriveExperienceEventId(hmacKey, d),
    });
    events = redacted.events;
    quarantined = redacted.quarantined;
    totalRedactions = redacted.totalRedactions;
  }

  linkRetries(events);

  const shardsWritten: string[] = [];
  let shardsDeduplicated = 0;
  const metaEntries: ExperienceMetaEntryV1[] = [];
  let capturedCount = events.length;
  let deadlineExceeded = false;

  if (!input.dryRun) {
    if (input.deadlineAt !== undefined && Date.now() >= input.deadlineAt) {
      deadlineExceeded = true;
      capturedCount = 0;
    } else {
      // Coordinate capture publication with live purge under the shared vault mutation lock
      // so forgotten/pruned events can never be resurrected and growing transcripts write only unseen delta events.
      const lockWaitMs = input.deadlineAt !== undefined ? Math.max(100, Math.min(15_000, input.deadlineAt - Date.now())) : 15_000;
      await withExperienceLock(experienceVaultMutationLockPath(vaultRoot), async () => {
        if (input.deadlineAt !== undefined && Date.now() >= input.deadlineAt) {
          deadlineExceeded = true;
          capturedCount = 0;
          return;
        }
        await drainPendingExperiencePurgesUnlocked(vaultRoot);
        const { tombstones } = loadActiveExperienceTombstonesSync(vaultRoot);
        const liveEvents = tombstones.length > 0
          ? events.filter((ev) => !tombstones.some((m) => eventMatchesPurge(ev, m)))
          : events;

        const groups = new Map<string, ObservableExperienceEventV1[]>();
        for (const ev of liveEvents) {
          const day = canonicalizeExperienceTimestamp(ev.timestamp).slice(0, 10);
          const key = ev.session_id_hash + '\0' + day;
          const list = groups.get(key) ?? [];
          list.push(ev);
          groups.set(key, list);
        }

        const existingShards = await listExperienceShards(vaultRoot, { sourceId: input.sourceId });
        let newlyWrittenEvents = 0;

        for (const [groupKey, groupEvents] of groups) {
          if (input.deadlineAt !== undefined && Date.now() >= input.deadlineAt) {
            deadlineExceeded = true;
            break;
          }
          const [sessionIdHash, day] = groupKey.split('\0') as [string, string];
          const sess16 = sessionIdHash.slice(0, 16);
          const priorShards = existingShards.filter(
            (s) => s.harness === effectiveHarness && s.day === day && s.sess16 === sess16,
          );
          const seenIds = new Set<string>();
          const sessionDayEvents: ObservableExperienceEventV1[] = [];
          const sessionDayRefs: string[] = [];
          for (const ps of priorShards) {
            const priorEvents = await readExperienceShard(vaultRoot, ps.key);
            let matchedThisSession = false;
            for (const pe of priorEvents) {
              seenIds.add(pe.event_id);
              if (pe.session_id_hash === sessionIdHash) {
                matchedThisSession = true;
                if (tombstones.length === 0 || !tombstones.some((m) => eventMatchesPurge(pe, m))) {
                  sessionDayEvents.push(pe);
                }
              }
            }
            if (matchedThisSession) sessionDayRefs.push(ps.key);
          }
          const unseen = groupEvents.filter((ev) => !seenIds.has(ev.event_id));
          if (unseen.length === 0) {
            shardsDeduplicated++;
            continue;
          }
          for (const chunk of splitEventsForShardCap(unseen)) {
            const written = await writeExperienceShard(vaultRoot, {
              sourceId: input.sourceId,
              harness: effectiveHarness,
              day,
              sessionIdHash,
              events: chunk,
            });
            shardsWritten.push(written.key);
            sessionDayRefs.push(written.key);
            sessionDayEvents.push(...chunk);
            if (written.deduplicated) shardsDeduplicated++;
            newlyWrittenEvents += chunk.length;
          }
          const sortedRefs = [...new Set(sessionDayRefs)].sort();
          const primaryRef = sortedRefs[sortedRefs.length - 1]!;
          metaEntries.push(summarizeShardForMeta(primaryRef, sessionDayEvents, resolvedRepo, sortedRefs));
        }
        await appendMonthlyMetaEntries(vaultRoot, metaEntries);
        capturedCount = newlyWrittenEvents;
      }, lockWaitMs);
    }
  }

  let cursorAdvanced = false;
  if (!input.dryRun && !deadlineExceeded && (input.cursorKey || input.inputPath)) {
    // Cursor advances ONLY after shard fsync + dir flush + meta update succeed (even when an individual event was quarantined).
    const fileKey = input.cursorKey ?? defaultCursorKey(input.inputPath!);
    await advanceCaptureCursor(vaultRoot, input.sourceId, effectiveHarness, fileKey, byteLength, events.length, fileStat?.fingerprint);
    cursorAdvanced = true;
  }

  return {
    ok: quarantined.length === 0,
    dry_run: input.dryRun === true,
    source_id: input.sourceId,
    harness: effectiveHarness,
    events_captured: capturedCount,
    shards_written: shardsWritten,
    shards_deduplicated: shardsDeduplicated,
    total_redactions: totalRedactions,
    quarantined,
    meta_entries: metaEntries,
    cursor_advanced: cursorAdvanced,
  };
}
