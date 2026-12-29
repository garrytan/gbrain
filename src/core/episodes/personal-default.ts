/**
 * personal-default.ts — single-source, deterministic, fail-closed personal-brain
 * private-by-default execution history enrollment, forward-only recording, lifecycle
 * controls, and automatic owner-private voice-ref / conversation linkage.
 *
 * Security & privacy invariants (fail closed):
 * - Remote MCP publication (`mcp.publish_episodes`) remains OFF by default and is
 *   never enabled here. Auto-enrolled personal partitions carry `readers: []`.
 * - Eligible personal host brains ONLY:
 *   - Remote callers, thin clients, mounted/unresolvable brains (#12818/#12870),
 *     shared brains (`brain.audience=shared`, `access.serves=several`, or another
 *     person holding access), unknown/unset/unreadable audience brains, and
 *     explicit opt-outs (`episodes.personal_default.enabled=false`) all resolve OFF.
 *   - An audience member with no credential of its own (a group chat, a shared
 *     assistant) is not another person and does not turn it off.
 * - Zero retroactive capture: enrollment fences existing stream bytes forward-only.
 * - Zero raw audio replication, zero secrets, zero hidden reasoning, zero external spend.
 * - Zero new schema migrations: reuses v355 `episode_enrollments`/`episode_evidence`,
 *   existing config keys, and owner-private `raw_data` (`source = 'voice-ref:v1'`).
 */

import type { BrainEngine } from '../engine.ts';
import { isThinClient, loadConfigFileOnly, type GBrainConfig } from '../config.ts';
import { HOST_BRAIN_ID } from '../brain-registry.ts';
import { resolveBrainId } from '../brain-resolver.ts';
import { getCliOptions } from '../cli-options.ts';
import { isValidSourceId } from '../source-id.ts';
import { isMissingSchemaObject } from '../utils.ts';
import {
  classifyBrainAudience,
  readDeclaredBrainAudience,
  type BrainAudience,
} from '../facts/writeback-audience.ts';
import { brainShared } from '../access/serves.ts';
import { SERVES_DERIVED_KEY, SERVES_KEY, servesPolicyFrom } from '../search/private-visibility.ts';
import { resolveArchiveEnabled } from '../transcripts/archive-default.ts';
import { ARCHIVE_SOURCE_KEY, DEFAULT_ARCHIVE_SOURCE } from '../transcripts/archive.ts';
import {
  extractExplicitVoiceIdentity,
  isVoiceRef,
  type VoiceOriginatingEvent,
} from '../voice-ref/identity.ts';
import {
  collectStoredVoiceRefLinksBounded,
  type VoiceRefTranscriptMatch,
} from '../voice-ref/linkage.ts';
import { episodeTransaction } from '../engine-sql/episodes.ts';
import {
  DEFAULT_RETAINED_EVENTS,
  MAX_RETAINED_EVENTS,
  appendLocalEpisodeStreamLines,
  enableEpisodes,
  ensureLocalEpisodeStreamFile,
  localConfigFileExists,
  localPersonalDefaultStreamPath,
  localPolicy,
  queryEpisodes,
  rebindLocalPolicy,
  reconcilePersonalDefaultPolicyRetention,
  requireOwner,
  stopEpisodes,
} from './service.ts';
import type { EpisodeEvent, EpisodeInput, EpisodePolicy, EpisodeQuery } from './types.ts';
import { defaultTerms, digest, failure, parsePolicy, sanitizeEvent, scopeOf, token } from './validate.ts';

export const PERSONAL_EPISODES_ENABLED_KEY = 'episodes.personal_default.enabled';
export const PERSONAL_EPISODES_SOURCE_KEY = 'episodes.personal_default.source';
export const PERSONAL_EPISODES_PROJECT_KEY = 'episodes.personal_default.project';
export const PERSONAL_EPISODES_RETENTION_DAYS_KEY = 'episodes.personal_default.retention_days';
export const PERSONAL_EPISODES_RETAINED_EVENTS_KEY = 'episodes.personal_default.retained_events';

export const PERSONAL_EPISODES_DEFAULT_SOURCE = 'default';
export const PERSONAL_EPISODES_DEFAULT_PROJECT = 'personal';
export const PERSONAL_EPISODES_TENANT = 'personal';
export const PERSONAL_EPISODES_ROOM = 'local';
export const PERSONAL_EPISODES_STREAM_ID = 'personal-local';
export const PERSONAL_EPISODES_PRODUCER = 'gbrain-local';
export const PERSONAL_EPISODES_PRINCIPAL = 'owner-local';
export const PERSONAL_EPISODES_DEFAULT_RETENTION_DAYS = 30;
export const PERSONAL_EPISODES_DICTIONARY: readonly string[] = [
  'personal',
  'correction',
  'retry',
  'fixed',
  'verified',
  'regression',
  'local-attempt',
  'local-fix',
  'gbrain-cli',
  'gbrain-hook',
  'gbrain-archive',
  'warm-cli',
  'cold-cli',
  'turn_context',
  'context_pack',
  'transcript_archive',
  'voice_turn',
  'opencode',
  'hermes',
  'query',
  'search',
  'get_page',
  'put_page',
  'entity',
  'remember',
  'correct',
  'forget_fact',
  'list_pages',
  'find_pages',
  'get_backlinks',
  'get_timeline',
  'find_conflicts',
  'entity_timeline',
  'recall',
];

const ON = new Set(['1', 'true', 'on', 'yes']);
const OFF = new Set(['0', 'false', 'off', 'no']);
const SOURCE_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const MAX_RETENTION_DAYS = 365;

