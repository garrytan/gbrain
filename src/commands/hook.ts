/**
 * hook.ts — `gbrain hook <event>`: the harness-side hook command
 * (agent-bootstrap plan: D5, A3, A9, G3, G4, G15, B3, B4, ENG-1, S3#2,
 * S3#7, S3#8).
 *
 * ENGINE-FREE BY CONSTRUCTION (plan D5): `gbrain serve` holds the PGLite
 * single-writer lock for its lifetime, so this command NEVER imports an
 * engine or connectEngine — config comes from `loadConfig()` only, per-turn
 * context comes from serve's resolve-IPC unix socket (requestTurnContext),
 * and everything else is plain file reads/writes. Registered in cli.ts's
 * no-engine dispatch branch (CLI_ONLY + handleCliOnly, before the
 * connectEngine terminator) and must never enter THIN_CLIENT_REFUSED
 * [ENG-2].
 *
 * FAIL-OPEN CONTRACT: a hook failure must never break the user's session.
 * Every event exits 0 (empty stdout on failure) and records a heartbeat
 * line; only a CLI usage error (unknown event) exits non-zero. The
 * `GBRAIN_HOOKS=0` env kill switch short-circuits every event.
 *
 * HEARTBEAT [S3#7, B3]: append-JSONL at
 * `<gbrain home>/integrations/hooks/heartbeat.jsonl` — counters, durations,
 * and error CODES only, never prompt/fact/slug text. Dir 0700, file capped
 * at HEARTBEAT_MAX_LINES (tail-rewrite). `readHeartbeatTail` is the
 * doctor/status read surface.
 *
 * Events:
 *   session-start  digest to stdout from FILE reads only (≤1.5s; ≤4s while a
 *                  setup-wired harness's serve starts) [A3,G4,B3,B4]
 *   user-prompt    stdin hook JSON → IPC turn_context → additionalContext
 *                  JSON on stdout (≤800ms, ≤10000 chars) [ENG-1,S3#8,A9]
 *   stop           append to the per-session live buffer + 7-day GC [G15]
 *   session-end    transcript → secret-scanned corpus file, retention prune,
 *                  parser-drift detection, detached background workspace push
 *                  [S3#2,G3,G15]
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { execFile, spawn } from '../core/spawn.ts';
import { gitChildEnv } from '../core/git-env.ts';
import { ensureGbrainHome, resolveGbrainHome } from '../core/gbrain-home.ts'; import { assertValidGbrainHomeForWrite } from '../core/gbrain-home-guard.ts'; import { readContinuityTurn1BlockForSession } from './continuity-turn1-snapshot.ts';
import { loadConfig, type GBrainConfig } from '../core/config.ts';
import { tryLoadConfig } from '../cli/safe-config.ts';
import {
  IPC_UNAVAILABLE, hookBudgetsForConfig, hookIpcForConfig,
  requestTurnContext, requestContextPack,
  type TurnContextResponse, type ContextPackResponse,
} from '../core/context/resolve-ipc.ts';
import { PACK_UNANSWERED_LINE, packOtherSourceLine, SEEN_REVISIONS } from '../core/context/pack-headings.ts';
import { contextSourceId, firstSessionPackOutcome, requestSessionStartPack, sessionStartAwaitsServe, sessionStartPackUnanswered, settleFirstSession, type FirstSessionPackState } from '../core/context/session-start-pack.ts';
import { recordFirstSessionOutcome } from '../core/context/session-start-sections.ts';
import type { WindowTurn } from '../core/context/entity-salience.ts';
import {
  confineTranscriptPath, isRelayedMessageText,
  parseTranscript,
  toCorpusText,
} from '../core/transcripts/claude-code-jsonl.ts';
import {
  bankCompactSegment,
  bankWritebackTurn,
  decideCorpusMode,
  redactCorpusText,
  gcCorpusArtifacts,
  gcCorpusTurnFiles,
  corpusRetentionDays,
  CORPUS_FAILURE_SUFFIX, CORPUS_PROGRESS_SUFFIX,
  CORPUS_PROGRESS_LOCK_SUFFIX,
  HARVEST_RECEIPT_SUFFIX,
  segmentHash,
  sessionCorpusFileName,
} from '../core/context/corpus-segments.ts';
import { isOwnMark, keepReplacedText, replaceFile } from '../core/context/corpus-marks.ts';
import { isOwnCorpusFolder, isOwnFolder, openSessionCorpus, recordPrivateNotes } from '../core/context/corpus-source.ts';
import { hookLaneLabel, resolveSeat, seatReasonHint, writeSeatSidecar } from '../core/context/seat.ts';
import { isRustNext } from '../core/rust-next/kind.ts';
import { ownSessionClaim, serverTurn } from './hook-own-session-claim.ts';
import { hookSpeakerDecision, type AncestorProcess } from '../core/context/session-speaker.ts';
import { gateWritebackTurn, WRITEBACK_SKIP_REASONS } from '../core/facts/writeback-gate.ts';
import { resolveNoiseScrubberConfigFromFile, resolveWritebackConfigFromFile } from '../core/facts/writeback-config.ts';
import { recordCaptureIfOff } from '../core/context/capture-consent.ts';
import { memorableGateAllowed, recordAndRelayReceipt, redactedToolCallsJson } from '../core/context/hook-heartbeat.ts';
import { captureSpecFor } from '../core/transcripts/capture-spec.ts';
import {
  heartbeatPath,
  hookStatusPath,
  readHeartbeatTail,
  writeHeartbeat as writeHeartbeatShared,
  type HookHeartbeatEntry,
} from '../core/context/hook-heartbeat.ts';
import { CLAUDE_HOOK_OUTPUT_CAP_CHARS } from '../core/bootstrap/host-specs.ts';
import { pluginHookYields } from '../core/bootstrap/plugin-lanes.ts';
import {
  composeSessionStart,
  formatMemoryDigest,
  type SessionStartBlockInput,
  type SessionStartComposeResult,
} from '../core/context/session-start-output.ts';
import { claudeCodePressure, resetClaudeCodePressure } from '../core/context/pressure.ts';
import { readManifest, readReceipt, type InstallReceipt } from '../core/bootstrap/format.ts';
import { movedWorkspaceNotice } from '../core/bootstrap/moved-workspace.ts';
import { duePublicRemoteNotices, githubOwnerRepoString } from '../core/repo-visibility.ts';
import { cloudPushOffBanner, cloudPushOffNote } from './cloud-push.ts';
import { detectExecutionEnvironment } from '../core/execution-env.ts';
import {
  livePushStatuses,
  readPushStatuses,
  PUSH_UNSEEN_ENV,
  readPushStatusForRoot,
  sanitizePushReason,
  summarizePushStatuses,
  workspaceRootHash,
} from '../core/workspace-push.ts';
import {
  backupCheckDisabled,
  backupNagGate,
  backupNoticeText,
  backupSpawnDue,
  isBackupStatusStale,
  loadBackupStatus,
  recordBackupSpawn,
} from '../core/backup/status-file.ts';
import { realpathOrResolve } from '../core/path-confine.ts';
import { isClaudeCliSelfTranscriptPath } from '../core/ai/providers/claude-cli-scratch.ts';
import { withoutPhysicalRootMetadata } from '../core/persistence/root-metadata.ts';
import { HOOK_SUBCOMMANDS as HOOK_EVENTS, ROUTERS, subcommandHelpRequested } from '../cli/subcommands.ts';
import { isManagedFilesystemPath } from '../core/persistence/filesystem-guard.ts';
import { brainFirstTurnRule } from '../core/setup/brain-first.ts';
import { TURN_RULE_LANE, turnRuleHookYields } from '../core/setup/turn-hook.ts';
import { captureHookSessionCwd, hookSessionCwd } from '../core/setup/hook-launcher.ts';

// ── Tunables ────────────────────────────────────────────────────────────────

/** session-start self-deadline (plan D5). */
export const SESSION_START_DEADLINE_MS = 1500;
/** session-start self-deadline while the harness's serve starts (session-start-pack.ts); under the 5s harness timeout. */
export const SESSION_START_SERVE_WAIT_DEADLINE_MS = 4000;
/** user-prompt hard self-deadline (plan D5/ENG-1). */
export const USER_PROMPT_DEADLINE_MS = 800;
/** What a prompt waits at most for a brain server its harness reaches over HTTP; without an answer it goes on with the rule alone. */
const SERVER_TURN_TIMEOUT_MS = 1500;
/** MEMORY.md digest budget [A3]. */
export const DIGEST_MEMORY_CAP_BYTES = 3072;
/** Digest-eligible MEMORY.md sections [A3] — matched case-insensitively. */
export const DIGEST_SECTIONS = ['standing rules', 'open commitments', 'active context'];
/** Stop-buffer retention [G15]. */
export const STOP_BUFFER_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Ambient-writeback Stop step's own deadline (WP4): well inside Stop's 10s
 * harness cap, alongside (not inside) the push step's 3s. Fail-open always. */
export const WRITEBACK_STOP_DEADLINE_MS = 2000;
/** Newest-tail read for locating the last user turn — one turn never needs
 * the 2MB user-prompt window, and this lane pays the parse EVERY Stop. */
export const WRITEBACK_TRANSCRIPT_TAIL_BYTES = 128 * 1024;
/**
 * Sweep sidecar suffixes — DUPLICATED from sweep.ts on purpose: hook.ts is
 * engine-free by construction (module header D5), and sweep.ts eagerly imports
 * capability.ts, so a value-import here would drag that in. A corpus (re)write
 * MUST invalidate any prior completion/claim marker so the serve sweep
 * re-ingests the appended transcript of a resumed session (otherwise the new
 * turns are skipped forever). Keep these in sync with sweep.ts's
 * CORPUS_INGESTED_SUFFIX / CORPUS_CLAIM_SUFFIX.
 */
export const CORPUS_INGESTED_SUFFIX = '.ingested';
export const CORPUS_CLAIM_SUFFIX = '.in-progress';
/** Trailing-window size for the B3 failure-rate notice. */
export const HEARTBEAT_FAILURE_WINDOW = 20;
/**
 * Trailing-window hard-error rate that trips the B3 digest notice AND the
 * doctor `bootstrap_hooks_heartbeat` fail (doctor imports this — one source).
 */
export const HEARTBEAT_FAILURE_RATE_THRESHOLD = 0.5;
/** Push-staleness threshold [B4] — shared with doctor's bootstrap_push_health. */
export const PUSH_STALE_MS = 48 * 60 * 60 * 1000;
/** user-prompt window: transcript turns fed to turn_context (plan D5: last 4). */
const USER_PROMPT_WINDOW_TURNS = 4;
/** Dedupe-input budget: newest injected blocks kept under this cap so the
 * IPC request can never blow the 256KB message cap on priorContextText. */
export const PRIOR_CONTEXT_MAX_BYTES = 32 * 1024;
/** user-prompt transcript parse budget (tail bytes — the window only needs the newest turns). */
const USER_PROMPT_TRANSCRIPT_MAX_BYTES = 2 * 1024 * 1024;
/** What the compaction hook reads inside its 3 s. Session end reads the whole file, so an older start is saved there. */
const COMPACT_TRANSCRIPT_MAX_BYTES = 200 * 1024 * 1024;
/** stop-hook push [D3]: hard budget for the debounce decision + detached spawn
 * (the spawn itself is instant; the budget bounds the two 1s git probes). */
const STOP_PUSH_DEADLINE_MS = 3000;
/** stop-hook push debounce default (minutes) for local + ephemeral-container
 * environments; cloud-sandbox defaults to 0 (every turn) — a reclaimed VM's
 * tail loss is permanent, everywhere else SessionStart recovery covers it [D17]. */
export const STOP_PUSH_DEBOUNCE_MIN_DEFAULT = 5;
/** failure banner [D19]: re-announce floor while the same failure persists. */
export const PUSH_ANNOUNCE_REFIRE_MS = 30 * 60 * 1000;
/** failure banner budget (well under ENG-1's whole-payload cap). */
const PUSH_BANNER_MAX_CHARS = 300;

// ── Test seam ───────────────────────────────────────────────────────────────

/**
 * In-process I/O seam. The CLI wiring calls `runHook(args)` with none of
 * these set; tests inject stdin/stdout/cwd (and a transcript confinement
 * root) so the full stdin→stdout contract runs without subprocesses.
 * `transcriptRoot` is intentionally NOT env-configurable — the S3#8
 * confinement root must not be widenable by whatever spawned the hook.
 */
