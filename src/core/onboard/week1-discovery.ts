/**
 * Contextual feature discovery after one week (WEEK1-282641).
 *
 * Engine-free on the CLI startup rail: reads only local non-content metadata
 * and feature-ID caches under GBRAIN_HOME, writes strictly to human CLI stderr,
 * never opens BrainEngine (zero PGLite lock contention), never inspects note
 * content, never sends telemetry, never auto-enables anything, never registers
 * cron, and leaves --json / piped / non-TTY / agent / MCP output byte-identical.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { docsUrl } from '../agent-output.ts';
import { effectiveEnvDatabaseUrl, gbrainPath, isThinClient, loadConfig, type GBrainConfig } from '../config.ts';
import { behaviorBrainKey } from '../behavior-change-notice.ts';
import { HOST_BRAIN_ID } from '../brain-registry.ts';
import { resolveBrainId } from '../brain-resolver.ts';
import { getCliOptions } from '../cli-options.ts';
import { jsonRequested } from '../cli-force-exit.ts';
import { isHumanTerminal } from '../interaction.ts';
import { mutedNoticeCodes } from '../notice-ledger.ts';
import { BACKUP_CLI_NAG_SKIP, loadBackupStatus } from '../backup/status-file.ts';
import { isOnboardNudgeMuted } from './mcp-onboarding.ts';
import {
  atomicWriteJson,
  featureSnapshotPath,
  recordWeek1FeatureSnapshot,
  safeWeek1Id,
  week1Dir,
  type Week1FeatureSnapshot,
} from './week1-snapshot.ts';

export { recordWeek1FeatureSnapshot, type Week1FeatureSnapshot };

export const WEEK1_NOTICE_CODE = 'week1_discovery' as const;
export const WEEK1_MIN_AGE_DAYS = 7;
export const WEEK1_SNOOZE_DAYS = 7;
export const WEEK1_CACHE_MAX_AGE_DAYS = 14;

const DAY_MS = 24 * 60 * 60 * 1000;
const defaultEnv = (): NodeJS.ProcessEnv => process.env;

export interface Week1FeatureGuide {
  id: string;
  title: string;
  detail: string;
  example: string;
  guidePath: string;
  guide: string;
}

const GUIDE_SPECS: ReadonlyArray<Omit<Week1FeatureGuide, 'guide'>> = [
  {
    id: 'zero-links',
    title: 'Link graph & entity ranking',
    detail: 'connect pages into a navigable knowledge graph',
    example: 'gbrain extract links',
    guidePath: 'docs/guides/graph-ranking.md',
  },
  {
    id: 'zero-timeline',
    title: 'Time-aware recall & timeline',
    detail: 'extract structured dated events for "when did X happen?"',
    example: 'gbrain extract timeline',
    guidePath: 'docs/guides/time-aware-recall.md',
  },
  {
    id: 'no-sync',
    title: 'Live git sync',
    detail: 'wire a local repo source so edits stay indexed automatically',
    example: 'gbrain sources add <id> --path <path> && gbrain sync --source <id>',
    guidePath: 'docs/guides/live-sync.md',
  },
  {
    id: 'no-integrations',
    title: 'Chat & source integrations',
    detail: 'connect email, calendar, or chat history recipes',
    example: 'gbrain integrations list',
    guidePath: 'docs/guides/chat-connectors.md',
  },
  {
    id: 'low-coverage',
    title: 'Full semantic search coverage',
    detail: 'embed remaining chunks for hybrid semantic recall',
    example: 'gbrain embed --stale',
    guidePath: 'docs/guides/search-modes.md',
  },
];

export const WEEK1_FEATURE_GUIDES: Readonly<Record<string, Week1FeatureGuide>> = Object.fromEntries(
  GUIDE_SPECS.map(spec => [spec.id, { ...spec, guide: docsUrl(spec.guidePath) }]),
);

export const WEEK1_CLI_SKIP: ReadonlySet<string> = new Set([
  ...BACKUP_CLI_NAG_SKIP,
  'features',
  'onboarding',
  'notices',
  'init',
  'setup',
  'onboard',
  'mcp',
  'autopilot',
  'relay',
  'version',
  'completion',
  'completions',
  'skill-resolver',
  'skills-loop',
  'telemetry',
  'usage',
  'bundled-skill',
  'git',
  'trust',
]);

export interface Week1State {
  version: 1;
  first_seen_at?: string;
  install_created_at?: string;
  audience?: 'personal' | 'shared';
  onboarding_stopped_at?: string;
  dismissed_at?: string;
  snoozed_until?: string;
  snooze_count?: number;
}

export interface Week1FeatureCardItem {
  id: string;
  title: string;
  detail: string;
  example: string;
  guide: string;
}

export type Week1AgeSource = 'install' | 'maturity' | 'first_seen';

export interface Week1EmitOpts {
  quiet?: boolean;
  progressJson?: boolean;
  backupNagEmitted?: boolean;
  as?: string;
  now?: number;
  env?: NodeJS.ProcessEnv;
  stderrIsTTY?: boolean;
  stdoutIsTTY?: boolean;
  brainId?: string;
  cfg?: GBrainConfig | null;
  write?: (chunk: string) => void;
}

export interface Week1Status {
  notice_code: typeof WEEK1_NOTICE_CODE;
  brain_id: string;
  brain_key: string;
  eligible: boolean;
  reason: string;
  age_days: number | null;
  age_source: Week1AgeSource | null;
  shown_count: number;
  dismissed_at: string | null;
  snoozed_until: string | null;
  snooze_count: number;
  muted: boolean;
  onboarding_stopped: boolean;
  cached_feature_ids: string[] | null;
}

export interface Week1ControlError {
  ok: false;
  action: 'dismiss' | 'later';
  code: 'week1_snooze_exhausted' | 'week1_already_dismissed' | 'config_error';
  exitCode: 1 | 2;
  message: string;
  why: string;
  suggestion: string;
  fix_command: string;
  side_effect: 'none';
}

export type Week1DismissResult =
  | {
      ok: true;
      action: 'dismiss';
      already: boolean;
      dismissed_at: string;
      brain_key: string;
    }
  | Week1ControlError;

export type Week1SnoozeResult =
  | {
      ok: true;
      action: 'later';
      snoozed_until: string;
      snooze_count: number;
      brain_key: string;
    }
  | Week1ControlError;

export type Week1ControlResult = Week1DismissResult | Week1SnoozeResult;

function statePath(brainKey: string): string {
  return join(week1Dir(), `${safeWeek1Id(brainKey)}.json`);
}

function claimPath(brainKey: string, slot: 1 | 2): string {
  return join(week1Dir(), `${safeWeek1Id(brainKey)}.shown-${slot}`);
}

function readState(brainKey: string): Week1State {
  try {
    const raw = JSON.parse(readFileSync(statePath(brainKey), 'utf8')) as Partial<Week1State>;
    if (raw && raw.version === 1) {
      return {
        version: 1,
        ...(typeof raw.first_seen_at === 'string' ? { first_seen_at: raw.first_seen_at } : {}),
        ...(typeof raw.install_created_at === 'string' ? { install_created_at: raw.install_created_at } : {}),
        ...(raw.audience === 'personal' || raw.audience === 'shared' ? { audience: raw.audience } : {}),
        ...(typeof raw.onboarding_stopped_at === 'string' ? { onboarding_stopped_at: raw.onboarding_stopped_at } : {}),
        ...(typeof raw.dismissed_at === 'string' ? { dismissed_at: raw.dismissed_at } : {}),
        ...(typeof raw.snoozed_until === 'string' ? { snoozed_until: raw.snoozed_until } : {}),
        ...(typeof raw.snooze_count === 'number' && Number.isFinite(raw.snooze_count) ? { snooze_count: raw.snooze_count } : {}),
      };
    }
  } catch { // silent-read-ok: missing or corrupt local state file resets cleanly to empty state
  }
  return { version: 1 };
}

function writeState(brainKey: string, next: Week1State): boolean {
  return atomicWriteJson(statePath(brainKey), next);
}

function hasClaim(brainKey: string, slot: 1 | 2): boolean {
  try {
    return existsSync(claimPath(brainKey, slot));
  } catch { // silent-read-ok: stat failure on local claim marker treats slot as unclaimed
    return false;
  }
}

/** Exclusive atomic O_CREAT|O_EXCL claim so concurrent terminals never double-emit and unwritable FS fails silent. */
function tryClaim(brainKey: string, slot: 1 | 2, now: number): boolean {
  try {
    mkdirSync(week1Dir(), { recursive: true });
    writeFileSync(claimPath(brainKey, slot), `${new Date(now).toISOString()}\n`, { mode: 0o600, flag: 'wx' });
    return true;
  } catch {
    return false;
  }
}

