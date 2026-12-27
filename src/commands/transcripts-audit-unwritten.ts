/**
 * `gbrain transcripts audit-unwritten` — Stage-1 pre-connect, engine-free,
 * read-only local owner diagnostic for unkept memory promises and unwritten
 * user corrections (#12828, #8858).
 *
 * Hard guarantees:
 *  - Strictly read-only, ephemeral stdout/JSON only (writes ZERO files, ZERO DB rows).
 *  - Emits ZERO raw conversation text, ZERO target hashes, ZERO raw MCP server labels.
 *  - Default runs (without --check-db) execute 100% engine-free beside live
 *    PGLite `gbrain serve` and on thin clients.
 *  - `--check-db` connects strictly read-only (`readOnly: true, probeOnly: true`),
 *    never runs migrations or marker cleanup, probes host/mounted PGLite locks
 *    first, joins `persistence_requests.request_id` (never `.id`), and excludes
 *    `type = 'conversation'` archive pages from `already_accurately_stored`.
 */

import { lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { claudeUserMcpConfigPath } from '../core/bootstrap/host-specs.ts';
import type { EngineKind } from '../core/sql-engine-kind.ts';
import { exitCliError, usageError } from '../cli/cli-error.ts';
import { redactConnectionInfo } from '../core/audit/redact-connection-info.ts';
import { HOST_BRAIN_ID, loadMounts } from '../core/brain-registry.ts';
import { resolveBrainId } from '../core/brain-resolver.ts';
import { probeLivePgliteHolder } from '../core/bootstrap/uninstall.ts';
import { getCliOptions } from '../core/cli-options.ts';
import { isThinClient, loadConfig, loadConfigFileOnly, type GBrainConfig } from '../core/config.ts';
import type { BrainEngine } from '../core/engine.ts';
import { isEngineCapabilityRefusal } from '../core/engine-capability-refusal.ts';
import { parseSinceParam } from '../core/facts/since-parse.ts';
import { resolveWritebackConfigFromFile } from '../core/facts/writeback-config.ts';
import {
  classifyTranscriptWritePromises,
  EXECUTION_STATES,
  extractPendingRequestIdsFromTranscript,
  type AuditHarness,
  type DiagnosticSeverity,
  type ExecutionState,
  type PendingRequestResolution,
  type WritePromiseDbEnrichment,
  type WritePromiseFinding,
} from '../core/facts/write-promise-classify.ts';
import { resolveGbrainMcpServersFromRecords, type McpServerKindMap } from '../core/facts/write-promise-ops.ts';
import { evaluateStoredFactMatch, extractAtomicTokens } from '../core/facts/write-promise-signals.ts';
import { opError } from '../core/ops/contract.ts';
import { createScanWork } from '../core/secret-scan.ts';
import { parseTranscriptMaxBytes } from '../core/transcripts/byte-cap.ts';
import {
  parseTranscript,
  TRANSCRIPT_HARD_CAP_BYTES,
  TRANSCRIPT_MAX_BYTES_DEFAULT,
  type ParsedTranscript,
} from '../core/transcripts/claude-code-jsonl.ts';
import { detectAdapter, type HarnessRoot } from '../core/transcripts/detect.ts';
import { discoverTranscriptFiles } from '../core/transcripts/discover.ts';
import { redactUrlsInText } from '../core/url-redact.ts';

export const TRANSCRIPTS_AUDIT_UNWRITTEN_HELP = `Usage:
  gbrain transcripts audit-unwritten [path...] [options]

Read-only local owner diagnostic measuring unkept assistant memory promises
and unwritten user corrections/retractions across local session transcripts.
Writes zero files and zero DB rows; emits strictly text-free local locators
and counts (zero raw conversation text, zero target hashes, zero MCP server
labels). Runs 100% engine-free by default (works beside live PGLite serve
and on thin clients). Uses deterministic lexical detectors (combined union
S_promise | S_correction) with zero semantic inference and zero private-
transcript calibration: a clean report cannot prove everything was remembered.

Options:
  --harness H       claude-code (default, full 5+1) | codex | hermes |
                    openclaw | all (non-claude harnesses report degraded)
  --since T         ISO timestamp or relative duration like 7d, 30d (default: 7d)
  --limit N         Max sessions to audit (default: 200; 0 = uncapped)
  --seed S          Optional integer seed for deterministic locator ordering
                    (recommended: 42 for Stage-2 hand-labeling)
  --max-bytes N     Per-file read cap (default: 10485760 / 10mb; hard cap: 50mb)
  --include-self    Include gbrain's own claude-cli subprocess transcripts
  --check-db        Read-only zero-migration DB enrichment (resolves pending
                    write_request UUIDs via persistence_requests.request_id,
                    ambient writeback via facts.source_session, and pre-existing
                    facts/canonical pages excluding type=conversation archives)
  --json            Machine-readable schema_version: 1 JSON output
  --help, -h        Show this help
`;

/** deprecations.d/transcripts_audit_unwritten_deprecated.md */
export const AUDIT_UNWRITTEN_DEPRECATED = '`gbrain transcripts audit-unwritten` is deprecated and will be removed on or after 2027-01-12. Nothing replaces it: ask your agent to check your sessions for promises it did not save.';

export type HarnessFilter = 'claude-code' | 'codex' | 'hermes' | 'openclaw' | 'all';

const VALID_HARNESSES: ReadonlySet<string> = new Set(['claude-code', 'codex', 'hermes', 'openclaw', 'all']);

export interface ParsedAuditUnwrittenArgs {
  paths: string[];
  harness: HarnessFilter;
  sinceRaw: string;
  sinceDate: Date;
  limit: number;
  seed?: number;
  maxBytes: number;
  includeSelf: boolean;
  checkDb: boolean;
  json: boolean;
}

export interface AuditUnwrittenReport {
  schema_version: 1;
  read_only: true;
  ephemeral: true;
  raw_text_emitted: false;
  harness: HarnessFilter;
  since: string;
  limit: number;
  seed?: number;
  check_db: boolean;
  files_discovered: number;
  files_audited: number;
  files_skipped_by_reason: Record<string, number>;
  degraded: boolean;
  degraded_reasons: string[];
  degraded_harnesses: string[];
  exchanges_scanned: number;
  complete_evidence_exchanges: number;
  exchanges_signalled: number;
  complete_evidence_signalled: number;
  counts_by_signal_class: {
    assistant_promise: number;
    user_correction: number;
    both_compound: number;
  };
  counts_by_execution_state: Record<ExecutionState, number>;
  counts_by_severity: Record<DiagnosticSeverity, number>;
  omission_rate: number | null;
  findings: WritePromiseFinding[];
}

export interface AuditUnwrittenDeps {
  connectEngine?: (opts?: { readOnly?: boolean; probeOnly?: boolean }) => Promise<BrainEngine>;
  /** Injected read-only engine for hermetic unit tests. */
  engine?: BrainEngine;
  /** True when invoked from thin-client-routing.ts. */
  isThinClient?: boolean;
  /** Test seam: override static harness discovery roots. */
  roots?: HarnessRoot[];
  /** Test seam: override file config. */
  fileConfig?: GBrainConfig | null;
  /** Test seam: override MCP server label map. */
  mcpServers?: McpServerKindMap;
  /** Test seam: override PGLite live holder probe. */
  probePgliteHolder?: (dataDir: string) => { pid?: number; serve?: boolean } | null;
  /** Test seam: capture stdout/stderr without writing process streams. */
  writeStdout?: (text: string) => void;
  writeStderr?: (text: string) => void;
}

function expandHome(raw: string): string {
  if (raw === '~') return homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return homedir() + raw.slice(1);
  return raw;
}

/** Own `--flag value` and `--flag=value` parser (registered in OWN_EQUALS_PARSERS). */
export function parseAuditUnwrittenArgs(
  args: readonly string[],
): ParsedAuditUnwrittenArgs | { help: true } | { error: string } {
  const paths: string[] = [];
  let harness: HarnessFilter = 'claude-code';
  let sinceRaw = '7d';
  let limit = 200;
  let seed: number | undefined;
  let maxBytes = TRANSCRIPT_MAX_BYTES_DEFAULT;
  let includeSelf = false;
  let checkDb = false;
  let json = false;
  let pastDashDash = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (pastDashDash) {
      paths.push(a);
      continue;
    }
    if (a === '--') {
      pastDashDash = true;
      continue;
    }
    if (a === '--help' || a === '-h') return { help: true };

    const eq = a.indexOf('=');
    const flag = eq >= 0 && a.startsWith('--') ? a.slice(0, eq) : a;
    const eqVal = eq >= 0 && a.startsWith('--') ? a.slice(eq + 1) : undefined;

    if (flag === '--json') {
      if (eqVal !== undefined && eqVal !== 'true') {
        return { error: '--json is a switch and takes no value (write --json on its own).' };
      }
      json = true;
      continue;
    }
    if (flag === '--include-self' || flag === '--check-db' || flag === '--help') {
      if (eqVal !== undefined) {
        return { error: `${flag} is a switch and takes no value (write ${flag} on its own).` };
      }
      if (flag === '--include-self') includeSelf = true;
      else if (flag === '--check-db') checkDb = true;
      else return { help: true };
      continue;
    }

    const readVal = (): string | null => {
      if (eqVal !== undefined) return eqVal;
      if (i + 1 >= args.length) return null;
      return args[++i]!;
    };

    if (flag === '--harness') {
      const v = readVal();
      if (!v || !VALID_HARNESSES.has(v)) {
        return { error: `--harness must be one of claude-code, codex, hermes, openclaw, or all (got '${v ?? ''}').` };
      }
      harness = v as HarnessFilter;
      continue;
    }
    if (flag === '--since') {
      const v = readVal();
      if (!v) return { error: '--since requires an ISO timestamp or relative duration like 7d or 30d.' };
      sinceRaw = v;
      continue;
    }
    if (flag === '--limit') {
      const v = readVal();
      if (!v || !/^\d+$/.test(v)) return { error: `--limit must be a non-negative integer (0 = uncapped; got '${v ?? ''}').` };
      limit = Number.parseInt(v, 10);
      continue;
    }
    if (flag === '--seed') {
      const v = readVal();
      if (!v || !/^-?\d+$/.test(v)) return { error: `--seed must be an integer (got '${v ?? ''}').` };
      seed = Number.parseInt(v, 10);
      continue;
    }
    if (flag === '--max-bytes') {
      const v = readVal();
      const parsed = parseTranscriptMaxBytes(v ?? undefined, 'max-bytes');
      if (!parsed.ok) return { error: parsed.error };
      if (parsed.bytes > TRANSCRIPT_HARD_CAP_BYTES) {
        return { error: `max-bytes exceeds the 50mb (${TRANSCRIPT_HARD_CAP_BYTES} bytes) JSONL hard cap.` };
      }
      maxBytes = parsed.bytes;
      continue;
    }
    if (a.startsWith('-')) {
      return { error: `Unknown flag for gbrain transcripts audit-unwritten: ${a}` };
    }
    paths.push(a);
  }

  const sinceDate = parseSinceParam(sinceRaw);
  if (!sinceDate) {
    return { error: `Invalid --since value '${sinceRaw}': pass an ISO timestamp or relative duration like 7d or 30d.` };
  }

  return { paths, harness, sinceRaw, sinceDate, limit, ...(seed !== undefined ? { seed } : {}), maxBytes, includeSelf, checkDb, json };
}

