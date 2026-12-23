/**
 * #6650 (L3): the read-time classification of a terminal write request that did not commit, so an operator sees what a
 * pile of failed, conflicted and cancelled receipts means and what clears it, without a persisted fix or a new table.
 *
 * `classifyTerminal(row)` reads only what survives receipt compaction (`compactWriteReceipts` nulls the intent and the
 * message): `error_code`, `error_detail` (its `origin`, `reason` and `cause`), `operation`, `state`, `recovery`,
 * `blocked_reason` and `compacted`. Every maintenance kind is stored as `submit_job`, so the intent's kind is used only
 * when it is still there (the legacy knock-on texts need it, as `isSyncKnockOn` does). Codes that cover several causes
 * (`source_changed`, `storage_error`) are routed by their recorded origin or reason; when a legacy receipt carries
 * neither, the verdict is `diagnosis_required` with a read-only inspection, never a guessed fix.
 *
 * The verdict speaks the vocabulary of `gbrain sync status` (`class` / `safe_actions` / `needs_human` / `escalate`,
 * `sync-fault-class.ts`) plus an `Action` whose `verify` is read-only. It classifies history only: whether a row blocks
 * something right now (a checkpoint blocker, a recovery record holding its root) is decided by the reader
 * (`terminal-failures.ts`) from PR A's `checkpoint_blockers` and the head blocker's `request_recovery`, never here.
 *
 * `supersessionSql` is the one rule for "a later request on the same page made this one moot", extracted from
 * `gbrain repair failed-writes` (`disposition`), which uses it unchanged; `terminal-failures.ts` uses it to label a
 * row `superseded` / `already_written` / `duplicate`, and anything without that evidence stays `unknown`.
 */
import type { Action } from '../agent-output.ts';
import { CODES } from '../error-registry.ts';
import { compareVersions } from '../migration-ledger.ts';
import { classifySyncFault, SYNC_FAULT_TABLE, type SyncFaultClass, type SyncSafeAction } from './sync-fault-class.ts';
import { isSyncKnockOn, knockOnRoot, SYNC_CURSOR_FENCE_ORIGIN, SYNC_KNOCK_ON_ORIGIN, cursorFenceCause, syncKnockOnSql } from './sync-knock-on.ts';
import { writeFailureDiagnostic } from './verb-errors.ts';
import { publicCategory, type PublicCategory } from './public-category.ts';
import { ownerMarkerRestoreFix } from './owner-marker.ts';
import { GRANDFATHER_RETIRED } from './publication-failure.ts';
import { FILE_DRIFT_APPLY_STEP } from './sync-holds.ts';

export type TerminalCategory =
  | 'recovery_pending' | 'recovery_blocked'
  | 'knock_on' | 'run_replaced' | 'outside_fence'
  | 'operator_cancelled' | 'caller_conflict' | 'file_conflict' | 'canonical_file_missing' | 'fence_unrenderable'
  | 'writer_guard' | 'database_refusal' | 'owner_exception' | 'legacy_publication_refusal'
  | 'sync_fault' | 'transport' | 'caller_refusal' | 'gbrain_defect' | 'diagnosis_required'
  // #6904: the write met a missing relation or column (42P01 / 42703); the schema is behind this build or lost a table.
  | 'schema_missing'
  // #7837: a request for a write gbrain retired (the v0.13.1 grandfather, #7814) that an older build queued; nothing to do.
  | 'retired_operation';

/** The receipt columns the classifier reads; every one but `intent_kind` and `error_message` survives compaction. */
export interface TerminalInput {
  request_id?: string;
  source_id: string;
  slug: string;
  operation: string;
  state: string;
  error_code: string | null;
  error_detail?: object | null;
  recovery: unknown;
  blocked_reason: string | null;
  compacted: boolean;
  publication_started?: boolean | null;
  /** The build that ran the failed attempt (`error_detail.attempt.consumer_version`), else the admitting build. */
  build?: string | null;
  /** Nulled by compaction; used only for the legacy knock-on texts and the message-routed diagnostics. */
  intent_kind?: string | null;
  error_message?: string | null;
  /** A reader that computed `terminalKnockOnSql` passes its answer, so the SQL twin and this verdict cannot disagree. */
  knock_on?: boolean;
  /**
   * #6904: whether the brain's schema is behind this build now (`readSchemaBehind`), which picks a `schema_missing` verdict's
   * fix: apply-migrations when behind, the missing-tables check when at head. Absent or null: unknown, the fix is a doctor read.
   */
  schema_behind?: boolean | null;
}

export interface TerminalVerdict {
  category: TerminalCategory;
  /** #6712 PR 2: the closed public vocabulary beside `category` (`public-category.ts`); total. */
  public_category: PublicCategory;
  /** The code the verdict is keyed on: the row's `error_code`, or the refinement its origin names. */
  code: string;
  origin: string | null;
  class: SyncFaultClass;
  safe_actions: SyncSafeAction[];
  needs_human: boolean;
  human_reason?: string;
  escalate: string;
  /** A gbrain defect class: doctor warns on an unresolved one whatever the trend. */
  defect: boolean;
  /** The release that fixed this class, when one did; a row from an older build is historical. */
  fixed_in: string | null;
  historical: boolean;
  /** The request a knock-on waited on, when its canceller recorded it. */
  root_request_id?: string;
  action: Action;
}

/** #6650: classes a release fixed. A row written by an older build is history: it does not warn. */
export const TERMINAL_FIXED_IN = {
  // #6643: the run re-freezes its own knock-ons and the checkpoint no longer waits on them.
  knock_on: '0.60.216.0',
  // #5974/#5982: a guard P0001 is classified (writer_coordinator_required, origin database_guard) and the misread is fixed;
  // an unclassified "Publication failed (P0001)" receipt can only come from an older build.
  legacy_publication_refusal: '0.60.40.0',
  // #6657: a refused fact-fence adoption is no longer resubmitted every cycle and keeps its metadata.
  fence_unrenderable: '0.60.218.0',
  // #7814: the v0.13.1 grandfather writes nothing; a queued managed_grandfather request only an older build admitted ends refused.
  retired_operation: '0.60.479.0',
} as const satisfies Partial<Record<TerminalCategory, string>>;

/** The connection-loss texts `classifySyncFault` reads as `connection_lost`; POSIX-compatible, so readers match it in SQL (`~*`). */
export const CONNECTION_MESSAGE_PATTERN = 'ECONN|ETIMEDOUT|EPIPE|connection.*closed|CONNECTION_ENDED';
/** The prefix of an unclassified database refusal written before #5974. */
export const LEGACY_PUBLICATION_PREFIX = 'Publication failed (P0001)';

const DEFECTS = new Set<TerminalCategory>(['outside_fence', 'writer_guard', 'database_refusal', 'owner_exception', 'gbrain_defect', 'fence_unrenderable']);
const FAULT_CODES = new Set(SYNC_FAULT_TABLE.map(rule => rule.code));
const escalateOf = (code: string) => SYNC_FAULT_TABLE.find(rule => rule.code === code)?.escalate ?? 'always';

const statusArgv = (sourceId: string) => ['gbrain', 'sources', 'writer', 'status', '--source', sourceId, '--json'];
const failuresArgv = (sourceId: string) => ['gbrain', 'sources', 'writer', 'failures', sourceId, '--json'];
/** The read-only drill-down an operator re-runs to see the class clear. */
export function terminalVerifyArgv(sourceId: string): string[] { return failuresArgv(sourceId); }
/** The per-receipt read-only inspection (the receipt with its diagnosis). */
export function terminalInspectArgv(requestId: string): string[] { return ['gbrain', 'write-request', requestId, '--json']; }

