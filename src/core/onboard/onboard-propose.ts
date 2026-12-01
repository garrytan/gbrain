/**
 * onboard-propose.ts: `gbrain onboard --propose` (onboarding roadmap PR 1b, GST-4184). One run takes a new brain from
 * blank to a priced list of jobs it could take over: it syncs the Google sources already connected, offers (or, with
 * consent, runs) the import of this machine's recent agent sessions, then ranks jobs from what landed.
 *
 * Every stage reports done, partial, pending, offered, skipped or failed with its reason, and one stage failing never
 * hides the others. The run makes no model call of its own: Google syncs without embedding, and the session import is
 * keyless. Loop extraction a Google sync queues runs only where the owner already turned it on, under its daily cap.
 * The session import needs an explicit yes (--import-history, a pending decision id, or the prompt) and never runs on a
 * shared, team or member-bound brain (historyBlocker).
 */
import type { BrainEngine } from '../engine.ts';
import type { OperationContext } from '../ops/contract.ts';
import type { SyncOpts, SyncResult } from '../../commands/sync.ts';
import { readConnectorCursorState, type ConnectorSourceRow } from '../connectors/item-holds-store.ts';
import { SyncLockBusyError } from '../sync-lock.ts';
import { LockUnavailableError, syncLockId } from '../db-lock.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { PROPOSE_DEFAULT_DAYS, proposeJobs, refreshProposalCache, type ProposeResult, type ProposeSignal } from './propose.ts';
import { recordProposeList } from './propose-accept.ts';
import type { EstimateSettings } from './propose-estimate.ts';
import { HISTORY_MAX_DAYS, onboardBlocker, offerOnboardImport, previewOnboardImport, runOnboardImport, type OnboardPreview } from './history-import.ts';

export const ONBOARD_PROPOSE_SCHEMA = 'gbrain.onboard_propose';
export const ONBOARD_PROPOSE_BUDGET_MS = 120_000;
/** Time kept back from the Google sync for the session import and the ranking. */
const AFTER_GOOGLE_MS = 30_000;
/** Time kept back from the session import for the ranking. */
const AFTER_SESSIONS_MS = 5_000;

export type StageStatus = 'done' | 'partial' | 'pending' | 'offered' | 'skipped' | 'failed';
export interface StageNext { argv: string[]; why: string }
export interface StageReport { name: 'google' | 'sessions' | 'proposals'; status: StageStatus; reason?: string; code?: string; message?: string; next?: StageNext; detail?: Record<string, unknown> }
export interface GoogleCoverage {
  source_id: string;
  gmail: { state: 'complete' | 'partial' | 'running' | 'not_started'; oldest?: string };
  calendar: { state: 'complete' | 'unreadable' | 'not_started' };
  /** Distinct mail threads with a message in the proposal window. */
  threads_active: number;
}
export type HistoryMode = { mode: 'offer' } | { mode: 'now' } | { mode: 'decision'; decisionId: string };
export interface OnboardProposeOpts {
  days: number; budgetMs: number; google: boolean; ingest: boolean; history: HistoryMode; settings: EstimateSettings; examples?: boolean;
  dir?: string; env?: NodeJS.ProcessEnv; home?: string; now?: Date;
  /** The brain this run reads (resolveBrainId): a mounted brain never imports the owner's sessions. */
  brainId?: string;
  /** Asked once when the run would only offer the import; true imports the previewed sessions now. */
  confirm?: (preview: OnboardPreview) => Promise<boolean>;
  makeContext?: (sourceId: string) => Promise<OperationContext>;
  sync?: (engine: BrainEngine, opts: SyncOpts) => Promise<SyncResult>;
}
export interface OnboardProposeResult {
  schema: typeof ONBOARD_PROPOSE_SCHEMA; schema_version: 1; days: number; stages: StageReport[]; coverage: GoogleCoverage[]; degraded: string[];
  proposals: ProposeResult; list_id: string | null; exit: 0 | 1 | 10; code?: 'onboard_propose_ingest_failed';
}

const errCode = (e: unknown) => (e as { code?: unknown })?.code;
const iso = (ms: unknown) => typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;