/** Deterministic seeded Fisher-Yates shuffle (Mulberry32 PRNG) for Stage-2 hand-labeling samples. */
function seededShuffle<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  let s = seed | 0;
  const nextRand = (): number => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(nextRand() * (i + 1));
    const tmp = out[i]!;
    out[i] = out[j]!;
    out[j] = tmp;
  }
  return out;
}

interface CandidateFile {
  path: string;
  harness: AuditHarness;
  mtimeMs: number;
  bytes: number;
}

function mapFormatToHarness(fmt: string): AuditHarness | null {
  if (fmt === 'claude-code' || fmt === 'codex' || fmt === 'hermes' || fmt === 'openclaw') return fmt;
  return null;
}

function validateExplicitPaths(
  rawPaths: readonly string[],
  maxBytes: number,
  json: boolean,
): CandidateFile[] {
  const files: CandidateFile[] = [];
  for (const raw of rawPaths) {
    const p = expandHome(raw);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(p);
    } catch (e) {
      const errno = (e as NodeJS.ErrnoException | null)?.code ?? 'UNKNOWN';
      const reason = errno === 'ENOENT' ? 'enoent' : errno === 'EACCES' || errno === 'EPERM' ? 'eacces' : 'unreadable';
      exitCliError(
        opError(
          'write_promise_audit_path_unreadable',
          `Cannot read explicit transcript path (${errno}): ${p}`,
          'Pass a readable regular .jsonl transcript file under --max-bytes and rerun.',
          { reason },
        ),
        'transcripts',
        { json, extra: { effects: 'none', errno } },
      );
    }
    if (st.isSymbolicLink()) {
      exitCliError(
        opError(
          'write_promise_audit_path_unreadable',
          `Refused symlink transcript path: ${p}`,
          'Pass the real regular transcript file path instead of a symlink.',
          { reason: 'symlink' },
        ),
        'transcripts',
        { json, extra: { effects: 'none' } },
      );
    }
    if (!st.isFile()) {
      exitCliError(
        opError(
          'write_promise_audit_path_unreadable',
          `Refused non-regular transcript path (directory, FIFO, or device): ${p}`,
          'Pass a regular .jsonl transcript file path.',
          { reason: 'not_file' },
        ),
        'transcripts',
        { json, extra: { effects: 'none' } },
      );
    }
    if (st.size > TRANSCRIPT_HARD_CAP_BYTES) {
      exitCliError(
        opError(
          'write_promise_audit_path_unreadable',
          `Transcript exceeds 50 MB hard cap (${st.size} bytes): ${p}`,
          'Audit a smaller session file or split the transcript.',
          { reason: 'too_large' },
        ),
        'transcripts',
        { json, extra: { effects: 'none' } },
      );
    }
    const det = detectAdapter(p);
    if (!det.ok) {
      if (det.reason === 'symlink') {
        exitCliError(
          opError(
            'write_promise_audit_path_unreadable',
            `Refused symlink transcript path: ${p}`,
            'Pass the real regular transcript file path instead of a symlink.',
            { reason: 'symlink' },
          ),
          'transcripts',
          { json, extra: { effects: 'none' } },
        );
      }
      if (det.reason === 'unreadable') {
        const errno = det.errno ?? 'UNKNOWN';
        const reason = errno === 'ENOENT' ? 'enoent' : errno === 'EACCES' || errno === 'EPERM' ? 'eacces' : 'unreadable';
        exitCliError(
          opError(
            'write_promise_audit_path_unreadable',
            `Cannot read explicit transcript path (${errno}): ${p}`,
            'Pass a readable regular .jsonl transcript file under --max-bytes and rerun.',
            { reason },
          ),
          'transcripts',
          { json, extra: { effects: 'none', errno } },
        );
      }
    }
    const detectedHarness = det.ok ? mapFormatToHarness(det.adapter.format) : null;
    // Recognized non-Claude formats (grok, gemini-cli, chatgpt-export, claude-export) are honest blind harnesses;
    // only allow synthetic/minimal Claude Code JSONL fallback when det.reason === 'unknown_format'.
    const harness: AuditHarness = det.ok ? (detectedHarness ?? 'pull_only') : 'claude-code';
    files.push({ path: p, harness, mtimeMs: st.mtimeMs, bytes: st.size });
  }
  void maxBytes;
  return files;
}