function syncRetry(sourceId: string, why: string): Action {
  return { argv: ['gbrain', 'sync', '--source', sourceId, '--no-pull', '--json'], consent: [], actor: 'agent', requires_exclusive: false, why,
    verify: { argv: ['gbrain', 'sync', 'status', '--source', sourceId, '--json'] }, docs: 'docs/guides/sync-unblock-runbook.md' };
}
function inspect(sourceId: string, why: string, userMessage?: string): Action {
  return { argv: statusArgv(sourceId), consent: [], actor: userMessage ? 'host_admin' : 'agent', requires_exclusive: false, why,
    ...(userMessage ? { user_message: userMessage } : {}), verify: { argv: failuresArgv(sourceId) }, docs: 'docs/guides/troubleshooting.md#terminal-write-failures' };
}

/**
 * #6712 PR 2 (L4): the file-drift preview over every page still drifted since `since` (a concrete instant, never an age),
 * the fix of a group of drift conflicts on several pages; a single page keeps its `--slug` preview.
 */
export function driftSinceAction(sourceId: string, since: string): Action {
  return { argv: ['gbrain', 'repair', 'file-drift', '--source', sourceId, '--all-drifted', '--since', since, '--prefer', 'database'], consent: [], actor: 'agent', requires_exclusive: false,
    why: `Previews keeping the database copy of every page still drifted since ${since} and writes nothing (it refuses a mix of drift classes and names --class for each); --prefer file previews importing the files instead. Decide with the user. ${FILE_DRIFT_APPLY_STEP}`,
    verify: { argv: failuresArgv(sourceId) }, docs: 'docs/guides/write-refusals.md#file_database_drift' };
}

function build(input: TerminalInput): string | null {
  const attempt = (input.error_detail as { attempt?: { consumer_version?: unknown } } | null | undefined)?.attempt?.consumer_version;
  const value = typeof attempt === 'string' ? attempt : input.build ?? null;
  return value && /^\d+\.\d+\.\d+(\.\d+)?$/.test(value) ? value : null;
}
function stringField(detail: Record<string, unknown> | null | undefined, key: string): string | null {
  const value = detail?.[key];
  return typeof value === 'string' ? value : null;
}

type Partial_ = Omit<TerminalVerdict, 'defect' | 'fixed_in' | 'historical' | 'escalate' | 'public_category'> & { escalate?: string };

/** The read-time verdict for one terminal receipt that did not commit; null for a committed receipt with no recovery record. */
export function classifyTerminal(input: TerminalInput): TerminalVerdict | null {
  if (input.state === 'committed' && !input.recovery) return null;
  const verdict = route(input);
  const fixedIn = (TERMINAL_FIXED_IN as Partial<Record<TerminalCategory, string>>)[verdict.category] ?? null;
  const ran = build(input);
  const historical = fixedIn !== null && (verdict.category === 'legacy_publication_refusal' || verdict.category === 'retired_operation' || (ran !== null && compareVersions(ran, fixedIn) < 0));
  return { ...verdict, public_category: publicCategory(verdict), escalate: verdict.escalate ?? escalateOf(verdict.code), defect: DEFECTS.has(verdict.category), fixed_in: fixedIn, historical };
}

function fromTable(category: TerminalCategory, code: string, origin: string | null, action: Action, detail?: string | null, message?: string | null): Partial_ {
  const v = classifySyncFault({ code, detail, message });
  return { category, code: detail && FAULT_CODES.has(detail) ? detail : code, origin, class: v.class, safe_actions: v.safe_actions, needs_human: v.needs_human,
    ...(v.human_reason ? { human_reason: v.human_reason } : {}), action };
}

function diagnosis(input: TerminalInput, code: string, origin: string | null, why: string): Partial_ {
  return { category: 'diagnosis_required', code, origin, class: 'systemic', safe_actions: ['none'], needs_human: true,
    human_reason: `${why} The receipt does not record enough to name a fix; inspect it and the writer before acting.`,
    escalate: 'always: a person reads the writer status and the receipt',
    action: inspect(input.source_id, `${why} Writer status and the receipt are read-only; nothing is guessed.`) };
}