function resolveCurrentBrain(opts?: { brainId?: string; cfg?: GBrainConfig | null }): { brainId: string; cfg: GBrainConfig | null; brainKey: string } {
  let brainId = opts?.brainId;
  if (!brainId) {
    try {
      brainId = resolveBrainId(getCliOptions().brain);
    } catch { // silent-read-ok: unresolvable CLI brain option defaults to host brain
      brainId = HOST_BRAIN_ID;
    }
  }
  let cfg = opts?.cfg;
  if (cfg === undefined) {
    try {
      cfg = loadConfig();
    } catch { // silent-read-ok: missing or unreadable config file fails open to null
      cfg = null;
    }
  }
  return { brainId, cfg, brainKey: behaviorBrainKey(cfg, brainId) };
}

function loadDeclinedFeatureIds(): ReadonlySet<string> {
  try {
    const raw = JSON.parse(readFileSync(gbrainPath('feature-offers.json'), 'utf8')) as { declined?: Record<string, unknown> };
    return new Set(Object.keys(raw?.declined ?? {}));
  } catch { // silent-read-ok: missing feature-offers.json means no declined offers yet
    return new Set();
  }
}

/** Sync local non-content install receipt timestamp and audience (called from first-session). Fail-open. */
export function syncWeek1ReceiptMetadata(opts: {
  installCreatedAt?: string | null;
  audience?: 'personal' | 'shared';
  brainId?: string;
  cfg?: GBrainConfig | null;
}): void {
  try {
    const { brainKey } = resolveCurrentBrain({ brainId: opts.brainId, cfg: opts.cfg });
    const cur = readState(brainKey);
    const next: Week1State = { ...cur };
    let changed = false;
    if (opts.installCreatedAt && Number.isFinite(Date.parse(opts.installCreatedAt)) && cur.install_created_at !== opts.installCreatedAt) {
      next.install_created_at = opts.installCreatedAt;
      changed = true;
    }
    if (opts.audience && cur.audience !== opts.audience) {
      next.audience = opts.audience;
      changed = true;
    }
    if (changed) writeState(brainKey, next);
  } catch { // silent-read-ok: local receipt metadata sync is best-effort and never blocks first-session
  }
}

