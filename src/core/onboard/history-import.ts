/**
 * history-import.ts: the bounded session import both doors use (onboard --propose plan, PR 1b). gbrain setup reaches it
 * through setup-history.ts (install receipt, stages latest and range); gbrain onboard --propose reaches it here with its
 * own preview identity and decision record (onboarding.propose_import), so a brain that setup did not create, or one
 * without a receipt, can still import the owner's own sessions after an explicit yes.
 *
 *   - Who may import: one rule for both callers (historyBlocker): the brain is personal (proven) and the archive is on.
 *     A team, shared or member-bound brain never imports personal sessions; setup adds its created-by-this-run rule.
 *   - What is read: Claude Code, Codex and OpenClaw session files under historyRoots (or one folder), in the window,
 *     under HISTORY_BOUNDS; a decision stores the exact files its preview admitted, so the import reads only those.
 *   - How it is written: runTranscriptArchive in backfill mode (its run lock, audience re-read per day, redaction and
 *     write path: coordinator, git commit-push on a repo brain, the database on a repo-less one). One deadline bounds
 *     discovery, parsing and waiting; work not reached is reported partial; accepted-but-unpublished days keep their
 *     receipt ids (exit 10).
 * Nothing here calls a model provider, changes the archive switch or writes outside the archive source.
 */
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import type { Action } from '../agent-output.ts';
import { opError, type OperationContext } from '../ops/contract.ts';
import { HOST_BRAIN_ID } from '../brain-registry.ts';
import { readServesPolicy } from '../search/private-visibility.ts';
import { isCodexGuardianIncluded } from '../transcripts/codex.ts';
import { discoverTranscriptFiles } from '../transcripts/discover.ts';
import { loadSession, parseFile } from '../transcripts/archive-readers.ts';
import {
  ARCHIVE_TIMEZONE_KEY, archiveEnabled, archiveMessageId, configuredSource, readArchiveLedger, resolvePrivacy, runTranscriptArchive,
  type ArchiveReader, type ArchiveRunOpts, type ArchiveRunResult, type ArchiveScanEntry,
} from '../transcripts/archive.ts';
import { addDays, localDay } from '../transcripts/archive-day.ts';
import { transcriptFullId, type TranscriptFormat } from '../transcripts/types.ts';