function discoverCandidateFiles(
  parsed: ParsedAuditUnwrittenArgs,
  deps: AuditUnwrittenDeps,
): {
  files: CandidateFile[];
  filesDiscovered: number;
  skippedByReason: Record<string, number>;
  degradedHarnesses: string[];
} {
  const bump = (map: Record<string, number>, key: string) => {
    map[key] = (map[key] ?? 0) + 1;
  };
  const skippedByReason: Record<string, number> = {};
  const allowedFormats: ReadonlySet<string> =
    parsed.harness === 'all' ? new Set(['claude-code', 'codex', 'hermes', 'openclaw']) : new Set([parsed.harness]);

  const discovered = discoverTranscriptFiles(deps.roots, { includeSelf: parsed.includeSelf }).filter((d) =>
    allowedFormats.has(d.format),
  );
  const sinceMs = parsed.sinceDate.getTime();
  const candidates: CandidateFile[] = [];
  const blindHarnessesSeen = new Set<string>();

  for (const item of discovered) {
    const h = mapFormatToHarness(item.format);
    if (!h) continue;
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(item.path);
    } catch {
      bump(skippedByReason, 'unreadable');
      continue;
    }
    if (st.isSymbolicLink()) {
      bump(skippedByReason, 'symlink');
      continue;
    }
    if (!st.isFile()) {
      bump(skippedByReason, 'not_file');
      continue;
    }
    if (st.mtimeMs < sinceMs) {
      bump(skippedByReason, 'before_since');
      continue;
    }
    if (h !== 'claude-code') {
      blindHarnessesSeen.add(h);
    }
    if (h === 'claude-code' && st.size > TRANSCRIPT_HARD_CAP_BYTES) {
      bump(skippedByReason, 'exceeds_hard_cap');
      continue;
    }
    candidates.push({ path: item.path, harness: h, mtimeMs: st.mtimeMs, bytes: st.size });
  }

  // Deterministic newest-first ordering (mtimeMs desc, tie-break path asc)
  candidates.sort((a, b) => (b.mtimeMs !== a.mtimeMs ? b.mtimeMs - a.mtimeMs : a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const limited = parsed.limit === 0 ? candidates : candidates.slice(0, parsed.limit);
  if (parsed.limit > 0 && candidates.length > parsed.limit) {
    skippedByReason.over_limit = candidates.length - parsed.limit;
  }

  return {
    files: limited,
    filesDiscovered: discovered.length,
    skippedByReason,
    degradedHarnesses: Array.from(blindHarnessesSeen).sort(),
  };
}

// ── Zero-Migration Read-Only --check-db Enrichment ──────────────────────────

const MAX_MCP_CONFIG_BYTES = 1024 * 1024;

function readOptionalJsonRecord(path: string): Record<string, unknown> | null {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_MCP_CONFIG_BYTES) return null;
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch { // silent-read-ok: missing/unreadable/symlinked/oversized optional local harness MCP config falls back to default label classification
    return null;
  }
}

/**
 * Resolve local Claude Code MCP server labels transiently in RAM from
 * ~/.claude.json (user + project scopes) and <projectDir>/.mcp.json.
 * Returned map is kept strictly in RAM and raw server labels are never emitted.
 */