/** Mirror verified stopFirstSession() locally so CLI onboarding off, MCP onboarding_off, and setup --no-suggestion apply engine-free. */
export function recordWeek1OnboardingStopped(opts: { at?: string; brainId?: string; cfg?: GBrainConfig | null } = {}): void {
  try {
    const { brainKey } = resolveCurrentBrain({ brainId: opts.brainId, cfg: opts.cfg });
    const cur = readState(brainKey);
    if (cur.onboarding_stopped_at) return;
    writeState(brainKey, { ...cur, onboarding_stopped_at: opts.at ?? new Date().toISOString() });
  } catch { // silent-read-ok: local onboarding-off mirror is best-effort and never blocks stopFirstSession
  }
}

/**
 * Read fresh (<14d) unused feature IDs from local caches (dedicated snapshot or
 * mcp-onboarding cache). Returns null if no fresh cache is available (triggers
 * the clean 1-line fallback). Filters out declined offers.
 */
export function readWeek1CachedFeatureIds(brainId: string, now = Date.now(), env?: NodeJS.ProcessEnv): string[] | null {
  if (isEnvDatabaseOverride(env)) return null;
  const maxAgeMs = WEEK1_CACHE_MAX_AGE_DAYS * DAY_MS;
  const declined = loadDeclinedFeatureIds();

  // 1. Dedicated snapshot written by gbrain features.
  try {
    const raw = JSON.parse(readFileSync(featureSnapshotPath(brainId), 'utf8')) as Partial<Week1FeatureSnapshot>;
    if (raw && raw.version === 1 && typeof raw.at === 'number' && Number.isFinite(raw.at) && now - raw.at >= 0 && now - raw.at <= maxAgeMs && Array.isArray(raw.ids)) {
      return raw.ids
        .filter((id): id is string => typeof id === 'string' && Object.hasOwn(WEEK1_FEATURE_GUIDES, id) && !declined.has(id))
        .slice(0, 3);
    }
  } catch { // silent-read-ok: missing or corrupt feature snapshot falls through to mcp-onboarding cache
  }

  // 2. Fallback to existing mcp-onboarding cache file if fresh (<14d).
  try {
    const mcpCache = JSON.parse(readFileSync(gbrainPath(`onboard-counts-${safeWeek1Id(brainId)}.json`), 'utf8')) as {
      at?: number;
      features?: Array<{ id?: string }>;
    };
    if (mcpCache && typeof mcpCache.at === 'number' && Number.isFinite(mcpCache.at) && now - mcpCache.at >= 0 && now - mcpCache.at <= maxAgeMs && Array.isArray(mcpCache.features)) {
      return mcpCache.features
        .map(f => f?.id)
        .filter((id): id is string => typeof id === 'string' && Object.hasOwn(WEEK1_FEATURE_GUIDES, id) && !declined.has(id))
        .slice(0, 3);
    }
  } catch { // silent-read-ok: missing mcp-onboarding cache returns null to trigger 1-line fallback
  }

  return null;
}