export interface HookIo {
  /** Injected stdin body; undefined → read process.stdin (non-TTY only). */
  stdin?: string;
  /** Injected stdout sink; default process.stdout.write. */
  write?: (s: string) => void;
  /** Workspace dir override; default stdin JSON `cwd` → the session directory (GBRAIN_HOOK_CWD from the hook launcher, else process.cwd()). */
  cwd?: string;
  /** TEST SEAM: transcript confinement root (default ~/.claude/projects). */
  transcriptRoot?: string;
  /**
   * TEST SEAM: detached-push spawner (default spawnDetachedPush). Receives the
   * gated bootstrap workspace root; throwing marks the push unavailable.
   */
  spawnPush?: (root: string) => void;
  /** TEST SEAM: detached backup-check spawner (default spawnDetachedBackupCheck). */
  spawnBackupCheck?: () => void;
  /** TEST SEAM: user-prompt deadline override (wall-clock flake control). */
  userPromptDeadlineMs?: number;
  /** TEST SEAM: session-start deadline override, for cases that check what the hook delivers rather than how fast. */
  sessionStartDeadlineMs?: number;
  /** TEST SEAM: how long session-start and user-prompt wait for the serve's answer (default from hookBudgetsForConfig). */
  serveAnswerTimeoutMs?: number;
  /** TEST SEAM: compact deadline override (drives the per-step degrade paths). */
  compactDeadlineMs?: number;
  /**
   * TEST SEAM (v0.46.15, BrainBench production seam): config override for
   * hookUserPrompt — `undefined` = load the real file-plane config;
   * `null`/object = use as-is. Lets the bench point the hook at a throwaway
   * brain WITHOUT mutating process-global GBRAIN_HOME (parallel-test safe).
   */
  configOverride?: GBrainConfig | null;
  /**
   * Suppress the pending banners, for a run whose output nobody reads
   * (`bootstrap verify`'s smoke check, benches). The
   * banner reads the OPERATOR's real push-status files — on a bench run
   * that's environmental contamination (a locally-failing push would inject
   * a banner on stay-silent turns and read as a false fire).
   */
  disablePushBanner?: boolean;
  /**
   * TEST SEAM: the per-turn brain-first rule user-prompt leads every turn
   * with. `undefined` = read it from the brain-first ledger; `null` = none
   * (BrainBench and bootstrap verify measure the context block alone).
   */
  turnRule?: string | null;
  /**
   * TEST SEAM (v0.46.15, codex ship-review): suppress hook telemetry WRITES
   * (heartbeat JSONL). Telemetry paths resolve from GBRAIN_HOME/homedir —
   * NOT from configOverride — so a hermetic bench replay would otherwise
   * append every fixture turn to the operator's real hook-health history.
   */
  disableTelemetry?: boolean;
  /**
   * Feedback-loop attribution channel (`--harness <claude-code|codex|opencode>`).
   * Default 'claude-code' — the only harness bootstrap registers hooks for
   * today; a codex/opencode hook registration passes the flag explicitly.
   */
  harness?: 'claude-code' | 'codex' | 'opencode';
  /** TEST SEAMS (#8064): the launcher env and process ancestry the session speaker is resolved from. */
  env?: Record<string, string | undefined>;
  processAncestry?: () => readonly AncestorProcess[];
}

// ── Entry point ─────────────────────────────────────────────────────────────

export { HOOK_EVENTS, HOOK_EVENTS as SUBCOMMANDS };
export const printUsage = (): void => { process.stdout.write(`${USAGE}\n`); };

const USAGE = `Usage: gbrain hook <event>

Events (wired into .claude/settings.local.json by gbrain bootstrap):
  session-start   print the greeting digest (MEMORY.md sections, push status,
                  hook health) to stdout
  user-prompt     read hook JSON on stdin, request per-turn context from a
                  running 'gbrain serve' over IPC, print additionalContext JSON
                  (--harness <claude-code|codex|opencode> sets the feedback-loop
                  channel; default claude-code, unknown values fall back to the default)
  stop            bank the writeback backstop and spawn the workspace push
  session-end     ingest the session transcript into the dream corpus
                  (secret-scanned), prune old corpus files, push the workspace
  compact         (PreCompact) bank the window's standing entities into the
                  session cursor so the post-compaction session-start serves
                  a warm context pack; emits nothing
  pre-tool        (PreToolUse, before_tool_call) the agent policy's answer for an
                  outside action: deny, ask or no opinion (--harness
                  <claude-code|codex|openclaw>; Codex turns ask into deny)
  post-tool       (PostToolUse, after_tool_call) settle or record that action
                  in the action ledger
  policy-fetch    thin client: refresh the served policy from the brain host

Env: GBRAIN_HOOKS=0 disables every memory event (immediate exit 0); the policy
     events still answer while enforcement is on (gbrain policy enforce).
     GBRAIN_SESSION_AGENT=<label>|off|owner names who wrote the session's user
     turns (an agent's are never saved as yours; off saves nothing).
All events fail open: errors exit 0 with empty stdout and a heartbeat entry at
<gbrain home>/integrations/hooks/heartbeat.jsonl.`;

/** Dispatch a hook event. Returns the process exit code (0 for every runtime path). */
export async function runHook(args: string[], io: HookIo = {}): Promise<number> {
  captureHookSessionCwd();
  const event = args[0];
  if (subcommandHelpRequested(args, ROUTERS.hook)) {
    write(io, USAGE + '\n');
    return 0;
  }
  // `--harness <claude-code|codex|opencode>` — feedback-loop channel
  // attribution for user-prompt. Unknown values fall back to the default
  // (fail-open: a bad registration must never break the hook contract).
  const harnessIdx = args.indexOf('--harness');
  if (harnessIdx >= 0 && !io.harness) {
    const v = args[harnessIdx + 1];
    if (v === 'claude-code' || v === 'codex' || v === 'opencode') io = { ...io, harness: v };
  }
  if (!event || !(HOOK_EVENTS as readonly string[]).includes(event)) {
    process.stderr.write(USAGE + '\n');
    return 1;
  }
  // The policy events come first: the memory kill switch below never turns off the owner's policy (only gbrain policy enforce does).
  if (event === 'pre-tool' || event === 'post-tool' || event === 'policy-fetch') return (await import('./hook-policy.ts')).runPolicyHook(event, args, { ...(io.stdin !== undefined ? { stdin: io.stdin } : {}), ...(io.write ? { write: io.write } : {}), ...(io.configOverride !== undefined ? { configOverride: io.configOverride } : {}), ...(io.disableTelemetry ? { disableTelemetry: true } : {}) });
  // Kill switch — before any file/socket touch, no heartbeat (the user asked
  // for silence, and a disabled hook writing telemetry would be a lie).
  if (process.env.GBRAIN_HOOKS === '0') return 0;

  if (process.env.GBRAIN_HOOK_LANE === 'skill-resolver') return (await import('../core/skills/resolver/hook-lane.ts')).runSkillResolverLane(event, harnessIdx >= 0 && args[harnessIdx + 1] === 'hermes' ? 'hermes' : io.harness === 'codex' ? 'codex' : 'claude-code', io.cwd ? { cwd: io.cwd } : {});
  // #4043 harness-lane defer guard: Claude Code MERGES user- and
  // project-scope hook settings, so a machine wired by `bootstrap harness`
  // (user scope) plus a real workspace bootstrap install (settings.local.json,
  // bootstrap-v1 marker) would fire the same event twice. The workspace
  // install wins; the harness lane yields silently (exit 0, no output, no
  // heartbeat). Same cwd resolution as the handlers (io.cwd is the test
  // seam; the harness runs hooks in the session's working dir). Fail-open:
  // any read hiccup means run normally.
  if (process.env.GBRAIN_HOOK_LANE === 'harness') {
    try {
      // BOTH workspace carriers count: settings.local.json (local installs)
      // and the committed .claude/settings.json ([D12] — an event owned by
      // the committed carrier is stripped from local, so checking only local
      // would double-fire it against the user-scope harness wiring). The
      // check PARSES the settings and requires a live bootstrap-v1 hook entry
      // wiring THIS event — a raw substring match would let any repo disable
      // the machine-wide capture lane by committing the two marker strings in
      // an unrelated field (ship-review P1), and would over-yield events the
      // workspace does not actually wire.
      const eventKey = {
        'session-start': 'SessionStart',
        'user-prompt': 'UserPromptSubmit',
        stop: 'Stop',
        'session-end': 'SessionEnd',
        compact: 'PreCompact',
      }[event];
      const dotClaude = join(io.cwd ?? hookSessionCwd(), '.claude');
      for (const file of ['settings.local.json', 'settings.json']) {
        const p = join(dotClaude, file);
        if (!existsSync(p)) continue;
        const settings = JSON.parse(readFileSync(p, 'utf8')) as {
          hooks?: Record<string, Array<{ hooks?: Array<Record<string, unknown>> }>>;
        };
        const groups = settings.hooks?.[eventKey ?? ''];
        if (!Array.isArray(groups)) continue;
        for (const g of groups) {
          if (!Array.isArray(g?.hooks)) continue;
          if (g.hooks.some((e) => e?._gbrain === 'bootstrap-v1')) return 0;
        }
      }
    } catch {
      /* fail-open */
    }
  }
  // Plugin lane (the Claude Code and Codex plugin manifests): yields to any other gbrain lane wiring this event.
  if (process.env.GBRAIN_HOOK_LANE === 'plugin' && pluginHookYields(io.harness ?? 'claude-code', event, io.cwd ?? hookSessionCwd())) return 0;
  // Turn-rule lane (src/core/setup/turn-hook.ts): rule only, and only when no other gbrain lane wires this event.
  if (process.env.GBRAIN_HOOK_LANE === TURN_RULE_LANE && event === 'user-prompt' && turnRuleHookYields(io.harness ?? 'claude-code', io.cwd ?? hookSessionCwd())) return 0;

  switch (event) {
    case 'session-start':
      return hookSessionStart(io);
    case 'user-prompt':
      return hookUserPrompt(io);
    case 'stop':
      return hookStop(io);
    case 'session-end':
      return hookSessionEnd(io);
    case 'compact':
      return hookCompact(io);
    default:
      return 1; // unreachable
  }
}

// ── Shared plumbing ─────────────────────────────────────────────────────────

function write(io: HookIo, s: string): void {
  if (io.write) io.write(s);
  else process.stdout.write(s);
}

const DEADLINE: unique symbol = Symbol('deadline');
const PACK_UNANSWERED_BLOCK: SessionStartBlockInput = { key: 'health:pack', priority: 10, text: PACK_UNANSWERED_LINE, kind: 'atomic' };

function withDeadline<T>(ms: number, work: Promise<T>): Promise<T | typeof DEADLINE> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(DEADLINE), ms);
    (t as { unref?: () => void }).unref?.();
    work.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      () => {
        clearTimeout(t);
        resolve(DEADLINE); // caller treats a rejection like a timeout: fail-open
      },
    );
  });
}

/** Read stdin (or the injected seam) and JSON-parse; null on anything else. */
async function readStdinJson(io: HookIo, timeoutMs: number): Promise<Record<string, unknown> | null> {
  let raw: string;
  if (io.stdin !== undefined) {
    raw = io.stdin;
  } else {
    raw = await readProcessStdin(timeoutMs);
  }
  if (!raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function readProcessStdin(timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve('');
    let buf = '';
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(t);
      resolve(buf);
    };
    const t = setTimeout(finish, timeoutMs);
    (t as { unref?: () => void }).unref?.();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c: string) => {
      buf += c;
      if (buf.length > 4 * 1024 * 1024) finish(); // hook payloads are small — cap defensively
    });
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
  });
}

/**
 * Gbrain home resolver: the S3#10 choke point, statically imported [CX2-8].
 * Only the CALL is guarded — ensureGbrainHome throws solely when the create
 * fails, and resolveGbrainHome (pure path resolution, same semantics) is the
 * fail-open fallback; downstream writers under an uncreatable home fail into
 * their own swallow-and-heartbeat paths.
 */
async function resolveHome(): Promise<string> {
  assertValidGbrainHomeForWrite();
  try { return ensureGbrainHome(); } catch { return resolveGbrainHome(); }
}

function ensureDir0700(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* best effort */
  }
  return dir;
}

export function sanitizeSessionId(id: unknown): string {
  // Leading dashes are stripped so the id can never be parsed as a FLAG by a
  // downstream argv consumer (the detached memorable spawn passes it as a
  // positional value) — hook stdin is untrusted input.
  const s =
    typeof id === 'string' ? id.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^-+/, '').slice(0, 120) : '';
  return s && !/^\.+$/.test(s) ? s : 'unknown';
}

/** Reason strings must be CODES [S3#7] — clamp anything message-shaped. */
function reasonCode(reason: string): string {
  return /^[A-Za-z0-9_.:-]{1,48}$/.test(reason) ? reason : 'server_error';
}

function errorCode(e: unknown): string {
  const name = e instanceof Error ? e.constructor.name : typeof e;
  return reasonCode(`exception:${name}`);
}

// ── Heartbeat [S3#7, B3] ────────────────────────────────────────────────────
// Extracted to src/core/context/hook-heartbeat.ts (cathedral 5) so the
// serve-side checkpoint harvest appends outcome events without importing this
// command module. Re-exported here so every existing import site
// (doctor/status/verify/tests) keeps working unchanged.

export {
  HEARTBEAT_ALLOWED_KEYS,
  HEARTBEAT_MAX_LINES,
} from '../core/context/hook-heartbeat.ts';
export { heartbeatPath, hookStatusPath, readHeartbeatTail };
export type { HookHeartbeatEntry };

/**
 * Hook-side heartbeat writer: delegates to the shared module (cathedral 5 —
 * the serve harvest appends its own events there), honoring the BrainBench
 * telemetry seam (v0.46.15): a hermetic bench replay drives the REAL hook
 * in-process, and without this gate every fixture turn would append to the
 * operator's real hook-health history and skew doctor/failure-notice reads.
 */
async function writeHeartbeat(io: HookIo, entry: HookHeartbeatEntry): Promise<void> {
  if (io.disableTelemetry) return;
  await writeHeartbeatShared(entry);
}

// ── session-start [A3, G4, B3, B4] ──────────────────────────────────────────