export function resolveLocalGbrainMcpServers(opts: {
  userConfigPath?: string;
  cachedUserConfig?: Record<string, unknown> | null;
  projectDir?: string;
  remoteMcpUrl?: string;
} = {}): McpServerKindMap {
  const userConfig =
    opts.cachedUserConfig !== undefined
      ? opts.cachedUserConfig
      : readOptionalJsonRecord(opts.userConfigPath ?? claudeUserMcpConfigPath());
  const safeProjectDir = opts.projectDir && isAbsolute(opts.projectDir) ? opts.projectDir : undefined;
  const projectConfig = safeProjectDir ? readOptionalJsonRecord(join(safeProjectDir, '.mcp.json')) : null;
  return resolveGbrainMcpServersFromRecords({
    userConfig,
    projectConfig,
    projectDir: safeProjectDir,
    remoteMcpUrl: opts.remoteMcpUrl,
  });
}

function isSingleWriterEngineKind(kind: EngineKind | undefined): boolean {
  if (!kind) return false;
  switch (kind) {
    case 'pglite': return true;
    case 'postgres':
    case 'rust': return false;
    default: {
      const unreachable: never = kind;
      return unreachable;
    }
  }
}

function resolvePgliteDataDirForCheckDb(cfg: GBrainConfig): string | null {
  const brainId = resolveBrainId(getCliOptions().brain);
  if (brainId !== HOST_BRAIN_ID) {
    const mount = loadMounts().find((m) => m.id === brainId || m.alias === brainId);
    if (mount && isSingleWriterEngineKind(mount.engine) && mount.database_path) return mount.database_path;
    return null;
  }
  if (!cfg.database_url && cfg.database_path && isSingleWriterEngineKind(cfg.engine ?? 'pglite')) return cfg.database_path;
  return null;
}

const ENGINE_FREE_RETRY_FIX = {
  argv: ['gbrain', 'transcripts', 'audit-unwritten', '--json'],
  consent: [],
  actor: 'agent' as const,
  why: 'Runs the read-only transcript audit engine-free without opening the brain database; writes nothing.',
  requires_exclusive: false,
};

const NO_EVIDENCE_WIDEN_FIX = {
  argv: ['gbrain', 'transcripts', 'audit-unwritten', '--harness', 'claude-code', '--since', '30d', '--json'],
  consent: [],
  actor: 'agent' as const,
  why: 'Runs the read-only Claude Code transcript audit over a wider 30-day window; writes nothing.',
  requires_exclusive: false,
};

const ALL_INCOMPLETE_CHECK_DB_FIX = {
  argv: ['gbrain', 'transcripts', 'audit-unwritten', '--harness', 'claude-code', '--check-db', '--json'],
  consent: [],
  actor: 'agent' as const,
  why: 'Re-runs the read-only Claude Code audit with --check-db to resolve pending receipts and ambient writeback; writes nothing.',
  requires_exclusive: false,
};

async function openReadOnlyEngineForAudit(
  json: boolean,
  deps: AuditUnwrittenDeps,
): Promise<{ engine: BrainEngine; owned: boolean }> {
  if (deps.engine) return { engine: deps.engine, owned: false };

  const cfg = deps.fileConfig !== undefined ? deps.fileConfig : loadConfig();
  if (deps.isThinClient || (cfg && isThinClient(cfg) && !cfg.database_url)) {
    exitCliError(
      opError(
        'write_promise_audit_db_unavailable',
        'Thin-client install has no local database for --check-db.',
        'Re-run without --check-db for the engine-free local audit.',
        { reason: 'thin_client_no_local_db', fix: ENGINE_FREE_RETRY_FIX },
      ),
      'transcripts',
      { json, extra: { effects: 'none' } },
    );
  }
  if (!cfg) {
    exitCliError(
      opError(
        'write_promise_audit_db_unavailable',
        'No local GBrain configuration found for --check-db.',
        'Re-run without --check-db for the engine-free local audit.',
        { reason: 'no_brain', fix: ENGINE_FREE_RETRY_FIX },
      ),
      'transcripts',
      { json, extra: { effects: 'none' } },
    );
  }

  const pgliteDir = resolvePgliteDataDirForCheckDb(cfg);
  if (pgliteDir) {
    const probe = deps.probePgliteHolder ?? probeLivePgliteHolder;
    let holder: { pid?: number; serve?: boolean } | null = null;
    try {
      holder = probe(pgliteDir);
    } catch {
      holder = null;
    }
    if (holder) {
      exitCliError(
        opError(
          'write_promise_audit_db_unavailable',
          `A live local PGLite holder${holder.pid ? ` (pid ${holder.pid})` : ''} owns this brain lock; --check-db will not contend for the lock.`,
          'Re-run without --check-db for the engine-free local audit (never stop gbrain serve just for this diagnostic).',
          { reason: 'pglite_live_serve', fix: ENGINE_FREE_RETRY_FIX },
        ),
        'transcripts',
        { json, extra: { effects: 'none' } },
      );
    }
  }

  if (!deps.connectEngine) {
    exitCliError(
      opError(
        'write_promise_audit_db_unavailable',
        'No database connector available for --check-db.',
        'Re-run without --check-db for the engine-free local audit.',
        { reason: 'db_connect_failed', fix: ENGINE_FREE_RETRY_FIX },
      ),
      'transcripts',
      { json, extra: { effects: 'none' } },
    );
  }

  try {
    const engine = await deps.connectEngine({ readOnly: true, probeOnly: true });
    return { engine, owned: true };
  } catch (e) {
    const rawMsg = e instanceof Error ? e.message : String(e);
    const safeMsg = redactConnectionInfo(redactUrlsInText(rawMsg));
    exitCliError(
      opError(
        'write_promise_audit_db_unavailable',
        `Could not open the brain database read-only for --check-db: ${safeMsg}`,
        'Re-run without --check-db for the engine-free local audit.',
        { reason: 'db_connect_failed', fix: ENGINE_FREE_RETRY_FIX },
      ),
      'transcripts',
      { json, extra: { effects: 'none' } },
    );
  }
}

interface StoredCandidateRow {
  contentWords: string[];
  entityWords: string[];
  createdAtMs: number;
  isFact: boolean;
}