/** What one Google source's cursor says it holds: mail backfill, calendar, and threads active since `since`. */
export async function googleCoverage(engine: BrainEngine, source: ConnectorSourceRow, since: Date): Promise<GoogleCoverage> {
  const s = (await readConnectorCursorState(engine, source)) ?? {};
  const done = s.gmail_backfill_done === true;
  const gap = typeof s.gmail_gap_floor_ms === 'number';
  const floor = s.gmail_backfill_floor_ms;
  const gmail: GoogleCoverage['gmail'] = done && !gap ? { state: 'complete', ...(iso(s.gmail_backfill_cutoff_ms) ? { oldest: iso(s.gmail_backfill_cutoff_ms) } : {}) }
    : done || typeof floor === 'number' ? { state: done ? 'partial' : 'running', ...(iso(floor) ? { oldest: iso(floor) } : {}) }
    : { state: 'not_started' };
  const calendar: GoogleCoverage['calendar'] = { state: s.calendar_unreadable ? 'unreadable' : s.calendar_sync_token ? 'complete' : 'not_started' };
  const [row] = await engine.executeRaw<{ n: number | string }>(
    `SELECT count(DISTINCT frontmatter->>'thread_id') AS n FROM pages
      WHERE source_id = $1 AND type = 'email' AND deleted_at IS NULL AND frontmatter->>'thread_id' IS NOT NULL AND frontmatter->>'date' >= $2`,
    [source.id, since.toISOString()],
  );
  return { source_id: source.id, gmail, calendar, threads_active: Number(row?.n ?? 0) };
}

async function googleSources(engine: BrainEngine): Promise<ConnectorSourceRow[]> {
  const rows = await engine.executeRaw<{ id: string; incarnation: string; local_path: string | null; config: unknown }>(
    'SELECT id, incarnation, local_path, config FROM sources WHERE archived IS NOT TRUE ORDER BY id COLLATE "C"', [],
  );
  const out: ConnectorSourceRow[] = [];
  for (const r of rows) {
    let config: unknown;
    try { config = typeof r.config === 'string' ? JSON.parse(r.config) : r.config; } catch { continue; } // silent-read-ok: a source whose config does not parse is not a Google source this run can sync
    if (config && typeof config === 'object' && (config as Record<string, unknown>).kind === 'google') out.push({ ...r, config: config as Record<string, unknown> });
  }
  return out;
}

function syncFailure(e: unknown, aborted: boolean): { reason: string; message: string } {
  const fix = (e as { fix?: unknown })?.fix;
  if (typeof fix === 'string' && typeof (e as { problem?: unknown }).problem === 'string') return { reason: 'auth', message: `${(e as Error).message} ${fix}` };
  const msg = e instanceof Error ? e.message : String(e);
  if (aborted) return { reason: 'aborted', message: msg };
  return { reason: /quota|rate.?limit|\b429\b/i.test(msg) ? 'quota' : 'error', message: msg };
}

async function googleStage(engine: BrainEngine, opts: OnboardProposeOpts, deadlineAtMs: number, since: Date): Promise<{ stage: StageReport; coverage: GoogleCoverage[] }> {
  if (!opts.google) return { stage: { name: 'google', status: 'skipped', reason: 'no_google' }, coverage: [] };
  const sources = await googleSources(engine);
  if (!sources.length) {
    return { stage: { name: 'google', status: 'skipped', reason: 'not_connected', next: { argv: ['gbrain', 'google', 'setup'], why: 'Connects Gmail and Calendar (asks before it reads anything), then run gbrain onboard --propose again.' } }, coverage: [] };
  }
  const sync = opts.sync ?? (await import('../../commands/sync.ts')).performSync;
  const per: Array<Record<string, unknown>> = [];
  let failed = 0, partial = 0, busy = 0;
  for (const source of sources) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1_000, deadlineAtMs - AFTER_GOOGLE_MS - Date.now()));
    try {
      const r = await sync(engine, { sourceId: source.id, signal: controller.signal, noEmbed: true });
      const short = r.status === 'partial' || r.status === 'blocked_by_failures';
      if (short) partial++;
      per.push({ source_id: source.id, status: short ? 'partial' : 'done', ...(r.status === 'blocked_by_failures' ? { reason: 'held_items' } : {}), pages: (r.added ?? 0) + (r.modified ?? 0) });
    } catch (e) {
      if ((e instanceof SyncLockBusyError && e.lockKey === syncLockId(source.id)) || (e instanceof LockUnavailableError && e.lockId === syncLockId(source.id))) { busy++; per.push({ source_id: source.id, status: 'skipped', reason: 'sync_running' }); continue; }
      failed++;
      per.push({ source_id: source.id, status: 'failed', ...syncFailure(e, controller.signal.aborted) });
    } finally { clearTimeout(timer); }
  }
  const coverage: GoogleCoverage[] = [];
  for (const source of sources) coverage.push(await googleCoverage(engine, source, since));
  const first = per.find(p => p.status === 'failed');
  const status: StageStatus = failed === sources.length ? 'failed' : busy === sources.length ? 'skipped' : failed || partial || busy ? 'partial' : 'done';
  const stage: StageReport = { name: 'google', status, detail: { sources: per } };
  if (status === 'failed') Object.assign(stage, { code: 'onboard_ingest_google_failed', reason: first!.reason, message: first!.message, next: { argv: ['gbrain', 'sync', '--source', sources[0]!.id], why: 'Syncs the source again and prints the error in full.' } });
  else if (status === 'skipped') Object.assign(stage, { reason: 'sync_running', next: { argv: ['gbrain', 'sync', 'status', '--source', sources[0]!.id, '--json'], why: 'Read-only: shows the sync already running for this source.' } });
  else if (status === 'partial') Object.assign(stage, { reason: failed ? 'some_failed' : partial ? 'budget' : 'sync_running', next: { argv: ['gbrain', 'sync', '--source', sources.find((_, i) => per[i]!.status !== 'done')!.id], why: 'Picks the backfill up where this run stopped; autopilot also does it on its interval.' } });
  return { stage, coverage };
}