function route(input: TerminalInput): Partial_ {
  const code = input.error_code ?? 'unknown';
  const detail = (input.error_detail ?? null) as Record<string, unknown> | null;
  const origin = stringField(detail, 'origin');
  const reason = stringField(detail, 'reason');
  const source = input.source_id;
  if (input.recovery) {
    const blocked = input.blocked_reason === 'unexpected_staging_bytes' || input.blocked_reason === 'unexpected_file_bytes';
    return blocked
      ? { category: 'recovery_blocked', code: 'recovery_required', origin, class: 'systemic', safe_actions: ['none'], needs_human: true,
        human_reason: `The publication recovery record of this request is blocked (${input.blocked_reason}): a file it staged or published changed outside gbrain, so its root stays held until a person inspects the bytes.`,
        escalate: 'always: the bytes on disk differ from what the recovery record expects',
        action: inspect(source, 'Writer status names the held root and the recovery record, read-only.', `Inspect the file named by gbrain sources writer status --source ${source} --json on the brain host; restore the expected bytes or report it.`) }
      : { category: 'recovery_pending', code: 'recovery_required', origin, class: 'systemic', safe_actions: ['retry'], needs_human: false,
        escalate: 'the record is still there after an owner pass (writer status then names a blocked_reason)',
        action: { argv: ['gbrain', 'sync', '--source', source, '--no-pull', '--json'], consent: [], actor: 'agent', requires_exclusive: false,
          why: 'This request holds a publication recovery record, which holds every queued write on its root (head blocker request_recovery). An owner pass on this host '
            + 'finishes it: the sync starts one, cleans the staged files and clears the record (a gbrain serve that owns the root does the same).',
          verify: { argv: failuresArgv(source) }, docs: 'docs/guides/troubleshooting.md#terminal-write-failures' } };
  }
  const knockOn = input.knock_on ?? knockOnSafe(input);
  if (knockOn) {
    const root = knockOnRoot({ error_detail: detail });
    return { ...fromTable('knock_on', code, origin, syncRetry(source, `This page only waited on another page of the same sync${root ? ` (request ${root})` : ''}; a sync re-freezes it under a fresh request.`), 'knock_on'),
      ...(root ? { root_request_id: root } : {}) };
  }
  if (code === 'fence_unrenderable' && origin === null) {
    return { category: 'fence_unrenderable', code, origin, class: 'page', safe_actions: ['none'], needs_human: true,
      human_reason: 'The fact-fence adoption planner produced a fence that does not read back as its facts: a gbrain planning defect to report with the page slug and version.',
      escalate: 'always: a build with the adoption fix wrote it',
      action: { argv: ['gbrain', 'doctor', '--only', 'fence_integrity', '--json'], consent: [], actor: 'agent', requires_exclusive: false,
        why: 'A legacy fact row was not adopted into its page\'s facts fence; the row stays active and searchable. Doctor fence_integrity lists the pages and reason classes, read-only.',
        verify: { argv: failuresArgv(source) }, docs: 'docs/guides/write-refusals.md#fence_unrenderable' } };
  }
  if (origin === SYNC_CURSOR_FENCE_ORIGIN) {
    const cause = cursorFenceCause(detail);
    if (cause === 'outside_fence') return fromTable('outside_fence', code, origin, inspect(source, 'A sync request published outside the cursor that admitted it; writer status and sync status list the drains, read-only.',
      `Stop the extra drain of source ${source} (gbrain autopilot pause), then report the fence snapshot gbrain sync status --source ${source} --json shows.`), 'outside_fence');
    if (cause === 'run_replaced') return fromTable('run_replaced', code, origin, syncRetry(source, 'Another run of the source replaced this one and covers its pages; the current sync finishes the source.'), 'run_replaced');
  }
  if (code === 'cancelled' && input.state === 'cancelled') {
    return { category: 'operator_cancelled', code, origin, class: 'page', safe_actions: ['none'], needs_human: false,
      escalate: 'never: a caller or operator cancelled it before publication',
      action: { argv: terminalInspectArgv(input.request_id ?? '<request_id>'), consent: [], actor: 'agent', requires_exclusive: false,
        why: 'Cancelled before publication by its caller or an operator; nothing was written. The receipt is read-only history.' } };
  }
  if (code === 'writer_coordinator_required' && origin === 'database_guard') {
    return { category: 'writer_guard', code, origin, class: 'systemic', safe_actions: ['none'], needs_human: true,
      human_reason: 'The managed-writer database guard refused the write: a gbrain defect, a schema change by another tool, or two gbrain builds sharing the database.',
      escalate: 'always', action: { ...inspect(source, 'Writer status --probe names the table, operation, guard branch and executing build of each refusal, read-only.',
        'Read recent_failures[].error_detail from gbrain sources writer status --probe --json on the brain host, check doctor managed_guard_schema_drift, then retry the write with a new request id (gbrain repair failed-writes replays caller writes).'),
      argv: ['gbrain', 'sources', 'writer', 'status', '--source', source, '--probe', '--json'] } };
  }
  // #6904: a missing relation or column, classified at publication, or recorded as an owner exception by an older build (its errno).
  if (reason === 'schema_missing' || (origin === 'owner_exception' && ['42P01', '42703'].includes(stringField(detail, 'errno') ?? ''))) {
    return schemaMissingVerdict(input, code, origin, stringField(detail, 'missing'));
  }
  if (origin === 'owner_exception') {
    return { category: 'owner_exception', code, origin, class: 'systemic', safe_actions: ['upgrade'], needs_human: true,
      human_reason: 'The owner raised an unexpected exception while running this write: a gbrain defect.',
      escalate: 'always: report the error class and frame writer status shows',
      action: inspect(source, 'Writer status names the error class, errno, frame and the build that ran the attempt, read-only.',
        'Report the owner exception (gbrain sources writer status --json on the brain host names it) with the gbrain version; upgrade when a fix ships.') };
  }
  if (code === 'storage_error' || code === 'writer_coordinator_required') {
    if (reason === 'graduation_in_progress') return fromTable('transport', code, origin, syncRetry(source, 'The engine-graduation fence refused writes while the brain moved; retry once gbrain migrate --status --json reports it finished.'), 'graduation_in_progress');
    if (reason === 'attribution_unclassified_table' || reason === 'trust_unclassified_table') {
      return { category: 'database_refusal', code, origin, class: 'systemic', safe_actions: ['upgrade'], needs_human: true,
        human_reason: `A gbrain stamp trigger met a table it is not built for (${reason}): two gbrain builds share this database.`, escalate: 'always',
        action: inspect(source, 'Writer status lists the admitter and consumer build of each host, read-only.', 'Upgrade every gbrain process that shares this database to one release, restart them, then retry the write.') };
    }
    if (origin === 'database_trigger' || origin === 'database' || origin === 'database_guard') {
      return diagnosis(input, code, origin, `A database trigger refused the write (${stringField(detail, 'raiser') ?? 'unnamed raiser'}${reason ? `, reason ${reason}` : ''}).`);
    }
    if (!detail && input.error_message?.startsWith(LEGACY_PUBLICATION_PREFIX)) {
      return { category: 'legacy_publication_refusal', code, origin: null, class: 'systemic', safe_actions: ['none'], needs_human: false,
        escalate: 'never: only builds before refusals were classified wrote this receipt',
        action: { argv: ['gbrain', 'repair', 'failed-writes', '--source', source], consent: [], actor: 'agent', requires_exclusive: false,
          why: 'A database refusal recorded before refusals were classified (and before the writer-guard misread was fixed). The read-only preview lists caller writes it can replay.',
          verify: { argv: failuresArgv(source) }, docs: 'docs/guides/repair.md#failed-writes' } };
    }
    if (input.error_message && new RegExp(CONNECTION_MESSAGE_PATTERN, 'i').test(input.error_message)) {
      return fromTable('transport', code, origin, syncRetry(source, 'The database connection dropped during the write; nothing was committed.'), 'connection_lost', input.error_message);
    }
    return diagnosis(input, code, origin, `The write ended ${code} with no recorded origin${input.compacted ? ' (its receipt was compacted)' : ''}.`);
  }
  if (code === 'source_changed') {
    const known = stringField(detail, 'reason') ?? origin ?? (input.error_message ? writeFailureDiagnostic(code, input.error_message).reason : null);
    if (!known || known === 'source_changed') return diagnosis(input, code, origin, `The write was refused source_changed with no recorded cause${input.compacted ? ' (its receipt was compacted)' : ''}.`);
    // #6712 PR 2 (L4): the recorded reason picks the exit; the verdict text is the fault table's row for it.
    const row = (key: string) => { const v = classifySyncFault({ code, detail: key }); return { class: v.class, safe_actions: v.safe_actions, needs_human: v.needs_human, human_reason: v.human_reason, escalate: escalateOf(key) }; };
    if (known === 'uncommitted_local_edit') {
      return { category: 'file_conflict', code, origin: 'uncommitted_local_edit', class: 'page', safe_actions: ['retry'], needs_human: false,
        escalate: 'the file stays uncommitted past the edit window (decide whether to commit or reconcile)',
        action: { argv: ['gbrain', 'repair', 'file-drift', '--source', source, '--slug', input.slug, '--prefer', 'database'], consent: [], actor: 'agent', requires_exclusive: false,
          why: `The canonical file of ${input.slug} held an uncommitted local edit when this write ran. Commit or finish editing the file and retry with a new request id, or preview reconciliation first.`,
          verify: { argv: failuresArgv(source) }, docs: 'docs/guides/write-refusals.md#uncommitted_local_edit' } };
    }
    if (known === 'sync_held') {
      return { category: 'file_conflict', code, origin: 'sync_held', class: 'page', safe_actions: ['repair'], needs_human: true,
        human_reason: 'Sync holds this canonical file because it cannot be imported; repair the held file on the brain host before resubmitting.',
        escalate: 'always: a held file stays read-only until repaired',
        action: { argv: ['gbrain', 'sources', 'retry-held', source, '--json'], consent: [], actor: 'host_admin', requires_exclusive: false,
          why: `Sync holds the canonical file of ${input.slug}; inspect and repair the held file on the brain host, then resubmit with a new request id.`,
          verify: { argv: failuresArgv(source) }, docs: 'docs/guides/repair.md#held-files' } };
    }
    if (known === 'file_database_drift' || known === 'canonical_path_occupied' || known === 'unbound_source') {
      return { category: 'file_conflict', code, origin: origin ?? known, ...row('file_database_drift'),
        action: { argv: ['gbrain', 'repair', 'file-drift', '--source', source, '--slug', input.slug, '--prefer', 'database'], consent: [], actor: 'agent', requires_exclusive: false,
          why: `Previews keeping the database copy of ${input.slug} and rewriting its file, and writes nothing; --prefer file previews importing the file instead. Decide with the user. ${FILE_DRIFT_APPLY_STEP} Then resubmit the write with a new request id.`,
          verify: { argv: failuresArgv(source) }, docs: 'docs/guides/write-refusals.md#file_database_drift' } };
    }
    if (known === 'canonical_file_missing') {
      return { category: 'canonical_file_missing', code, origin: origin ?? known, ...row('canonical_file_missing'),
        action: { argv: ['gbrain', 'repair', 'ghost-pages', '--source', source], consent: [], actor: 'agent', requires_exclusive: false,
          why: `Previews the live pages whose canonical file is missing and writes nothing; apply only after the user agrees, or restore the file and sync. To keep ${input.slug} and only narrow who reads it, with no file written, preview a page rule instead: gbrain access rule add --slug ${input.slug} --readers <member> --source ${source} (writes nothing without --yes).`,
          verify: { argv: failuresArgv(source) }, docs: 'docs/guides/write-refusals.md#canonical_file_missing' } };
    }
    if (known === 'source_binding_changed' || known === 'unsafe_file_target') {
      const v = row(known);
      return { category: 'diagnosis_required', code, origin: known, ...v,
        action: inspect(source, `The write was refused source_changed (${known}). Writer status shows the source binding and its checkout, read-only.`, v.human_reason) };
    }
    return fromTable('sync_fault', code, origin ?? known, syncRetry(source, `The file changed under the write (${known}); a sync imports the current bytes.`), known === 'pinned_git_worktree_conflict' ? known : 'source_changed');
  }
  // #6834: a checkpoint or fact-batch completion receipt names a bookkeeping slug, never a page; reading it finds nothing.
  // A compacted receipt keeps no intent kind; its operation and slug still identify the bookkeeping request.
  const bookkeeping = (kind: string, operation: string, slug: string) => input.slug === slug && (input.intent_kind ? input.intent_kind === kind : input.operation === operation);
  if (code === 'revision_conflict' && bookkeeping('managed_sync_checkpoint', 'submit_job', '__managed_sync_checkpoint__')) {
    return { category: 'caller_conflict', code, origin, class: 'systemic', safe_actions: ['retry'], needs_human: false, escalate: escalateOf(code),
      action: { argv: ['gbrain', 'sync', 'status', '--source', source, '--json'], consent: [], actor: 'agent', requires_exclusive: false,
        why: 'A sync checkpoint was refused (__managed_sync_checkpoint__ is bookkeeping, not a page). Sync status names the step that finishes or retires its run, read-only; a later checkpoint of the source supersedes this receipt.',
        verify: { argv: failuresArgv(source) }, docs: 'docs/guides/repair.md#managed-sync-orphans' } };
  }
  if (code === 'revision_conflict' && bookkeeping('managed_facts_complete', 'extract_facts', '__managed_facts_complete__')) {
    return { category: 'caller_conflict', code, origin, class: 'systemic', safe_actions: ['none'], needs_human: false, escalate: 'never: the batch\'s committed facts stay',
      action: { argv: terminalInspectArgv(input.request_id ?? '<request_id>'), consent: [], actor: 'agent', requires_exclusive: false,
        why: 'A fact-extraction batch was not recorded complete because some of its per-entity requests did not commit (__managed_facts_complete__ is bookkeeping, not a page). The receipt is read-only history; run the extraction again only if facts are still missing.',
        verify: { argv: failuresArgv(source) } } };
  }
  if (code === 'revision_conflict' && (origin === GRANDFATHER_RETIRED || input.intent_kind === 'managed_grandfather')) {
    return { category: 'retired_operation', code, origin, class: 'page', safe_actions: ['none'], needs_human: false,
      escalate: 'never: the page was left unchanged and nothing retries it',
      action: { argv: terminalInspectArgv(input.request_id ?? '<request_id>'), consent: [], actor: 'agent', requires_exclusive: false,
        why: 'Retired grandfather, nothing to do: an older gbrain queued the v0.13.1 validate: false stamp for this page, and upgrades no longer rewrite pages (#7814), so the request ended without writing. Do not resubmit it; the receipt is read-only history.' } };
  }
  if (code === 'revision_conflict' || code === 'page_identity_changed') {
    return { category: 'caller_conflict', code, origin, class: 'page', safe_actions: ['retry'], needs_human: false, escalate: escalateOf(code),
      action: { argv: ['gbrain', 'get', '--source', source, '--', input.slug], consent: [], actor: 'agent', requires_exclusive: false,
        why: 'The page changed after the caller read it. Read the current revision and resubmit against it with a new request id.',
        verify: { argv: failuresArgv(source) } } };
  }
  if (code === 'owner_retired') return { category: 'caller_refusal', code, origin, class: 'page', safe_actions: ['none'], needs_human: true,
    human_reason: 'The machine that owned this write was retired before the write finished. gbrain repair failed-writes lists it with its content and resubmits it when that is safe.', escalate: 'never: the write is kept',
    action: { argv: ['gbrain', 'repair', 'failed-writes', '--source', source, '--json'], consent: [], actor: 'agent', requires_exclusive: false,
      why: 'Previews which writes of the retired machine can be resubmitted and lists the rest with their content.', verify: { argv: failuresArgv(source) }, docs: 'docs/guides/repair.md#failed-writes' } };
  if (code === 'owner_marker_missing') return fromTable('sync_fault', code, origin, ownerMarkerRestoreFix(source));
  if (FAULT_CODES.has(code)) {
    const verdict = fromTable('sync_fault', code, origin, faultAction(code, input), null, input.error_message);
    // #7646: a fault no sync and no caller retries offers only the read-only inspect, so its safe actions say so too.
    return inspectOnlyFault(code, input) ? { ...verdict, safe_actions: ['none'] } : verdict;
  }
  const entry = (CODES as Record<string, { class: string } | undefined>)[code];
  if (!entry) return diagnosis(input, code, origin, `The write ended with code ${code}, which this build does not know.`);
  if (entry.class === 'server') {
    return { category: 'gbrain_defect', code, origin, class: 'systemic', safe_actions: ['upgrade'], needs_human: true,
      human_reason: `The write ended ${code}, a server-side fault in gbrain.`, escalate: 'always',
      action: inspect(source, 'Writer status names the build that ran the attempt, read-only.', `Report the ${code} receipt with the gbrain version (gbrain errors ${code} explains it); upgrade when a fix ships.`) };
  }
  if (entry.class === 'retryable' || entry.class === 'unavailable') {
    return { category: 'transport', code, origin, class: 'connection', safe_actions: ['retry'], needs_human: false, escalate: 'the same code after a rerun',
      action: { argv: terminalInspectArgv(input.request_id ?? '<request_id>'), consent: [], actor: 'agent', requires_exclusive: false,
        why: `A transient refusal (${code}); the caller resubmits with a new request id. The receipt is read-only.`, verify: { argv: failuresArgv(source) } } };
  }
  return { category: 'caller_refusal', code, origin, class: 'page', safe_actions: ['none'], needs_human: entry.class !== 'caller',
    ...(entry.class !== 'caller' ? { human_reason: `The write was refused ${code} (${entry.class}); gbrain errors ${code} names who acts.` } : {}),
    escalate: 'never: the caller saw the refusal and its fix',
    action: { argv: terminalInspectArgv(input.request_id ?? '<request_id>'), consent: [], actor: 'agent', requires_exclusive: false,
      why: `The caller's write was refused ${code} and the caller saw why; the receipt carries the diagnosis, read-only.`, verify: { argv: failuresArgv(source) } } };
}