/** Detect any machine-readable output flag before '--', reusing jsonRequested(). */
export function hasMachineOutputFlag(argv: readonly string[]): boolean {
  if (jsonRequested(argv)) return true;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') return false;
    if (a === '--tools-json' || a === '--progress-json' || a === '--raw' || a === '--ndjson' || a === '--jsonl' || a === '--porcelain') return true;
    const eq = a.indexOf('=');
    if (eq > 0 && a.slice(0, eq) === '--format') {
      const val = a.slice(eq + 1).toLowerCase();
      if (val === 'json' || val === 'ndjson' || val === 'jsonl') return true;
    } else if (a === '--format') {
      const next = argv[i + 1]?.toLowerCase();
      if (next === 'json' || next === 'ndjson' || next === 'jsonl') return true;
    }
  }
  return false;
}

function isEnvDatabaseOverride(env?: NodeJS.ProcessEnv): boolean {
  if (env && env !== defaultEnv()) {
    return Boolean((env.GBRAIN_DATABASE_URL ?? '').trim() || (env.DATABASE_URL ?? '').trim());
  }
  try {
    return Boolean(effectiveEnvDatabaseUrl());
  } catch { // silent-read-ok: unable to inspect env database override defaults to false
    return false;
  }
}

function isEffectiveSharedBrain(cfg: GBrainConfig | null, state: Week1State): boolean {
  if (cfg) {
    if ((cfg.brain?.audience ?? '').trim().toLowerCase() === 'shared') return true;
    const c = cfg as unknown as Record<string, unknown>;
    const access = c.access as Record<string, unknown> | undefined;
    if (access?.serves === 'several' || c.team_brain === true || c.shared_brain === true) return true;
  }
  return state.audience === 'shared';
}