const MAX_DB_FACTS_PER_SOURCE = 2000;
const MAX_DB_PAGES_PER_SOURCE = 2000;
const FACT_KEYSET_PAGE_SIZE = 100;
const PAGE_KEYSET_PAGE_SIZE = 200;

function isMissingRelationError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === '42P01') return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /relation\s+"?persistence_requests"?\s+does not exist/i.test(msg);
}

async function buildDbEnrichment(
  engine: BrainEngine,
  pendingIds: readonly string[],
  sessionIds: readonly string[],
): Promise<{
  pendingRequests: Map<string, PendingRequestResolution>;
  factsBySession: Map<string, Array<{ fact: string; entity_slug: string | null; created_at: string }>>;
  checkAlreadyStored: (exchangeTokens: readonly string[], exchangeTs: string) => { matched: boolean; hasLiveConflict: boolean };
  degradedReasons: string[];
}> {
  const degradedReasons: string[] = [];
  const pendingRequests = new Map<string, PendingRequestResolution>();
  const normalizedPendingIds = Array.from(new Set(pendingIds.map((id) => id.toLowerCase())));
  if (normalizedPendingIds.length > 0) {
    // Batched UUID join strictly on persistence_requests.request_id (NEVER .id!) using a single array bind param
    let rows: Array<{ request_id: string; state: string; principal_kind: string; principal_id: string }> | null = null;
    try {
      rows = await engine.executeRaw<{ request_id: string; state: string; principal_kind: string; principal_id: string }>(
        'SELECT request_id::text AS request_id, state, principal_kind, principal_id FROM persistence_requests WHERE request_id = ANY($1::uuid[])',
        [normalizedPendingIds],
      );
    } catch (e) { // capability-refusal-ok: an engine without executeRaw, or a database without persistence_requests, degrades pending receipts to unresolvable with an explicit degraded_reason
      if (isEngineCapabilityRefusal(e) || isMissingRelationError(e)) {
        degradedReasons.push('persistence_requests_unavailable');
        for (const id of normalizedPendingIds) {
          pendingRequests.set(id, { status: 'unresolvable' });
        }
      } else {
        throw e;
      }
    }
    if (rows !== null) {
      const grouped = new Map<string, Array<{ state: string; principal: string }>>();
      for (const r of rows) {
        const normId = r.request_id.toLowerCase();
        const list = grouped.get(normId) ?? [];
        list.push({ state: r.state, principal: `${r.principal_kind}:${r.principal_id}` });
        grouped.set(normId, list);
      }
      for (const id of normalizedPendingIds) {
        const matches = grouped.get(id) ?? [];
        if (matches.length === 0) {
          pendingRequests.set(id, { status: 'unresolvable' });
        } else if (matches.length > 1) {
          // Multi-principal collision on request_id -> fail-honest receipt_ambiguous
          pendingRequests.set(id, { status: 'ambiguous' });
        } else {
          const st = matches[0]!.state;
          if (st === 'committed') pendingRequests.set(id, { status: 'committed' });
          else if (st === 'cancelled') pendingRequests.set(id, { status: 'cancelled' });
          else if (st === 'failed' || st === 'conflict') pendingRequests.set(id, { status: 'failed' });
          else pendingRequests.set(id, { status: 'pending' });
        }
      }
    }
  }

  const allSources = await engine.listAllSources({ includeArchived: false });
  const sourceIds = allSources.length > 0 ? allSources.map((s) => s.id) : ['default'];

  // Ambient writeback facts keyed by source_session (via typed BrainEngine method, bounded by MAX_SEARCH_LIMIT=100)
  const factsBySession = new Map<string, Array<{ fact: string; entity_slug: string | null; created_at: string }>>();
  const uniqueSessions = Array.from(new Set(sessionIds.filter(Boolean)));
  for (const sourceId of sourceIds) {
    for (const sid of uniqueSessions) {
      const rows = await engine.listFactsBySession(sourceId, sid, { activeOnly: true, limit: FACT_KEYSET_PAGE_SIZE });
      if (rows.length === 0) continue;
      if (rows.length >= FACT_KEYSET_PAGE_SIZE && !degradedReasons.includes('db_session_facts_truncated')) {
        degradedReasons.push('db_session_facts_truncated');
      }
      const list = factsBySession.get(sid) ?? [];
      for (const r of rows) {
        list.push({
          fact: r.fact,
          entity_slug: r.entity_slug,
          created_at: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
        });
      }
      factsBySession.set(sid, list);
    }
  }

  // Paginate canonical facts via keyset (never silently clamped at MAX_SEARCH_LIMIT=100) and
  // paginate non-conversation page headers via slugAfter + listColumnsOnly:true (never loading bodies
  // and never letting type === 'conversation' archive pages crowd out canonical pages).
  const storedCandidates: StoredCandidateRow[] = [];
  let useListColumnsOnly = true;
  for (const sourceId of sourceIds) {
    let factCount = 0;
    let factCursor: { createdAt: string; id: number | null } | null = null;
    while (factCount < MAX_DB_FACTS_PER_SOURCE) {
      const page = await engine.listFactsKeyset(sourceId, factCursor, { activeOnly: true, limit: FACT_KEYSET_PAGE_SIZE });
      if (page.length === 0) break;
      for (const r of page) {
        const entityWords = r.entity_slug ? extractAtomicTokens(r.entity_slug) : [];
        const entitySet = new Set(entityWords);
        const contentWords = extractAtomicTokens(r.fact).filter((w) => !entitySet.has(w));
        const ms = r.created_at instanceof Date ? r.created_at.getTime() : Date.parse(String(r.created_at));
        if (contentWords.length > 0 && Number.isFinite(ms)) {
          storedCandidates.push({ contentWords, entityWords, createdAtMs: ms, isFact: true });
        }
        factCount++;
      }
      if (page.length < FACT_KEYSET_PAGE_SIZE) break;
      const last = page[page.length - 1]!;
      const lastIso = last.created_at_iso ?? (last.created_at instanceof Date ? last.created_at.toISOString() : String(last.created_at));
      factCursor = { createdAt: lastIso, id: last.id };
      if (factCount >= MAX_DB_FACTS_PER_SOURCE) {
        if (!degradedReasons.includes('db_facts_truncated')) degradedReasons.push('db_facts_truncated');
      }
    }

    const MAX_DB_PAGES_SCANNED_PER_SOURCE = 4000;
    let pageCount = 0;
    let scannedPages = 0;
    let slugAfter: string | undefined;
    while (pageCount < MAX_DB_PAGES_PER_SOURCE && scannedPages < MAX_DB_PAGES_SCANNED_PER_SOURCE) {
      let pageRows: Awaited<ReturnType<BrainEngine['listPages']>>;
      try {
        pageRows = await engine.listPages({
          sourceId,
          excludeSlugPrefixes: ['conversations/'],
          ...(useListColumnsOnly ? { listColumnsOnly: true } : {}),
          sort: 'slug',
          ...(slugAfter ? { slugAfter } : {}),
          limit: PAGE_KEYSET_PAGE_SIZE,
        });
      } catch (e) { // capability-refusal-ok: an engine that rejects listColumnsOnly; latch false and retry full listPages cleanly
        if (useListColumnsOnly && isEngineCapabilityRefusal(e)) {
          useListColumnsOnly = false;
          pageRows = await engine.listPages({
            sourceId,
            excludeSlugPrefixes: ['conversations/'],
            sort: 'slug',
            ...(slugAfter ? { slugAfter } : {}),
            limit: PAGE_KEYSET_PAGE_SIZE,
          });
        } else {
          throw e;
        }
      }
      if (pageRows.length === 0) break;
      let truncatedMidBatch = false;
      for (let idx = 0; idx < pageRows.length; idx++) {
        const r = pageRows[idx]!;
        scannedPages++;
        if (r.type !== 'conversation') {
          const entityWords = extractAtomicTokens(r.slug);
          const entitySet = new Set(entityWords);
          const contentWords = extractAtomicTokens(r.title ?? '').filter((w) => !entitySet.has(w));
          const ms = r.created_at instanceof Date ? r.created_at.getTime() : Date.parse(String(r.created_at));
          if (contentWords.length > 0 && Number.isFinite(ms)) {
            storedCandidates.push({ contentWords, entityWords, createdAtMs: ms, isFact: false });
          }
          pageCount++;
        }
        if (pageCount >= MAX_DB_PAGES_PER_SOURCE || scannedPages >= MAX_DB_PAGES_SCANNED_PER_SOURCE) {
          if (idx + 1 < pageRows.length || pageRows.length >= PAGE_KEYSET_PAGE_SIZE) {
            truncatedMidBatch = true;
          }
          break;
        }
      }
      if (truncatedMidBatch) {
        if (!degradedReasons.includes('db_pages_truncated')) degradedReasons.push('db_pages_truncated');
        break;
      }
      if (pageRows.length < PAGE_KEYSET_PAGE_SIZE) break;
      slugAfter = pageRows[pageRows.length - 1]!.slug;
    }
  }

  const checkAlreadyStored = (
    exchangeTokens: readonly string[],
    exchangeTs: string,
  ): { matched: boolean; hasLiveConflict: boolean } => {
    if (exchangeTokens.length === 0) return { matched: false, hasLiveConflict: false };
    // Fail closed when exchange timestamp is missing/unparseable: never excuse an undated exchange with future facts.
    const exMs = exchangeTs ? Date.parse(exchangeTs) : Number.NaN;
    if (!Number.isFinite(exMs)) return { matched: false, hasLiveConflict: false };
    const exchangeAtomicSet = new Set<string>();
    for (const tok of exchangeTokens) {
      for (const w of extractAtomicTokens(tok)) exchangeAtomicSet.add(w);
    }
    if (exchangeAtomicSet.size === 0) return { matched: false, hasLiveConflict: false };
    let factOverlapCount = 0;
    let hasLiveConflict = false;
    for (const row of storedCandidates) {
      if (row.createdAtMs >= exMs) continue;
      const m = evaluateStoredFactMatch(exchangeAtomicSet, row.contentWords, row.entityWords);
      if (m.hasLiveConflict) hasLiveConflict = true;
      // Only substantive canonical facts (not bare page slug+title alone) satisfy already_accurately_stored
      if (row.isFact && m.matchedFact) factOverlapCount++;
    }
    return { matched: factOverlapCount > 0, hasLiveConflict };
  };

  return { pendingRequests, factsBySession, checkAlreadyStored, degradedReasons };
}