export type PersonalEpisodesEligibilitySource =
  | 'default'
  | 'explicit_on'
  | 'explicit_off'
  | 'remote'
  | 'thin_client'
  | 'mount'
  | 'shared'
  | 'unknown'
  | 'config_unreadable';

export interface PersonalEpisodesEligibility {
  eligible: boolean;
  source: PersonalEpisodesEligibilitySource;
  audience: BrainAudience | null;
  reason: string;
}

export interface PersonalEpisodesEligibilityOpts {
  remote?: boolean;
  config?: GBrainConfig | null;
  brainId?: string | null;
}

export interface PersonalEpisodesScopeConfig {
  source_id: string;
  project: string;
  retention_days: number;
  retained_events: number;
}

export interface PersonalEpisodesEnsureOpts extends PersonalEpisodesEligibilityOpts {
  extraInputs?: EpisodeInput[];
  dictionary?: string[];
}

export interface PersonalEpisodesEnsureResult {
  enrolled: boolean;
  created: boolean;
  stopped?: boolean;
  mode?: 'enabled' | 'disabled' | 'revoked';
  source_id?: string;
  project?: string;
  epoch?: string;
  stream_path?: string;
  eligibility: PersonalEpisodesEligibility;
}

export interface PersonalEpisodeEventInput {
  event_id: string;
  kind: EpisodeEvent['kind'];
  status: EpisodeEvent['status'];
  provenance?: EpisodeEvent['provenance'];
  run_id: string | null;
  seq?: number | null;
  occurred_at?: string | null;
  parent_event_id?: string | null;
  parent_run_id?: string | null;
  session_id?: string | null;
  turn_id?: string | null;
  task_id?: string | null;
  worker_id?: string | null;
  call_id?: string | null;
  tool?: string;
  duration_ms?: number;
  tool_exit_ok?: boolean;
  task_verified_ok?: boolean;
  attempt?: number;
  retry_of?: string;
  model?: string;
  runtime?: string;
  args?: Record<string, boolean | number>;
  result?: Record<string, boolean | number>;
  error_code?: string;
  skill_id?: string;
  revision?: string;
  step_id?: string;
  test_id?: string;
  reason?: string;
  target_id?: string;
  verdict?: EpisodeEvent['verdict'];
  domain?: string;
  subject?: string;
  voice_ref?: string;
  originating_event?: Partial<VoiceOriginatingEvent> | null;
  cited_event_ids?: string[];
}

export interface PersonalEpisodeVoiceLinkSummary {
  voice_ref: string;
  source_id: string;
  status: 'unmatched' | 'unique' | 'ambiguous';
  transcripts: VoiceRefTranscriptMatch[];
}

function resolveActiveBrainId(explicit?: string | null): string | null {
  if (explicit !== undefined) return explicit;
  try {
    return resolveBrainId(getCliOptions().brain);
  } catch { // silent-read-ok: fail closed when brain routing or mount boundary check fails
    return null;
  }
}

function isMissingAccessTablesError(err: unknown): boolean {
  return isMissingSchemaObject(err, 'table', ['access_members', 'access_tokens', 'oauth_clients']);
}

/**
 * One row when another person can hold access: an enabled member other than the owner, or a live token or OAuth client
 * bound to one. An audience member (a group chat, a shared assistant) with no live credential of its own is a label the
 * owner's agents read as, not a person, so it does not count. `kind` and `deleted_at` are read through to_jsonb so a
 * schema without them reads as a person and as not deleted.
 */
const OTHER_PERSON_ACCESS_SQL = `WITH bound AS (
      SELECT member_id FROM access_tokens WHERE revoked_at IS NULL AND member_id IS NOT NULL AND member_id <> $1
      UNION ALL SELECT member_id FROM oauth_clients WHERE (to_jsonb(oauth_clients)->>'deleted_at') IS NULL AND member_id IS NOT NULL AND member_id <> $1)
    SELECT 1 AS n FROM bound
    UNION ALL SELECT 1 FROM access_members m WHERE m.disabled_at IS NULL AND m.tombstoned_at IS NULL AND m.id <> $1
      AND COALESCE(to_jsonb(m)->>'kind', 'person') <> 'audience' LIMIT 1`;

async function checkNotSharedTopology(
  engine: Pick<BrainEngine, 'getConfig'> & Partial<Pick<BrainEngine, 'executeRaw'>>,
): Promise<{ ok: true } | { ok: false; source: 'shared' | 'unknown'; reason: string }> {
  if (typeof engine.executeRaw === 'function') {
    const executeRaw = engine.executeRaw.bind(engine);
    try {
      const shared = await brainShared({
        getConfig: engine.getConfig.bind(engine),
        hasNonOwnerAccessHolder: async owner => (await executeRaw(OTHER_PERSON_ACCESS_SQL, [owner])).length > 0,
      });
      if (shared) {
        return {
          ok: false,
          source: 'shared',
          reason: 'off on a shared brain (another person, or a token or OAuth client bound to one, holds access)',
        };
      }
      if ((await engine.getConfig(SERVES_KEY))?.trim().toLowerCase() === 'several') {
        return { ok: false, source: 'shared', reason: 'off on a shared brain (access.serves=several)' };
      }
      return { ok: true };
    } catch (err) {
      if (!isMissingAccessTablesError(err)) {
        return { ok: false, source: 'unknown', reason: 'who holds access could not be verified (fail closed)' };
      }
    }
  }
  try {
    const [explicit, derived] = await Promise.all([
      engine.getConfig(SERVES_KEY),
      engine.getConfig(SERVES_DERIVED_KEY),
    ]);
    const policy = servesPolicyFrom({
      [SERVES_KEY]: explicit ?? undefined,
      [SERVES_DERIVED_KEY]: derived ?? undefined,
    });
    if (policy.several) {
      return { ok: false, source: 'shared', reason: 'off on a brain that serves several people' };
    }
    return { ok: true };
  } catch {
    return { ok: false, source: 'unknown', reason: 'serves policy could not be read (fail closed)' };
  }
}