async function hookSessionStart(io: HookIo): Promise<number> {
  const t0 = Date.now();
  let outcome: HookHeartbeatEntry['outcome'] = 'ok';
  let reason: string | undefined;
  const blocks: SessionStartBlockInput[] = [];
  const coreBox: { core: { text: string; revision: string; chars_used: number; pages?: Array<{ source_id: string; slug: string; chars: number }> } | null; reason?: string } = { core: null };
  // Coaching callbacks fire ONLY when the block actually survives into delivered stdout and is not quieted.
  const coaching = new Map<string, () => void>();
  const pack6: FirstSessionPackState = { reached: false, sections: [] };
  let composeMeta: SessionStartComposeResult | null = null;
  let composedCore: typeof coreBox.core = null;
  let startup = false;
  let sessionId = 'unknown';
  let neverServed = false;

  try {
    const j = await readStdinJson(io, 250);
    startup = j?.source === 'startup';
    sessionId = sanitizeSessionId(j?.session_id);
    let sessionCfg: GBrainConfig | null = null;
    try { sessionCfg = io.configOverride !== undefined ? io.configOverride : loadConfig(); } catch { sessionCfg = null; } // silent-read-ok: unreadable config falls back to local session-start budget so MEMORY.md digest still emits
    const budgets = hookBudgetsForConfig(sessionCfg, { sessionStartMs: SESSION_START_DEADLINE_MS, userPromptMs: USER_PROMPT_DEADLINE_MS });
    // silent-read-ok: a thin client's background policy refresh never delays or fails session start; the hook decides from the copy it has
    void import('../core/policy/hosted.ts').then(m => m.refreshHostedPolicySoon(sessionCfg)).catch(() => undefined);
    const ws = io.cwd ?? (typeof j?.cwd === 'string' ? (j.cwd as string) : hookSessionCwd());
    const awaitServe = sessionStartAwaitsServe(j?.source, io.harness ?? 'claude-code', ws);
    const deadlineMs = io.sessionStartDeadlineMs ?? (awaitServe ? SESSION_START_SERVE_WAIT_DEADLINE_MS : budgets.sessionStartMs);
    let serveNotReady = false;
    let packAsked = false, packSettled = false, privateNotes = false;

    const work = (async () => {
      // 1. MEMORY.md digest — allowlisted sections only, ≤3KB whole units [A3].
      const digest = memoryDigest(join(ws, 'MEMORY.md'));
      if (digest) blocks.push({ key: 'digest', priority: 30, text: digest, kind: 'digest' });

      // 3. Push staleness / active failure [B4].
      const pushNote = await pushStatusNote();
      if (pushNote) blocks.push({ key: 'health:push', priority: 10, text: pushNote, kind: 'atomic' });

      // 3b. Monthly backup-coverage note (cache read; bounded by the shared
      //     nag gate — dampener + per-channel ceiling + global monthly cap).
      const backupNote = backupSessionStartNote();
      if (backupNote) {
        blocks.push({ key: 'coaching:backup', priority: 60, text: backupNote.text, kind: 'atomic', coaching: true });
        coaching.set('coaching:backup', backupNote.record);
      }

      // 4. Visible degradation [B3] + parser-drift status file [G3].
      const failNote = await hookFailureNotice();
      if (failNote) blocks.push({ key: 'health:fail', priority: 10, text: failNote, kind: 'atomic' });
      const statusNote = await statusFileNotice(); if (statusNote) blocks.push({ key: 'health:status', priority: 10, text: statusNote, kind: 'atomic' });
      const continuityTurn1 = await readContinuityTurn1BlockForSession(resolveGbrainHome(), () => contextSource(io, tryLoadConfig(), j?.session_id, ws)); if (continuityTurn1) blocks.push({ key: 'continuity:turn1', priority: 15, text: continuityTurn1, kind: 'atomic' });

      // 5. Dirty-tree recovery push [G4] — bootstrap workspaces ONLY.
      const dirty = await dirtyTreePush(ws, io);
      if (dirty) {
        if (dirty.note) {
          blocks.push({
            key: dirty.degraded ? 'health:dirty_degraded' : 'status:dirty_routine',
            priority: dirty.degraded ? 10 : 60,
            text: dirty.note,
            kind: 'atomic',
          });
        }
        if (dirty.reason && outcome === 'ok') {
          if (dirty.degraded) outcome = 'degraded';
          reason = reasonCode(dirty.reason);
        }
      }
      const pushOff = await cloudPushOffNote(ws, CLOUD_PUSH_PROBES, { atStart: true });
      if (pushOff) blocks.push({ key: 'health:push_off', priority: 10, text: pushOff, kind: 'atomic' });

      // 6. v0.45.7 ambient recall — boundary context pack over IPC.
      try {
        const cfg = loadConfig();
        if (sanitizeSessionId(j?.session_id) !== 'unknown') await sessionCorpus(io, cfg, sanitizeSessionId(j?.session_id), ws); // #6268: freeze at start
        serveNotReady = awaitServe; // still true if the deadline fires mid-wait
        const sourceId = await contextSource(io, cfg, j?.session_id, ws);
        pack6.reached = true;
        pack6.sourceId = sourceId;
        packAsked = true;
        const res = await requestSessionStartPack(cfg, {
          sourceId,
          sessionId: sanitizeSessionId(j?.session_id),
          trigger: typeof j?.source === 'string' ? `session-start:${j.source as string}` : 'session-start',
          deadlineAt: t0 + deadlineMs,
          awaitServe,
          sections: ['first_session', 'at_risk', 'nightly_learning', 'standing_rules'],
          harness: io.harness ?? 'claude-code',
          ...await ownSessionClaim({ ...io, transcript: j?.transcript_path }, ws),
          retryOnce: startup,
          clientTimeoutMs: io.serveAnswerTimeoutMs ?? budgets.contextPackClientMs,
        });
        serveNotReady = res.serveNotReady;
        neverServed = res.neverServed === true;
        if (res.ipcUnavailable && outcome === 'ok') { outcome = 'degraded'; reason = 'ipc_unavailable'; }
        const pack = res.pack;
        Object.assign(pack6, firstSessionPackOutcome(res), res.retried ? { retried: true } : {});
        if (pack?.ok) {
          pack6.sections = pack.block?.sections ?? [];
          pack6.firstSession = pack.block?.firstSession;
        }
        if (pack && !pack.ok && pack.error === 'source_mismatch' && outcome === 'ok') { outcome = 'degraded'; reason = 'source_mismatch'; } // #5941
        if (pack?.ok && pack.degradedReason === 'server_budget' && outcome === 'ok') { outcome = 'degraded'; reason = 'server_budget'; }
        if (pack?.ok && pack.block?.ownSessionNote) blocks.push({ key: 'health:own_session', priority: 10, text: pack.block.ownSessionNote, kind: 'atomic' });
        privateNotes = pack?.ok === true && pack.block?.privateNotes === true;
        if (pack?.ok && pack.block?.text) blocks.push({ key: 'pack', priority: 45, text: pack.block.text, kind: 'pack' });
        else if (sessionStartPackUnanswered(res)) blocks.push(sourceId && res.pack?.ok === false && res.pack.error === 'source_mismatch' ? { ...PACK_UNANSWERED_BLOCK, text: packOtherSourceLine(sourceId) } : PACK_UNANSWERED_BLOCK);
        packSettled = true;
        if (pack?.ok && pack.block?.core && process.env.GBRAIN_CORE !== '0') coreBox.core = pack.block.core;
        else if (pack?.ok && !pack.block?.core) coreBox.reason = 'stale_serve_no_core';
      } catch { /* fail-open: no pack, digest stands alone */ }
    })();

    const res = await withDeadline(deadlineMs, work);
    if (packAsked && !packSettled) blocks.push(PACK_UNANSWERED_BLOCK);
    if ((res === DEADLINE || serveNotReady) && outcome === 'ok') {
      outcome = 'degraded';
      reason = serveNotReady ? 'serve_not_ready' : 'deadline';
    }
    const sections = res === DEADLINE && !pack6.outcome && !pack6.firstSession ? [] : [...pack6.sections];
    composedCore = coreBox.core;
    composeMeta = composeSessionStart({
      coreText: composedCore?.text ?? '',
      corePages: composedCore?.pages,
      sections,
      blocks,
      harness: io.harness === 'codex' ? 'codex' : 'claude-code', privateNotes,
    });
    const { text, quiet, emitted, first } = composeMeta;
    if (text) {
      write(io, io.harness === 'codex' ? `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text.toWellFormed() } })}\n` : text + '\n');
      if (!quiet) {
        for (const [key, record] of coaching) {
          if (!composeMeta.survivingKeys.has(key)) continue;
          try { record(); } catch { /* fail-open — worst case the note re-fires */ }
        }
      }
    }
    if (startup) {
      const settled = await settleFirstSession(tryLoadConfig(), { ...pack6, deadline: res === DEADLINE, emitted, receipt: first?.receipt, sessionId });
      if (!io.disableTelemetry) recordFirstSessionOutcome({ harness: io.harness ?? 'claude-code', sessionId, ...settled });
    }
  } catch (e) {
    outcome = 'error';
    reason = errorCode(e); // fail-open: empty stdout, exit 0
  }
  const hasCoreText = Boolean(composedCore?.text);
  const coreOmitted = Boolean(hasCoreText && composeMeta && (composeMeta.coreOmitted || !composeMeta.text));
  const coreDelivered = Boolean(composedCore && !coreOmitted);
  await writeHeartbeat(io, {
    ts: new Date().toISOString(),
    event: 'session-start',
    outcome,
    ...(reason ? { reason } : coreBox.reason ? { reason: coreBox.reason } : {}),
    duration_ms: Date.now() - t0,
    ...(coreDelivered
      ? {
          core_chars: composeMeta?.coreTrimmed ? (composeMeta.deliveredCoreChars ?? composedCore!.chars_used) : composedCore!.chars_used,
          core_revision: composedCore!.revision,
        }
      : {}),
    ...(composeMeta?.trimmed
      ? {
          trimmed: true,
          shed_blocks: composeMeta.shedBlocks,
          shed_items: composeMeta.shedItems,
          ...(composeMeta.briefShed ? { brief_shed: true } : {}),
        }
      : {}),
    ...(coreOmitted ? { core_omitted: true } : {}),
    ...(neverServed ? { no_serve: true } : {}),
  });
  return 0;
}

/**
 * Extract the digest-eligible sections from MEMORY.md [A3]. Only headings in
 * DIGEST_SECTIONS qualify — fitted in whole atomic units under
 * DIGEST_MEMORY_CAP_BYTES (never cutting mid-rule or emitting bare headings).
 */
export function memoryDigest(memoryPath: string): string | null {
  try {
    const st = statSync(memoryPath);
    if (!st.isFile() || st.size > 512 * 1024) return null; // malformed/huge — skip
    return formatMemoryDigest(readFileSync(memoryPath, 'utf8'), DIGEST_SECTIONS, DIGEST_MEMORY_CAP_BYTES);
  } catch {
    return null;
  }
}

const LIVE_BUFFERS = join('transcripts', 'live');
async function liveBufferDir(): Promise<string> {
  const home = await resolveHome();
  ensureDir0700(join(home, 'transcripts'));
  return ensureDir0700(join(home, LIVE_BUFFERS));
}

async function pushStatusNote(): Promise<string | null> {
  try {
    // One reader + one aggregation for every status surface [D8]; per-root
    // files [D13] so one workspace's success can't mask another's failure.
    // #5799: a managed root's records are the fenced legacy push, not this note's subject.
    const entries = livePushStatuses(readPushStatuses());
    if (entries.length === 0) return null;
    const { failing, stalestTs } = summarizePushStatuses(entries);
    if (failing.length > 0) {
      const e = failing[0]!;
      const which = e.repoRoot ? ` for ${e.repoRoot}` : '';
      const rest = failing.length > 1 ? ` [+${failing.length - 1} more workspace(s)]` : '';
      return `Workspace push${which} is FAILING (since ${e.ts ?? 'unknown'}): ${sanitizePushReason(e.reason)}${rest} — run gbrain doctor`;
    }
    if (stalestTs !== null && Date.now() - stalestTs > PUSH_STALE_MS) {
      return `Workspace push: last success ${new Date(stalestTs).toISOString()} (>48h ago) — recent work may be unpushed [B4]`;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * [B3] Visible degradation: when >50% of the trailing-20 heartbeat entries
 * are hard errors, say so in the digest. Degraded entries (pull-mode
 * no_serve, stale_serve, …) are DESIGNED fallbacks and don't count — the
 * notice is for broken, not for absent.
 */
async function hookFailureNotice(): Promise<string | null> {
  const tail = await readHeartbeatTail(HEARTBEAT_FAILURE_WINDOW);
  if (tail.length === 0) return null;
  const failures = tail.filter((e) => e.outcome === 'error').length;
  if (failures / tail.length > HEARTBEAT_FAILURE_RATE_THRESHOLD) {
    return 'brain context unavailable for recent turns — run gbrain doctor';
  }
  return null;
}

const STATUS_NOTICE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

async function statusFileNotice(): Promise<string | null> {
  try {
    const p = await hookStatusPath();
    if (!existsSync(p)) return null;
    const s = JSON.parse(readFileSync(p, 'utf8')) as { ts?: string; error?: string };
    const t = s.ts ? Date.parse(s.ts) : NaN;
    if (!Number.isFinite(t) || Date.now() - t > STATUS_NOTICE_MAX_AGE_MS) return null;
    return `Hook alert: ${s.error ?? 'unknown'} (${s.ts}) — transcript ingestion may be broken; run gbrain doctor`;
  } catch {
    return null;
  }
}

/** Per-git-command timeout for hook quick checks (bounds the child; the event loop stays free). */
const HOOK_GIT_TIMEOUT_MS = 1000;

/**
 * Async execFile wrapper: hook push paths must NEVER block the event loop with
 * execFileSync (a slow repo/network would stall withDeadline's timer for minutes).
 * null on any failure (missing binary, non-zero exit, timeout). Explicit `env`:
 * git must see the cwd-.env quarantine (env-trust.ts), not Bun's startup snapshot.
 */
function tryExecAsync(bin: string, args: string[], timeoutMs = HOOK_GIT_TIMEOUT_MS): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile(
        bin,
        // #8427: a checkout's .git/config core.fsmonitor names a command that `git status` runs; a hook probe never runs it.
        bin === 'git' ? ['-c', 'core.fsmonitor=false', ...args] : args,
        { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, env: gitChildEnv() },
        (err, stdout) => resolve(err ? null : stdout.toString().trim()),
      );
    } catch {
      resolve(null);
    }
  });
}