// ── Human & JSON Output Rendering (ZERO raw text) ───────────────────────────

function renderHumanSummary(report: AuditUnwrittenReport): string {
  const lines: string[] = [
    `write-promise audit (read-only, ephemeral, zero raw text):`,
    `  scope: harness=${report.harness} since=${report.since} limit=${report.limit}${report.seed !== undefined ? ` seed=${report.seed}` : ''} check_db=${report.check_db}`,
    `  files: ${report.files_audited}/${report.files_discovered} audited`,
    `  exchanges: ${report.exchanges_scanned} scanned, ${report.complete_evidence_exchanges} complete-evidence, ${report.exchanges_signalled} signalled (${report.complete_evidence_signalled} complete-evidence)`,
    `  signals: assistant_promise=${report.counts_by_signal_class.assistant_promise}, user_correction=${report.counts_by_signal_class.user_correction}, both_compound=${report.counts_by_signal_class.both_compound}`,
    `  states: no_write_observed=${report.counts_by_execution_state.no_write_observed}, unrelated_write=${report.counts_by_execution_state.unrelated_write}, attempted_write=${report.counts_by_execution_state.attempted_write}, successful_durable_write=${report.counts_by_execution_state.successful_durable_write}, intentional_non_retention=${report.counts_by_execution_state.intentional_non_retention}, incomplete_evidence=${report.counts_by_execution_state.incomplete_evidence}`,
    `  severity: high=${report.counts_by_severity.high}, medium=${report.counts_by_severity.medium}, low=${report.counts_by_severity.low}`,
  ];
  if (report.omission_rate !== null) {
    lines.push(`  omission_rate (complete_evidence_signalled denominator): ${(report.omission_rate * 100).toFixed(1)}%`);
  }
  for (const f of report.findings.slice(0, 50)) {
    lines.push(
      `  [${f.severity}] ${f.execution_state}:${f.sub_code} (${f.signal_class}) ${f.transcript_path}:${f.line_start}-${f.line_end} ex#${f.exchange_ordinal} rules=[${f.signal_rule_ids.join(',')}]`,
    );
  }
  if (report.findings.length > 50) {
    lines.push(`  ... ${report.findings.length - 50} more locator(s); pass --json for the full list`);
  }
  return lines.join('\n');
}