/**
 * Single-source, deterministic, strictly fail-closed eligibility gate for
 * private-by-default local execution history on personal brains.
 */
export async function resolvePersonalEpisodesEligibility(
  engine: Pick<BrainEngine, 'getConfig'> & Partial<Pick<BrainEngine, 'executeRaw'>>,
  opts: PersonalEpisodesEligibilityOpts = {},
): Promise<PersonalEpisodesEligibility> {
  const deny = (
    source: PersonalEpisodesEligibilitySource,
    reason: string,
    audience: BrainAudience | null = null,
  ): PersonalEpisodesEligibility => ({ eligible: false, source, audience, reason });

  if (opts.remote !== false) return deny('remote', 'local execution history requires an explicit trusted local caller (remote=false)');

  let config: GBrainConfig | null;
  if (opts.config === undefined) {
    config = loadConfigFileOnly();
    if (config === null && await localConfigFileExists()) {
      return deny('config_unreadable', 'local gbrain config file exists but could not be read or parsed safely');
    }
  } else {
    config = opts.config;
  }

  if (isThinClient(config)) {
    return deny('thin_client', 'a thin client reads a remote brain; local execution history stays off');
  }

  const brainId = resolveActiveBrainId(opts.brainId);
  if (!brainId) {
    return deny('mount', 'active brain could not be resolved safely; local execution history stays off');
  }
  if (brainId !== HOST_BRAIN_ID) {
    return deny(
      'mount',
      `off on mounted brain "${brainId}": private-by-default execution history applies only to the personal host brain`,
    );
  }

  let rawToggle: string | null;
  try {
    rawToggle = await engine.getConfig(PERSONAL_EPISODES_ENABLED_KEY);
  } catch {
    return deny('config_unreadable', `${PERSONAL_EPISODES_ENABLED_KEY} could not be read`);
  }
  const normToggle = String(rawToggle ?? '').trim().toLowerCase();
  if (OFF.has(normToggle)) {
    return deny('explicit_off', `${PERSONAL_EPISODES_ENABLED_KEY} is explicitly off`);
  }
  if (normToggle.length > 0 && !ON.has(normToggle)) {
    return deny('config_unreadable', `${PERSONAL_EPISODES_ENABLED_KEY} has an invalid value`);
  }
  const explicitOn = ON.has(normToggle);

  const declared = await readDeclaredBrainAudience(engine, config);
  if (declared.unreadable) {
    return deny('unknown', 'brain.audience could not be read (fail closed)', 'unknown');
  }
  if (declared.invalid) {
    return deny('unknown', `brain.audience="${declared.invalid}" is unrecognized (fail closed)`, 'unknown');
  }
  if (declared.value === 'shared') {
    return deny('shared', 'off on a shared brain (declared brain.audience=shared)', 'shared');
  }
  if (declared.value !== 'personal') {
    return deny('unknown', 'off when brain.audience is unset or unknown (fail closed)', 'unknown');
  }

  const topo = await checkNotSharedTopology(engine);
  if (!topo.ok) {
    return deny(topo.source, topo.reason, topo.source === 'shared' ? 'shared' : 'unknown');
  }

  const classified = await classifyBrainAudience(engine as BrainEngine, config);
  if (classified.audience === 'shared') {
    return deny('shared', 'off on a brain classified as shared', 'shared');
  }
  if (classified.audience !== 'personal') {
    return deny('unknown', 'off on a brain with unknown audience', 'unknown');
  }

  return {
    eligible: true,
    source: explicitOn ? 'explicit_on' : 'default',
    audience: 'personal',
    reason: explicitOn
      ? 'on on an eligible personal host brain (explicitly enabled; remote publication stays off)'
      : 'on by default on an eligible personal host brain (owner-local only; remote publication stays off)',
  };
}

function parseBoundedInt(raw: string | null | undefined, fallback: number, min: number, max: number): number | null {
  if (raw == null || raw.trim() === '') return fallback;
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < min || n > max) return null;
  return n;
}

export async function resolvePersonalEpisodesScopeConfig(
  engine: Pick<BrainEngine, 'getConfig'>,
): Promise<PersonalEpisodesScopeConfig | null> {
  try {
    const [rawSource, rawProject, rawDays, rawEvents] = await Promise.all([
      engine.getConfig(PERSONAL_EPISODES_SOURCE_KEY),
      engine.getConfig(PERSONAL_EPISODES_PROJECT_KEY),
      engine.getConfig(PERSONAL_EPISODES_RETENTION_DAYS_KEY),
      engine.getConfig(PERSONAL_EPISODES_RETAINED_EVENTS_KEY),
    ]);
    const source_id = rawSource?.trim() || PERSONAL_EPISODES_DEFAULT_SOURCE;
    const project = rawProject?.trim() || PERSONAL_EPISODES_DEFAULT_PROJECT;
    if (!SOURCE_ID_RE.test(source_id) || !token(project)) return null;
    const retention_days = parseBoundedInt(rawDays, PERSONAL_EPISODES_DEFAULT_RETENTION_DAYS, 1, MAX_RETENTION_DAYS);
    const retained_events = parseBoundedInt(rawEvents, DEFAULT_RETAINED_EVENTS, 1, MAX_RETAINED_EVENTS);
    if (retention_days === null || retained_events === null) return null;
    return { source_id, project, retention_days, retained_events };
  } catch { // silent-read-ok: fail closed to null scope when personal episodes config cannot be read
    return null;
  }
}

