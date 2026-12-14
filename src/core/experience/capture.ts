/**
 * Unified local observable experience capture pipeline.
 *
 * Feeds extended single-source parsers (OpenClaw, Claude Code incl. isSidechain subagent,
 * Codex) and portable Capy/contract bundles through two-pass leaf redaction,
 * retry linkage, immutable LocalStorage(privateMode) shard writes (fsync + dir flush),
 * kernel-locked monthly .meta.json updates, and post-fsync cursor advancement.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { configDir, loadConfig, type GBrainConfig } from '../config.ts';
import { opError } from '../ops/contract.ts';
import { assertValidSourceId as validateSourceId } from '../source-id.ts';
import { parseClaudeObservableLines, parseClaudeObservableSessionFile } from '../transcripts/claude-code-jsonl.ts';
import { isRepeatedCodexUserTurn, mapCodexLine } from '../transcripts/codex.ts';
import { mapOpenclawLine } from '../transcripts/openclaw.ts';
import { extractCapyThreadRecords, parseExperienceBundleNdjson } from './capy-bundle.ts';
import { appendMonthlyMetaEntries, summarizeShardForMeta, type ExperienceMetaEntryV1 } from './meta-index.ts';
import { redactObservableBatch, type QuarantineRecord } from './redact.ts';
import {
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
  loadOrCreateVaultHmacKey,
  writeExperienceShard,
} from './vault.ts';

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
      const sig = ev.tool_name + ':' + JSON.stringify(ev.sanitized_input ?? null).slice(0, 256);
      const priorFailedId = lastFailedCallBySig.get(sig);
      if (priorFailedId) ev.retry_of_event_id = priorFailedId;
      if (ev.tool_call_id) callSigById.set(ev.tool_call_id, { eventId: ev.event_id, sig });
    } else if (ev.kind === 'tool_result' && ev.tool_call_id) {
      const call = callSigById.get(ev.tool_call_id);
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
    return { text: input.rawText, byteLength: Buffer.byteLength(input.rawText, 'utf8') };
  }
  if (!input.inputPath || !existsSync(input.inputPath)) {
    throw opError('invalid_params', 'Experience capture requires an existing --input file or --stdin.', 'Pass --input <path> or pipe input via --stdin.');
  }
  const size = statSync(input.inputPath).size;
  const rawBuf = readFileSync(input.inputPath);
  if (input.inputPath.endsWith('.zst')) {
    const decompressed = await decompressZstdBounded(rawBuf, input.inputPath);
    return { text: decompressed.toString('utf8'), byteLength: size };
  }
  return { text: rawBuf.toString('utf8'), byteLength: size };
}

export async function captureExperience(input: CaptureExperienceInput): Promise<CaptureExperienceResult> {
  validateSourceId(input.sourceId);
  const home = input.home ?? configDir();
  if (input.requireOptIn !== false) {
    let cfg: GBrainConfig | null = null;
    if (input.home) {
      const cfgPath = join(input.home, 'config.json');
      if (existsSync(cfgPath)) {
        try {
          cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as GBrainConfig;
        } catch { // silent-read-ok: missing or malformed config.json fails closed to opt-in capture disabled
          cfg = null;
        }
      }
    } else {
      cfg = loadConfig();
    }
    if (!isExperienceCaptureEnabled(cfg)) {
      throw opError('experience_disabled', 'Local observable experience capture is off by default; nothing was captured.', 'Enable opt-in capture with `gbrain experience on` first.');
    }
  }
  const vaultRoot = experienceVaultRoot(home);
  const hmacKey = await loadOrCreateVaultHmacKey(vaultRoot);
  const { text, byteLength } = await readInputText(input);

  let events: ObservableExperienceEventV1[] = [];
  let quarantined: QuarantineRecord[] = [];
  let totalRedactions = 0;
  let effectiveHarness: ExperienceHarness = input.harness;

  const firstLine = text.split('\n', 1)[0]?.trim() ?? '';
  const isPrebuiltBundle = firstLine.includes(EXPERIENCE_BUNDLE_VERSION);

  if (isPrebuiltBundle) {
    const bundle = parseExperienceBundleNdjson(text);
    effectiveHarness = bundle.header.harness;
    // Re-key source_id to caller's target source scope so imported bundles stay strictly isolated.
    events = bundle.events.map((ev) => ({ ...ev, source_id: input.sourceId }));
  } else {
    let rawRecords: RawObservableRecord[];
    if (input.harness === 'openclaw') {
      rawRecords = parseOpenclawObservableLines(text, input.inputPath, input.repo);
    } else if (input.harness === 'codex') {
      rawRecords = parseCodexObservableLines(text, input.inputPath, input.repo);
    } else if (input.harness === 'claude-code') {
      rawRecords = input.inputPath && !input.rawText && !input.inputPath.endsWith('.zst')
        ? parseClaudeObservableSessionFile(input.inputPath, { repo: input.repo, includeSubagents: true }).records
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
    const redacted = redactObservableBatch({
      harness: effectiveHarness,
      sourceId: input.sourceId,
      records: rawRecords,
      hashSession: (rawId) => hashExperienceSessionId(hmacKey, effectiveHarness, rawId),
      deriveEventId: (d) => deriveExperienceEventId(hmacKey, d),
    });
    events = redacted.events;
    quarantined = redacted.quarantined;
    totalRedactions = redacted.totalRedactions;
  }

  linkRetries(events);

  // Group events by (session_id_hash, day) so every shard is immutable and session-scoped.
  const groups = new Map<string, ObservableExperienceEventV1[]>();
  for (const ev of events) {
    const day = /^\d{4}-\d{2}-\d{2}/.test(ev.timestamp) ? ev.timestamp.slice(0, 10) : '1970-01-01';
    const key = ev.session_id_hash + '\0' + day;
    const list = groups.get(key) ?? [];
    list.push(ev);
    groups.set(key, list);
  }

  const shardsWritten: string[] = [];
  let shardsDeduplicated = 0;
  const metaEntries: ExperienceMetaEntryV1[] = [];

  if (!input.dryRun) {
    for (const [groupKey, groupEvents] of groups) {
      const [sessionIdHash, day] = groupKey.split('\0') as [string, string];
      const written = await writeExperienceShard(vaultRoot, {
        sourceId: input.sourceId,
        harness: effectiveHarness,
        day,
        sessionIdHash,
        events: groupEvents,
      });
      shardsWritten.push(written.key);
      if (written.deduplicated) shardsDeduplicated++;
      metaEntries.push(summarizeShardForMeta(written.key, groupEvents, input.repo));
    }
    await appendMonthlyMetaEntries(vaultRoot, metaEntries);
  }

  let cursorAdvanced = false;
  if (!input.dryRun && (input.cursorKey || input.inputPath)) {
    // Cursor advances ONLY after shard fsync + dir flush + meta update succeed (even when an individual event was quarantined).
    const fileKey = input.cursorKey ?? basename(input.inputPath!);
    await advanceCaptureCursor(vaultRoot, input.sourceId, effectiveHarness, fileKey, byteLength, events.length);
    cursorAdvanced = true;
  }

  return {
    ok: quarantined.length === 0,
    dry_run: input.dryRun === true,
    source_id: input.sourceId,
    harness: effectiveHarness,
    events_captured: events.length,
    shards_written: shardsWritten,
    shards_deduplicated: shardsDeduplicated,
    total_redactions: totalRedactions,
    quarantined,
    meta_entries: metaEntries,
    cursor_advanced: cursorAdvanced,
  };
}