/** #6904: the schema-missing verdict; the fix depends on whether the schema is behind this build right now. */
function schemaMissingVerdict(input: TerminalInput, code: string, origin: string | null, missing: string | null): Partial_ {
  const what = missing ? `the ${missing} relation or column` : 'a relation or column';
  const verify = { argv: ['gbrain', 'doctor', '--json'] };
  const base = { category: 'schema_missing' as const, code, origin, class: 'systemic' as const };
  if (input.schema_behind === true) {
    return { ...base, safe_actions: ['migrate'], needs_human: false, escalate: 'the schema is still behind after gbrain apply-migrations --yes (doctor schema_version names the failing migration)',
      action: { argv: ['gbrain', 'apply-migrations', '--yes'], consent: [], actor: 'agent', requires_exclusive: true,
        why: `The write needed ${what}, which a pending migration adds: the brain schema is behind this gbrain build. Apply the migrations as the database role that owns the gbrain tables, then resubmit the write with a new request id.`,
        verify, docs: 'docs/guides/write-refusals.md#schema_behind' } };
  }
  if (input.schema_behind === false) {
    const human = `The write needed ${what}, but the schema version is at head: a table or column is missing outside a migration (an older backup restored, a table dropped by hand, or a migration recorded without its change). Doctor's schema_missing_tables check names what is missing and gbrain repair missing-tables previews recreating it; decide with the user before applying.`;
    return { ...base, safe_actions: ['repair'], needs_human: true, human_reason: human, escalate: 'always: the schema is at head and still lacks what the write needs',
      action: { argv: ['gbrain', 'doctor', '--json'], consent: [], actor: 'agent', requires_exclusive: false, ask_user: true, user_message: human,
        why: "Read-only: doctor's schema_missing_tables check lists the missing tables and columns and names the gbrain repair missing-tables preview.", verify } };
  }
  return { ...base, safe_actions: ['none'], needs_human: false, escalate: 'doctor reports the schema at head and the write still fails on a missing relation or column',
    action: { argv: ['gbrain', 'doctor', '--json'], consent: [], actor: 'agent', requires_exclusive: false, verify,
      why: `The write needed ${what}. Read-only: when doctor's schema_version reports the schema behind, run gbrain apply-migrations --yes as the database role that owns the gbrain tables and resubmit; when it is at head, its schema_missing_tables check names what is missing (gbrain repair missing-tables previews it).` } };
}