function resolveAge(brainId: string, state: Week1State, env?: NodeJS.ProcessEnv): { sinceMs: number; source: Week1AgeSource } | null {
  if (state.install_created_at) {
    const t = Date.parse(state.install_created_at);
    if (Number.isFinite(t)) return { sinceMs: t, source: 'install' };
  }
  // Host-scoped backup-status.json maturity.since applies ONLY to the host file-configured brain
  // (never mounted brains or an env-overridden GBRAIN_DATABASE_URL target).
  if (brainId === HOST_BRAIN_ID && !isEnvDatabaseOverride(env)) {
    try {
      const bs = loadBackupStatus();
      if (bs?.maturity?.since) {
        const t = Date.parse(bs.maturity.since);
        if (Number.isFinite(t)) return { sinceMs: t, source: 'maturity' };
      }
    } catch { // silent-read-ok: unreadable backup-status.json falls back to local first_seen_at
    }
  }
  if (state.first_seen_at) {
    const t = Date.parse(state.first_seen_at);
    if (Number.isFinite(t)) return { sinceMs: t, source: 'first_seen' };
  }
  return null;
}

function isWeek1Muted(): boolean {
  try {
    return mutedNoticeCodes('stdio').has(WEEK1_NOTICE_CODE);
  } catch {
    return false;
  }
}

export function formatWeek1DiscoveryCard(items: readonly Week1FeatureCardItem[] | null, ageSource: Week1AgeSource): string {
  const ageClaim = ageSource === 'install' || ageSource === 'maturity';
  const controls = [
    '  Dismiss: gbrain notices week1 dismiss      Later (+7d once): gbrain notices week1 later',
    `  Off:     gbrain notices mute ${WEEK1_NOTICE_CODE}   (or set GBRAIN_NO_ONBOARD_NUDGE=1)`,
  ];

  if (!items) {
    const lead = ageClaim
      ? "You've been using GBrain for a week — run `gbrain features` to see unused features that fit your setup."
      : 'Tip: run `gbrain features` to see unused GBrain features that fit your setup.';
    return `\n${lead}\n${controls.join('\n')}\n`;
  }

  const header = ageClaim
    ? `You've been using GBrain for a week — ${items.length} unused features that fit your setup:`
    : `${items.length} unused GBrain features that fit your setup:`;
  const lines: string[] = ['', header, ''];
  items.forEach((item, idx) => {
    lines.push(`  ${idx + 1}. ${item.title} (${item.detail})`);
    lines.push(`     Example: ${item.example}`);
    lines.push(`     Guide:   ${item.guide}`);
    lines.push('');
  });
  lines.push('Shown once (run `gbrain features` for the full scan):');
  lines.push(...controls);
  lines.push('');
  return lines.join('\n');
}

function stateUnwritableError(action: 'dismiss' | 'later'): Week1ControlError {
  return {
    ok: false,
    action,
    code: 'config_error',
    exitCode: 1,
    message: `Could not save week-one discovery state under ${week1Dir()}.`,
    why: 'The local notices directory is not writable, so the state change could not be persisted.',
    suggestion: `Check permissions on ${week1Dir()} or set GBRAIN_NO_ONBOARD_NUDGE=1.`,
    fix_command: 'gbrain notices week1 status',
    side_effect: 'none',
  };
}

export function dismissWeek1Discovery(opts: { now?: number; brainId?: string; cfg?: GBrainConfig | null } = {}): Week1DismissResult {
  const { brainKey } = resolveCurrentBrain(opts);
  const cur = readState(brainKey);
  if (cur.dismissed_at) {
    return { ok: true, action: 'dismiss', already: true, dismissed_at: cur.dismissed_at, brain_key: brainKey };
  }
  const dismissed_at = new Date(opts.now ?? Date.now()).toISOString();
  if (!writeState(brainKey, { ...cur, dismissed_at })) return stateUnwritableError('dismiss');
  return { ok: true, action: 'dismiss', already: false, dismissed_at, brain_key: brainKey };
}