/** One stage's unexpected failure (a busy archive lock, a lost compare-and-set, a read error) reported in place, so the other stages still run. */
function failedStage(name: 'google' | 'sessions', e: unknown, fallback: string): StageReport {
  rethrowCapabilityRefusal(e);
  const code = errCode(e);
  return { name, status: 'failed', code: typeof code === 'string' ? code : fallback, ...(name === 'google' ? { reason: 'error' } : {}), message: e instanceof Error ? e.message : String(e) };
}

const acceptArgv = (id: string) => ['gbrain', 'onboard', '--propose', '--history-decision', id];

async function sessionsStage(engine: BrainEngine, opts: OnboardProposeOpts, deadlineAtMs: number): Promise<StageReport> {
  if (!opts.ingest) return { name: 'sessions', status: 'skipped', reason: 'no_ingest' };
  const blocked = await onboardBlocker(engine, opts.brainId);
  if (blocked) return { name: 'sessions', status: 'skipped', reason: blocked };
  const sessionDeadline = Math.max(Date.now() + 1_000, deadlineAtMs - AFTER_SESSIONS_MS);
  const days = Math.min(HISTORY_MAX_DAYS, opts.days);
  const preview = (): Promise<OnboardPreview> => previewOnboardImport(engine, { days, dir: opts.dir, env: opts.env, home: opts.home, now: opts.now, deadlineAtMs: sessionDeadline, brainId: opts.brainId });
  const offer = async (p: OnboardPreview, reason?: string): Promise<StageReport> => {
    if (!p.sessions) return { name: 'sessions', status: 'skipped', reason: 'nothing_found', detail: { from: p.from, to: p.to } };
    if (opts.confirm && opts.history.mode === 'offer') {
      const asked = Date.now();
      // The time the owner took to answer is not import time.
      if (await opts.confirm(p)) return run(p, undefined, Date.now() - asked);
    }
    const d = await offerOnboardImport(engine, p, opts.now);
    return {
      name: 'sessions', status: 'offered', ...(reason ? { reason } : {}),
      next: { argv: acceptArgv(d.id), why: `Imports the ${p.sessions} session(s) shown here, from ${p.from} to ${p.to}, into this brain (no model call). The decision expires at ${d.expires_at}.` },
      detail: { decision_id: d.id, expires_at: d.expires_at, sessions: p.sessions, bytes: p.bytes, from: p.from, to: p.to, harnesses: p.harnesses.map(h => ({ harness: h.harness, sessions: h.sessions })) },
    };
  };
  const run = async (p?: OnboardPreview, decisionId?: string, waitedMs = 0): Promise<StageReport> => {
    try {
      const r = await runOnboardImport(engine, { ...(decisionId ? { decisionId } : { preview: p }), deadlineAtMs: sessionDeadline + waitedMs, now: opts.now, makeContext: opts.makeContext, brainId: opts.brainId });
      if (r.status === 'running') return { name: 'sessions', status: 'pending', reason: 'import_running', detail: { decision_id: r.decision_id } };
      const agreed = r.days === undefined ? { days, dir: opts.dir } : { days: r.days, dir: r.dir };
      const status: StageStatus = r.status === 'accepted' ? 'pending' : r.status === 'partial' ? 'partial' : r.status === 'nothing_found' ? 'skipped' : 'done';
      return {
        name: 'sessions', status, ...(r.status === 'nothing_found' ? { reason: 'nothing_found' } : r.status === 'consumed' ? { reason: 'already_answered' } : {}),
        ...(status === 'partial' ? { next: { argv: ['gbrain', 'onboard', '--propose', '--import-history', '--days', String(agreed.days), ...(agreed.dir ? ['--history-dir', agreed.dir] : [])], why: 'Runs the import again: days already written stay unchanged, and the sessions this run did not reach are read.' } } : {}),
        detail: { sessions_imported: r.sessions_imported, days_written: r.days_written, days_accepted: r.days_accepted, from: r.from, to: r.to, ...(r.receipts.length ? { receipts: r.receipts } : {}), ...(r.decision_id ? { decision_id: r.decision_id } : {}) },
      };
    } catch (e) {
      const code = errCode(e);
      if (decisionId && code === 'onboard_import_decision_expired') return offer(await preview(), 'decision_expired');
      if (decisionId && code === 'onboard_import_decision_unavailable') return offer(await preview(), 'decision_unavailable');
      throw e;
    }
  };
  if (opts.history.mode === 'decision') return run(undefined, opts.history.decisionId);
  const p = await preview();
  return opts.history.mode === 'now' ? (p.sessions ? run(p) : { name: 'sessions', status: 'skipped', reason: 'nothing_found', detail: { from: p.from, to: p.to } }) : offer(p);
}