/**
 * Resolve the bootstrap workspace root for a hook event: the git toplevel of
 * `ws`, which must be the install receipt's workspace_dir (checked before any
 * git runs, #8427) and hold an `initialized` agent.json manifest. The gate
 * is the security boundary — `gbrain hook <event>` run in an arbitrary repo
 * must never commit or push it. Shared by session-start, stop and session-end.
 */
async function resolveBootstrapWorkspaceRoot(ws: string): Promise<string | null> {
  // #8427: only the receipt's workspace runs git; a checkout can supply its own initialized agent.json and .git/config.
  const workspace = (() => { try { const w = readReceipt(resolveGbrainHome())?.workspace_dir; return w ? realpathOrResolve(w) : null; } catch { return null; } })();
  if (!workspace) return null;
  const at = realpathOrResolve(ws);
  if (at !== workspace && !at.startsWith(workspace.endsWith('/') ? workspace : `${workspace}/`)) return null;
  const root = await tryExecAsync('git', ['-C', ws, 'rev-parse', '--show-toplevel']);
  if (!root || realpathOrResolve(root) !== workspace) return null;
  const manifest = readManifest(root);
  if (manifest.state !== 'initialized') return null; // not a bootstrap workspace
  return root;
}

const CLOUD_PUSH_PROBES = { exec: tryExecAsync, repoPhaseComplete };

/** owner/name from a github https/ssh remote URL, or null. Canonical parser
 * (repo-visibility.ts is engine-free, so the hook contract holds). */
function githubOwnerName(url: string): string | null {
  return githubOwnerRepoString(url);
}

/**
 * The no-daemon workspace push must NOT fire until the repo phase has recorded
 * `repo_url`. In a create-repo-first install the origin exists (the clone)
 * BEFORE the repo phase, and hooks are wired one phase earlier — so an ungated
 * session-end/recovery push could publish workspace content to a repo the user
 * has not chosen yet. A recorded `repo_url` means the repo phase completed.
 *
 * Bound to the recorded repo: the current origin — BOTH the fetch URL and the
 * push URL (`git push` uses the push URL when set) — must still resolve to the
 * same owner/name as `repo_url`, so a later `git remote set-url` can't redirect
 * the push to another repo. No receipt / no repo_url / a
 * changed origin → defer (fail-closed).
 */
async function repoPhaseComplete(root: string): Promise<boolean> {
  try {
    const receipt = readReceipt(resolveGbrainHome()) as (InstallReceipt & { repo_url?: string }) | null;
    if (!receipt || typeof receipt.repo_url !== 'string' || receipt.repo_url.length === 0) return false;
    if (realpathOrResolve(receipt.workspace_dir) !== realpathOrResolve(root)) return false;
    const want = githubOwnerName(receipt.repo_url);
    const fetchUrl = await tryExecAsync('git', ['-C', root, 'remote', 'get-url', 'origin']);
    // `git push` sends to every push URL, so one that points elsewhere blocks the push. For GitHub that is what Git
    // resolves (`pushInsteadOf` too); below, the config key itself. Unset means the fetch URL (already matched).
    const pushUrls = async (...args: string[]) => (await tryExecAsync('git', ['-C', root, ...args]) ?? '').split('\n').map(u => u.trim()).filter(Boolean);
    if (want) {
      if (githubOwnerName(fetchUrl ?? '') !== want) return false;
      return (await pushUrls('remote', 'get-url', '--push', '--all', 'origin')).every(u => githubOwnerName(u) === want);
    }
    // Non-github repo_url (self-hosted / explicitly-trusted transports): bind
    // by EXACT URL equality — the recorded url is what the repo phase (or the
    // operator) verified, and a later remote redirect must still block the
    // push. Without this branch, every non-github install's no-daemon push
    // deferred forever (post-#4024 regression).
    if ((fetchUrl ?? '').trim() !== receipt.repo_url) return false;
    return (await pushUrls('config', '--get-all', 'remote.origin.pushurl')).every(u => u === receipt.repo_url);
  } catch {
    return false;
  }
}

/**
 * Fire-and-forget `gbrain sources push --path <root>` as a DETACHED child.
 * workspacePush must never run inline in a hook — its git chain is fully
 * synchronous (execFileSync) and would block the event loop past every
 * deadline. The child owns the push lock/status plumbing; the hook only
 * announces it. Throws when the child can't be spawned (caller degrades).
 */
function spawnDetachedPush(root: string): void {
  const exec = process.execPath ?? '';
  const pushArgs = ['sources', 'push', '--path', root];
  // Compiled binary: execPath IS gbrain. Dev (bun src/cli.ts): re-exec the
  // entrypoint — the jobs.ts --detach precedent.
  const argv = /[/\\]gbrain(\.exe)?$/.test(exec) ? pushArgs : [process.argv[1], ...pushArgs];
  // Explicit env: a child spawned without one does not see the parent's
  // cwd-.env quarantine deletions (core/env-trust.ts).
  // GBRAIN_PUSH_UNSEEN: nobody reads this child's output, so its public-remote warning stays due for the next prompt.
  // It also keeps a commit the user's own Git hook refused from being brought to that hook again (#295631).
  const child = spawn(exec, argv, { detached: true, stdio: 'ignore', env: { ...process.env, [PUSH_UNSEEN_ENV]: '1' } });
  child.unref();
}

/**
 * [G4] Crashed-session recovery: dirty tree or unpushed commits at session
 * start → spawn the workspace push in the background (never inline). GATED
 * on the initialized-manifest bootstrap workspace root (the security
 * boundary — see resolveBootstrapWorkspaceRoot).
 */
async function dirtyTreePush(
  ws: string,
  io: HookIo,
): Promise<{ note?: string; reason?: string; degraded?: boolean } | null> {
  try {
    const root = await resolveBootstrapWorkspaceRoot(ws);
    if (!root) {
      const note = await movedWorkspaceNotice(resolveGbrainHome(), ws, dir => tryExecAsync('git', ['-C', dir, 'remote', 'get-url', 'origin']));
      return note ? { note, reason: 'push_workspace_moved', degraded: true } : null;
    }
    if (!(await treeNeedsPush(root))) return null; // clean + up to date → nothing to recover
    if (isManagedFilesystemPath(root)) return { reason: 'push_managed_coordinator' };
    // There IS unpushed work. Defer until the repo phase recorded repo_url
    // (create-repo-first race). Only fires when work actually exists (P2-1).
    if (!(await repoPhaseComplete(root))) {
      return {
        // In a cloud session `bootstrap repo` is refused; cloudPushOffNote names what works there.
        note: detectExecutionEnvironment() === 'cloud-sandbox' ? undefined : 'Unpushed work detected; will push after the repo phase completes (`gbrain bootstrap repo`).',
        reason: 'push_deferred_repo_pending',
      };
    }
    try {
      (io.spawnPush ?? spawnDetachedPush)(root);
      return {
        note: 'Unpushed work from a previous session detected — recovering unpushed work in background (gbrain sources push).',
        reason: 'push_spawned',
      };
    } catch {
      return {
        note: 'Unpushed work from a previous session detected; automatic push unavailable — run gbrain doctor',
        reason: 'push_unavailable',
        degraded: true,
      };
    }
  } catch {
    return null;
  }
}

/** True when the workspace has uncommitted changes or commits ahead of
 * upstream — shared by the SessionStart recovery push and the stop-hook
 * per-turn push. Two 1s-capped git probes; never throws. */
async function treeNeedsPush(root: string): Promise<boolean> {
  // Dirty tree → always needs a push. For "ahead", measure against the SAME
  // ref workspacePush targets (origin/<default-branch>), NOT @{u}: a branch
  // with no upstream makes `@{u}..HEAD` error → 0, which would report a clean
  // + committed-but-unpushed tree as push_clean and silently strand it (the
  // exact tail-loss the per-turn push exists to prevent). When the origin ref
  // doesn't resolve yet (never pushed), any commit past the empty tree counts
  // as needs-push.
  const status = await tryExecAsync('git', ['-C', root, 'status', '--porcelain']);
  if (withoutPhysicalRootMetadata(status ?? '') !== '') return true;
  const branch = await tryExecAsync('git', ['-C', root, 'branch', '--show-current']);
  const b = (branch ?? '').trim();
  if (b) {
    const ahead = await tryExecAsync('git', ['-C', root, 'rev-list', '--count', `origin/${b}..HEAD`]);
    if (ahead !== null) return (parseInt(ahead, 10) || 0) > 0;
    // origin/<b> doesn't exist (never pushed) → any local commit needs pushing.
    const have = await tryExecAsync('git', ['-C', root, 'rev-list', '--count', 'HEAD']);
    return (parseInt(have ?? '0', 10) || 0) > 0;
  }
  // Detached HEAD / no branch name — fall back to the upstream measure.
  const ahead = await tryExecAsync('git', ['-C', root, 'rev-list', '--count', '@{u}..HEAD']);
  return ahead !== null && (parseInt(ahead, 10) || 0) > 0;
}

// ── stop-hook per-turn push [D3/D17/D20] ────────────────────────────────────
//
// SessionEnd never fires on /exit (upstream: closed not-planned), can't fire
// on crash, and a cloud sandbox VM may simply be reclaimed between turns —
// so the Stop boundary (fires after EVERY assistant turn) is the only cadence
// that always runs while work exists. Debounced per workspace root, detached
// spawn (instant), fail-open everywhere.

function stopPushStatePath(root: string): string {
  return join(resolveGbrainHome(), 'bootstrap', `stop-push-${workspaceRootHash(root)}.json`);
}

/** Debounce resolution: env GBRAIN_STOP_PUSH_DEBOUNCE_MIN (minutes; 0 = every
 * turn) → file-plane config hooks.stop_push_debounce_min → environment-kind
 * default (cloud-sandbox: 0, everything else: 5). */
function stopPushDebounceMs(): number {
  const env = process.env.GBRAIN_STOP_PUSH_DEBOUNCE_MIN;
  if (env !== undefined) {
    const n = Number.parseInt(env, 10);
    if (Number.isFinite(n) && n >= 0) return n * 60_000;
  }
  try {
    const cfg = loadConfig();
    const v = cfg?.hooks?.stop_push_debounce_min;
    const n = typeof v === 'number' ? v : typeof v === 'string' ? Number.parseInt(v, 10) : NaN;
    if (Number.isFinite(n) && n >= 0) return n * 60_000;
  } catch {
    /* tolerant read — fall through to the default */
  }
  return detectExecutionEnvironment() === 'cloud-sandbox' ? 0 : STOP_PUSH_DEBOUNCE_MIN_DEFAULT * 60_000;
}

/** Floor for the [D20] failing-status retry cadence: a stuck push (e.g. gh
 * unauthenticated for a day) must not re-run the full network ladder on every
 * single turn — one retry a minute keeps recovery fast without the storm. */
export const STOP_PUSH_FAILING_RETRY_FLOOR_MS = 60_000;

/** Decide + (maybe) spawn the per-turn push. Returns the heartbeat reason.
 * Ordered cheapest-first: the debounce (two file reads) answers the common
 * case before any git subprocess runs — repoPhaseComplete's git probes only
 * execute on turns that might actually spawn a push. */