export function personalDefaultStreamPath(sourceId = PERSONAL_EPISODES_DEFAULT_SOURCE, project = PERSONAL_EPISODES_DEFAULT_PROJECT): string {
  return localPersonalDefaultStreamPath(sourceId, project);
}

interface AdmissionSourceSafetyFields {
  archived: boolean;
  local_path: string | null;
  kind: string | null;
  role: string | null;
  guest_writers: string[] | null;
  guest_trust_ceiling: string | null;
  guest_sources_hidden?: boolean;
}

function isUnsafeExistingSource(existingSource: AdmissionSourceSafetyFields, sourceId: string): boolean {
  if (
    existingSource.archived
    || existingSource.guest_writers !== null
    || existingSource.guest_trust_ceiling !== null
    || existingSource.guest_sources_hidden === true
  ) {
    return true;
  }
  if (sourceId === PERSONAL_EPISODES_DEFAULT_SOURCE) {
    return existingSource.role !== null;
  }
  return existingSource.local_path !== null
    || existingSource.kind !== null
    || existingSource.role !== null;
}

/** Fail-closed process brain ID resolver for live runtime hooks. */
export function resolveLiveHookBrainId(explicitBrainId?: string | null): string | null {
  try {
    return resolveActiveBrainId(explicitBrainId);
  } catch { // silent-read-ok: invalid/unresolvable brain id fails closed to null
    return null;
  }
}

/**
 * Read-only check returning the active personal-default enrollment's watermark
 * timestamp when already enrolled on an eligible personal host brain, or null.
 * Used by live archive linkage so archiving never retroactively enrolls or
 * backfills pre-enrollment conversations.
 */
export async function activePersonalDefaultEnrollmentWatermark(
  engine: BrainEngine,
  opts: PersonalEpisodesEligibilityOpts = {},
): Promise<{ source_id: string; project: string; enrolled_at: string } | null> {
  const eligibility = await resolvePersonalEpisodesEligibility(engine, opts);
  if (!eligibility.eligible) return null;
  const scopeCfg = await resolvePersonalEpisodesScopeConfig(engine);
  if (!scopeCfg) return null;
  try {
    await requireOwner(engine);
    return await episodeTransaction(engine, async (store) => {
      const existing = await store.enrollment(scopeCfg.source_id);
      if (
        !existing
        || existing.mode !== 'enabled'
        || existing.project !== scopeCfg.project
        || existing.state.personal_default !== true
        || existing.state.readers.length > 0
      ) {
        return null;
      }
      return {
        source_id: existing.source_id,
        project: existing.project,
        enrolled_at: existing.state.enrolled,
      };
    });
  } catch { // silent-read-ok: fail closed to null when enrollment state cannot be read
    return null;
  }
}

/**
 * Read-only check used by `episodesDue` so maintenance knows when an eligible
 * personal host brain still needs its initial private-by-default enrollment.
 */
/**
 * True strictly when the local policy file exists, parses cleanly, lags behind
 * `existing.policy_hash`, AND patching only its retention fields to the DB's
 * committed retention values reproduces `existing.policy_hash` (a post-COMMIT /
 * pre-rename crash). Tampered, corrupt, or missing policy files return false so
 * maintenance does not spin on unrecoverable files and read paths degrade cleanly.
 */
async function personalDefaultPolicyNeedsHeal(existing: {
  epoch: string;
  policy_hash: string;
  state: { retention: number; retained_events?: number };
}): Promise<boolean> {
  try {
    const currentPolicy = await localPolicy(existing.epoch);
    const currentHash = digest(JSON.stringify(currentPolicy));
    if (currentHash === existing.policy_hash) return false;
    const committedPolicy = parsePolicy({
      ...currentPolicy,
      retention_days: existing.state.retention,
      retained_events: existing.state.retained_events ?? DEFAULT_RETAINED_EVENTS,
    });
    return digest(JSON.stringify(committedPolicy)) === existing.policy_hash;
  } catch { // silent-read-ok: missing/corrupt policy file is not healable by retention reconcile
    return false;
  }
}

/**
 * A PGLite store has one host, so an enabled personal-default enrollment with no policy file here, or one that names a
 * stream file of another home, came with a restored or moved brain: a backup carries the database, not `episode-inputs`.
 */