export async function runOnboardPropose(engine: BrainEngine, opts: OnboardProposeOpts): Promise<OnboardProposeResult> {
  const now = opts.now ?? new Date();
  const deadlineAtMs = Date.now() + opts.budgetMs;
  const since = new Date(now.getTime() - opts.days * 86_400_000);
  const google = opts.ingest ? await googleStage(engine, opts, deadlineAtMs, since).catch((e: unknown) => ({ stage: failedStage('google', e, 'onboard_ingest_google_failed'), coverage: [] as GoogleCoverage[] }))
    : { stage: { name: 'google', status: 'skipped', reason: 'no_ingest' } as StageReport, coverage: [] };
  const sessions = await sessionsStage(engine, opts, deadlineAtMs).catch((e: unknown) => failedStage('sessions', e, 'onboard_import_failed'));
  const ranking: Array<{ signal: ProposeSignal; sentence: string }> = [];
  const proposals = await proposeJobs(engine, { days: opts.days, now, settings: opts.settings, examples: opts.examples, ranking });
  if (proposals.days === PROPOSE_DEFAULT_DAYS) await refreshProposalCache(engine, { now, ranking }).catch(() => null); // silent-read-ok: the session-start cache is optional
  const list_id = await recordProposeList(engine, proposals, now);
  const stages: StageReport[] = [google.stage, sessions, { name: 'proposals', status: 'done', detail: { jobs: proposals.jobs.length, more: proposals.more.length } }];
  const degraded = stages.filter(s => s.status === 'partial' || s.status === 'failed').map(s => `${s.name}_${s.status}`)
    .concat(google.coverage.filter(c => c.gmail.state !== 'complete' || c.calendar.state === 'unreadable').map(c => `google_coverage_${c.gmail.state === 'complete' ? 'calendar_unreadable' : c.gmail.state}`));
  const attempted = stages.filter(s => s.name !== 'proposals' && s.status !== 'skipped' && s.status !== 'offered');
  const allFailed = attempted.length > 0 && attempted.every(s => s.status === 'failed') && proposals.jobs.length === 0;
  const exit = allFailed ? 1 : stages.some(s => s.status === 'pending') ? 10 : 0;
  return {
    schema: ONBOARD_PROPOSE_SCHEMA, schema_version: 1, days: proposals.days, stages, coverage: google.coverage, degraded: [...new Set(degraded)], proposals, list_id, exit,
    ...(allFailed ? { code: 'onboard_propose_ingest_failed' as const } : {}),
  };
}