/** #7630: the caller-submitted page and memory writes a caller resubmits; no sync replays them. */
const RESUBMITTED_WRITES = new Set(['put_page', 'put_pages', 'capture', 'delete_page', 'restore_page', 'revert_version', 'edit_page', 'append_page', 'remember', 'forget', 'forget_fact',
  'add_tag', 'remove_tag', 'add_link', 'remove_link', 'add_timeline_entry', 'takes_add', 'takes_update', 'takes_supersede', 'takes_resolve', 'takes_remove',
  'loops_close', 'decide_proposal', 'trust_owner_page', 'trust_release', 'relink_facts', 'retire_connector_facts']);

/**
 * #7630: the operation a fault's fix depends on. A reconcile or managed write (import, repair, quarantine clear,
 * grandfather) is stored as `put_page` under its own intent kind, which names it while the intent survives.
 */
export function faultOperation(operation: string, intentKind: string | null | undefined): string {
  if (operation === 'fast_import_head') return 'managed_fast_import_head';
  return operation === 'put_page' && intentKind && (intentKind === 'canonical_reconcile' || intentKind.startsWith('managed_')) ? intentKind : operation;
}

/**
 * #7646: a caller resubmits its own write. A compacted `put_page` lost its intent kind, so it may be a reconcile or a
 * managed write stored as one: it gets the read-only inspect, never the resubmit advice.
 */
function resubmitted(input: TerminalInput): boolean {
  return RESUBMITTED_WRITES.has(input.operation) && !(input.operation === 'put_page' && input.compacted && !input.intent_kind);
}

/** #7646: a retryable fault on a write that is neither a sync, a reconcile, a managed write nor a caller's resubmittable write. */
function inspectOnlyFault(code: string, input: TerminalInput): boolean {
  const operation = faultOperation(input.operation, input.intent_kind);
  return classifySyncFault({ code }).safe_actions[0] === 'retry' && input.operation !== 'submit_job' && !operation.startsWith('managed_')
    && operation !== 'canonical_reconcile' && !resubmitted(input);
}

/**
 * #7630: a sync write, a maintenance job and a recorded sync fault (read as one) are stored as `submit_job`; their
 * retry is the sync. A foreground write (`remember`, `put_page`, ...) is resubmitted by its caller, and a managed write
 * by rerunning the command that wrote it. Any other operation (`extract_facts`, writer administration) is neither:
 * writer status names what holds it.
 */
function faultAction(code: string, input: TerminalInput): Action {
  const v = classifySyncFault({ code });
  const operation = faultOperation(input.operation, input.intent_kind);
  if (v.safe_actions[0] === 'retry' && operation.startsWith('managed_')) {
    return inspect(input.source_id, `The ${operation} write ended ${code}; it was not part of a sync, so a sync does not retry it. `
      + 'Writer status names the step it stopped at and what held it, read-only. Once that clears, rerun the command that wrote it (an import, repair, quarantine clear or grandfather).');
  }
  if (v.safe_actions[0] === 'retry' && operation === 'canonical_reconcile') {
    return syncRetry(input.source_id, `The canonical reconcile recorded ${code} (${v.class}); the next sync re-admits a keep_db reconcile, and a \`gbrain sources reconcile\` run is retried by running it again.`);
  }
  if (inspectOnlyFault(code, input)) {
    return inspect(input.source_id, `The ${input.operation} operation ended ${code}; it was not part of a sync, so a sync does not retry it. Writer status names what holds it, read-only.`, v.human_reason);
  }
  if (v.safe_actions[0] === 'retry' && input.operation !== 'submit_job') {
    return inspect(input.source_id, `The ${input.operation} write ended ${code}; it was not part of a sync, so a sync does not retry it. `
      + `Writer status names the step it stopped at and what held it, read-only. Once that clears, resubmit the same ${input.operation} with a new request_id (for a page an import or repair wrote, rerun that command).`);
  }
  if (v.safe_actions[0] === 'retry') return syncRetry(input.source_id, `The sync recorded ${code} (${v.class}); a rerun holds or retries it.`);
  return inspect(input.source_id, `The write ended ${code}; writer status names what holds it, read-only.`, v.human_reason);
}

/** `isSyncKnockOn` over the classifier's columns: a compacted receipt counts by its typed marker alone. */
function knockOnSafe(input: TerminalInput): boolean {
  return isSyncKnockOn({ state: input.state as never, error_code: input.error_code, error_message: input.error_message ?? null, error_detail: (input.error_detail ?? null) as Record<string, unknown> | null,
    recovery: null, publication_started: input.publication_started ?? false, intent: input.intent_kind ? { kind: input.intent_kind } : null });
}

/**
 * The kind-aware knock-on predicate for a read spanning every request, row for row `isSyncKnockOn`: `syncKnockOnSql`
 * matches the legacy texts on any row, while `isSyncKnockOn` takes a typed marker unless the kept intent names a non-sync
 * kind, and a legacy text only on a sync page kind. Never NULL.
 */
export function terminalKnockOnSql(alias: string): string {
  const a = alias, sync = `${a}.intent->>'kind' IN ('managed_sync_import','managed_sync_delete')`;
  return `(${syncKnockOnSql(a)} AND CASE WHEN ${a}.error_detail->>'origin' = '${SYNC_KNOCK_ON_ORIGIN}' THEN (${a}.intent->>'kind' IS NULL OR ${sync}) ELSE COALESCE(${sync}, false) END)`;
}

/** Page removals: a later one supersedes any earlier write of the page. */
export const PAGE_REMOVAL_OPERATIONS: readonly string[] = ['delete_page', 'purge_page'];

/** The writes `gbrain repair failed-writes` replays: a caller's own `put_page` (no owner `kind`), `add_timeline_entry` and `remember`. */
export const CALLER_REPLAYABLE_OPERATIONS: readonly string[] = ['put_page', 'add_timeline_entry', 'remember'];
/** A writer-guard refusal (no publication ran). */
export const GUARD_REFUSAL_SQL = (r: string) => `(${r}.state='failed' AND (${r}.error_code='writer_coordinator_required'
  OR (${r}.error_code='storage_error' AND ${r}.error_message LIKE 'Publication failed (P0001)%')))`;
/** #6429: a refusal from prepareFileTarget (page-prepare.ts); the receipt keeps the code, not the refusal's detail. */
export const DRIFT_REFUSAL_SQL = (r: string) => `(${r}.state='conflict' AND ${r}.error_code='source_changed')`;
/** #12976: an open write of a retired owner (owner-retirement.ts), which keeps its content until its intent commits later or an operator drops it. */
export const RETIRED_REFUSAL_SQL = (r: string) => `(${r}.state='failed' AND ${r}.error_code='owner_retired')`;
/** Lets a compaction or purge statement drop such a write's text; the v361 trigger refuses one without it (an older build's). */
export const DROP_RETIRED_TEXT = "set_config('gbrain.retired_text','drop',true)='drop'";
/**
 * GBRA-108: a caller's refused write that `gbrain repair failed-writes` could still replay: no later request wrote, removed or
 * repeated it (`supersessionSql`). The retention pass keeps its intent until then; `gbrain repair receipt-compaction
 * --include-failures` is the operator's explicit drop.
 */
export const UNRESOLVED_CALLER_REFUSAL_SQL = (r: string) => `((${GUARD_REFUSAL_SQL(r)} OR ${DRIFT_REFUSAL_SQL(r)})
  AND ${r}.operation IN (${CALLER_REPLAYABLE_OPERATIONS.map(op => `'${op}'`).join(',')}) AND NOT (${r}.operation='put_page' AND ${r}.intent ? 'kind')
  AND NOT EXISTS (SELECT 1 FROM persistence_requests c WHERE ${supersessionSql(r, 'c')})
  OR ${RETIRED_REFUSAL_SQL(r)} AND NOT EXISTS (SELECT 1 FROM persistence_requests c WHERE c.source_id=${r}.source_id AND c.slug=${r}.slug
    AND c.digest=${r}.digest AND c.state='committed' AND c.sequence>${r}.sequence))`;