async function personalDefaultPolicyLeftBehind(engine: BrainEngine, epoch: string, streamPath: string): Promise<boolean> {
  if (!engine.capabilities.has('single_owner')) return false;
  try {
    const policy = await localPolicy(epoch);
    return policy.inputs.some(input => input.id === PERSONAL_EPISODES_STREAM_ID && input.path !== streamPath);
  } catch (err) { // silent-read-ok: only a missing file is rebuilt; a corrupt one stays as it is
    return (err as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

function personalDefaultPolicy(scopeCfg: PersonalEpisodesScopeConfig, streamPath: string, opts: PersonalEpisodesEnsureOpts): EpisodePolicy {
  return {
    source_id: scopeCfg.source_id,
    tenant: PERSONAL_EPISODES_TENANT,
    project: scopeCfg.project,
    room: PERSONAL_EPISODES_ROOM,
    readers: [], // Strictly owner-local: ZERO remote readers.
    dictionary: [...new Set([...PERSONAL_EPISODES_DICTIONARY, ...(opts.dictionary ?? [])])],
    inputs: [
      {
        id: PERSONAL_EPISODES_STREAM_ID,
        origin: 'portable',
        producer: PERSONAL_EPISODES_PRODUCER,
        principal: PERSONAL_EPISODES_PRINCIPAL,
        path: streamPath,
      },
      ...(opts.extraInputs ?? []),
    ],
    retention_days: scopeCfg.retention_days,
    retained_events: scopeCfg.retained_events,
  };
}

export async function needsPersonalDefaultEpisodesEnrollment(
  engine: BrainEngine,
  opts: PersonalEpisodesEligibilityOpts = {},
): Promise<boolean> {
  const eligibility = await resolvePersonalEpisodesEligibility(engine, opts);
  if (!eligibility.eligible) return false;
  const scopeCfg = await resolvePersonalEpisodesScopeConfig(engine);
  if (!scopeCfg) return false;
  try {
    await requireOwner(engine);
    const existingSource = await engine.readAdmissionSource(scopeCfg.source_id);
    if (!existingSource || isUnsafeExistingSource(existingSource, scopeCfg.source_id)) return false;
    const { existing, needsEnroll } = await episodeTransaction(engine, async (store) => {
      const row = await store.enrollment(scopeCfg.source_id);
      if (row) return { existing: row, needsEnroll: false };
      if (scopeCfg.source_id === PERSONAL_EPISODES_DEFAULT_SOURCE) return { existing: undefined, needsEnroll: true };
      return { existing: undefined, needsEnroll: !(await store.sourceHasAnyPages(scopeCfg.source_id)) };
    });
    if (!existing) return needsEnroll;
    if (
      existing.mode !== 'enabled'
      || existing.project !== scopeCfg.project
      || existing.state.personal_default !== true
      || existing.state.readers.length > 0
    ) {
      return false;
    }
    if (
      existing.state.retention !== scopeCfg.retention_days
      || (existing.state.retained_events ?? DEFAULT_RETAINED_EVENTS) !== scopeCfg.retained_events
    ) {
      return true;
    }
    return await personalDefaultPolicyLeftBehind(engine, existing.epoch, personalDefaultStreamPath(scopeCfg.source_id, scopeCfg.project))
      || await personalDefaultPolicyNeedsHeal(existing);
  } catch { // silent-read-ok: fail closed to false when enrollment state or owner status cannot be read
    return false;
  }
}

/**
 * Idempotently auto-enroll an eligible personal host brain for private-by-default
 * local execution history. Fails closed on any non-eligible brain without writing
 * DB rows, sources, or files; never re-enables a stopped/revoked enrollment; never
 * enables remote publication (`mcp.publish_episodes`); fences existing stream bytes
 * forward-only (zero retroactive capture).
 */
export async function ensurePersonalDefaultEpisodesEnrollment(
  engine: BrainEngine,
  opts: PersonalEpisodesEnsureOpts = {},
): Promise<PersonalEpisodesEnsureResult> {
  const eligibility = await resolvePersonalEpisodesEligibility(engine, opts);
  if (!eligibility.eligible) {
    return { enrolled: false, created: false, eligibility };
  }

  const scopeCfg = await resolvePersonalEpisodesScopeConfig(engine);
  if (!scopeCfg) {
    return {
      enrolled: false,
      created: false,
      eligibility: {
        eligible: false,
        source: 'config_unreadable',
        audience: 'personal',
        reason: 'personal episodes scope or retention config is invalid',
      },
    };
  }

  await requireOwner(engine);
  const streamPath = personalDefaultStreamPath(scopeCfg.source_id, scopeCfg.project);

  const { existing, hasAnyPages } = await episodeTransaction(engine, async (store) => ({
    existing: await store.enrollment(scopeCfg.source_id),
    hasAnyPages: await store.sourceHasAnyPages(scopeCfg.source_id),
  }));
  if (existing) {
    if (
      existing.project !== scopeCfg.project
      || existing.state.personal_default !== true
      || existing.state.readers.length > 0
    ) {
      return {
        enrolled: false,
        created: false,
        source_id: existing.source_id,
        project: existing.project,
        epoch: existing.epoch,
        mode: existing.mode,
        eligibility,
      };
    }
    if (existing.mode !== 'enabled') {
      return {
        enrolled: false,
        created: false,
        stopped: true,
        mode: existing.mode,
        source_id: existing.source_id,
        project: existing.project,
        epoch: existing.epoch,
        stream_path: streamPath,
        eligibility,
      };
    }
    if (await personalDefaultPolicyLeftBehind(engine, existing.epoch, streamPath)) {
      await ensureLocalEpisodeStreamFile(streamPath);
      await rebindLocalPolicy(engine, personalDefaultPolicy({ ...scopeCfg, retention_days: existing.state.retention,
        retained_events: existing.state.retained_events ?? DEFAULT_RETAINED_EVENTS }, streamPath, opts), existing.epoch);
    }
    const retentionDrift =
      existing.state.retention !== scopeCfg.retention_days
      || (existing.state.retained_events ?? DEFAULT_RETAINED_EVENTS) !== scopeCfg.retained_events;
    if (retentionDrift || await personalDefaultPolicyNeedsHeal(existing)) {
      await reconcilePersonalDefaultPolicyRetention(
        engine,
        { source_id: existing.source_id, project: existing.project },
        scopeCfg.retention_days,
        scopeCfg.retained_events,
      );
    }
    return {
      enrolled: true,
      created: false,
      mode: existing.mode,
      source_id: existing.source_id,
      project: existing.project,
      epoch: existing.epoch,
      stream_path: streamPath,
      eligibility,
    };
  }

  // Bind to an already-existing safe host source (by default 'default', so one-source
  // personal brains stay one-source brains and never trip --source-guard or sole-source
  // routing). Never create a second source implicitly and never claim an unsafe source.
  const existingSource = await engine.readAdmissionSource(scopeCfg.source_id);
  const customSourceHasPages = scopeCfg.source_id !== PERSONAL_EPISODES_DEFAULT_SOURCE && hasAnyPages;
  if (!existingSource || isUnsafeExistingSource(existingSource, scopeCfg.source_id) || customSourceHasPages) {
    return {
      enrolled: false,
      created: false,
      source_id: scopeCfg.source_id,
      project: scopeCfg.project,
      eligibility: {
        eligible: false,
        source: 'config_unreadable',
        audience: 'personal',
        reason: !existingSource
          ? `source "${scopeCfg.source_id}" does not exist; create it explicitly or keep default source "${PERSONAL_EPISODES_DEFAULT_SOURCE}"`
          : `source "${scopeCfg.source_id}" is not eligible for personal-default episodes (archived, guest-bound, special-role, or occupied)`,
      },
    };
  }

  // Create the owner-only local stream file if absent without truncating pre-existing
  // bytes so enableEpisodes() fences any pre-enrollment historical data forward-only.
  await ensureLocalEpisodeStreamFile(streamPath);

  const policy = personalDefaultPolicy(scopeCfg, streamPath, opts);

  let enrolled: { epoch: string; mode: string };
  try {
    enrolled = await enableEpisodes(engine, policy, { personalDefault: true });
  } catch (err) {
    if ((err as { code?: unknown })?.code === 'episodes_generation_changed') {
      const raced = await episodeTransaction(engine, (store) => store.enrollment(scopeCfg.source_id));
      if (
        raced
        && raced.project === scopeCfg.project
        && raced.state.personal_default === true
        && raced.state.readers.length === 0
      ) {
        return {
          enrolled: raced.mode === 'enabled',
          created: false,
          ...(raced.mode !== 'enabled' ? { stopped: true } : {}),
          mode: raced.mode,
          source_id: raced.source_id,
          project: raced.project,
          epoch: raced.epoch,
          stream_path: streamPath,
          eligibility,
        };
      }
    }
    throw err;
  }

  return {
    enrolled: true,
    created: true,
    mode: 'enabled',
    source_id: scopeCfg.source_id,
    project: scopeCfg.project,
    epoch: enrolled.epoch,
    stream_path: streamPath,
    eligibility,
  };
}

/**
 * Explicit lifecycle stop: records opt-out and disables/revokes any active
 * personal-default enrollment so further capture halts cleanly.
 */
export async function stopPersonalDefaultEpisodes(
  engine: BrainEngine,
  mode: 'disabled' | 'revoked' = 'disabled',
  opts: { remote?: boolean } = {},
): Promise<{ stopped: boolean; mode: 'disabled' | 'revoked'; epoch?: string }> {
  if (opts.remote !== false) throw failure('episodes_unavailable');
  await requireOwner(engine);
  await engine.setConfig(PERSONAL_EPISODES_ENABLED_KEY, 'false');
  const scopeCfg = await resolvePersonalEpisodesScopeConfig(engine);
  if (!scopeCfg) return { stopped: true, mode };
  const existing = await episodeTransaction(engine, (store) => store.enrollment(scopeCfg.source_id));
  if (!existing || existing.project !== scopeCfg.project || existing.state.personal_default !== true) {
    return { stopped: true, mode };
  }
  if (existing.mode === mode || (existing.mode === 'revoked' && mode === 'disabled')) {
    return { stopped: true, mode: existing.mode, epoch: existing.epoch };
  }
  const res = await stopEpisodes(engine, { source_id: existing.source_id, project: existing.project }, mode);
  return { stopped: true, mode: res.mode, epoch: res.epoch };
}

/**
 * Append forward-only normalized execution events (failed attempts, linked
 * corrections, verifications, optional opaque voice_ref) to the personal-default
 * owner-local stream. Fails closed when the brain is ineligible or stopped.
 * Never persists raw audio, secrets, hidden reasoning, or raw platform IDs.
 */
export async function recordPersonalEpisodeEvents(
  engine: BrainEngine,
  events: readonly PersonalEpisodeEventInput[],
  opts: PersonalEpisodesEnsureOpts & { sync?: boolean } = {},
): Promise<{
  recorded: number;
  enrolled: boolean;
  source_id?: string;
  project?: string;
  reason?: string;
  synced?: Record<string, unknown>;
}> {
  if (events.length === 0) return { recorded: 0, enrolled: false, reason: 'empty' };
  const ensured = await ensurePersonalDefaultEpisodesEnrollment(engine, opts);
  if (!ensured.enrolled || !ensured.source_id || !ensured.project || !ensured.stream_path) {
    return {
      recorded: 0,
      enrolled: false,
      reason: ensured.stopped ? `stopped:${ensured.mode}` : ensured.eligibility.source,
    };
  }

  let enrolledTerms: readonly string[] = PERSONAL_EPISODES_DICTIONARY;
  if (ensured.epoch) {
    try {
      const p = await localPolicy(ensured.epoch);
      enrolledTerms = p.dictionary;
    } catch { // silent-read-ok: fail closed when local policy file is unavailable on this host
      return { recorded: 0, enrolled: false, reason: 'policy_unavailable' };
    }
  }
  if (!ensured.created) {
    await ensureLocalEpisodeStreamFile(ensured.stream_path);
  }
  const scope = {
    source_id: ensured.source_id,
    tenant: PERSONAL_EPISODES_TENANT,
    project: ensured.project,
    room: PERSONAL_EPISODES_ROOM,
  };
  const dictionary = [...new Set([...defaultTerms, ...PERSONAL_EPISODES_DICTIONARY, ...enrolledTerms, ...(ensured.created ? (opts.dictionary ?? []) : [])])];
  const input: EpisodeInput = {
    id: PERSONAL_EPISODES_STREAM_ID,
    origin: 'portable',
    producer: PERSONAL_EPISODES_PRODUCER,
    principal: PERSONAL_EPISODES_PRINCIPAL,
    path: ensured.stream_path,
  };

  const lines: string[] = [];
  for (const raw of events) {
    const { originating_event, voice_ref: explicitVoiceRef, ...rest } = raw;
    let resolvedVoiceRef: string | undefined;
    if (originating_event !== undefined || explicitVoiceRef !== undefined) {
      const extracted = extractExplicitVoiceIdentity({
        originating_event: originating_event ?? undefined,
        voice_ref: explicitVoiceRef,
      });
      if (extracted.status === 'ok') {
        resolvedVoiceRef = extracted.value.voiceRef;
      } else if (extracted.status === 'conflict' || extracted.status === 'invalid') {
        throw failure('episodes_invalid');
      }
    }

    const candidate: EpisodeEvent = {
      schema_version: 'engineering-event/v1',
      ...scope,
      event_id: rest.event_id,
      producer_stream: PERSONAL_EPISODES_STREAM_ID,
      seq: rest.seq ?? null,
      occurred_at: rest.occurred_at ?? new Date().toISOString(),
      kind: rest.kind,
      status: rest.status,
      provenance: rest.provenance ?? 'observed',
      run_id: rest.run_id,
      ...(rest.parent_event_id !== undefined ? { parent_event_id: rest.parent_event_id } : {}),
      ...(rest.parent_run_id !== undefined ? { parent_run_id: rest.parent_run_id } : {}),
      ...(rest.session_id !== undefined ? { session_id: rest.session_id } : {}),
      ...(rest.turn_id !== undefined ? { turn_id: rest.turn_id } : {}),
      ...(rest.task_id !== undefined ? { task_id: rest.task_id } : {}),
      ...(rest.worker_id !== undefined ? { worker_id: rest.worker_id } : {}),
      ...(rest.call_id !== undefined ? { call_id: rest.call_id } : {}),
      ...(rest.tool !== undefined ? { tool: rest.tool } : {}),
      ...(rest.duration_ms !== undefined ? { duration_ms: rest.duration_ms } : {}),
      ...(rest.tool_exit_ok !== undefined ? { tool_exit_ok: rest.tool_exit_ok } : {}),
      ...(rest.task_verified_ok !== undefined ? { task_verified_ok: rest.task_verified_ok } : {}),
      ...(rest.attempt !== undefined ? { attempt: rest.attempt } : {}),
      ...(rest.retry_of !== undefined ? { retry_of: rest.retry_of } : {}),
      ...(rest.model !== undefined ? { model: rest.model } : {}),
      ...(rest.runtime !== undefined ? { runtime: rest.runtime } : {}),
      ...(rest.args !== undefined ? { args: rest.args } : {}),
      ...(rest.result !== undefined ? { result: rest.result } : {}),
      ...(rest.error_code !== undefined ? { error_code: rest.error_code } : {}),
      ...(rest.skill_id !== undefined ? { skill_id: rest.skill_id } : {}),
      ...(rest.revision !== undefined ? { revision: rest.revision } : {}),
      ...(rest.step_id !== undefined ? { step_id: rest.step_id } : {}),
      ...(rest.test_id !== undefined ? { test_id: rest.test_id } : {}),
      ...(rest.reason !== undefined ? { reason: rest.reason } : {}),
      ...(rest.target_id !== undefined ? { target_id: rest.target_id } : {}),
      ...(rest.verdict !== undefined ? { verdict: rest.verdict } : {}),
      ...(rest.domain !== undefined ? { domain: rest.domain } : {}),
      ...(rest.subject !== undefined ? { subject: rest.subject } : {}),
      ...(resolvedVoiceRef ? { voice_ref: resolvedVoiceRef } : {}),
      cited_event_ids: rest.cited_event_ids ?? [],
      unknown_fields: [],
    };

    const sanitized = sanitizeEvent(candidate, {
      input,
      scope: scopeOf(scope),
      dictionary,
      cursor: {},
      maxBytes: 1048576,
      maxEvents: 100,
      since: '',
      until: '',
      deadline: 0,
      live: false,
    });
    if (!sanitized) throw failure('episodes_invalid');
    const {
      origin: _o,
      input_id: _i,
      verifier: _v,
      producer: _p,
      principal: _pr,
      redacted: _r,
      ...wireEvent
    } = sanitized;
    lines.push(JSON.stringify(wireEvent));
  }

  const payload = lines.join('\n') + '\n';
  if (Buffer.byteLength(payload) > 1048576) throw failure('episodes_limit');
  await appendLocalEpisodeStreamLines(ensured.stream_path, payload);

  let synced: Record<string, unknown> | undefined;
  if (opts.sync) {
    const { syncEpisodes } = await import('./sync.ts');
    synced = await syncEpisodes(engine, ensured.source_id, ensured.project, Date.now() + 12000, true, Date.now(), {
      remote: false,
      config: opts.config,
      brainId: opts.brainId,
    });
  }

  return {
    recorded: lines.length,
    enrolled: true,
    source_id: ensured.source_id,
    project: ensured.project,
    ...(synced ? { synced } : {}),
  };
}

/**
 * Owner-local automatic resolution of already-authorized private voice references
 * (`voice:v1:<sha256>`) to archived conversation pages via owner-private `raw_data`
 * (`source = 'voice-ref:v1'`).
 *
 * Strictly owner-local: returns empty on remote callers, thin clients, mounted
 * brains, or when the conversation archive is not enabled/authorized. Never reads
 * or copies raw audio or raw transcript text.
 */
export async function resolvePersonalArchiveVoiceLinks(
  engine: BrainEngine,
  voiceRefs: readonly string[],
  opts: PersonalEpisodesEligibilityOpts & { archiveSourceId?: string } = {},
): Promise<Record<string, PersonalEpisodeVoiceLinkSummary>> {
  if (opts.remote !== false) return {};
  const uniqueRefs = [...new Set(voiceRefs.filter((r) => isVoiceRef(r)))].sort();
  if (uniqueRefs.length === 0) return {};
  try {
    await requireOwner(engine);
  } catch { // silent-read-ok: fail closed to empty links when caller is not the local owner
    return {};
  }

  let eligibility: PersonalEpisodesEligibility | null = null;
  try {
    eligibility = await resolvePersonalEpisodesEligibility(engine, {
      remote: opts.remote,
      config: opts.config,
      brainId: opts.brainId,
    });
  } catch { // silent-read-ok: fail closed to empty links when personal-episodes eligibility cannot be evaluated
    return {};
  }
  if (!eligibility?.eligible) return {};

  let archiveEnablement = null;
  try {
    archiveEnablement = await resolveArchiveEnabled(engine, {
      remote: opts.remote,
      config: opts.config,
      brainId: opts.brainId,
    });
  } catch { // silent-read-ok: fail closed to empty links when archive enablement cannot be read
    return {};
  }
  if (!archiveEnablement?.enabled || archiveEnablement.serves_several) return {};

  let configuredArchiveSource: string | null = null;
  if (opts.archiveSourceId === undefined) {
    try {
      configuredArchiveSource = (await engine.getConfig(ARCHIVE_SOURCE_KEY))?.trim() ?? null;
    } catch { // silent-read-ok: fail closed to empty links when archive source config cannot be read
      return {};
    }
  }
  const archiveSourceId = (opts.archiveSourceId ?? configuredArchiveSource) || DEFAULT_ARCHIVE_SOURCE;
  if (!isValidSourceId(archiveSourceId)) return {};

  const refSet = new Set(uniqueRefs);
  let stored: Array<{ slug: string; link: import('../voice-ref/linkage.ts').VoiceRefTurnLink }>;
  try {
    const scan = await collectStoredVoiceRefLinksBounded(engine, archiveSourceId, uniqueRefs);
    if (scan.truncated) return {};
    stored = scan.links;
  } catch { // silent-read-ok: fail closed to empty links when raw_data voice-ref lookup cannot be read
    return {};
  }

  const byRef = new Map<string, VoiceRefTranscriptMatch[]>();
  for (const { slug, link } of stored) {
    if (!refSet.has(link.voice_ref)) continue;
    let matches = byRef.get(link.voice_ref);
    if (!matches) {
      matches = [];
      byRef.set(link.voice_ref, matches);
    }
    matches.push({
      slug,
      turn_id: link.turn_id,
      turn_version: link.turn_version,
      previous_turn_ids: [...link.previous_turn_ids],
      ...(link.channel ? { channel: link.channel } : {}),
      ...(link.identity_fields ? { identity_fields: [...link.identity_fields] } : {}),
    });
  }

  const out: Record<string, PersonalEpisodeVoiceLinkSummary> = {};
  for (const ref of uniqueRefs) {
    const matches = byRef.get(ref);
    if (!matches || matches.length === 0) continue;
    matches.sort((a, b) => (a.slug + '\u0000' + a.turn_id < b.slug + '\u0000' + b.turn_id ? -1 : 1));
    out[ref] = {
      voice_ref: ref,
      source_id: archiveSourceId,
      status: matches.length === 1 ? 'unique' : 'ambiguous',
      transcripts: matches,
    };
  }
  return out;
}

/**
 * Owner-local query over the personal-default execution history partition that
 * automatically attaches owner-private `voice_links` for any returned items
 * carrying a `voice_ref` linked to an already-authorized archived conversation.
 */
export async function queryPersonalEpisodes(
  engine: BrainEngine,
  query: Partial<Omit<EpisodeQuery, 'source_id' | 'project'>> & { source_id?: string; project?: string } = {},
  opts: PersonalEpisodesEligibilityOpts & { archiveSourceId?: string } = {},
): Promise<Record<string, unknown>> {
  if (opts.remote !== false) throw failure('episodes_unavailable');
  await requireOwner(engine);
  const scopeCfg = await resolvePersonalEpisodesScopeConfig(engine);
  const source_id = query.source_id ?? scopeCfg?.source_id ?? PERSONAL_EPISODES_DEFAULT_SOURCE;
  const project = query.project ?? scopeCfg?.project ?? PERSONAL_EPISODES_DEFAULT_PROJECT;
  const fullQuery: EpisodeQuery = {
    ...query,
    view: query.view ?? 'timeline',
    source_id,
    project,
  };
  const res = await queryEpisodes(engine, fullQuery);
  const items = Array.isArray(res.items) ? (res.items as Array<{ voice_ref?: unknown }>) : [];
  const refs = items
    .map((item) => item?.voice_ref)
    .filter((v): v is string => typeof v === 'string' && isVoiceRef(v));
  if (refs.length > 0) {
    const voiceLinks = await resolvePersonalArchiveVoiceLinks(engine, refs, opts);
    if (Object.keys(voiceLinks).length > 0) {
      return { ...res, voice_links: voiceLinks };
    }
  }
  return res;
}