// ── Main Command Entry ──────────────────────────────────────────────────────

export async function runTranscriptsAuditUnwritten(
  args: string[],
  deps: AuditUnwrittenDeps = {},
): Promise<AuditUnwrittenReport | void> {
  const writeOut = deps.writeStdout ?? ((s: string) => console.log(s));
  const writeErr = deps.writeStderr ?? ((s: string) => console.error(s));

  const parsedArgs = parseAuditUnwrittenArgs(args);
  if ('help' in parsedArgs) {
    writeOut(TRANSCRIPTS_AUDIT_UNWRITTEN_HELP);
    return;
  }
  if ('error' in parsedArgs) {
    exitCliError(
      usageError(parsedArgs.error, 'Run `gbrain transcripts audit-unwritten --help` to see supported options.'),
      'transcripts',
      { json: args.includes('--json') || args.includes('--json=true') },
    );
  }

  writeErr(AUDIT_UNWRITTEN_DEPRECATED);
  const fileCfg = deps.fileConfig !== undefined ? deps.fileConfig : loadConfigFileOnly();
  const autoWritebackEnabled = resolveWritebackConfigFromFile(fileCfg).enabled;
  const sharedOrReadOnlyPolicy = fileCfg?.brain?.audience === 'shared';

  let files: CandidateFile[];
  let filesDiscovered: number;
  let skippedByReason: Record<string, number>;
  let degradedHarnesses: string[];

  if (parsedArgs.paths.length > 0) {
    files = validateExplicitPaths(parsedArgs.paths, parsedArgs.maxBytes, parsedArgs.json);
    filesDiscovered = files.length;
    skippedByReason = {};
    degradedHarnesses = Array.from(new Set(files.filter((f) => f.harness !== 'claude-code').map((f) => f.harness))).sort();
  } else {
    const disc = discoverCandidateFiles(parsedArgs, deps);
    files = disc.files;
    filesDiscovered = disc.filesDiscovered;
    skippedByReason = disc.skippedByReason;
    degradedHarnesses = disc.degradedHarnesses;
  }

  const scanWork = createScanWork();
  const cachedUserMcpConfig = deps.mcpServers ? null : readOptionalJsonRecord(claudeUserMcpConfigPath());
  const parsedClaudeFiles: Array<{ file: CandidateFile; parsed: ParsedTranscript; mcpServers: McpServerKindMap }> = [];
  const degradedReasons = new Set<string>();
  let filesAudited = 0;
  let exchangesScanned = 0;
  let completeEvidenceExchanges = 0;
  let exchangesSignalled = 0;
  let completeEvidenceSignalled = 0;
  const allFindings: WritePromiseFinding[] = [];

  for (const f of files) {
    if (f.harness !== 'claude-code') {
      degradedReasons.add(`blind_harness:${f.harness}`);
      filesAudited++;
      continue;
    }
    let pt: ParsedTranscript;
    let mcpServers: McpServerKindMap;
    try {
      pt = parseTranscript(f.path, {
        collectToolCalls: true,
        collectWriteResultMeta: true,
        maxBytes: parsedArgs.maxBytes,
      });
      if (pt.writeMeta?.truncatedHead) degradedReasons.add('truncated_head');
      if ((pt.writeMeta?.malformedLineCount ?? 0) > 0 || (!pt.writeMeta?.truncatedHead && pt.skippedLines > 0)) {
        degradedReasons.add('malformed_jsonl_rows');
      }
      mcpServers =
        deps.mcpServers ??
        resolveLocalGbrainMcpServers({
          cachedUserConfig: cachedUserMcpConfig,
          projectDir: pt.writeMeta?.cwd,
          remoteMcpUrl: fileCfg?.remote_mcp?.mcp_url,
        });
    } catch {
      skippedByReason.parse_error = (skippedByReason.parse_error ?? 0) + 1;
      degradedReasons.add('file_parse_error');
      continue;
    }
    filesAudited++;
    if (!parsedArgs.checkDb) {
      // Engine-free default: classify and release each ParsedTranscript immediately in O(1) memory
      const summary = classifyTranscriptWritePromises(pt, {
        transcriptPath: f.path,
        harness: f.harness,
        mcpServers,
        autoWritebackEnabled,
        sharedOrReadOnlyPolicy,
        scanWork,
      });
      exchangesScanned += summary.exchanges_scanned;
      completeEvidenceExchanges += summary.complete_evidence_exchanges;
      exchangesSignalled += summary.exchanges_signalled;
      completeEvidenceSignalled += summary.complete_evidence_signalled;
      allFindings.push(...summary.findings);
    } else {
      parsedClaudeFiles.push({ file: f, parsed: pt, mcpServers });
    }
  }

  for (const [reason, count] of Object.entries(skippedByReason)) {
    if (count > 0 && reason !== 'before_since') degradedReasons.add(`skipped:${reason}`);
  }

  // Optional zero-migration read-only --check-db enrichment
  let dbHandle: { engine: BrainEngine; owned: boolean } | null = null;
  let dbData: Awaited<ReturnType<typeof buildDbEnrichment>> | null = null;
  if (parsedArgs.checkDb) {
    dbHandle = await openReadOnlyEngineForAudit(parsedArgs.json, deps);
    let enrichmentErr: unknown = null;
    try {
      const allPendingIds = parsedClaudeFiles.flatMap((entry) =>
        extractPendingRequestIdsFromTranscript(entry.parsed, entry.mcpServers),
      );
      const allSessionIds = parsedClaudeFiles.map((entry) => entry.parsed.writeMeta?.sessionId ?? '').filter(Boolean);
      dbData = await buildDbEnrichment(dbHandle.engine, Array.from(new Set(allPendingIds)), allSessionIds);
      for (const dr of dbData.degradedReasons) degradedReasons.add(dr);
    } catch (e) {
      enrichmentErr = e;
    } finally {
      if (dbHandle.owned) {
        await dbHandle.engine.disconnect().catch(() => {});
      }
    }
    if (enrichmentErr !== null) {
      const rawMsg = enrichmentErr instanceof Error ? enrichmentErr.message : String(enrichmentErr);
      const safeMsg = redactConnectionInfo(redactUrlsInText(rawMsg));
      exitCliError(
        opError(
          'write_promise_audit_db_unavailable',
          `Read-only --check-db enrichment failed: ${safeMsg}`,
          'Re-run without --check-db for the engine-free local audit.',
          { reason: 'db_connect_failed', fix: ENGINE_FREE_RETRY_FIX },
        ),
        'transcripts',
        { json: parsedArgs.json, extra: { effects: 'none' } },
      );
    }
  }

  for (const entry of parsedClaudeFiles) {
    const sid = entry.parsed.writeMeta?.sessionId ?? '';
    const dbEnrichment: WritePromiseDbEnrichment | undefined = dbData
      ? {
          pendingRequests: dbData.pendingRequests,
          sessionFacts: sid ? dbData.factsBySession.get(sid) ?? [] : [],
          checkAlreadyStored: dbData.checkAlreadyStored,
        }
      : undefined;
    const summary = classifyTranscriptWritePromises(entry.parsed, {
      transcriptPath: entry.file.path,
      harness: 'claude-code',
      mcpServers: entry.mcpServers,
      autoWritebackEnabled,
      sharedOrReadOnlyPolicy,
      db: dbEnrichment,
      scanWork,
    });
    exchangesScanned += summary.exchanges_scanned;
    completeEvidenceExchanges += summary.complete_evidence_exchanges;
    exchangesSignalled += summary.exchanges_signalled;
    completeEvidenceSignalled += summary.complete_evidence_signalled;
    allFindings.push(...summary.findings);
  }

  // Honest zero-evidence exit check
  if (exchangesScanned === 0 && degradedHarnesses.length > 0) {
    exitCliError(
      opError(
        'write_promise_audit_no_evidence',
        `Found only blind harness transcripts (${degradedHarnesses.join(', ')}) with zero complete-evidence exchanges.`,
        'Pass --harness claude-code, widen --since 30d, or supply an explicit Claude Code .jsonl path.',
        { reason: 'blind_harness_only', fix: NO_EVIDENCE_WIDEN_FIX },
      ),
      'transcripts',
      {
        json: parsedArgs.json,
        extra: {
          effects: 'none',
          files_discovered: filesDiscovered,
          files_skipped_by_reason: skippedByReason,
          degraded_harnesses: degradedHarnesses,
        },
      },
    );
  }
  if (exchangesScanned === 0) {
    exitCliError(
      opError(
        'write_promise_audit_no_evidence',
        `Zero auditable exchanges found for --harness ${parsedArgs.harness} --since ${parsedArgs.sinceRaw}.`,
        'Pass --harness claude-code, widen --since 30d, or supply an explicit Claude Code .jsonl path.',
        { reason: 'empty_window', fix: NO_EVIDENCE_WIDEN_FIX },
      ),
      'transcripts',
      {
        json: parsedArgs.json,
        extra: {
          effects: 'none',
          files_discovered: filesDiscovered,
          files_skipped_by_reason: skippedByReason,
          degraded_harnesses: degradedHarnesses,
        },
      },
    );
  }
  if (exchangesSignalled > 0 && completeEvidenceSignalled === 0) {
    exitCliError(
      opError(
        'write_promise_audit_no_evidence',
        `All ${exchangesSignalled} signalled exchange(s) had incomplete evidence (denominator = 0).`,
        'Re-run with --check-db (if auto_writeback is on), pass --harness claude-code, or widen --since 30d.',
        { reason: 'all_incomplete_evidence', fix: parsedArgs.checkDb ? NO_EVIDENCE_WIDEN_FIX : ALL_INCOMPLETE_CHECK_DB_FIX },
      ),
      'transcripts',
      {
        json: parsedArgs.json,
        extra: {
          effects: 'none',
          files_discovered: filesDiscovered,
          files_skipped_by_reason: skippedByReason,
          degraded_harnesses: degradedHarnesses,
          exchanges_scanned: exchangesScanned,
          exchanges_signalled: exchangesSignalled,
        },
      },
    );
  }

  const orderedFindings = parsedArgs.seed !== undefined ? seededShuffle(allFindings, parsedArgs.seed) : allFindings;

  const countsBySignal = { assistant_promise: 0, user_correction: 0, both_compound: 0 };
  const countsByState = Object.fromEntries(EXECUTION_STATES.map((s) => [s, 0])) as Record<ExecutionState, number>;
  const countsBySeverity: Record<DiagnosticSeverity, number> = { high: 0, medium: 0, low: 0 };

  for (const f of orderedFindings) {
    countsBySignal[f.signal_class]++;
    countsByState[f.execution_state]++;
    countsBySeverity[f.severity]++;
  }

  const gapCount = countsByState.no_write_observed + countsByState.unrelated_write;
  const omissionRate = completeEvidenceSignalled > 0 ? Number((gapCount / completeEvidenceSignalled).toFixed(4)) : null;
  const degradedReasonsArr = Array.from(degradedReasons).sort();
  const degraded = degradedReasonsArr.length > 0;

  if (degraded) {
    writeErr(`[gbrain degraded: ${degradedReasonsArr.join(', ')}]`);
  }

  const report: AuditUnwrittenReport = {
    schema_version: 1,
    read_only: true,
    ephemeral: true,
    raw_text_emitted: false,
    harness: parsedArgs.harness,
    since: parsedArgs.sinceRaw,
    limit: parsedArgs.limit,
    ...(parsedArgs.seed !== undefined ? { seed: parsedArgs.seed } : {}),
    check_db: parsedArgs.checkDb,
    files_discovered: filesDiscovered,
    files_audited: filesAudited,
    files_skipped_by_reason: skippedByReason,
    degraded,
    degraded_reasons: degradedReasonsArr,
    degraded_harnesses: degradedHarnesses,
    exchanges_scanned: exchangesScanned,
    complete_evidence_exchanges: completeEvidenceExchanges,
    exchanges_signalled: exchangesSignalled,
    complete_evidence_signalled: completeEvidenceSignalled,
    counts_by_signal_class: countsBySignal,
    counts_by_execution_state: countsByState,
    counts_by_severity: countsBySeverity,
    omission_rate: omissionRate,
    findings: orderedFindings,
  };

  if (parsedArgs.json) {
    writeOut(JSON.stringify(report, null, 2));
  } else {
    writeOut(renderHumanSummary(report));
  }
  return report;
}