/**
 * The supersession rule of `gbrain repair failed-writes`, as a predicate over a candidate later request `c` of the
 * failed request `r` (both `persistence_requests` aliases): the same intent committed, failed or still pending; a later
 * page removal committed or pending; for a `put_page`, any later write committed or pending, or a later caller
 * `put_page` that failed (the newer content); #6834: for a refused sync checkpoint, any later committed checkpoint of the
 * source (both read by kind; a compacted row, which keeps no kind, by its operation); #6824: for a refused connector
 * write, a later committed connector retry whose recorded `retryOf` lineage reaches it (connectorRetrySql); GST-3450: for
 * a refused managed-sync page import or delete, a later committed write of the same page's content: a caller page write or
 * removal, or a worktree-bound job (a sync import or delete; never a database-only one such as take extraction, a tag,
 * link or timeline row, or a checkpoint; read by worktree so no large intent is detoasted, by kind only on the checkpoint
 * slug; a compacted row stays unresolved). `r` must expose `id`, `c` `worktree_id`. Literal strings only; NULL-safe for a compacted `c` (no intent).
 */
export function supersessionSql(r: string, c: string, rKind?: string): string {
  const removals = PAGE_REMOVAL_OPERATIONS.map(op => `'${op}'`).join(',');
  return `(${c}.source_id=${r}.source_id AND ${c}.slug=${r}.slug AND ${c}.sequence>${r}.sequence AND (
    (${c}.digest=${r}.digest AND ${c}.state IN ('committed','failed','queued','running','recovering'))
    OR (${c}.state IN ('committed','queued','running','recovering') AND (${c}.operation IN (${removals}) OR ${r}.operation='put_page'))
    OR (${r}.slug='__managed_sync_checkpoint__' AND ${r}.operation='submit_job' AND ${c}.state='committed' AND ${c}.operation='submit_job'
      AND COALESCE((SELECT k.intent->>'kind' FROM persistence_requests k WHERE k.id=${r}.id),'managed_sync_checkpoint')='managed_sync_checkpoint'
      AND COALESCE(${c}.intent->>'kind','managed_sync_checkpoint')='managed_sync_checkpoint')
    OR (${r}.operation='put_page' AND ${c}.state='failed' AND ${c}.operation='put_page' AND COALESCE(NOT (${c}.intent ? 'kind'), false))
    OR (${r}.operation='submit_job' AND ${c}.state='committed'
      AND (${c}.operation IN (${PAGE_CONTENT_WRITES}) OR (${c}.operation='submit_job' AND ${c}.worktree_id IS NOT NULL
        AND (${r}.slug<>'__managed_sync_checkpoint__' OR ${c}.intent->>'kind' IN (${SYNC_PAGE_WRITE_KINDS}))))
      AND ${syncPageKindOf(r, rKind)} IN (${SYNC_PAGE_WRITE_KINDS}))
    OR ${connectorRetrySql(r, c, rKind)}))`;
}

const SYNC_PAGE_WRITE_KINDS = "'managed_sync_import','managed_sync_delete'";
/** Caller operations that publish or remove a page's content; a tag, link, timeline or take write on the slug does not. */
const PAGE_CONTENT_WRITES = "'put_page','edit_page','append_page','delete_page','purge_page'";
/** The failed row's own intent kind: the caller's column when it has one, else one lookup by id (after the operation test, so a put_page is never detoasted). */
const syncPageKindOf = (r: string, rKind?: string) => rKind ?? `(SELECT k.intent->>'kind' FROM persistence_requests k WHERE k.id=${r}.id)`;

/** Hops a connector retry's `retryOf` lineage is followed back; a longer chain leaves the refusal unresolved (fail closed). */
export const CONNECTOR_RETRY_LINEAGE_MAX_DEPTH = 32;
const CONNECTOR_WRITE_KINDS = `'connector_v2_import','connector_v2_delete','connector_v2_checkpoint'`;
const UUID_TEXT = `'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'`;

/**
 * #6824: a connector retry records `retryBase`/`retryOf`/`retryAttempt` in its intent, so its digest never equals the
 * refusal it replaces. A committed retry `c` (read whole as `cc` by its unique sequence) supersedes the refused `r`
 * (read whole as `k` by id; callers may pass narrow row aliases) only when every hop of its
 * recorded `retryOf` chain, back to `r`, has the same principal, source and incarnation, operation, slug and connector
 * intent kind, at a lower sequence, within CONNECTOR_RETRY_LINEAGE_MAX_DEPTH hops. Another refusal of the same item with
 * no recorded link is not proof. Each hop is one lookup on the (principal_kind, principal_id, request_id) unique index.
 */
function connectorRetrySql(r: string, c: string, rKind?: string): string {
  return `(${r}.operation='submit_job' AND ${c}.operation='submit_job' AND ${c}.state='committed'${rKind ? ` AND ${rKind} IN (${CONNECTOR_WRITE_KINDS})` : ''} AND COALESCE(${c}.intent ? 'retryOf', false)
      AND EXISTS (SELECT 1 FROM persistence_requests k, persistence_requests cc WHERE k.id=${r}.id AND cc.sequence=${c}.sequence
        AND k.intent->>'kind' IN (${CONNECTOR_WRITE_KINDS})
        AND cc.intent->>'kind'=k.intent->>'kind' AND cc.principal_kind=k.principal_kind AND cc.principal_id=k.principal_id
        AND cc.source_incarnation=k.source_incarnation
        AND EXISTS (WITH RECURSIVE lineage(request_id, sequence, intent, depth) AS (
            SELECT cc.request_id, cc.sequence, cc.intent, 0
            UNION ALL
            SELECT p.request_id, p.sequence, p.intent, l.depth+1 FROM lineage l JOIN persistence_requests p
              ON p.principal_kind=k.principal_kind AND p.principal_id=k.principal_id
              AND p.request_id=CASE WHEN l.intent->>'retryOf' ~ ${UUID_TEXT} THEN (l.intent->>'retryOf')::uuid END
            WHERE l.depth<${CONNECTOR_RETRY_LINEAGE_MAX_DEPTH} AND p.sequence<l.sequence AND p.source_id=k.source_id
              AND p.source_incarnation=k.source_incarnation AND p.operation=k.operation AND p.slug=k.slug AND p.intent->>'kind'=k.intent->>'kind')
          SELECT 1 FROM lineage WHERE request_id=k.request_id)))`;
}

export interface SupersessionCarryColumn {
  name: string;
  nullExpr: string;
}

/**
 * #11104: set-based CTE equivalent of `supersessionSql` for the grouped terminal-failure aggregate
 * (`readTerminalFailureSummary`). Replaces the per-failed-row correlated `EXISTS` scan (which grew as failed × later
 * receipts per slug and hit the 5 s statement timeout at ~5,000 failed rows) with:
 * - a single bounded sweep over `persistence_requests` (`sequence > min_seq`, active sources, and an in-place
 *   `O(log S)` JSONB `#>>` lookup against nested `slug_maps` `{ source_id: { slug: min_seq } }` so unrelated receipts
 *   are discarded in the scan filter with zero disk spill and no slug-count cliff) folded against `slugs` via
 *   `UNION ALL` + `WindowAgg OVER (PARTITION BY source_id, slug)` — eliminating per-slug nested loops over
 *   `persistence_requests` so skewed or stale `pg_stats` (e.g. a hot slug + an unanalyzed burst) can never fall back
 *   to repeated sequence-range or sequential scans,
 * - primary-key `persistence_requests_pkey` (`id = l.id`, guarded by `needs_intent`) lookups only on matched rows
 *   whose supersession branch needs `intent`, preserving #8729's TOAST discipline,
 * - zero CTE-to-CTE joins: `base UNION ALL later` evaluated via single-sort window functions over `(source_id, slug, digest)`
 *   and `(source_id, slug)`, plus `connector_lineage` seeded from `later_matched` via PK lookup and walked back on the
 *   unique `(principal_kind, principal_id, request_id)` key before folding via `UNION ALL` + `bool_or(...) OVER (PARTITION BY id)`.
 */