export function snoozeWeek1Discovery(opts: { now?: number; brainId?: string; cfg?: GBrainConfig | null } = {}): Week1SnoozeResult {
  const now = opts.now ?? Date.now();
  const { brainKey } = resolveCurrentBrain(opts);
  const cur = readState(brainKey);
  if (cur.dismissed_at) {
    return {
      ok: false,
      action: 'later',
      code: 'week1_already_dismissed',
      exitCode: 2,
      message: 'The week-one discovery tip was already dismissed and cannot be snoozed.',
      why: 'Once dismissed, the tip is permanently off for this brain.',
      suggestion: 'Run `gbrain notices week1 status` to inspect state, or `gbrain features` on demand.',
      fix_command: 'gbrain notices week1 status',
      side_effect: 'none',
    };
  }
  if ((cur.snooze_count ?? 0) >= 1) {
    return {
      ok: false,
      action: 'later',
      code: 'week1_snooze_exhausted',
      exitCode: 2,
      message: 'The week-one discovery tip has already been snoozed once.',
      why: 'Snoozing is limited to one +7 day deferral to prevent recurring nags.',
      suggestion: `Run 'gbrain notices week1 dismiss' or 'gbrain notices mute ${WEEK1_NOTICE_CODE}'.`,
      fix_command: 'gbrain notices week1 dismiss',
      side_effect: 'none',
    };
  }
  const snoozed_until = new Date(now + WEEK1_SNOOZE_DAYS * DAY_MS).toISOString();
  if (!writeState(brainKey, { ...cur, snoozed_until, snooze_count: 1 })) return stateUnwritableError('later');
  return { ok: true, action: 'later', snoozed_until, snooze_count: 1, brain_key: brainKey };
}

export function week1DiscoveryStatus(opts: { now?: number; brainId?: string; cfg?: GBrainConfig | null; env?: NodeJS.ProcessEnv } = {}): Week1Status {
  const now = opts.now ?? Date.now();
  const env = opts.env ?? defaultEnv();
  const { brainId, cfg, brainKey } = resolveCurrentBrain(opts);
  const state = readState(brainKey);
  const muted = isWeek1Muted();
  const onboarding_stopped = !!state.onboarding_stopped_at;
  const shown1 = hasClaim(brainKey, 1);
  const shown2 = hasClaim(brainKey, 2);
  const shown_count = (shown1 ? 1 : 0) + (shown2 ? 1 : 0);
  const age = resolveAge(brainId, state, opts.env);
  const age_days = age ? Math.floor(Math.max(0, now - age.sinceMs) / DAY_MS) : null;
  const cachedIds = readWeek1CachedFeatureIds(brainId, now, opts.env);

  let reason = 'eligible';
  if (env.GBRAIN_ENFORCED_MEMBER !== undefined) reason = 'enforced_member';
  else if (isOnboardNudgeMuted(env) || env.GBRAIN_NO_BANNER === '1' || Boolean(env.GBRAIN_SKIP_STARTUP_HOOKS)) reason = 'env_muted';
  else if (brainId !== HOST_BRAIN_ID) reason = 'non_host_brain';
  else if (isThinClient(cfg)) reason = 'thin_client';
  else if (isEffectiveSharedBrain(cfg, state)) reason = 'shared_brain';
  else if (muted) reason = 'muted';
  else if (onboarding_stopped) reason = 'onboarding_off';
  else if (state.dismissed_at) reason = 'dismissed';
  else if (!age || now - age.sinceMs < WEEK1_MIN_AGE_DAYS * DAY_MS) reason = 'under_7_days';
  else if (shown2) reason = 'already_shown_after_snooze';
  else if (state.snoozed_until && now < Date.parse(state.snoozed_until)) reason = 'snoozed';
  else if (shown1 && !(state.snooze_count === 1 && state.snoozed_until && now >= Date.parse(state.snoozed_until))) reason = 'already_shown';
  else if (cachedIds !== null && cachedIds.length < 2) reason = 'fewer_than_2_unused_features';

  return {
    notice_code: WEEK1_NOTICE_CODE,
    brain_id: brainId,
    brain_key: brainKey,
    eligible: reason === 'eligible',
    reason,
    age_days,
    age_source: age?.source ?? null,
    shown_count,
    dismissed_at: state.dismissed_at ?? null,
    snoozed_until: state.snoozed_until ?? null,
    snooze_count: state.snooze_count ?? 0,
    muted,
    onboarding_stopped,
    cached_feature_ids: cachedIds,
  };
}