export const HISTORY_MAX_DAYS = 30;
export const HISTORY_DECISION_TTL_MS = 24 * 3_600_000;
export const HISTORY_LOCK_RETRIES = 2;
/** Admission bounds a preview applies; a file over fileBytes is never parsed (reported oversized). */
export const HISTORY_BOUNDS = { files: 500, fileBytes: 16 * 1024 * 1024, totalBytes: 64 * 1024 * 1024, messages: 20_000 };
export const HISTORY_HARNESSES = ['claude-code', 'codex', 'openclaw'] as const;
export type HistoryHarness = typeof HISTORY_HARNESSES[number];
export type BrainBlocker = 'shared_brain' | 'audience_unproven' | 'archive_off';
/** The onboard door adds setup's own two refusals: a brain that serves several people and a mounted brain. */
export type OnboardBlocker = BrainBlocker | 'member_bound' | 'team_brain';
export interface HistoryFileRef { harness: HistoryHarness; path: string }
export interface LinksEffect {
  status: 'ready' | 'deferred' | 'off' | 'skipped' | 'failed';
  producer: 'managed_put_page' | 'legacy_db_import' | 'repo_archive_sync';
  reason?: string; links_created?: number; pages?: number; remaining?: number; pending_revisions?: number; fix?: Action;
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const SEP = '\u0000';
const SETTLED = new Set(['written', 'unchanged', 'accepted', 'kept', 'deleted', 'skipped_legacy']);

/** Session roots the import reads: the harness's own folders, or one folder holding claude-code/, codex/ and openclaw/. */
export function historyRoots(opts: { dir?: string; env?: NodeJS.ProcessEnv; home?: string } = {}): Array<{ harness: HistoryHarness; root: string }> {
  if (opts.dir) return HISTORY_HARNESSES.map(harness => ({ harness, root: join(opts.dir!, harness) }));
  const env = opts.env ?? {};
  const home = opts.home ?? homedir();
  return [
    { harness: 'claude-code', root: join(env.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude'), 'projects') },
    { harness: 'codex', root: join(env.CODEX_HOME?.trim() || join(home, '.codex'), 'sessions') },
    { harness: 'openclaw', root: join(home, '.openclaw', 'agents') },
  ];
}

/** Why the brain may not import personal sessions now, or null: it is shared or unproven, or the archive is off. */
export async function historyBlocker(engine: BrainEngine): Promise<BrainBlocker | null> {
  const privacy = await resolvePrivacy(engine);
  if (privacy.shared) return 'shared_brain';
  if (privacy.unproven) return 'audience_unproven';
  if (!await archiveEnabled(engine)) return 'archive_off';
  return null;
}

/** The archive source and the local-day window of the last `days` days. */
export async function windowDays(engine: BrainEngine, days: number, now: Date): Promise<{ sourceId: string; from: string; to: string }> {
  const sourceId = await configuredSource(engine);
  const zone = (await engine.getConfig(`transcripts.archive.pinned_timezone.${sourceId}`))?.trim() || (await engine.getConfig(ARCHIVE_TIMEZONE_KEY))?.trim()
    || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const to = localDay(now.toISOString(), zone);
  return { sourceId, from: addDays(to, -(days - 1)), to };
}

interface Discovered { harness: HistoryHarness; path: string; bytes: number; mtimeMs: number }
export interface Discovery { admitted: Discovered[]; bytes: number; oversized: number; capped: number; per: Array<{ harness: HistoryHarness; root: string; sessions: number; bytes: number; oversized: number }> }

/** Every session file in the window under the roots, newest first, with the admission bounds applied. */
export function discover(roots: Array<{ harness: HistoryHarness; root: string }>, fromDay: string, deadlineAtMs: number, opts: { includeGuardian?: boolean } = {}): Discovery {
  const floor = Date.parse(fromDay + 'T00:00:00.000Z') - 2 * 86_400_000;
  const all: Discovered[] = [];
  let oversized = 0;
  const per = new Map(roots.map(r => [r.harness, { harness: r.harness, root: r.root, sessions: 0, bytes: 0, oversized: 0 }]));
  const discoverOpts = opts.includeGuardian ? { includeGuardian: true } : {};
  for (const { harness, root } of roots) {
    if (Date.now() >= deadlineAtMs) break;
    for (const f of discoverTranscriptFiles([{ format: harness, root, extension: '.jsonl' }], discoverOpts)) {
      let mtimeMs: number;
      try { mtimeMs = lstatSync(f.path).mtimeMs; } catch { continue; }
      if (mtimeMs < floor) continue;
      if (f.bytes > HISTORY_BOUNDS.fileBytes) { oversized++; per.get(harness)!.oversized++; continue; }
      all.push({ harness, path: f.path, bytes: f.bytes, mtimeMs });
    }
  }
  all.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
  const admitted: Discovered[] = [];
  let bytes = 0;
  for (const f of all) {
    if (admitted.length >= HISTORY_BOUNDS.files || bytes + f.bytes > HISTORY_BOUNDS.totalBytes) break;
    admitted.push(f);
    bytes += f.bytes;
    const row = per.get(f.harness)!;
    row.sessions++;
    row.bytes += f.bytes;
  }
  return { admitted, bytes, oversized, capped: all.length - admitted.length, per: [...per.values()] };
}

export const clampDays = (n: number) => Math.min(HISTORY_MAX_DAYS, Math.max(1, Math.floor(n)));

interface Seen { sessions: Map<string, string>; days: Map<string, string[]>; parsed: Set<string>; messages: number; stopped: boolean }

/** One reader per harness over exactly the admitted files, bounded by the deadline and the message bound. */
function boundedReaders(files: HistoryFileRef[], deadlineAtMs: number, seen: Seen): ArchiveReader[] {
  const byHarness = new Map<HistoryHarness, string[]>();
  for (const f of files) byHarness.set(f.harness, [...(byHarness.get(f.harness) ?? []), f.path]);
  return [...byHarness].map(([harness, paths]) => ({
    harness: harness as TranscriptFormat, name: harness + '-setup-history',
    async *scan({ dayOf, includeGuardian }): AsyncGenerator<ArchiveScanEntry> {
      const parseOpts = includeGuardian ? { includeGuardian: true } : undefined;
      const found = new Map<string, { sessionId: string; dayIds: Map<string, Set<string>>; newest?: string; paths: string[] }>();
      for (const path of paths) {
        if (seen.stopped || Date.now() >= deadlineAtMs || seen.messages >= HISTORY_BOUNDS.messages) { seen.stopped = true; break; }
        for await (const session of parseFile(path, harness as TranscriptFormat, parseOpts)) {
          if (seen.messages > 0 && seen.messages + session.messages.length > HISTORY_BOUNDS.messages) { seen.stopped = true; break; }
          seen.messages += session.messages.length;
          const s = found.get(session.meta.sessionId) ?? { sessionId: session.meta.sessionId, dayIds: new Map<string, Set<string>>(), paths: [] };
          found.set(session.meta.sessionId, s);
          if (!s.paths.includes(path)) s.paths.push(path);
          seen.sessions.set(harness + SEP + session.meta.sessionId, session.meta.cwd ? basename(session.meta.cwd) : '');
          for (const m of session.messages) {
            if (!m.timestamp) continue;
            const day = dayOf(m.timestamp);
            s.dayIds.set(day, (s.dayIds.get(day) ?? new Set<string>()).add(archiveMessageId(m)));
            if (!s.newest || m.timestamp > s.newest) s.newest = m.timestamp;
          }
        }
        if (!seen.stopped) seen.parsed.add(path);
      }
      for (const s of found.values()) {
        seen.days.set(harness + SEP + s.sessionId, [...s.dayIds.keys()]);
        yield {
          harness: harness as TranscriptFormat, conversationKey: s.sessionId, sessionId: s.sessionId, via: 'file',
          days: [...s.dayIds.keys()], dayIds: Object.fromEntries([...s.dayIds].map(([d, ids]) => [d, [...ids]])), ...(s.newest ? { newest: s.newest } : {}),
          load: () => loadSession(harness as TranscriptFormat, s.sessionId, s.paths, parseOpts),
        };
      }
    },
  }));
}

const conversationKey = (k: string) => k.split(SEP)[0] + SEP + transcriptFullId(k.split(SEP)[1]!);

export interface ImportFilesOpts {
  files: HistoryFileRef[]; from: string; to: string; sourceId: string; now: Date; deadlineAtMs: number; noExtract?: boolean;
  makeContext?: (sourceId: string) => Promise<OperationContext>;
  archive?: Pick<ArchiveRunOpts, 'commitPaths' | 'syncSource' | 'redact'>;
  /** The refusal when the archive turned out to be off under its lock. */
  archiveOff: () => Error;
  /** The refusal when nothing was written and readers failed: its code, the subject of its message and its suggestion. */
  failure: { code: 'setup_history_failed' | 'onboard_import_failed'; subject: string; suggestion: string };
}
export interface ImportOutcome {
  write_mode: ArchiveRunResult['write_mode']; sessions_imported: number; days_written: number; days_unchanged: number; days_accepted: number;
  held: Array<{ harness: string; day: string; code: string }>; errors: Array<{ code: string; harness: string; day?: string }>;
  /** Readers or days the archive itself reported failing (links failures excluded). */
  archive_errors: number; deferred_sessions: number; receipts: string[]; links: LinksEffect; stopped_at_deadline: boolean; lock_retries: number;
  projects: Record<string, string>;
  /** Conversation pages (every part) this import wrote or found unchanged, so a recall check can tell this import's sessions from older ones. */
  slugs: string[];
}

/**
 * Imports exactly these files through the archive's backfill mode. Throws failure.code when nothing was imported and
 * readers failed; a busy archive lock is retried HISTORY_LOCK_RETRIES times inside the deadline.
 */
export async function importFiles(engine: BrainEngine, opts: ImportFilesOpts): Promise<ImportOutcome> {
  const seen: Seen = { sessions: new Map<string, string>(), days: new Map<string, string[]>(), parsed: new Set<string>(), messages: 0, stopped: false };
  let run: ArchiveRunResult;
  let lockRetries = 0;
  const attempt = () => runTranscriptArchive(engine, {
    mode: 'backfill', sourceId: opts.sourceId, from: opts.from, to: opts.to, now: opts.now, readers: boundedReaders(opts.files, opts.deadlineAtMs, seen), deadlineAtMs: opts.deadlineAtMs,
    recheckAudienceEachDay: true, ...(opts.makeContext ? { makeContext: opts.makeContext } : {}), ...opts.archive,
  }).then(r => ({ ok: true as const, r }), (err: unknown) => ({ ok: false as const, err }));
  for (let a = await attempt(); ; a = await attempt()) {
    if (a.ok) { run = a.r; break; }
    const busy = (a.err as { code?: string }).code === 'archive_run_busy';
    if (!busy || lockRetries >= HISTORY_LOCK_RETRIES || Date.now() + 500 >= opts.deadlineAtMs) throw a.err;
    lockRetries++;
    await new Promise(r => setTimeout(r, 500));
  }
  if (!run.enabled) throw opts.archiveOff();
  const imported = new Set<string>();
  const held: ImportOutcome['held'] = [];
  for (const d of run.days) {
    if (d.harness === 'index') continue;
    if (d.status === 'written' || d.status === 'unchanged' || d.status === 'accepted' || d.status === 'kept') imported.add(d.harness + SEP + d.conversation_key_hash);
    if (d.status === 'held') held.push({ harness: d.harness, day: d.day, code: d.code ?? 'held' });
  }
  const settled = new Set(run.days.filter(d => d.harness !== 'index' && SETTLED.has(d.status)).map(d => d.harness + SEP + d.conversation_key_hash + SEP + d.day));
  const deferredDays = new Set(run.deferred_days);
  const ledger = new Map((await readArchiveLedger(engine, run.source_id)).map(e => [e.harness + SEP + e.conversation_key_hash + SEP + e.day, e]));
  let deferred = opts.files.filter(f => !seen.parsed.has(f.path)).length;
  for (const [k, days] of seen.days) {
    const key = conversationKey(k);
    const rest = days.filter(d => d >= run.from && d <= run.to && !settled.has(key + SEP + d));
    if (!rest.length) continue;
    const archived = !rest.some(d => deferredDays.has(d)) && rest.every(d => { const e = ledger.get(key + SEP + d); return !!e?.hash && e.complete && !e.held; });
    if (archived) imported.add(key);
    else deferred++;
  }
  if (imported.size === 0 && run.errors.length) {
    throw opError(opts.failure.code, opts.failure.subject + ' wrote nothing: ' + run.errors.map(e => e.code + ' (' + e.harness + ')').slice(0, 5).join(', ') + '.', opts.failure.suggestion);
  }
  const errors: ImportOutcome['errors'] = run.errors.map(e => ({ code: e.code, harness: e.harness, ...(e.day ? { day: e.day } : {}) }));
  let receipts: string[] = [];
  if (run.accepted) {
    const accepted = new Set(run.days.filter(d => d.status === 'accepted').map(d => d.harness + SEP + d.conversation_key_hash + SEP + d.day));
    receipts = [...new Set([...ledger.values()].filter(e => e.pending && accepted.has(e.harness + SEP + e.conversation_key_hash + SEP + e.day)).flatMap(e => e.pending!.requests))];
  }
  const slugs = [...new Set(run.days.filter(d => d.harness !== 'index' && d.slug && (d.status === 'written' || d.status === 'unchanged' || d.status === 'kept'))
    .flatMap(d => [d.slug!, ...Array.from({ length: Math.max(0, (d.parts ?? 1) - 1) }, (_, i) => d.slug + '-p' + (i + 2))]))];
  const links = await linksEffect(engine, run, opts, errors);
  const projects: Record<string, string> = {};
  for (const [k, project] of seen.sessions) if (project) projects[conversationKey(k).replace(SEP, ':')] = project;
  return {
    write_mode: run.write_mode, sessions_imported: imported.size, days_written: run.written, days_unchanged: run.unchanged, days_accepted: run.accepted,
    held, errors, archive_errors: run.errors.length, deferred_sessions: deferred, receipts, links, stopped_at_deadline: run.stopped_at_deadline === true || seen.stopped,
    lock_retries: lockRetries, projects, slugs,
  };
}

/**
 * The graph for what this import published: the existing stale-extraction derivation over the archive source (one
 * effect per page revision: its watermark). Off for an explicit --no-extract or auto_link off; skipped when nothing
 * was published; pending coordinator writes get no effect until they commit.
 */
async function linksEffect(engine: BrainEngine, run: ArchiveRunResult, opts: ImportFilesOpts, errors: ImportOutcome['errors']): Promise<LinksEffect> {
  const producer: LinksEffect['producer'] = run.write_mode === 'coordinator' ? 'managed_put_page' : run.write_mode === 'repo' ? 'repo_archive_sync' : 'legacy_db_import';
  const pending = run.accepted ? { pending_revisions: run.accepted } : {};
  const fix = { argv: ['gbrain', 'extract', '--stale', '--source-id', run.source_id], consent: [], actor: 'agent', requires_exclusive: false, why: 'Builds the links of the archive pages this import wrote (keyless, no model call).' } as Action;
  if (opts.noExtract) return { status: 'off', producer, reason: 'no_extract', ...pending, fix };
  const { isAutoLinkEnabled } = await import('../link-extraction.ts');
  if (!await isAutoLinkEnabled(engine)) return { status: 'off', producer, reason: 'auto_link_off', ...pending };
  if (run.written === 0) return { status: 'skipped', producer, reason: run.accepted ? 'pending_publication' : 'nothing_published', ...pending };
  const remaining = opts.deadlineAtMs - Date.now();
  if (remaining < 250) return { status: 'deferred', producer, reason: 'budget', ...pending, fix };
  try {
    const { extractStaleFromDB } = await import('../../commands/extract.ts');
    const r = await extractStaleFromDB(engine, { dryRun: false, jsonMode: false, quiet: true, sourceIdFilter: run.source_id, catchUp: false, timeBudgetMs: remaining });
    const ready = r.staleRemaining === 0;
    return { status: ready ? 'ready' : 'deferred', producer, links_created: r.linksCreated, pages: r.pagesProcessed, remaining: r.staleRemaining, ...pending, ...(ready ? {} : { reason: 'budget', fix }) };
  } catch (err) {
    errors.push({ code: 'setup_history_links_failed', harness: '*' });
    return { status: 'failed', producer, reason: (err instanceof Error ? err.message : String(err)).slice(0, 200), ...pending, fix };
  }
}

// The onboarding door: its own preview identity and decision record.

export const ONBOARD_IMPORT_KEY = 'onboarding.propose_import';
export interface OnboardDecision { id: string; preview_id: string; days: number; from: string; to: string; source_id: string; files: HistoryFileRef[]; created_at: string; expires_at: string; consumed_at?: string; dir?: string }
export interface OnboardImportRecord { version: 1; pending?: OnboardDecision; last?: { decision_id?: string; at: string; status: string; sessions_imported: number; from: string; to: string } }
export interface OnboardPreview {
  days: number; from: string; to: string; source_id: string; preview_id: string; sessions: number; bytes: number; dir?: string;
  found: { sessions: number; oversized: number; capped: number }; harnesses: Discovery['per']; files: HistoryFileRef[]; model_calls: 0;
}
export type OnboardImportStatus = 'imported' | 'partial' | 'accepted' | 'nothing_found' | 'consumed' | 'running';
export interface OnboardImportResult extends Omit<ImportOutcome, 'projects' | 'links' | 'write_mode' | 'slugs'> {
  status: OnboardImportStatus; exit: 0 | 10; source_id: string; from: string; to: string; decision_id?: string; links: LinksEffect | null; write_mode?: ArchiveRunResult['write_mode'];
  /** The window and history folder the owner agreed to, for a retry that reads the same sessions. */
  days?: number; dir?: string;
}

const BLOCKER_TEXT: Record<OnboardBlocker, string> = {
  member_bound: 'the brain serves several people (access.serves)',
  team_brain: 'this run reads a mounted brain, not the host brain',
  shared_brain: 'the brain is shared (a team or several enabled members)',
  audience_unproven: 'whether the brain is shared could not be checked',
  archive_off: 'the conversation archive is off on this brain (gbrain transcripts archive on turns it on)',
};

const ineligible = (reason: OnboardBlocker) =>
  opError('onboard_import_ineligible', 'Local agent sessions are imported only into a personal brain with the conversation archive on, and ' + BLOCKER_TEXT[reason] + '; nothing was read or written.',
    reason === 'archive_off' ? 'Turn the archive on with gbrain transcripts archive on. Then run gbrain onboard --propose --import-history.' : 'Propose from what the brain already holds: gbrain propose.', { reason });

/** Why this run may not import the owner's sessions: historyBlocker, a brain that serves several people, or a mounted brain. */
export async function onboardBlocker(engine: BrainEngine, brainId?: string): Promise<OnboardBlocker | null> {
  const reason = await historyBlocker(engine);
  if (reason) return reason;
  if (brainId && brainId !== HOST_BRAIN_ID) return 'team_brain';
  const serves = await readServesPolicy(engine).catch(() => null); // silent-read-ok: an unreadable policy refuses the import (audience_unproven)
  return serves === null ? 'audience_unproven' : serves.several ? 'member_bound' : null;
}

/** Refuses with onboard_import_ineligible unless the brain may import the owner's sessions now. */
export async function requireOnboardImport(engine: BrainEngine, brainId?: string): Promise<void> {
  const reason = await onboardBlocker(engine, brainId);
  if (reason) throw ineligible(reason);
}

async function readRecord(engine: BrainEngine): Promise<{ raw: string | null; record: OnboardImportRecord }> {
  const raw = await engine.getConfig(ONBOARD_IMPORT_KEY);
  try {
    const doc = raw ? JSON.parse(raw) as OnboardImportRecord : null;
    if (doc && doc.version === 1) return { raw, record: doc };
  } catch { /* an unreadable record is replaced by the next write */ }
  return { raw, record: { version: 1 } };
}

/** Compare-and-set on the stored text, so two onboarding runs never lose each other's change. */
async function updateRecord(engine: BrainEngine, change: (r: OnboardImportRecord) => OnboardImportRecord): Promise<OnboardImportRecord> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const { raw, record } = await readRecord(engine);
    const next = change(record);
    const rows = raw === null
      ? await engine.executeRaw('INSERT INTO config (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING RETURNING key', [ONBOARD_IMPORT_KEY, JSON.stringify(next)])
      : await engine.executeRaw('UPDATE config SET value = $1 WHERE key = $2 AND value = $3 RETURNING key', [JSON.stringify(next), ONBOARD_IMPORT_KEY, raw]);
    if (rows.length) return next;
  }
  throw new Error('the onboarding import record kept changing under this run; run it again');
}

/** What an import of the last `days` days would read, into which source. Reads file names and sizes only. */
export async function previewOnboardImport(engine: BrainEngine, opts: { days: number; dir?: string; env?: NodeJS.ProcessEnv; home?: string; now?: Date; deadlineAtMs: number; brainId?: string }): Promise<OnboardPreview> {
  await requireOnboardImport(engine, opts.brainId);
  const days = clampDays(opts.days);
  const { sourceId, from, to } = await windowDays(engine, days, opts.now ?? new Date());
  const includeGuardian = await isCodexGuardianIncluded(engine);
  const found = discover(historyRoots(opts), from, opts.deadlineAtMs, { includeGuardian });
  const files = found.admitted.map(f => ({ harness: f.harness, path: f.path }));
  return {
    days, from, to, source_id: sourceId, preview_id: sha(JSON.stringify(['onboard', sourceId, from, to, files.map(f => f.harness + SEP + f.path)])).slice(0, 16),
    sessions: files.length, bytes: found.bytes, found: { sessions: found.admitted.length, oversized: found.oversized, capped: found.capped }, harnesses: found.per, files, model_calls: 0,
    ...(opts.dir ? { dir: opts.dir } : {}),
  };
}

/** Stores the preview as the one pending onboarding decision (replacing an unconsumed one). */
export async function offerOnboardImport(engine: BrainEngine, preview: OnboardPreview, now = new Date()): Promise<OnboardDecision> {
  const decision: OnboardDecision = {
    id: randomUUID().slice(0, 13), preview_id: preview.preview_id, days: preview.days, from: preview.from, to: preview.to, source_id: preview.source_id,
    files: preview.files, created_at: now.toISOString(), expires_at: new Date(now.getTime() + HISTORY_DECISION_TTL_MS).toISOString(),
    ...(preview.dir ? { dir: preview.dir } : {}),
  };
  await updateRecord(engine, r => ({ ...r, pending: decision }));
  return decision;
}

/**
 * Consumes a pending decision once; an answered one returns its record, one another run is still importing says so
 * (until it expires), and an expired or unknown id is refused.
 */
async function claim(engine: BrainEngine, id: string, now: Date, sourceId: string): Promise<{ decision: OnboardDecision } | { consumed: OnboardImportRecord['last'] } | { running: true }> {
  let out: { decision: OnboardDecision } | { consumed: OnboardImportRecord['last'] } | { running: true } | null = null;
  await updateRecord(engine, r => {
    if (r.last?.decision_id === id) { out = { consumed: r.last }; return r; }
    if (r.pending?.id === id && r.pending.consumed_at && Date.parse(r.pending.expires_at) > now.getTime()) { out = { running: true }; return r; }
    if (r.pending?.id !== id) {
      throw opError('onboard_import_decision_unavailable', 'No pending session import decision ' + id + ' exists on this brain (a newer preview replaced it); nothing was imported.',
        'Run gbrain onboard --propose to preview the import again.');
    }
    if (Date.parse(r.pending.expires_at) <= now.getTime()) {
      throw opError('onboard_import_decision_expired', 'Session import decision ' + id + ' expired at ' + r.pending.expires_at + '; nothing was imported.', 'Run gbrain onboard --propose to preview the import again.');
    }
    if (r.pending.source_id !== sourceId) {
      throw opError('onboard_import_decision_unavailable', 'Session import decision ' + id + " was made for the archive source '" + r.pending.source_id + "', which is no longer the archive source; nothing was imported.",
        'Run gbrain onboard --propose to preview the import again.');
    }
    out = { decision: r.pending };
    return { ...r, pending: { ...r.pending, consumed_at: now.toISOString() } };
  });
  return out!;
}

/** Imports an answered decision (its exact files) or, with the owner's --import-history, a preview made in this run. */
export async function runOnboardImport(engine: BrainEngine, opts: {
  decisionId?: string; preview?: OnboardPreview; deadlineAtMs: number; now?: Date; noExtract?: boolean; brainId?: string;
  makeContext?: (sourceId: string) => Promise<OperationContext>; archive?: ImportFilesOpts['archive'];
}): Promise<OnboardImportResult> {
  const now = opts.now ?? new Date();
  await requireOnboardImport(engine, opts.brainId);
  const sourceId = await configuredSource(engine);
  let files: HistoryFileRef[];
  let window: { from: string; to: string };
  let agreed: { days: number; dir?: string };
  let decisionId: string | undefined;
  if (opts.decisionId) {
    const c = await claim(engine, opts.decisionId, now, sourceId);
    if ('running' in c) return { ...emptyOutcome(), status: 'running', exit: 10, source_id: sourceId, from: '', to: '', decision_id: opts.decisionId, links: null };
    if ('consumed' in c) return { ...emptyOutcome(), status: 'consumed', exit: 0, source_id: sourceId, from: c.consumed?.from ?? '', to: c.consumed?.to ?? '', decision_id: opts.decisionId, sessions_imported: c.consumed?.sessions_imported ?? 0, links: null };
    files = c.decision.files.filter(f => { try { return lstatSync(f.path).isFile(); } catch { return false; } });
    if (c.decision.files.length && !files.length) {
      await updateRecord(engine, rec => rec.pending?.id === c.decision.id ? { ...rec, pending: undefined } : rec);
      throw opError('onboard_import_decision_unavailable', 'The ' + c.decision.files.length + ' session file(s) decision ' + c.decision.id + ' previewed are no longer on disk; nothing was imported.', 'Run gbrain onboard --propose to preview the import again.');
    }
    window = { from: c.decision.from, to: c.decision.to };
    agreed = { days: c.decision.days, ...(c.decision.dir ? { dir: c.decision.dir } : {}) };
    decisionId = c.decision.id;
  } else {
    files = opts.preview!.files;
    window = { from: opts.preview!.from, to: opts.preview!.to };
    agreed = { days: opts.preview!.days, ...(opts.preview!.dir ? { dir: opts.preview!.dir } : {}) };
  }
  const base = { exit: 0 as const, source_id: sourceId, ...window, ...agreed, ...(decisionId ? { decision_id: decisionId } : {}) };
  if (!files.length) return finish({ ...emptyOutcome(), ...base, status: 'nothing_found', links: null });
  try {
    const r = await importFiles(engine, {
      files, ...window, sourceId, now, deadlineAtMs: opts.deadlineAtMs, noExtract: opts.noExtract, makeContext: opts.makeContext, archive: opts.archive,
      archiveOff: () => ineligible('archive_off'),
      failure: { code: 'onboard_import_failed', subject: 'The session import', suggestion: 'Run gbrain transcripts archive status for each reader\'s error, then run gbrain onboard --propose --import-history again.' },
    });
    const { projects: _projects, slugs: _slugs, ...outcome } = r;
    const status: OnboardImportStatus = r.days_accepted ? 'accepted' : r.stopped_at_deadline || r.deferred_sessions > 0 || r.archive_errors ? 'partial' : r.sessions_imported ? 'imported' : 'nothing_found';
    return finish({ ...outcome, ...base, status, exit: r.days_accepted ? 10 : 0 });
  } catch (err) {
    if (decisionId) await updateRecord(engine, rec => rec.pending?.id === decisionId ? { ...rec, pending: { ...rec.pending, consumed_at: undefined } } : rec).catch(() => { throw err; });
    throw err;
  }

  async function finish(result: OnboardImportResult): Promise<OnboardImportResult> {
    await updateRecord(engine, rec => ({ ...rec, last: { ...(result.decision_id ? { decision_id: result.decision_id } : {}), at: new Date().toISOString(), status: result.status, sessions_imported: result.sessions_imported, from: result.from, to: result.to } }));
    return result;
  }
}

const emptyOutcome = (): Omit<ImportOutcome, 'projects' | 'links' | 'write_mode' | 'slugs'> => ({
  sessions_imported: 0, days_written: 0, days_unchanged: 0, days_accepted: 0, held: [], errors: [], archive_errors: 0, deferred_sessions: 0, receipts: [], stopped_at_deadline: false, lock_retries: 0,
});