export function supersessionAggregateCtes(
  baseCte: string,
  syncedPassCode: string,
  carryColumns: readonly SupersessionCarryColumn[] = [],
): {
  ctes: string; from: string; resolved: string; settled: string;
} {
  const removals = PAGE_REMOVAL_OPERATIONS.map(op => `'${op}'`).join(',');
  const carrySelect = carryColumns.length ? `, ${carryColumns.map(c => `b.${c.name}`).join(', ')}` : '';
  const carryNulls = carryColumns.length ? `, ${carryColumns.map(c => `${c.nullExpr} AS ${c.name}`).join(', ')}` : '';
  const carryPass = carryColumns.length ? `, ${carryColumns.map(c => c.name).join(', ')}` : '';
  const carryW = carryColumns.length ? `, ${carryColumns.map(c => `w.${c.name}`).join(', ')}` : '';
  const ctes = `slugs AS MATERIALIZED (
      SELECT source_id, slug, min(sequence) AS min_seq,
        bool_or(operation='put_page') AS has_put_page,
        bool_or(slug='__managed_sync_checkpoint__' AND operation='submit_job' AND COALESCE(intent_kind,'managed_sync_checkpoint')='managed_sync_checkpoint') AS has_checkpoint,
        bool_or(operation='submit_job' AND intent_kind IN (${SYNC_PAGE_WRITE_KINDS})) AS has_sync_page,
        min(sequence) FILTER (WHERE operation='submit_job' AND intent_kind IN (${CONNECTOR_WRITE_KINDS})) AS min_connector_seq
      FROM ${baseCte}
      WHERE NOT has_recovery AND error_code IS DISTINCT FROM '${syncedPassCode}'
      GROUP BY source_id, slug
    ), slug_bounds AS MATERIALIZED (
      SELECT min(min_seq) AS min_seq,
        array_agg(DISTINCT source_id) AS source_ids,
        (SELECT jsonb_object_agg(source_id, slug_map)
          FROM (SELECT source_id, jsonb_object_agg(slug, min_seq::text) AS slug_map FROM slugs GROUP BY source_id) sm) AS slug_maps
      FROM slugs
    ), later_pool AS (
      SELECT true AS _is_slug, NULL::uuid AS id, s.source_id, s.slug, s.min_seq AS sequence,
        NULL::text AS digest, NULL::text AS state, NULL::text AS operation, NULL::uuid AS worktree_id,
        s.min_seq, s.has_put_page, s.has_checkpoint, s.has_sync_page, s.min_connector_seq
      FROM slugs s
      UNION ALL
      SELECT false AS _is_slug, c.id, c.source_id, c.slug, c.sequence,
        c.digest, c.state, c.operation, c.worktree_id,
        NULL::bigint, false, false, false, NULL::bigint
      FROM persistence_requests c
      WHERE c.sequence > (SELECT min_seq FROM slug_bounds)
        AND c.source_id = ANY(((SELECT source_ids FROM slug_bounds)::text[]))
        AND c.sequence > (((SELECT slug_maps FROM slug_bounds) #>> ARRAY[c.source_id, c.slug])::bigint)
        AND c.state IN ('committed','failed','queued','running','recovering')
    ), later_matched AS MATERIALIZED (
      SELECT id, source_id, slug, sequence, digest, state, operation, worktree_id,
        slug_has_put_page, slug_has_checkpoint, slug_has_sync_page, slug_min_connector_seq,
        ((slug_has_put_page AND state='failed' AND operation='put_page')
          OR (slug_has_checkpoint AND state='committed' AND operation='submit_job')
          OR (slug_has_sync_page AND state='committed' AND operation='submit_job' AND worktree_id IS NOT NULL AND slug='__managed_sync_checkpoint__')) AS needs_intent
      FROM (
        SELECT _is_slug, id, source_id, slug, sequence, digest, state, operation, worktree_id,
          min(CASE WHEN _is_slug THEN min_seq END) OVER (PARTITION BY source_id, slug) AS slug_min_seq,
          bool_or(CASE WHEN _is_slug THEN has_put_page END) OVER (PARTITION BY source_id, slug) AS slug_has_put_page,
          bool_or(CASE WHEN _is_slug THEN has_checkpoint END) OVER (PARTITION BY source_id, slug) AS slug_has_checkpoint,
          bool_or(CASE WHEN _is_slug THEN has_sync_page END) OVER (PARTITION BY source_id, slug) AS slug_has_sync_page,
          min(CASE WHEN _is_slug THEN min_connector_seq END) OVER (PARTITION BY source_id, slug) AS slug_min_connector_seq
        FROM later_pool
      ) m
      WHERE NOT _is_slug AND slug_min_seq IS NOT NULL AND sequence > slug_min_seq
    ), later AS (
      SELECT l.source_id, l.slug, l.sequence, l.digest, l.state, l.operation,
        CASE WHEN l.slug_has_put_page AND l.state='failed' AND l.operation='put_page'
          THEN COALESCE(NOT (k.intent ? 'kind'), false) ELSE false END AS is_failed_caller_put,
        CASE WHEN l.slug_has_checkpoint AND l.state='committed' AND l.operation='submit_job'
          THEN COALESCE(k.intent->>'kind','managed_sync_checkpoint')='managed_sync_checkpoint' ELSE false END AS is_committed_checkpoint,
        CASE WHEN l.slug_has_sync_page AND l.state='committed'
          AND (l.operation IN (${PAGE_CONTENT_WRITES}) OR (l.operation='submit_job' AND l.worktree_id IS NOT NULL
            AND (l.slug<>'__managed_sync_checkpoint__' OR k.intent->>'kind' IN (${SYNC_PAGE_WRITE_KINDS}))))
          THEN true ELSE false END AS is_committed_sync_page_write
      FROM later_matched l
      LEFT JOIN LATERAL (
        SELECT k.intent FROM persistence_requests k WHERE l.needs_intent AND k.id=l.id OFFSET 0
      ) k ON true
    ), connector_lineage(id, principal_kind, principal_id, source_id, source_incarnation, operation, slug, intent_kind, sequence, intent, depth) AS (
      SELECT cc.id, cc.principal_kind, cc.principal_id, cc.source_id, cc.source_incarnation, cc.operation, cc.slug,
        cc.intent->>'kind', cc.sequence, cc.intent, 0
      FROM later_matched lm
      JOIN LATERAL (
        SELECT cc.id, cc.principal_kind, cc.principal_id, cc.source_id, cc.source_incarnation, cc.operation, cc.slug,
          cc.sequence, cc.intent
        FROM persistence_requests cc
        WHERE cc.id=lm.id
        OFFSET 0
      ) cc ON true
      WHERE lm.slug_min_connector_seq IS NOT NULL AND lm.sequence>lm.slug_min_connector_seq
        AND lm.operation='submit_job' AND lm.state='committed'
        AND cc.intent->>'kind' IN (${CONNECTOR_WRITE_KINDS}) AND COALESCE(cc.intent ? 'retryOf', false)
      UNION ALL
      SELECT p.id, l.principal_kind, l.principal_id, l.source_id, l.source_incarnation, l.operation, l.slug,
        l.intent_kind, p.sequence, p.intent, l.depth+1
      FROM connector_lineage l
      JOIN LATERAL (
        SELECT p.id, p.sequence, p.source_id, p.source_incarnation, p.operation, p.slug, p.intent
        FROM persistence_requests p
        WHERE p.principal_kind=l.principal_kind AND p.principal_id=l.principal_id
          AND p.request_id=CASE WHEN l.intent->>'retryOf' ~ ${UUID_TEXT} THEN (l.intent->>'retryOf')::uuid END
        OFFSET 0
      ) p ON true
      WHERE l.depth<${CONNECTOR_RETRY_LINEAGE_MAX_DEPTH} AND p.sequence<l.sequence
        AND p.source_id=l.source_id AND p.source_incarnation=l.source_incarnation
        AND p.operation=l.operation AND p.slug=l.slug AND p.intent->>'kind'=l.intent_kind
    ), sup_combined AS (
      SELECT true AS _is_base, b.id, b.source_id, b.slug, b.digest, b.sequence, b.operation, b.intent_kind, b.state, b.error_code, b.has_recovery,
        false AS is_failed_caller_put, false AS is_committed_checkpoint, false AS is_committed_sync_page_write${carrySelect}
      FROM ${baseCte} b
      UNION ALL
      SELECT false AS _is_base, NULL::uuid AS id, l.source_id, l.slug, l.digest, l.sequence, l.operation, NULL::text AS intent_kind, l.state, NULL::text AS error_code, false AS has_recovery,
        l.is_failed_caller_put, l.is_committed_checkpoint, l.is_committed_sync_page_write${carryNulls}
      FROM later l
    ), sup_windowed AS (
      SELECT _is_base, id, source_id, slug, digest, sequence, operation, intent_kind, state, error_code, has_recovery${carryPass},
        max(CASE WHEN NOT _is_base THEN sequence END) OVER (PARTITION BY source_id, slug, digest) AS max_digest_seq,
        max(CASE WHEN NOT _is_base AND state='committed' THEN sequence END) OVER (PARTITION BY source_id, slug, digest) AS max_digest_committed_seq,
        max(CASE WHEN NOT _is_base AND state<>'failed' AND operation IN (${removals}) THEN sequence END) OVER (PARTITION BY source_id, slug) AS max_removal_active,
        max(CASE WHEN NOT _is_base AND state='committed' AND operation IN (${removals}) THEN sequence END) OVER (PARTITION BY source_id, slug) AS max_removal_committed,
        max(CASE WHEN NOT _is_base AND state<>'failed' THEN sequence END) OVER (PARTITION BY source_id, slug) AS max_any_active,
        max(CASE WHEN NOT _is_base AND state='committed' THEN sequence END) OVER (PARTITION BY source_id, slug) AS max_any_committed,
        max(CASE WHEN NOT _is_base AND is_committed_checkpoint THEN sequence END) OVER (PARTITION BY source_id, slug) AS max_checkpoint_committed,
        max(CASE WHEN NOT _is_base AND is_failed_caller_put THEN sequence END) OVER (PARTITION BY source_id, slug) AS max_failed_caller_put,
        max(CASE WHEN NOT _is_base AND is_committed_sync_page_write THEN sequence END) OVER (PARTITION BY source_id, slug) AS max_sync_page_committed
      FROM sup_combined
    ), sup_conn_combined AS (
      SELECT true AS _is_base, w.id, w.source_id, w.slug, w.digest, w.sequence, w.operation, w.intent_kind, w.state, w.error_code, w.has_recovery${carryW},
        w.max_digest_seq, w.max_digest_committed_seq, w.max_removal_active, w.max_removal_committed, w.max_any_active, w.max_any_committed,
        w.max_checkpoint_committed, w.max_failed_caller_put, w.max_sync_page_committed
      FROM sup_windowed w
      WHERE w._is_base
      UNION ALL
      SELECT false AS _is_base, cr.id, NULL::text AS source_id, NULL::text AS slug, NULL::text AS digest, NULL::bigint AS sequence,
        NULL::text AS operation, NULL::text AS intent_kind, NULL::text AS state, NULL::text AS error_code, false AS has_recovery${carryNulls},
        NULL::bigint, NULL::bigint, NULL::bigint, NULL::bigint, NULL::bigint, NULL::bigint, NULL::bigint, NULL::bigint, NULL::bigint
      FROM (SELECT DISTINCT id FROM connector_lineage WHERE depth>0) cr
    ), sup_annotated AS (
      SELECT *, COALESCE(bool_or(NOT _is_base) OVER (PARTITION BY id), false) AS is_connector_resolved
      FROM sup_conn_combined
    ), sup_rows AS (
      SELECT id, source_id, slug, digest, sequence, operation, intent_kind, state, error_code, has_recovery${carryPass},
        max_digest_seq, max_digest_committed_seq, max_removal_active, max_removal_committed, max_any_active, max_any_committed,
        max_checkpoint_committed, max_failed_caller_put, max_sync_page_committed, is_connector_resolved
      FROM sup_annotated
      WHERE _is_base
    )`;
  const resolved = `COALESCE(NOT b.has_recovery AND (
          b.error_code='${syncedPassCode}'
          OR (b.digest IS NOT NULL AND b.max_digest_seq > b.sequence)
          OR b.max_removal_active > b.sequence
          OR (b.operation='put_page' AND (b.max_any_active > b.sequence OR b.max_failed_caller_put > b.sequence))
          OR (b.slug='__managed_sync_checkpoint__' AND b.operation='submit_job' AND COALESCE(b.intent_kind,'managed_sync_checkpoint')='managed_sync_checkpoint' AND b.max_checkpoint_committed > b.sequence)
          OR (b.operation='submit_job' AND b.intent_kind IN (${SYNC_PAGE_WRITE_KINDS}) AND b.max_sync_page_committed > b.sequence)
          OR (b.operation='submit_job' AND b.intent_kind IN (${CONNECTOR_WRITE_KINDS}) AND b.is_connector_resolved)
        ), false)`;
  const settled = `COALESCE(NOT b.has_recovery AND (
          b.error_code='${syncedPassCode}'
          OR (b.digest IS NOT NULL AND b.max_digest_committed_seq > b.sequence)
          OR b.max_removal_committed > b.sequence
          OR (b.operation='put_page' AND b.max_any_committed > b.sequence)
          OR (b.slug='__managed_sync_checkpoint__' AND b.operation='submit_job' AND COALESCE(b.intent_kind,'managed_sync_checkpoint')='managed_sync_checkpoint' AND b.max_checkpoint_committed > b.sequence)
          OR (b.operation='submit_job' AND b.intent_kind IN (${SYNC_PAGE_WRITE_KINDS}) AND b.max_sync_page_committed > b.sequence)
          OR (b.operation='submit_job' AND b.intent_kind IN (${CONNECTOR_WRITE_KINDS}) AND b.is_connector_resolved)
        ), false)`;
  return { ctes, from: 'sup_rows b', resolved, settled };
}