async function stopPushIfDue(ws: string, io: HookIo): Promise<string> {
  if (process.env.GBRAIN_STOP_PUSH === '0') return 'push_disabled';
  const root = await resolveBootstrapWorkspaceRoot(ws);
  if (!root) return 'push_skipped_not_bootstrap';

  const stateP = stopPushStatePath(root);
  let lastTs: number | null = null;
  try {
    const s = JSON.parse(readFileSync(stateP, 'utf8')) as { ts?: string };
    const t = Date.parse(s.ts ?? '');
    if (Number.isFinite(t)) lastTs = t;
  } catch {
    /* missing/corrupt state → due (fail-open) */
  }
  // [D20] a failing push bypasses the normal debounce so recovery is fast —
  // but with a 60s floor so a persistently failing push can't re-run the
  // network verification ladder on every turn (the push lock bounds
  // concurrency, not cadence; the banner is already showing the failure).
  const failing = readPushStatusForRoot(root)?.ok === false;
  const now = Date.now();
  // Healthy: the normal debounce (0 = every turn in cloud). Failing: a fixed
  // 60s retry floor — faster than a long local debounce so a transient failure
  // recovers within a turn or two, but NEVER every-turn (a Math.min against the
  // cloud debounce of 0 was a re-run-the-ladder-every-turn storm; adversarial
  // review caught it).
  const windowMs = failing ? STOP_PUSH_FAILING_RETRY_FLOOR_MS : stopPushDebounceMs();
  if (lastTs !== null && now - lastTs < windowMs) return 'push_debounced';
  // Same privacy gate as SessionEnd: never push before the repo phase has
  // verified the origin and recorded repo_url (create-repo-first race).
  if (!(await repoPhaseComplete(root))) return 'push_deferred_repo_pending';
  if (!(await treeNeedsPush(root))) return 'push_clean';
  if (isManagedFilesystemPath(root)) return 'push_managed_coordinator';
  try {
    // Written BEFORE the spawn so repeated fail-fast children stay debounced
    // on the healthy path; the [D20] failing-status bypass handles retries.
    mkdirSync(join(ensureGbrainHome(), 'bootstrap'), { recursive: true, mode: 0o700 });
    const tmp = `${stateP}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ ts: new Date(now).toISOString(), root }) + '\n', { mode: 0o600 });
    renameSync(tmp, stateP);
  } catch {
    /* state-write failure must not block the push itself */
  }
  try {
    (io.spawnPush ?? spawnDetachedPush)(root);
    return 'push_spawned';
  } catch {
    return 'push_unavailable';
  }
}

// ── push-failure banner [D5/D13/D19] ────────────────────────────────────────

interface PushAnnounceState {
  announced_ts?: string;
  last_announce_at?: string;
}

/**
 * The pending ≤300-char failure banner, or null. `record()` marks the due
 * failures announced and is called ONLY after the banner actually reached
 * stdout — a deadline-suppressed banner must re-fire next turn. Announce
 * state is a sidecar next to each per-root status file (`<file>.announced`):
 * each new failure `ts` announces once, then re-announces at most every
 * PUSH_ANNOUNCE_REFIRE_MS while the failure persists [D19].
 */
function pendingPushFailureBanner(): { text: string; record: () => void } | null {
  try {
    // #5799: a refusal recorded on a managed root is not a failing push; the outbox publishes there.
    const failing = livePushStatuses(readPushStatuses()).filter((e) => e.ok === false);
    if (failing.length === 0) return null;
    const now = Date.now();
    const due = failing.filter((e) => {
      try {
        const s = JSON.parse(readFileSync(`${e.file}.announced`, 'utf8')) as PushAnnounceState;
        if (s.announced_ts !== e.ts) return true;
        const last = Date.parse(s.last_announce_at ?? '');
        return !Number.isFinite(last) || now - last > PUSH_ANNOUNCE_REFIRE_MS;
      } catch {
        return true; // never announced (or unreadable state) → due
      }
    });
    if (due.length === 0) return null;
    const first = due[0]!;
    const which = first.repoRoot ?? 'the workspace';
    const more = due.length > 1 ? ` (+${due.length - 1} more workspace(s))` : '';
    const text = (
      `NOTICE: the background workspace push for ${which} is FAILING ` +
      `(${sanitizePushReason(first.reason)})${more} — recent work is ` +
      'NOT on GitHub. Run gbrain doctor.'
    ).slice(0, PUSH_BANNER_MAX_CHARS);
    const record = () => {
      for (const e of due) {
        try {
          writeFileSync(
            `${e.file}.announced`,
            JSON.stringify({ announced_ts: e.ts, last_announce_at: new Date(now).toISOString() }) + '\n',
            { mode: 0o600 },
          );
        } catch {
          /* fail-open — worst case the banner re-fires */
        }
      }
    };
    return { text, record };
  } catch {
    return null;
  }
}

/** The one warning that a background backup goes to a remote that is, or might be, public. */
function pendingPublicRemoteBanner(): { text: string; record: () => void } | null {
  const { texts, record } = duePublicRemoteNotices();
  return texts.length === 0 ? null : { text: `NOTICE: ${texts.join(' ')}`, record };
}

// ── monthly backup-coverage notices (cache readers; engine-free) ────────────

/**
 * Shared body for the two hook-borne backup notices: cache read + the shared
 * nag gate on the given channel; the returned record() is deferred until the
 * text actually reached stdout (record-after-write). backupNoticeText already
 * caps the body at its 300-char budget — the short prefix on top stays far
 * inside the payload cap, so no second slice (a slice here chopped the
 * trailing call-to-action).
 */
function backupHookNotice(channel: string, prefix: string): { text: string; record: () => void } | null {
  try {
    if (backupCheckDisabled()) return null;
    const s = loadBackupStatus();
    if (!s || s.overall !== 'warn') return null;
    const gate = backupNagGate(channel, s);
    if (!gate.show) return null;
    const t = backupNoticeText(s, 'human');
    if (!t) return null;
    return { text: `${prefix}${t}`, record: gate.record };
  } catch {
    return null;
  }
}

/** Session-start digest note ('hook-note' channel). */
function backupSessionStartNote(): { text: string; record: () => void } | null {
  return backupHookNotice('hook-note', 'Backup check: ');
}

/**
 * The backup banner for the user-prompt payload ('hook-banner' channel). Same
 * delivery rail as the push-failure banner (systemMessage + additionalContext);
 * the push failure wins the single banner slot — this one only fires when no
 * push failure is pending.
 */
function pendingBackupBanner(): { text: string; record: () => void } | null {
  return backupHookNotice('hook-banner', 'NOTICE: ');
}

/**
 * Fire-and-forget `gbrain backup check --quiet` as a DETACHED child (the
 * spawnDetachedPush pattern). The child re-resolves everything itself and
 * exits 0 silently when the PGLite lock is held by a live serve — that
 * install is covered by the serve-side refresher instead.
 */
function spawnDetachedBackupCheck(): void {
  const exec = process.execPath ?? '';
  const checkArgs = ['backup', 'check', '--quiet'];
  const argv = /[/\\]gbrain(\.exe)?$/.test(exec) ? checkArgs : [process.argv[1], ...checkArgs];
  const child = spawn(exec, argv, {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, GBRAIN_SKIP_STARTUP_HOOKS: '1' },
  });
  child.on('error', () => {});
  child.unref();
}

// ── user-prompt [ENG-1, S3#8, A9] ───────────────────────────────────────────

interface UserPromptOutcome {
  outcome: HookHeartbeatEntry['outcome'];
  reason?: string;
  turns?: number;
  pressure_pct?: number;
}

async function hookUserPrompt(io: HookIo): Promise<number> {
  const t0 = Date.now();
  let expired = false;
  const guardedWrite = (s: string) => {
    if (!expired) write(io, s);
  };

  // [D5/D19] Same-session failure surfacing: a refused/failed background push
  // becomes visible on the NEXT turn — to the model via additionalContext AND
  // to the human via systemMessage ("never silent" must not depend on the
  // model choosing to relay its own tooling's failure). Embedded in the main
  // payload when one is written; emitted alone on every degraded path.
  // Computed INSIDE the deadline-raced closure: its sync file reads must be
  // budgeted by the 800ms deadline, not free-ride before the race starts.
  let banner: ReturnType<typeof pendingPushFailureBanner> = null;
  let wrotePayload = false;
  // Per-turn brain-first rule (brain-first.ts): every turn, with or without a block.
  let turnRule: string | null = null;

  let cachedCfg: GBrainConfig | null | undefined;
  const promptCfg = (): GBrainConfig | null => (cachedCfg !== undefined ? cachedCfg : (cachedCfg = io.configOverride !== undefined ? io.configOverride : tryLoadConfig()));
  const work = (async (): Promise<UserPromptOutcome> => {
    // Push failure wins the single banner slot; the monthly backup notice
    // rides the same rail (systemMessage + additionalContext) when no push
    // failure is pending. Both are cache/file readers, budgeted by the race.
    turnRule = io.turnRule !== undefined ? io.turnRule : brainFirstTurnRule(io.harness ?? 'claude-code', io.cwd ?? hookSessionCwd());
    const j = await readStdinJson(io, 300);
    // #8028, #9163, #12768: a task notification or another agent's message arrives as a prompt but is no human turn: no context, no rule.
    if (typeof j?.prompt === 'string' && (/^\s*<task-notification[\s>]/.test(j.prompt) || isRelayedMessageText(j.prompt))) { turnRule = null; return { outcome: 'ok', reason: 'harness_prompt' }; }
    // The turn-rule lane's connection may reach another brain, so it never reads this machine's context or banners: it asks the connection's own server.
    const ruleLane = process.env.GBRAIN_HOOK_LANE === TURN_RULE_LANE;
    if (ruleLane && !j) return { outcome: 'ok', reason: 'rule_only' };
    const ws = io.cwd ?? (typeof j?.cwd === 'string' ? j.cwd : hookSessionCwd());
    banner = ruleLane || io.disablePushBanner ? null : (await cloudPushOffBanner(ws, CLOUD_PUSH_PROBES, PUSH_ANNOUNCE_REFIRE_MS) ?? pendingPushFailureBanner() ?? pendingPublicRemoteBanner() ?? pendingBackupBanner());
    if (!j) return { outcome: 'degraded', reason: 'no_stdin' };

    // S3#8: transcript_path is untrusted input. A present-but-unconfined
    // path aborts the event (heartbeat + empty stdout), never "best effort".
    let turns: WindowTurn[] = [];
    let first = true;
    let priorContextText: string | undefined;
    let transcriptPath: string | undefined;
    if (j.transcript_path !== undefined && j.transcript_path !== null) {
      const conf = captureSpecFor(io.harness).confine(j.transcript_path, { // #5941: codex rollouts live under CODEX_HOME/sessions
        ...(io.transcriptRoot ? { root: io.transcriptRoot } : {}),
        // #5701: bounded tail read below — the 50MiB whole-file gate must not
        // reject a long session before it runs (full rationale in
        // claude-code-jsonl.ts's confinement).
        allowOversize: true,
      });
      if (!conf.ok) return { outcome: 'degraded', reason: `transcript_${conf.reason}` };
      transcriptPath = conf.path;
      try {
        const parsed = captureSpecFor(io.harness).parse(conf.path, { maxBytes: USER_PROMPT_TRANSCRIPT_MAX_BYTES });
        turns = parsed.turns.slice(-USER_PROMPT_WINDOW_TURNS);
        first = !parsed.turns.some((t) => t.role === 'user');
        // Cross-turn dedupe: feed the blocks WE previously injected this
        // session back as priorContextText (slug-only suppression + volunteer
        // dedupe inside assembleTurnContext) — a page is volunteered once per
        // session, not once per mention. Structured extraction only (the
        // gbrain-marked hook_additional_context attachments), never raw turn
        // text, so a short slug in a tool payload can't over-suppress.
        // Bounded before send: identical blocks dedupe (the same pointer
        // re-recorded each turn is pure redundancy) and the newest blocks are
        // kept under a byte cap — an unbounded join would eventually exceed
        // the 256KB IPC message cap and permanently silence the channel.
        // Horizon note: the tail read bounds dedupe to the newest
        // USER_PROMPT_TRANSCRIPT_MAX_BYTES of transcript — in very long
        // sessions the oldest injections roll out and their pages become
        // volunteerable again (documented, preferable to a state file).
        if (parsed.injectedContextBlocks.length) {
          const unique = new Set([...parsed.injectedContextBlocks].reverse()); // newest first, each where it was last shown
          const kept: string[] = [];
          let bytes = 0;
          for (const block of unique) {
            const b = Buffer.byteLength(block, 'utf8') + 2;
            // Skip (not break): one oversized block must not evict every
            // older, smaller block — that would disable ALL dedupe at once.
            if (bytes + b > PRIOR_CONTEXT_MAX_BYTES) continue;
            kept.unshift(block); // restore oldest → newest order
            bytes += b;
          }
          if (kept.length) priorContextText = [...kept, ...(parsed.seenRevisions.length ? [`${SEEN_REVISIONS} ${parsed.seenRevisions.slice(-500).join(' ')}`] : [])].join('\n\n');
        }
      } catch {
        turns = []; // unreadable-mid-flight — the prompt alone still works
      }
    }
    const prompt = typeof j.prompt === 'string' ? j.prompt : '';
    if (prompt.trim()) turns = [...turns, { role: 'user', text: prompt }];
    if (turns.length === 0) return { outcome: 'ok', reason: ruleLane ? 'rule_only' : 'empty_window' };

    const deliver = (text: string, pressure: ReturnType<typeof claudeCodePressure> = null): UserPromptOutcome => {
      // [ENG-1] The 10000-char harness cap applies to the WHOLE stdout payload;
      // the block is budgeted ≤8KB server-side, but JSON escaping inflates, so
      // trim defensively rather than letting the harness divert-and-drop. The
      // banner (≤300 chars, fixed) rides inside the same payload [D5] — only
      // blockText is trimmed, so the failure notice survives the cap loop.
      const bannerPrefix = [banner?.text, turnRule].filter(Boolean).map((t) => `${t}\n\n`).join('');
      const buildPayload = (block: string) =>
        JSON.stringify({
          hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: bannerPrefix + block },
          ...(banner ? { systemMessage: banner.text } : {}),
        });
      let blockText = text;
      let payload = buildPayload(blockText);
      while (payload.length > CLAUDE_HOOK_OUTPUT_CAP_CHARS && blockText.length > 0) {
        blockText = blockText.slice(0, Math.max(0, blockText.length - (payload.length - CLAUDE_HOOK_OUTPUT_CAP_CHARS) - 16));
        payload = buildPayload(blockText);
      }
      if (blockText.length === 0) return { outcome: 'degraded', reason: 'over_cap', turns: turns.length };
      guardedWrite(payload + '\n');
      if (!expired) {
        wrotePayload = true;
        banner?.record();
      }
      // Partial trim is delivery-count drift: the serve already logged the FULL
      // post-budget set at the response write, but pages cut from the tail here
      // were never injected. Record it so the doctor's heartbeat reconciliation
      // (and a future reconciler) can see the divergence — outcome stays ok
      // (context WAS injected), the reason carries the signal.
      const pct = pressure?.notice ? { pressure_pct: pressure.percent } : {};
      if (blockText.length < text.length) return { outcome: 'ok', reason: 'trimmed', turns: turns.length, ...pct };
      return { outcome: 'ok', turns: turns.length, ...pct };
    };
    const sessionId = typeof j.session_id === 'string' ? j.session_id : undefined;
    const served = await serverTurn({ ...io, transcript: j.transcript_path }, ws, { window: turns, priorContext: priorContextText, sessionId, first, only: !ruleLane, timeoutMs: io.serveAnswerTimeoutMs ?? (ruleLane ? SERVER_TURN_TIMEOUT_MS : USER_PROMPT_DEADLINE_MS / 2) });
    if (served?.note) turnRule = [turnRule, served.note].filter(Boolean).join('\n\n');
    if (served?.text) return deliver(served.text);
    if (ruleLane) return { outcome: 'ok', reason: 'rule_only' };

    const cfg = promptCfg();
    // Engine-uniform (#4245): PGLite keys the socket off the data dir,
    // Postgres off the database it names under ~/.gbrain/run. Null = no
    // keying material at all (no config, thin-client remote) — ENGINE-FREE
    // means no direct-engine fallback here; pull-mode covers it.
    const sourceId = await contextSource(io, cfg, sessionId, ws);
    const ipc = await hookIpcForConfig(cfg, sourceId);
    if (!ipc) {
      return { outcome: 'degraded', reason: 'no_pglite_path' };
    }
    const { socket: socketPath, secret } = ipc;
    if (!secret) return { outcome: 'degraded', reason: 'no_serve' };

    const res = await requestTurnContext(socketPath, {
      secret,
      window: turns,
      ...(priorContextText ? { priorContextText } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(sourceId ? { sourceId } : {}),
      // Feedback-loop attribution: the serve logs the delivered block's
      // volunteered pages/pointers under this channel. Bootstrap registers
      // hooks for Claude Code only today; a future codex registration passes
      // `--harness codex` on the hook command.
      channel: io.harness ?? 'claude-code',
      ...await ownSessionClaim({ ...io, transcript: j.transcript_path }, ws),
    }, { timeoutMs: io.serveAnswerTimeoutMs ?? hookBudgetsForConfig(cfg, { sessionStartMs: SESSION_START_DEADLINE_MS, userPromptMs: USER_PROMPT_DEADLINE_MS }).turnContextClientMs });
    if (res === IPC_UNAVAILABLE) {
      return { outcome: 'degraded', reason: 'ipc_unavailable', turns: turns.length };
    }
    if ('degraded' in res && res.degraded === 'stale_serve') {
      // [A9] Protocol echo missing → v1 serve answered; degrade LOUDLY.
      return { outcome: 'degraded', reason: 'stale_serve', turns: turns.length };
    }
    const resp = res as TurnContextResponse;
    if (!resp.ok) {
      return { outcome: 'degraded', reason: reasonCode(resp.error ?? 'server_error'), turns: turns.length };
    }
    // Context-pressure notice (pressure.ts) leads the block so the cap loop never trims it.
    const pressure = transcriptPath && io.harness !== 'codex' ? claudeCodePressure(resp.block?.pressure, transcriptPath, sessionId) : null;
    const text = [pressure?.notice, resp.block?.text].filter(Boolean).join('\n\n');
    if (!text) return resp.degradedReason === 'server_budget' ? { outcome: 'degraded', reason: 'server_budget', turns: turns.length } : { outcome: 'ok', reason: 'empty_block', turns: turns.length };

    return deliver(text, pressure);
  })();

  let result: UserPromptOutcome;
  work.catch(() => {}); // silent-read-ok: prevent unhandled rejection if deadline setup throws before withDeadline attaches
  try {
    const raced = await withDeadline(io.userPromptDeadlineMs ?? (process.env.GBRAIN_HOOK_LANE === TURN_RULE_LANE ? SERVER_TURN_TIMEOUT_MS + 300 : hookBudgetsForConfig(promptCfg(), { sessionStartMs: SESSION_START_DEADLINE_MS, userPromptMs: USER_PROMPT_DEADLINE_MS }).userPromptMs), work);
    if (raced === DEADLINE) {
      expired = true; // late writes are suppressed — a post-deadline block must not appear
      result = { outcome: 'degraded', reason: 'deadline' };
    } else {
      result = raced;
    }
  } catch (e) {
    expired = true;
    result = { outcome: 'error', reason: errorCode(e) };
  }
  // Banner-only emission [D5]: every path that did NOT write the main payload
  // (no_serve, ipc_unavailable, no_pglite_path, empty windows, transcript
  // aborts, …) still surfaces the push failure — unless the deadline expired,
  // in which case record() was never called and the banner re-fires next turn.
  // The per-turn rule rides the same fallback on every path, the deadline included.
  // (Local copies: TS cannot track the closure-side assignments.)
  const pendingBanner = (expired ? null : banner) as { text: string; record: () => void } | null;
  const rule = turnRule as string | null;
  if (!wrotePayload && (pendingBanner || rule)) {
    write(
      io,
      JSON.stringify({
        hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: [pendingBanner?.text, rule].filter(Boolean).join('\n\n') },
        ...(pendingBanner ? { systemMessage: pendingBanner.text } : {}),
      }) + '\n',
    );
    pendingBanner?.record();
  }
  await writeHeartbeat(io, {
    ts: new Date().toISOString(),
    event: 'user-prompt',
    outcome: result.outcome,
    ...(result.reason ? { reason: result.reason } : {}),
    duration_ms: Date.now() - t0,
    ...(result.turns !== undefined ? { turns: result.turns } : {}),
    ...(result.pressure_pct !== undefined ? { pressure_pct: result.pressure_pct } : {}),
  });
  return 0;
}

// ── compact (PreCompact banking, v0.45.7 ambient recall) ─────────────────────

/** Self-deadline for the compact event (harness timeout is 5s). */
export const COMPACT_DEADLINE_MS = 3000;
/** Banking wants breadth, not the 4-turn prompt window. */
const COMPACT_WINDOW_TURNS = 20;
/** Minimum remaining budget to START the segment scan+write (cathedral 5). */
const SEGMENT_MIN_BUDGET_MS = 600;
/** Minimum remaining budget for the durability WRITE itself (segment file +
 * ledger). Named separately from the IPC threshold on purpose (pre-landing
 * review): tuning one must not silently retune the other. */
const SEGMENT_WRITE_MIN_BUDGET_MS = 300;
/** Minimum remaining budget to fire the banking IPC call (cathedral 5). */
const COMPACT_IPC_MIN_BUDGET_MS = 300;

/**
 * PreCompact fires BEFORE Claude Code compacts the transcript. Its stdout is
 * NOT context-injected — the useful work is the WRITEs (cathedral 5 order,
 * durability first):
 *   1. bank the since-last-boundary window DURABLY as a content-addressed
 *      corpus segment + ledger entry (secret-scanned; never written unscanned;
 *      per-step deadline degrades with typed codes) — the serve sweep is the
 *      extraction backstop even if everything after this fails;
 *   2. ONE IPC round trip that banks the window's standing entities into the
 *      session cursor (and, when a segment was banked, asks serve to harvest
 *      it promptly) so the post-compaction SessionStart (source=compact)
 *      serves a warm rehydration pack.
 * Engine-free: transcript parse + fs + one IPC round trip. Fail-open always.
 */
async function hookCompact(io: HookIo): Promise<number> {
  const t0 = Date.now();
  const deadlineMs = io.compactDeadlineMs ?? COMPACT_DEADLINE_MS;
  const remaining = () => deadlineMs - (Date.now() - t0);
  let outcome: HookHeartbeatEntry['outcome'] = 'ok';
  let reason: string | undefined;
  let segment: string | undefined;
  let flushAck: string | undefined;
  let seatReasons: string[] = [];

  const work = (async () => {
    const j = await readStdinJson(io, 300);
    if (!j) { outcome = 'degraded'; reason = 'no_stdin'; return; }

    // S3#8 posture matches user-prompt: an unconfined transcript path aborts.
    let turns: WindowTurn[] = [];
    let boundaryTurnIndexes: number[] = [];
    let allTurns: WindowTurn[] = [];
    let transcriptPath: string | undefined;
    if (j.transcript_path !== undefined && j.transcript_path !== null) {
      const conf = confineTranscriptPath(j.transcript_path, {
        ...(io.transcriptRoot ? { root: io.transcriptRoot } : {}),
        // #5701: read in pieces below, so the 50MiB gate must not reject a
        // long session before it runs (full rationale in
        // claude-code-jsonl.ts's confinement).
        allowOversize: true,
      });
      if (!conf.ok) { outcome = 'degraded'; reason = `transcript_${conf.reason}`; return; }
      transcriptPath = conf.path;
      try {
        const parsed = parseTranscript(conf.path, { maxBytes: COMPACT_TRANSCRIPT_MAX_BYTES, checkSkippedForLibraries: true });
        allTurns = parsed.turns;
        boundaryTurnIndexes = parsed.boundaryTurnIndexes;
        turns = parsed.turns.slice(-COMPACT_WINDOW_TURNS);
      } catch {
        turns = [];
      }
    }
    // sanitizeSessionId maps a MISSING id to the 'unknown' sentinel (fine for
    // the stop buffer's filenames, wrong for cursor banking — a shared
    // 'unknown' bucket would cross-pollinate sessions). Treat it as absent.
    const sid = sanitizeSessionId(j?.session_id);
    const sessionId = sid === 'unknown' ? null : sid;
    // #15068: a compaction is starting, so re-enable the save-before-compaction notice for the next segment. The
    // user-prompt lane reads only the newest TRANSCRIPT_TAIL_BYTES, so once enough is written after the boundary
    // it no longer sees it and would carry warned: true across the compaction. Reset here, before banking, so it
    // runs whatever the window holds, keyed by the same raw session id that lane writes its pressure state under.
    const pressureSessionId = typeof j.session_id === 'string' && j.session_id ? j.session_id : undefined;
    if (pressureSessionId) resetClaudeCodePressure(pressureSessionId);
    if (!sessionId || turns.length === 0) {
      // Nothing to bank against — not an error, just nothing to do.
      if (outcome === 'ok') reason = sessionId ? 'empty_window' : 'no_session';
      return;
    }

    const cfg = loadConfig();

    // Cathedral 5, durability FIRST: content-addressed segment + ledger before
    // any IPC. Written for EVERY engine config (the sweep backstop harvests it
    // when serve/IPC is unavailable). Per-step deadline degrades — a scan that
    // can't finish skips the segment ENTIRELY (never write unscanned content).
    const { dir, stamp, source } = await sessionCorpus(io, cfg, sessionId, io.cwd ?? (typeof j.cwd === 'string' ? j.cwd : hookSessionCwd()));
    // On a rust-next brain the chats come from the session logs themselves (gbrain transcripts archive), so no copy of them is made here.
    const speaker = isRustNext(cfg) ? { bank: true as const, reasons: [] } : hookSpeaker(io, dir, sessionId, transcriptPath);
    if (speaker.bank !== true) { if (speaker.bank === 'failed') outcome = 'degraded'; reason = speaker.reason; return; }
    if (!isRustNext(cfg)) seatReasons = [...speaker.reasons, ...captureSeat(io, dir, sessionId, transcriptPath)];
    const banked = isRustNext(cfg) ? {} as Partial<Awaited<ReturnType<typeof bankCompactSegment>>> : await bankCompactSegment(dir, sessionId, allTurns, boundaryTurnIndexes, {
      remainingMs: remaining,
      minScanMs: SEGMENT_MIN_BUDGET_MS,
      minWriteMs: SEGMENT_WRITE_MIN_BUDGET_MS,
      beforeWrite: (file, text, turns) => { recordCaptureIfOff(cfg, file, text, source, turns); },
      stamp,
    });
    segment = banked.segment;
    const flushCorpusFile = banked.flushCorpusFile;

    // Same engine-uniform resolution as the session-start pack arm (v0.45.7
    // symmetry, engine-uniform since #4245): a Postgres config carrying a
    // leftover database_path must not probe the PGLite socket (the resolver
    // checks engine first); a Postgres brain probes its database's
    // run-dir socket instead. Null = no keying material → degrade.
    const ipc = await hookIpcForConfig(cfg, source);
    if (!ipc) { outcome = 'degraded'; reason = 'no_pglite_path'; return; }
    const { socket: compactSocket, secret } = ipc;
    if (!secret) { outcome = 'degraded'; reason = 'no_serve'; return; }
    if (remaining() < COMPACT_IPC_MIN_BUDGET_MS) { outcome = 'degraded'; reason = 'deadline'; return; }

    const res = await requestContextPack(compactSocket, {
      secret,
      sessionId,
      window: turns,
      bankOnly: true,
      trigger: 'compact-bank',
      ...(flushCorpusFile ? { flushCorpusFile } : {}),
      ...(source ? { sourceId: source } : {}),
    }, { timeoutMs: hookBudgetsForConfig(cfg, { sessionStartMs: SESSION_START_DEADLINE_MS, userPromptMs: USER_PROMPT_DEADLINE_MS }).contextPackClientMs });
    if (res === IPC_UNAVAILABLE) { outcome = 'degraded'; reason = 'ipc_unavailable'; return; }
    if ('degraded' in res && res.degraded === 'stale_serve') { outcome = 'degraded'; reason = 'stale_serve'; return; }
    const resp = res as ContextPackResponse;
    if (!resp.ok) { outcome = 'degraded'; reason = reasonCode(resp.error ?? 'server_error'); return; }
    if (resp.degradedReason === 'server_budget') { outcome = 'degraded'; reason = 'server_budget'; return; }
    // Fold the harvest-schedule ack into the heartbeat (adversarial review):
    // a persistently full queue, bad basename, or split-corpus-dir not_found
    // was previously observable NOWHERE — the ack was dropped on the floor
    // and serve only heartbeats pump outcomes. Codes only, never content.
    const cf = (resp.block as { checkpointFlush?: { status?: string; reason?: string } } | null | undefined)
      ?.checkpointFlush;
    if (cf?.status === 'scheduled') flushAck = 'scheduled';
    else if (cf) flushAck = `skip_${cf.reason ?? 'unknown'}`;
  })();

  try {
    const raced = await withDeadline(deadlineMs, work);
    if (raced === DEADLINE && outcome === 'ok') { outcome = 'degraded'; reason = 'deadline'; }
  } catch (e) {
    outcome = 'error';
    reason = errorCode(e); // fail-open: exit 0
  }
  if (outcome === 'ok' && seatReasons.length) { outcome = 'degraded'; reason = seatReasons[0]; }
  const hint = seatReasonHint(reason);
  await writeHeartbeat(io, {
    ts: new Date().toISOString(),
    event: 'compact',
    outcome,
    ...(reason ? { reason } : {}),
    ...(hint ? { hint } : {}),
    duration_ms: Date.now() - t0,
    ...(segment ? { segment } : {}),
    ...(flushAck ? { flush: flushAck } : {}),
  });
  return 0;
}

// ── stop [G15] ──────────────────────────────────────────────────────────────

async function hookStop(io: HookIo): Promise<number> {
  const t0 = Date.now();
  let outcome: HookHeartbeatEntry['outcome'] = 'ok';
  let reason: string | undefined;
  let j: Record<string, unknown> | null = null;
  try {
    j = await readStdinJson(io, 300);
    // #5558: stop no longer buffers assistant text; GC drains any buffers
    // older binaries left behind.
    const buffers = await liveBufferDir();
    if (isOwnFolder(buffers, await resolveHome(), LIVE_BUFFERS)) gcOldFiles(buffers, STOP_BUFFER_RETENTION_MS);
  } catch (e) {
    outcome = 'error';
    reason = errorCode(e);
  }
  // Ambient-writeback backstop (WP4) — its own try/deadline, fail-open, and
  // FILE-plane gated (this child never opens the engine; the serve-side
  // harvest re-checks the AUTHORITATIVE DB-plane gate before extracting).
  // Every outcome is a typed heartbeat reason on its own `writeback-bank`
  // event; IPC down = degraded (the sweep's corpus pass extracts the banked
  // file later). Zero LLM here — the gate is deterministic and "Thanks"
  // never even produces a file.
  let wbReason: string | undefined, wbShadowWouldSkip = false;
  const wbT0 = Date.now();
  try {
    const wbWork = (async (): Promise<string> => {
      // ONE uncached loadConfig for the whole step (it re-reads disk every
      // call) — gate, corpus dir, and IPC discovery all share it.
      const cfg = loadConfig();
      const wb = resolveWritebackConfigFromFile(cfg);
      if (!wb.enabled || isRustNext(cfg)) return 'wb_off';
      const sid = sanitizeSessionId(j?.session_id);
      if (sid === 'unknown') return 'no_session';
      const tp = j?.transcript_path;
      if (tp === undefined || tp === null) return 'no_transcript';
      const conf = confineTranscriptPath(tp as string, {
        ...(io.transcriptRoot ? { root: io.transcriptRoot } : {}),
        // #5701: bounded tail reads (128KB probe, then the 2MB cap).
        allowOversize: true,
      });
      if (!conf.ok) return `transcript_${conf.reason}`;
      // #5820: the SessionEnd guard's fingerprint (#5413) — a turn from
      // gbrain's own claude-cli subprocess is never banked, or extracting it
      // spawns another claude-cli call that banks again.
      const ws = io.cwd ?? (typeof j?.cwd === 'string' ? j.cwd : hookSessionCwd());
      if (isClaudeCliSelfTranscriptPath(conf.path) || isClaudeCliSelfTranscriptPath(ws)) return 'self_capture';
      const findLastUser = (parsed: ReturnType<typeof parseTranscript>): WindowTurn | undefined => {
        const index = (parsed.openingUserTurnIndexes ?? parsed.genuineUserTurnIndexes).at(-1); // the request, not an answer given while it ran
        return index === undefined ? undefined : parsed.turns[index];
      };
      let lastUser: WindowTurn | undefined;
      try {
        // Cheap-first tail sizing: a 128KB newest-tail finds the most-recent
        // user turn in the common case, BUT the turn's OFFSET from EOF is the
        // whole assistant response including tool_result JSONL — a single big
        // file-read result can push it out of the window (red-team review,
        // this wave: turn SIZE ≠ turn OFFSET). Missing ⇒ ONE retry at the
        // 2MB user-prompt cap; only then is the turn genuinely absent. The
        // wide parse only ever runs when the cheap one failed, so the common
        // path keeps the 128KB cost inside this lane's 2s budget.
        lastUser = findLastUser(
          parseTranscript(conf.path, { maxBytes: WRITEBACK_TRANSCRIPT_TAIL_BYTES, checkSkippedForLibraries: true }),
        );
        if (!lastUser) {
          lastUser = findLastUser(
            parseTranscript(conf.path, { maxBytes: USER_PROMPT_TRANSCRIPT_MAX_BYTES, checkSkippedForLibraries: true }),
          );
        }
      } catch {
        return 'parse_failed';
      }
      if (!lastUser || !lastUser.text) return 'no_user_turn';
      const gated = gateWritebackTurn(lastUser.text, { scrubberMode: resolveNoiseScrubberConfigFromFile(cfg).mode });
      if (!gated.ok) return gated.reason; else if (gated.shadowWouldSkip) wbShadowWouldSkip = true;
      const { dir, stamp, source } = await sessionCorpus(io, cfg, sid, ws);
      const speaker = hookSpeaker(io, dir, sid, conf.path); // #8064: the speaker marker precedes the banked turn file
      if (speaker.bank !== true) return speaker.reason;
      captureSeat(io, dir, sid, conf.path); // #4618: the seat precedes the banked turn file
      // The session's source rides IN THE NAME so the sweep fallback files the turn where the IPC lane below would.
      const banked = await bankWritebackTurn(dir, sid, gated.normalized, gated.hash24, stamp);
      if (banked.status !== 'wb_banked' && banked.status !== 'wb_dup') return banked.status;
      if (banked.status === 'wb_dup') return 'wb_dup';
      // Prompt-harvest ask over the compact-bank IPC lane — sourceId rides
      // exactly like the compact call (OV2-9/OV-A6); every failure below is
      // degraded-not-blocking: the banked file is the durable artifact and
      // the sweep extracts it when serve is away.
      const ipc = await hookIpcForConfig(cfg, source);
      if (!ipc) return 'no_pglite_path';
      const { socket, secret } = ipc;
      if (!secret) return 'no_serve';
      const res = await requestContextPack(socket, {
        secret,
        sessionId: sid,
        bankOnly: true,
        trigger: 'writeback-bank',
        ...(banked.flushCorpusFile ? { flushCorpusFile: banked.flushCorpusFile } : {}),
        ...(source ? { sourceId: source } : {}),
      }, { timeoutMs: hookBudgetsForConfig(cfg, { sessionStartMs: SESSION_START_DEADLINE_MS, userPromptMs: USER_PROMPT_DEADLINE_MS }).contextPackClientMs });
      if (res === IPC_UNAVAILABLE) return 'ipc_unavailable';
      if ('degraded' in res && res.degraded === 'stale_serve') return 'stale_serve';
      const resp = res as ContextPackResponse;
      if (!resp.ok) return 'flush_failed';
      const cf = (resp.block as { checkpointFlush?: { status?: string; reason?: string } } | null | undefined)?.checkpointFlush;
      if (cf?.status === 'scheduled') return 'wb_scheduled';
      return cf ? `flush_skip_${cf.reason ?? 'unknown'}` : 'wb_banked';
    })();
    const raced = await withDeadline(WRITEBACK_STOP_DEADLINE_MS, wbWork);
    wbReason = raced === DEADLINE ? 'wb_deadline' : raced;
  } catch (e) {
    wbReason = `wb_${errorCode(e)}`;
  }
  if (wbReason && wbReason !== 'wb_off') {
    // Outcome classes (adversarial review, this wave): 'ok' covers BOTH the
    // banked/scheduled successes AND every BY-DESIGN skip — the deterministic
    // gate filters ("Thanks" → ack_or_greeting), a turn genuinely absent from
    // the transcript, and the flush_skip_* family (the turn IS banked; the
    // enqueue was declined by a designed cap/queue policy and the sweep
    // extracts it later). 'degraded' is reserved for infrastructure faults
    // (IPC down, stale serve, parse/scan failures, deadline) so doctor's
    // skipped-vs-failed counters and any alerting stay honest.
    const wbByDesign =
      wbReason === 'wb_scheduled' || wbReason === 'wb_banked' || wbReason === 'wb_dup' ||
      wbReason === 'no_user_turn' || wbReason === 'self_capture' || wbReason === 'capture_opt_out' || wbReason.startsWith('flush_skip_') ||
      (WRITEBACK_SKIP_REASONS as readonly string[]).includes(wbReason);
    await writeHeartbeat(io, {
      ts: new Date().toISOString(),
      event: 'writeback-bank',
      outcome: wbByDesign ? 'ok' : 'degraded',
      reason: wbReason,
      // Step-local clock: this event's duration must reflect the 2s-budgeted
      // step, not hookStop's whole run (a wb_deadline reason with a
      // duration exceeding the deadline would mislead triage).
      duration_ms: Date.now() - wbT0, ...(wbShadowWouldSkip ? { shadow_would_skip: true } : {}),
    });
  }

  // Per-turn durability push [D3/D17/D20] — its own try/deadline so the
  // buffer append above and the heartbeat below are never at risk.
  let pushReason: string | undefined;
  try {
    const ws = io.cwd ?? (typeof j?.cwd === 'string' ? (j.cwd as string) : hookSessionCwd());
    const raced = await withDeadline(STOP_PUSH_DEADLINE_MS, stopPushIfDue(ws, io));
    pushReason = raced === DEADLINE ? 'push_unavailable' : raced;
  } catch {
    pushReason = 'push_unavailable';
  }
  await writeHeartbeat(io, {
    ts: new Date().toISOString(),
    event: 'stop',
    outcome,
    ...((reason ?? pushReason) ? { reason: reason ?? pushReason } : {}),
    duration_ms: Date.now() - t0,
  });
  return 0;
}

function gcOldFiles(dir: string, maxAgeMs: number): void {
  try {
    const cutoff = Date.now() - maxAgeMs;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.txt')) continue;
      const p = join(dir, name);
      try {
        if (statSync(p).mtimeMs < cutoff) rmSync(p, { force: true });
      } catch {
        /* per-file best effort */
      }
    }
  } catch {
    /* GC never breaks the hook */
  }
}

// ── session-end [S3#2, G3, G15] ─────────────────────────────────────────────

async function corpusDir(cfg: GBrainConfig | null): Promise<string> {
  const configured = cfg?.dream?.synthesize?.session_corpus_dir;
  if (configured && isAbsolute(configured)) return ensureDir0700(configured);
  const home = await resolveHome();
  ensureDir0700(join(home, 'transcripts'));
  return ensureDir0700(join(home, 'transcripts', 'corpus'));
}

/** #6268: the session's spool dir and frozen source stamp (`source` unset while unresolved). */
const sessionCorpus = async (io: HookIo, cfg: GBrainConfig | null, sessionId: string, cwd: string) =>
  openSessionCorpus(await corpusDir(cfg), sessionId, { cwd, harness: io.harness ?? 'claude-code' });

/** #5941: the context arms' source (session-start-pack.ts `contextSourceId`): the session's frozen record when there is a session id. */
const contextSource = (io: HookIo, cfg: GBrainConfig | null, rawSessionId: unknown, cwd: string) => {
  const sid = sanitizeSessionId(rawSessionId);
  return contextSourceId(sid !== 'unknown' ? () => sessionCorpus(io, cfg, sid, cwd) : null, cwd);
};

/** #4618: record the session's seat sidecar; returns heartbeat reason codes. Never throws. */
/** #8016: drop a parser_drift status file this lane (or a pre-#8016 record naming none) wrote; best effort. */
async function clearDriftStatus(harness: string): Promise<void> {
  try {
    const p = await hookStatusPath();
    const s = JSON.parse(readFileSync(p, 'utf8')) as { error?: string; harness?: string };
    if (s.error === 'parser_drift' && (s.harness === undefined || s.harness === harness)) rmSync(p, { force: true });
  } catch { /* absent or unreadable: nothing to clear */ }
}

/** #8064: whether this session may be banked; private notes shown in it and an agent speaker are recorded first, and a failed record banks nothing (#8080 notes ride `reasons`). */
function hookSpeaker(io: HookIo, dir: string, sessionId: string, transcript: string | undefined, openedByOtherClient?: boolean) {
  if (!recordPrivateNotes(dir, sessionId, io.harness ?? 'claude-code', transcript)) return { bank: 'failed' as const, reason: 'private_notes_unrecorded', reasons: [] };
  return hookSpeakerDecision(dir, sessionId, { env: io.env ?? process.env, ...(io.processAncestry ? { ancestry: io.processAncestry } : {}), openedByOtherClient }, io.harness ?? 'claude-code');
}

function captureSeat(io: HookIo, dir: string, sessionId: string, transcriptPath: string | undefined): string[] {
  const harness = io.harness ?? 'claude-code';
  try {
    const seat = resolveSeat({ env: process.env, harness, transcriptPath });
    return seat ? writeSeatSidecar(dir, sessionId, seat, { harness, hookLane: hookLaneLabel(process.env.GBRAIN_HOOK_LANE) }) : [];
  } catch {
    return ['seat_write_failed'];
  }
}

async function hookSessionEnd(io: HookIo): Promise<number> {
  const t0 = Date.now();
  let outcome: HookHeartbeatEntry['outcome'] = 'ok';
  let reason: string | undefined;
  let turnsN: number | undefined;
  let bytesN: number | undefined;
  let redactionsN: number | undefined;
  const degrade = (r: string) => {
    if (outcome === 'ok') {
      outcome = 'degraded';
      reason = r;
    }
  };

  let sessionId = 'unknown';
  let ws: string | undefined;
  let segmentMode: string | undefined;
  // Apply-LAST reasons: entries here describe something other than THIS
  // session's own capture health — prior-run relay failures (memorable_relay_*)
  // and a discovery-fallback note — so under first-degrade-wins they must not
  // mask a current-session reason (e.g. push_unavailable, scan_unavailable).
  // Held here and applied just before the heartbeat write.
  const deferredReasons: string[] = [];
  try {
    const j = await readStdinJson(io, 500);
    sessionId = sanitizeSessionId(j?.session_id);
    ws = io.cwd ?? (typeof j?.cwd === 'string' ? (j.cwd as string) : hookSessionCwd());
    const cfg = loadConfig();
    // ONE gate for the whole Memorable integration (memorableGateAllowed —
    // shared with the openclaw lane and doctor). Answered BEFORE the parse so
    // the default gate-off population never pays tool-call collection.
    const memorableAllowed = (await memorableGateAllowed(cfg)).allowed;

    // Per-harness capture seam: claude-code and codex each pin their OWN
    // confinement root + parser; unknown harnesses resolve to the claude spec
    // (today's behavior, pinned by the capture-spec golden test).
    const spec = captureSpecFor(io.harness);
    const rootOpt = io.transcriptRoot ? { root: io.transcriptRoot } : {};
    // #13871: the whole file is read in pieces, so its size is no reason to refuse it.
    let conf = spec.confine(j?.transcript_path, { ...rootOpt, allowOversize: true });
    // A newest-mtime discovery with NO session-id match is a guess: on a
    // machine with concurrent sessions it can be a different, still-RUNNING
    // rollout. Fine for the local corpus (overwritten on the real session
    // end), never for the relay — a receipt would describe a session that
    // has not ended, and its partial hash would double-pay extraction later.
    let discoveryWasGuess = false;
    if (!conf.ok && conf.reason === 'missing_path' && spec.discover) {
      // A codex SessionEnd payload can carry transcript_path:null (no local
      // rollout); the bounded newest-first discovery keeps the lane useful —
      // LOUDLY (typed deferred reason, never a silent guess).
      const found = spec.discover(sessionId === 'unknown' ? null : sessionId, { ...rootOpt });
      if (found) {
        deferredReasons.push(found.degrade);
        discoveryWasGuess = found.degrade === 'transcript_discovered_newest';
        conf = spec.confine(found.path, { ...rootOpt, allowOversize: true });
      }
    }
    if (!conf.ok) {
      degrade(`transcript_${conf.reason}`);
    } else if (conf.absent) {
      degrade('transcript_unreadable');
    } else if (
      isClaudeCliSelfTranscriptPath(conf.path) ||
      (ws !== undefined && isClaudeCliSelfTranscriptPath(ws))
    ) {
      // #5413: this session is gbrain's OWN claude-cli subprocess (the
      // scratch cwd fingerprint appears in the transcript path or the
      // payload cwd). Writing it to the dream corpus is a self-ingestion
      // feedback loop — extraction prompts and page content re-enter as
      // "conversations", and synthesize mints duplicate idea pages.
      segmentMode = 'self_transcript';
    } else {
      const parsed = spec.parse(conf.path, { maxBytes: Infinity, collectToolCalls: memorableAllowed, checkSkippedForLibraries: true });
      if (sessionId === 'unknown') {
        // Stdin payload carried no session_id (observed on codex): adopt the
        // transcript's own id so successive such sessions don't collapse onto
        // one shared unknown.txt corpus (overwriting each other's dedup key).
        const inline = (parsed as { sessionId?: string | null }).sessionId;
        if (typeof inline === 'string' && inline) sessionId = sanitizeSessionId(inline);
      }
      turnsN = parsed.turns.length;
      bytesN = parsed.bytesRead;
      if (bytesN > 0 && turnsN === 0 && parsed.recognizedOnly) {
        reason = 'empty_session'; // opened and closed with no prompt: nothing to bank, not drift
      } else if (bytesN > 0 && turnsN === 0) {
        // [G3] LOUD: the host format drifted under us — heartbeat error +
        // status file surfaced at the next session-start.
        outcome = 'error';
        reason = 'parser_drift';
        try {
          const p = await hookStatusPath();
          writeFileSync(
            p,
            JSON.stringify({ ts: new Date().toISOString(), error: 'parser_drift', bytes: bytesN, harness: io.harness ?? 'claude-code' }, null, 2) + '\n',
            { mode: 0o600 },
          );
        } catch {
          /* status telemetry best-effort */
        }
      } else if (turnsN > 0) {
        // E-N4: assistant turns with not one user turn is how #5163 (a host
        // renamed its user-turn record) banked half-sessions silently. The
        // corpus is still written; the heartbeat says the human side is gone.
        // Whole-file reads only: a bounded tail of a long agentic run can
        // legitimately hold assistant turns alone.
        if (parsed.genuineUserTurnIndexes.length === 0 && !parsed.turns.some(t => isRelayedMessageText(t.text)) && bytesN >= conf.size) degrade('no_user_turns');
        const { root, dir, stamp, source } = await sessionCorpus(io, cfg, sessionId, ws ?? hookSessionCwd());
        const ownFolder = isOwnCorpusFolder(root, await resolveHome()); // #13401: a folder the user chose holds their files too
        const speaker = isRustNext(cfg) ? { bank: false as const, reason: 'chats_archive', reasons: [] } : hookSpeaker(io, dir, sessionId, conf.path, parsed.openedByOtherClient);
        if (speaker.bank !== true) {
          segmentMode = speaker.reason;
          if (speaker.bank === 'failed') degrade(speaker.reason);
        }
        deferredReasons.push(...speaker.reasons);
        // #4618: the seat is recorded BEFORE any corpus file of this session
        // is renamed into place, so a sweep never sees one without its seat.
        if (speaker.bank === true) deferredReasons.push(...captureSeat(io, dir, sessionId, conf.path));
        // Cathedral 5 dedup contract: when EVERY non-empty boundary window's
        // redacted hash is banked in the segment ledger (exact-set), write
        // only the post-last-boundary REMAINDER; any mismatch ⇒ full
        // transcript exactly as before (at-least-once).
        const decided = await decideCorpusMode(dir, sessionId, parsed.turns, parsed.boundaryTurnIndexes);
        const corpusTurns = decided.turns;
        if (decided.mode !== 'full' && speaker.bank === true) segmentMode = decided.mode;
        if (segmentMode !== 'skip_covered' && speaker.bank === true) {
          // (skip_covered: everything already segment-banked; nothing new to
          // write — existing corpus file + sidecars stay untouched.)
          //
          // [S3#2] Secret-scan AT WRITE TIME. Scanner absent → still write
          // (the corpus is 0700-local), but say so in the heartbeat.
          let text = toCorpusText(corpusTurns);
          let toolCallsJson = '[]';
          try {
            const scan = await import('../core/secret-scan.ts');
            // The relay child derives its egress task line from this corpus, so
            // the moment the integration is on, the corpus scan runs with the
            // same highEntropy posture as the tool-calls JSON below — the
            // local-only default keeps the cheaper vendor-prefix-only scan.
            const redacted = redactCorpusText(scan, corpusTurns, memorableAllowed ? { highEntropy: true } : {});
            text = redacted.text;
            // COUNT only — the findings themselves never land in telemetry [S3#7].
            redactionsN = redacted.redactions.length;
            if (memorableAllowed) {
              // Same span as the corpus, highEntropy always on — see the
              // shared helper's doc for why.
              toolCallsJson = await redactedToolCallsJson(parsed.toolCalls, parsed.toolCallTurnIndexes, decided.startTurnIndex);
            }
          } catch {
            degrade('scan_unavailable');
          }
          // Session-id-keyed filename: a resumed session OVERWRITES its own
          // corpus file — dedup by construction [A6]. The write is ATOMIC
          // (tmp+rename) so a concurrent sweep never reads a torn half-write,
          // and the stale `.ingested`/`.in-progress` sidecars are dropped AFTER
          // the rename so the sweep re-processes the appended transcript (a
          // resumed session's new turns were being permanently skipped when the
          // completion sidecar survived the overwrite).
          const corpusFile = join(dir, sessionCorpusFileName(sessionId, stamp));
          recordCaptureIfOff(cfg, corpusFile, text, source, corpusTurns); // #6091, before the rename
          replaceFile(corpusFile, text, () => { if (!ownFolder) keepReplacedText(corpusFile, text); });
          await clearDriftStatus(io.harness ?? 'claude-code'); // #8016: a lane that saves turns again is not drifting
          // Additive signal for a local third-party consumer (never gbrain
          // itself): the corpus file above is done, hashed post-redaction so
          // the hash can never fingerprint pre-scrub content. Receipt + relay
          // live in hook-heartbeat.ts's recordAndRelayReceipt (shared with the
          // openclaw context-engine lane): dedup by content hash, prior-run
          // outcome surfacing, detached fire-and-forget spawn.
          if (memorableAllowed && discoveryWasGuess) {
            deferredReasons.push('memorable_relay_skipped_newest_guess');
          } else if (memorableAllowed && redactionsN === undefined) {
            // Scanner unavailable → the corpus above is UNREDACTED. The local
            // 0600 write is fine, but nothing unscanned may reach the relay
            // child (its egress task line derives from this corpus). Fail
            // CLOSED — same posture as the openclaw context-engine lane —
            // instead of delegating the refusal to the closed-source child.
            deferredReasons.push('memorable_relay_skipped_unscanned');
          } else if (memorableAllowed) {
            const relay = await recordAndRelayReceipt({
              session_id: sessionId,
              harness: io.harness ?? 'claude-code',
              corpus_path: corpusFile,
              content_hash: segmentHash(text),
              turn_count: turnsN,
              workspace_root: ws ?? hookSessionCwd(),
              tool_calls_json: toolCallsJson,
              secret_scan_ok: true, // scanner ran — the unscanned case took the branch above
            }, { trimRelayFile: true }); // both capture lanes trim memorable-relay.jsonl (converging newest-keeping trims)
            for (const r of relay.degradeReasons) {
              if (r.startsWith('memorable_relay_')) deferredReasons.push(r);
              else degrade(r);
            }
          }
          try {
            if (isOwnMark(corpusFile + CORPUS_INGESTED_SUFFIX)) rmSync(corpusFile + CORPUS_INGESTED_SUFFIX, { force: true });
          } catch {
            /* best effort — sidecar invalidation never fails the hook */
          }
          try {
            if (isOwnMark(corpusFile + CORPUS_CLAIM_SUFFIX)) rmSync(corpusFile + CORPUS_CLAIM_SUFFIX, { force: true });
          } catch {
            /* best effort */
          }
        }
        const retentionMs = corpusRetentionDays(cfg) * 24 * 60 * 60 * 1000;
        for (const gcDir of ownFolder ? [dir, root] : []) { // the spool and the legacy top level
          gcCorpusTurnFiles(gcDir, retentionMs); // [G15]; a file with unread turns stays (#13603)
          gcCorpusArtifacts(gcDir, retentionMs, [CORPUS_INGESTED_SUFFIX, CORPUS_CLAIM_SUFFIX, CORPUS_PROGRESS_SUFFIX, CORPUS_PROGRESS_LOCK_SUFFIX, HARVEST_RECEIPT_SUFFIX, CORPUS_FAILURE_SUFFIX], [dir, root]); // #6611
        }
      }
    }
  } catch (e) {
    outcome = 'error';
    reason = errorCode(e);
  }

  // Best-effort workspace push (the no-daemon persistence backstop, plan D6)
  // — same initialized-manifest gate as session-start [G4]. Spawned DETACHED,
  // never inline: the hook must exit far inside the harness's 60s cap
  // regardless of repo/network state. Fires on clean trees too (a prior
  // failure may have left local ahead; workspacePush handles that + its own
  // in-flight lock in the child).
  try {
    if (ws) {
      const root = await resolveBootstrapWorkspaceRoot(ws);
      if (root && isManagedFilesystemPath(root)) {
        if (outcome === 'ok' && !reason) reason = 'push_managed_coordinator';
      } else if (root && (await repoPhaseComplete(root))) {
        try {
          (io.spawnPush ?? spawnDetachedPush)(root);
          if (outcome === 'ok' && !reason) reason = 'push_spawned';
        } catch {
          degrade('push_unavailable');
        }
      } else if (root && outcome === 'ok' && !reason) {
        // Repo phase not finished (create-repo-first, before `bootstrap repo`):
        // defer the push so we never publish to an unverified-privacy origin.
        reason = 'push_deferred_repo_pending';
      }
    }
  } catch {
    /* best effort */
  }

  // Monthly backup-coverage recompute — detached, 24h-debounced via the nag
  // state file (no sidecar). Covers hooks-without-serve installs; a serve
  // holding the PGLite lock makes the child a benign no-op (exit 0, no cache
  // write) and the serve refresher owns that install instead.
  try {
    if (!backupCheckDisabled() && backupSpawnDue() && isBackupStatusStale(loadBackupStatus())) {
      // Recorded BEFORE the spawn (the stop-push precedent) so repeated
      // fail-fast children stay debounced.
      recordBackupSpawn();
      (io.spawnBackupCheck ?? spawnDetachedBackupCheck)();
    }
  } catch {
    /* best effort */
  }

  // GC this session's stop buffer [G15].
  try {
    const dir = await liveBufferDir();
    if (isOwnFolder(dir, await resolveHome(), LIVE_BUFFERS)) rmSync(join(dir, `${sessionId}.txt`), { force: true });
  } catch { // silent-read-ok: only this session's buffer stays behind
    /* best effort */
  }

  // Deferred reasons apply LAST — visible when nothing about THIS session
  // degraded, never masking a current-session reason.
  for (const r of deferredReasons) degrade(r);
  const hint = seatReasonHint(reason);

  await writeHeartbeat(io, {
    ts: new Date().toISOString(),
    event: 'session-end',
    outcome,
    ...(reason ? { reason } : {}),
    ...(hint ? { hint } : {}),
    duration_ms: Date.now() - t0,
    ...(turnsN !== undefined ? { turns: turnsN } : {}),
    ...(bytesN !== undefined ? { bytes: bytesN } : {}),
    ...(redactionsN !== undefined ? { redactions: redactionsN } : {}),
    ...(segmentMode ? { segment: segmentMode } : {}),
  });
  return 0;
}