/**
 * CLI startup-rail entry point. Fail-open, engine-free, human-TTY stderr only.
 * Returns true if the card was emitted, false otherwise.
 */
export function maybeEmitWeek1Discovery(
  command: string | undefined,
  rawArgs: readonly string[],
  opts: Week1EmitOpts = {},
): boolean {
  try {
    const env = opts.env ?? defaultEnv();
    if (env.GBRAIN_ENFORCED_MEMBER !== undefined) return false;
    // Test guard: silent in NODE_ENV=test unless explicitly opted in inside a test.
    if (env.NODE_ENV === 'test' && env.GBRAIN_FORCE_WEEK1_DISCOVERY !== '1') return false;
    if (env.GBRAIN_SKIP_STARTUP_HOOKS) return false;
    if (opts.quiet || opts.progressJson || opts.backupNagEmitted || opts.as !== undefined) return false;
    if (env.GBRAIN_NO_BANNER === '1') return false;
    if (isOnboardNudgeMuted(env)) return false;
    if (!command || WEEK1_CLI_SKIP.has(command)) return false;
    if (hasMachineOutputFlag(rawArgs)) return false;

    const stderrTTY = opts.stderrIsTTY ?? process.stderr.isTTY === true;
    const stdoutTTY = opts.stdoutIsTTY ?? process.stdout.isTTY === true;
    if (!stderrTTY || !stdoutTTY) return false;
    if (!isHumanTerminal({ streamIsTTY: stderrTTY, env })) return false;

    const now = opts.now ?? Date.now();
    const { brainId, cfg, brainKey } = resolveCurrentBrain({ brainId: opts.brainId, cfg: opts.cfg });
    if (brainId !== HOST_BRAIN_ID) return false;
    if (isThinClient(cfg)) return false;

    const state = readState(brainKey);
    if (isEffectiveSharedBrain(cfg, state)) return false;
    if (state.dismissed_at || state.onboarding_stopped_at) return false;
    if (isWeek1Muted()) return false;

    // Seed first_seen_at once lazily on the first eligible interactive CLI run for a configured brain.
    let age = resolveAge(brainId, state, opts.env);
    if (!age) {
      if (opts.cfg !== undefined || cfg !== null) {
        writeState(brainKey, { ...state, first_seen_at: new Date(now).toISOString() });
      }
      return false;
    }
    if (now - age.sinceMs < WEEK1_MIN_AGE_DAYS * DAY_MS) return false;

    // Determine claim slot: 1 (initial) or 2 (single post-snooze resurface).
    let slot: 1 | 2 | null = null;
    const snoozeDue = state.snooze_count === 1 && !!state.snoozed_until && now >= Date.parse(state.snoozed_until);
    if (state.snoozed_until && now < Date.parse(state.snoozed_until)) return false;
    if (!hasClaim(brainKey, 1) && !snoozeDue) {
      slot = 1;
    } else if (snoozeDue && !hasClaim(brainKey, 2)) {
      slot = 2;
    } else {
      return false;
    }

    const cachedIds = readWeek1CachedFeatureIds(brainId, now, opts.env);
    // Fresh cache with <2 unused features means user already adopted them: stay silent.
    if (cachedIds !== null && cachedIds.length < 2) return false;
    const items: Week1FeatureCardItem[] | null = cachedIds
      ? cachedIds.map(id => {
          const spec = WEEK1_FEATURE_GUIDES[id]!;
          return { id: spec.id, title: spec.title, detail: spec.detail, example: spec.example, guide: docsUrl(spec.guidePath) };
        }).slice(0, 3)
      : null;

    // Atomic O_CREAT|O_EXCL claim BEFORE writing: concurrent terminals cannot double-emit,
    // and unwritable filesystems fail silent instead of nagging repeatedly.
    if (!tryClaim(brainKey, slot, now)) return false;

    const write = opts.write ?? ((chunk: string) => process.stderr.write(chunk));
    write(formatWeek1DiscoveryCard(items, age.source));
    return true;
  } catch { // silent-read-ok: cosmetic CLI discovery tip fails open and never breaks a command
    return false;
  }
}