/** The order that picks the most telling superseding request: the same intent committed, then the same intent, then the oldest later write. */
export function supersessionOrderSql(r: string, c: string): string {
  return `(${c}.digest=${r}.digest AND ${c}.state='committed') DESC, (${c}.digest=${r}.digest) DESC, ${c}.sequence`;
}

export type TerminalDisposition = 'already_written' | 'duplicate' | 'superseded' | 'unknown';
/** The disposition `supersessionSql`'s first match (in `supersessionOrderSql` order) proves, or `unknown` without one. */
export function dispositionOf(later: { state: string; same_intent: boolean } | null | undefined): TerminalDisposition {
  if (!later) return 'unknown';
  if (later.same_intent && later.state === 'committed') return 'already_written';
  if (later.same_intent) return 'duplicate';
  return 'superseded';
}

/**
 * #6712 PR 2 (L5): the verdict of a fault recorded without its receipt at hand (a hold, a managed-sync failure row, a run
 * stop), read as the failed receipt it stands for, so `last_error`, holds and doctor's `sync_failures` render the same
 * `category` / `public_category` as the receipt itself.
 */
export function classifyRecordedFault(input: { source_id: string; code: string; slug?: string | null; request_id?: string | null;
  error_detail?: Record<string, unknown> | null; message?: string | null }): TerminalVerdict {
  return classifyTerminal({ source_id: input.source_id, slug: input.slug ?? '', operation: 'submit_job', state: 'failed', error_code: input.code,
    error_detail: input.error_detail ?? null, recovery: null, blocked_reason: null, compacted: false, error_message: input.message ?? null,
    ...(input.request_id ? { request_id: input.request_id } : {}) })!;
}
