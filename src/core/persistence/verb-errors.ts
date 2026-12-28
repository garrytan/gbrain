import { markNotAdmitted, provesNotAdmitted, verbError, opError, OperationError } from '../ops/contract.ts';
import type { Action } from '../agent-output.ts';
import { isTerminalWriteState, isWriteErrorCode, type WriteErrorCode, type WriteReceipt } from './types.ts';
import { pendingWriteHint } from './health.ts';
import { wireWaitLeft } from './write-wait.ts';
import { UNBOUND_COLLISION_MESSAGE, UNBOUND_PUBLICATION_MESSAGE } from './unbound-source.ts';
import { isFrontmatterHoldMessage } from '../markdown.ts';
import { fenceLocationFromMessage, fenceWhere } from '../fence-repair/refusal.ts';
import { FACT_WITHDRAWN_SUGGESTION } from '../facts/withdrawal.ts';
import { FORGET_TIME_LIMIT, WITHDRAWAL_TIME_LIMIT } from '../facts/withdrawal-discovery.ts';
import { CHECKPOINT_MOVED_MESSAGE } from './sync-slug-mode.ts';
import { PAGE_CHANGED_AFTER_READ_MESSAGE, PAGE_CHANGED_DURING_PREPARATION_MESSAGE } from '../page-state/types.ts';
import { readFix } from '../ops/op-fix.ts';
import { readsPageInPieces } from '../page-body/page-shape.ts';
import { codeEntry, ERROR_CATALOGUE } from '../error-catalogue.ts';
import { SOURCE_CHECKOUT_MISSING, type CheckoutRefusalOrigin } from './publication-failure.ts';
import { ownershipRecordNotPrivateError, physicalRootDirectoryChangedError, PHYSICAL_ROOT_MOVED_MESSAGE } from './physical-root-record.ts';
import { OWNERSHIP_RESERVATION_MISSING_MESSAGE, ownershipReservationMissingError } from './owner-marker.ts';

/** GST-465: a page write to a source whose canonical checkout is missing on this host. The path is left to the read-only fix, which a remote caller cannot run. */
export function sourceCheckoutMissingRefusal(sourceId: string, slug: string | null): OperationError {
  return opError('recovery_required', `The canonical checkout of source '${sourceId}' is missing on this host, so ${slug ? `the file of ${slug}` : 'the page file'} was not written.`,
    'Nothing was written. Restore the checkout at the path the command in fix shows (from a backup or the machine it came from), then submit again with a new request_id; an empty directory recreated there does not help. How to recover the source is the user\'s decision.',
    { detail: SOURCE_CHECKOUT_MISSING, docs: ERROR_CATALOGUE.source_checkout_missing.docs,
      fix: readFix(`Shows source ${sourceId}'s canonical binding and the checkout path this host registered for it, read-only.`, { argv: ['gbrain', 'sources', 'writer', 'status', '--source', sourceId, '--json'] }) });
}

/**
 * GST-465: the classified exit of a page write refused because of the checkout itself, rebuilt from the origin its receipt
 * keeps. Re-stamping a recreated checkout and restoring a record's mode stay the owner's deliberate acts on the brain host:
 * the check exists to catch a swapped checkout, so the agent tells the user and never runs them itself.
 */
export function storedCheckoutRefusal(origin: unknown, sourceId: string, slug: string | null): OperationError | undefined {
  if (origin === SOURCE_CHECKOUT_MISSING) return sourceCheckoutMissingRefusal(sourceId, slug);
  if (origin === 'ownership_record_not_private') {
    const error = ownershipRecordNotPrivateError();
    error.fix = { argv: ['gbrain', 'doctor', '--only', 'foreign_ownership_marker'], consent: [], actor: 'user', requires_exclusive: false,
      why: 'Read-only on the brain host: names each ownership record other users can read and the chmod 600 that makes it private again.' };
    error.docs = 'docs/guides/write-refusals.md#ownership_record_not_private';
    return error;
  }
  if (origin === ('ownership_reservation_missing' satisfies CheckoutRefusalOrigin)) return Object.assign(ownershipReservationMissingError(sourceId), {
    suggestion: 'Nothing was written. The brain host\'s owner re-creates the reservation with the self-transfer in fix (without --confirm-relocated-root), then you submit again with a new request_id. Never move, copy or delete the ownership stamp.' });
  if (origin !== ('physical_root_directory_changed' satisfies CheckoutRefusalOrigin)) return undefined;
  const state = { name: 'admin_state', how: `admin_state from gbrain sources writer status ${sourceId} --json on the brain host, read again before each phase` };
  const intent = (phase: string) => ['--self-transfer', '--confirm-relocated-root', '--admin-intent', `writer_transfer_${phase}`, '--expected-state', '<admin_state>'];
  return Object.assign(physicalRootDirectoryChangedError(), {
    suggestion: 'Nothing was written. Only if the checkout was restored, copied or recreated at its recorded path on purpose, the brain host\'s owner re-stamps it with the relocated-root self-transfer in fix, then you submit again with a new request_id. Never remove the ownership records to get past this.',
    docs: 'docs/guides/write-refusals.md#recreated-root',
    fix: { argv: ['gbrain', 'sources', 'writer', 'transfer', 'prepare', sourceId, ...intent('prepare')], inputs: [state], consent: [], actor: 'user', requires_exclusive: false,
      why: 'Owner only, after confirming the move was deliberate: records the manifest of the directory now at the recorded path. The identity check exists to catch a swapped checkout.',
      then: { argv: ['gbrain', 'sources', 'writer', 'transfer', 'accept', sourceId, '--path', '<checkout root>', '--expected-epoch', '<owner_epoch>', '--manifest', '<manifest digest printed by prepare>', ...intent('accept')],
        inputs: [state, { name: 'checkout root', how: 'the local_path writer status prints for the source' }, { name: 'owner_epoch', how: 'the owner_epoch prepare printed' }],
        consent: [], actor: 'user', requires_exclusive: false, why: 'Re-stamps the checkout identity at the same path; page writes publish again after it.' } } satisfies Action });
}

/** The refusal of a fact-batch completion request whose per-entity requests did not all commit (facts-prepare.ts). */
export const FACTS_BATCH_INCOMPLETE_MESSAGE = 'Some extracted facts have not committed.';
/** facts-prepare.ts: an entity request admitted at a revision another write moved (or a deleted or replaced entity page). */
export const FACTS_ENTITY_CHANGED_MESSAGE = 'The fact entity changed after extraction admission.';
export const FACTS_ENTITY_CHANGED_IN_PREPARATION_MESSAGE = 'The fact entity changed during preparation.';
export const FACTS_DEDUP_CHANGED_MESSAGE = 'The fact deduplication state changed before publication.';
export { PAGE_CHANGED_DURING_PREPARATION_MESSAGE };
/**
 * #7602: entity request refusals a follow-up batch re-admits at the entity's current revision (facts-maintenance.ts), and
 * that `gbrain repair failed-writes` lists. Stored receipts are matched by this exact text, so never reword these messages.
 * PAGE_CHANGED_AFTER_READ_MESSAGE is how a move during preparation was stored before the fix.
 */
export const FACTS_ENTITY_MOVED_MESSAGES: readonly string[] = [FACTS_ENTITY_CHANGED_MESSAGE, FACTS_ENTITY_CHANGED_IN_PREPARATION_MESSAGE, FACTS_DEDUP_CHANGED_MESSAGE,
  PAGE_CHANGED_DURING_PREPARATION_MESSAGE, PAGE_CHANGED_AFTER_READ_MESSAGE];

export function isEntityMovedRefusal(row: { error_code: string | null; error_message: string | null }): boolean {
  return row.error_code === 'revision_conflict' && FACTS_ENTITY_MOVED_MESSAGES.includes(row.error_message ?? '');
}

const FRONTMATTER_SLUG_CONFLICT = /^The frontmatter slug "[^"\n]{1,300}" in [^/"\n][^"\n]{0,1000} conflicts with its path, which expects slug "[^"\n]{1,300}"\. Remove `slug:` or make it match the path\.$/;

/** Sync refusal for a file whose frontmatter `slug:` names a different page than its path does. */
export function frontmatterSlugConflictMessage(path: string, found: string, expected: string): string {
  return `The frontmatter slug "${found}" in ${path} conflicts with its path, which expects slug "${expected}". Remove \`slug:\` or make it match the path.`;
}

/** #5988: the page's canonical file is held by sync; the code says why gbrain cannot import it. Location-free, so receipts may keep it. */
const HELD_FILE = /^(?:The canonical file is held by sync|A file held by sync) \(([a-z_]+)\) (and differs from the page|occupies the canonical page path); the page is read-only for put_page until the file is repaired\.(?: Hold row: source ([^ ,]+), incarnation ([0-9a-f-]+)\.)?$/;

/** #6693: the refusal of a page write whose file holds a committed Git change sync has not imported yet (pending-import.ts). */
/** #6858: the receipt prefix of a write `gbrain repair stuck-recovery --keep disk` abandoned: its canonical file was kept as edited on disk. */
export const KEEP_DISK_ABANDONED_PREFIX = 'Publication abandoned by gbrain repair stuck-recovery --keep disk';
export const PENDING_IMPORT_MESSAGE = 'The canonical file holds a committed Git change that sync has not imported yet.';
/**
 * GBRA-133: who imports a pending commit. Every pending-import refusal says this instead of naming a sync to run: an agent
 * that started one beside a live serve put a second sync owner on the source.
 */
export const PENDING_IMPORT_OWNER = 'Do not start a sync for it: the source\'s running sync owner (gbrain serve, autopilot or a sync job) imports the commit on its next pass, '
  + 'and a second sync beside it competes with that owner. Read-only: gbrain sync status --source <source> --json shows when the source has imported it; '
  + 'if it shows no owner running, ask the user to sync the source on its host.';

/** #7364: `row` names the hold row the refusal read (its source and incarnation, still location-free), so a refusal naming a row that `sources retry-held` does not list shows which. */
export function heldFileMessage(kind: 'drift' | 'occupied', code: string, row?: { sourceId: string; incarnation: string }): string {
  const held = kind === 'drift'
    ? `The canonical file is held by sync (${code}) and differs from the page; the page is read-only for put_page until the file is repaired.`
    : `A file held by sync (${code}) occupies the canonical page path; the page is read-only for put_page until the file is repaired.`;
  return row ? `${held} Hold row: source ${row.sourceId}, incarnation ${row.incarnation}.` : held;
}

/** The diagnostic of a held-file refusal message (null for any other message); `sourceId` fills the commands when the caller knows it. */
export function heldFileDiagnostic(message: string | null | undefined, sourceId = '<source>'): { reason: string; message: string; suggestion: string } | null {
  const held = message ? HELD_FILE.exec(message) : null;
  if (!held) return null;
  // #6188 (D6): a fence hold routes to the fence repair, never to frontmatter repair.
  const repair = held[1] === 'invalid_fence'
    ? `the maintenance run repairs most fence holds by itself; to repair it now, preview with gbrain repair fences --source ${sourceId} (read-only: it names the planned repair or the exact edit) and run the apply command it prints`
    : `frontmatter holds: preview the fix with gbrain repair frontmatter --source ${sourceId} and apply it; file_too_large: the file is over the page size limit, so exclude it with sync.exclude or split it into files under the limit`;
  return { reason: held[2] === 'and differs from the page' ? 'file_database_drift' : 'canonical_path_occupied', message: message!,
    suggestion: `Sync holds this page's file because gbrain cannot import it; gbrain sources status ${sourceId} names the file${held[1] === 'invalid_fence' ? ', fence and reason' : ', line and key'}. `
      + 'The page keeps its last good revision and refuses put_page until the file is repaired, so retrying this write refuses the same way. '
      + `On the source host, repair the file first (${repair}), `
      + 'then submit the intended write with a new request_id. Neither copy was overwritten.'
      + (held[3] ? ` The refusal read the sync-hold row of source ${held[3]}, incarnation ${held[4]}; gbrain sources retry-held ${held[3]} --dry-run --json lists the rows it reads (hold_rows).` : '') };
}

export function writeFailureDiagnostic(code: string, message?: string | null): { reason: string; message: string; suggestion: string } {
  const held = code === 'source_changed' ? heldFileDiagnostic(message) : null;
  if (held) return held;
  // Always-loaded core refusals carry their numbers and the owner command in the message.
  if (code.startsWith('core_') && message) return { reason: code, message,
    suggestion: 'Change the content as the message says, or ask the user for the owner step it names (docs/guides/core-memory.md).' };
  if (code === 'source_changed') {
    if (message === 'The canonical file contains an uncoordinated local edit.') return {
      reason: 'file_database_drift', message: 'The canonical file and database disagree. Neither copy was overwritten.',
      suggestion: 'On the source host, run gbrain sources reconcile <source> <slug> --brain <brain> --preview. Review and apply the resolved preview before retrying the original write with a new request_id. This is data repair, not an ownership or permission change.',
    };
    if (message === 'The canonical file has an uncommitted local edit.') return {
      reason: 'uncommitted_local_edit', message: 'The canonical file has an uncommitted local edit; neither copy was overwritten.',
      suggestion: 'Finish or commit the local edit on the brain host, or preview gbrain sources reconcile <source> <slug> --brain <brain> --preview, then retry with a new request_id.',
    };
    if (message === PENDING_IMPORT_MESSAGE) return {
      reason: 'pending_import', message: 'A committed Git change to the page\'s file has not been imported yet; neither copy was overwritten.',
      suggestion: `A refused remember is kept and replayed once by the first managed sync that imports the file; do not save it again. ${PENDING_IMPORT_OWNER}`
        + ' Any other write: once that import shows, read the page again and resubmit with a new request_id.',
    };
    if (['Newer working-tree bytes and the current page disagree with this pinned Git import.',
      'Newer code file bytes disagree with the pinned import.', 'Canonical sanitization cannot overwrite newer working-tree bytes.'].includes(message ?? '')) return {
      reason: 'pinned_git_worktree_conflict', message: 'The pinned Git content conflicts with working-tree bytes; sync did not overwrite them.',
      suggestion: 'Inspect the exact working-tree bytes and pinned Git version, including CRLF/LF differences. Preserve local edits; do not normalize or discard them automatically. If the file and database disagree, preview gbrain sources reconcile <source> <slug> --brain <brain> --preview on the source host.',
    };
    if (['The imported file changed after sync admission.', 'The canonical file changed after preparation.',
      'The canonical file changed during preparation.'].includes(message ?? '') || (message ?? '').startsWith(KEEP_DISK_ABANDONED_PREFIX)) return {
      reason: 'raw_file_changed', message: 'The source file bytes changed after this request was accepted.',
      suggestion: 'Review the changed file before starting a corrected attempt. Exact byte checks remain required even when Git reports a clean file.',
    };
    if (message === 'The canonical file was removed outside coordinated publication.') return {
      reason: 'canonical_file_missing', message: 'The canonical file is missing; the database page was not overwritten.',
      suggestion: 'Review the deletion and recover the intended canonical file or import the intended deletion before retrying. Reconciliation does not restore missing files. To narrow who reads the page without restoring its file, add a page rule: gbrain access rule add --slug <slug> --readers <member> --source <source>.',
    };
    if (message === 'An unindexed file already occupies the canonical page path.') return {
      reason: 'canonical_path_occupied', message: 'An unindexed file already occupies this page path; it was not overwritten.',
      suggestion: 'Review and import the existing file before retrying the intended page write.',
    };
    if (['The canonical file target is outside its registered source.', 'The registered source root was replaced by a symlink.',
      'Sync file escaped its registered root.', 'Sync cannot publish through a symlink.', 'Sync target is not a regular file.'].includes(message ?? '')) return {
      reason: 'unsafe_file_target', message: 'The file target no longer meets the registered source confinement checks.',
      suggestion: 'Inspect the registered source and file type on its owner. Do not bypass confinement checks or replace ownership to force publication.',
    };
    if (message === 'The unfinished sync cursor belongs to an older source binding.' || message === 'The original sync source was replaced.') return {
      reason: 'source_binding_changed', message: 'The source binding changed after this sync was accepted.',
      suggestion: 'Inspect the current source binding on its existing owner. Do not claim, transfer, or activate a source as a data-repair shortcut.',
    };
    if (message === UNBOUND_COLLISION_MESSAGE) return {
      reason: 'unbound_source', message: 'A canonical file now occupies the path of a page written while its source was unbound. Neither copy was overwritten.',
      suggestion: 'The database page stays served. Rename or remove the canonical file, commit, and sync again, or copy what you need from the file into the page first.',
    };
    return { reason: 'source_changed', message: 'A canonical source input or binding changed; the write was refused.',
      suggestion: 'Inspect the source on its existing owner. For file/database drift, preview gbrain sources reconcile <source> <slug> --brain <brain> --preview. Do not change ownership or permissions to bypass this guard.' };
  }
  // #6501: a checkout recreated (or drifted beyond the birth tolerance) at its recorded path; the #5914 relocated-root self-transfer is the exit.
  if (code === 'recovery_required' && message?.startsWith('The checkout directory at the recorded root is not the one this owner stamped')) return { reason: 'physical_root_directory_changed', message,
    suggestion: 'On the brain host, gbrain sources writer status <source> --json shows the filled commands: gbrain sources writer transfer prepare <source> --self-transfer --confirm-relocated-root, then transfer accept <source> --path <root> --expected-epoch <epoch> --manifest <digest from prepare> --self-transfer --confirm-relocated-root (each with its admin intent). Retry the original write with the same request_id afterwards; never remove the ownership markers.' };
  // #10260: the reservation beside the checkout is gone while its stamp still identifies it; the plain self-transfer re-creates it.
  if (code === 'recovery_required' && message === OWNERSHIP_RESERVATION_MISSING_MESSAGE) return { reason: 'ownership_reservation_missing', message,
    suggestion: 'On the brain host, gbrain sources writer status <source> --json shows the filled commands: gbrain sources writer transfer prepare <source> --self-transfer, then transfer accept <source> --path <root> --expected-epoch <epoch> --manifest <digest from prepare> --self-transfer (each with its admin intent, never --confirm-relocated-root). Then submit the original write again with a new request_id; this one stays refused. Never move, copy or delete the ownership stamp.' };
  // #8625: the source's folder holds the stamp of a checkout moved from its recorded path; the path-free refusal of the automatic claim.
  if (code === 'recovery_required' && message === PHYSICAL_ROOT_MOVED_MESSAGE) return { reason: 'physical_root_moved', message,
    suggestion: 'Nothing was written. On the brain host, the owner runs the same gbrain sources add, set-path or writer claim with --dry-run in a terminal: it names the recorded path and the commands that bring the checkout back (a symlink and set-path, or moving the folder back). Moving folders is the user\'s decision; never remove the ownership markers.' };
  if (code === 'owner_unavailable' && message === UNBOUND_PUBLICATION_MESSAGE) return { reason: 'unbound_source', message,
    suggestion: 'Read the page again and submit the write with a new request_id; a bound source publishes it to its canonical file.' };
  if (code === 'owner_unavailable') return { reason: code, message: 'The accepted source owner is unavailable or changed.',
    suggestion: 'Check the existing owner and its availability. Do not claim, transfer, or activate a source to repair content.' };
  if (code === 'permission_denied' || code === 'scope_denied') return { reason: code, message: 'The caller is not authorized for this write.',
    suggestion: 'Check the current caller grant for this source and operation. Content reconciliation does not grant permissions.' };
  // #6834: the checkpoint and fact-batch completion requests name bookkeeping slugs, not pages; there is nothing to read.
  if (code === 'revision_conflict' && message === CHECKPOINT_MOVED_MESSAGE) return { reason: 'sync_checkpoint_moved', message: 'The source\'s sync checkpoint moved while this run published; no page is in conflict.',
    suggestion: '__managed_sync_checkpoint__ is sync bookkeeping, not a page, so there is nothing to read or edit. gbrain sync status --source <source> --json names the next step: when the source already stands at this run\'s target the next sync finishes the run; otherwise preview gbrain repair managed-sync-orphans --source <source> and apply it with the hash it prints, and the next sync discovers from the commit the source records.' };
  if (code === 'revision_conflict' && message === FACTS_BATCH_INCOMPLETE_MESSAGE) return { reason: 'facts_batch_incomplete', message: 'Not every per-entity fact request of this extraction batch committed, so the batch was not recorded complete.',
    suggestion: '__managed_facts_complete__ is the batch\'s completion record, not a page, so there is nothing to read or edit. The facts that did commit stay; inspect the batch\'s entity requests with gbrain write-request <request_id>, and run the extraction again with a new request_id only if facts are still missing.' };
  if (code === 'revision_conflict' || code === 'page_identity_changed') return { reason: code, message: 'The accepted page identity or revision no longer matches.',
    suggestion: 'Read the current page and review the intended change before submitting a corrected write.' };
  if (code === 'invalid_params' && message && FRONTMATTER_SLUG_CONFLICT.test(message)) return { reason: code, message,
    suggestion: 'Correct the frontmatter in the file and commit the change.' };
  if (code === 'invalid_params' && isFrontmatterHoldMessage(message)) return { reason: code, message: message!,
    suggestion: 'Correct the named frontmatter line in the file (one line per key, the whole value quoted) and commit the change.' };
  // #6188: a typed fence refusal (wire invalid_params, or take_row_collision) keeps its location-only message and the fence edit.
  const fence = fenceLocationFromMessage(code, message);
  // A verb's own target page (D19): read the page and fix the stored fence, or rewrite it whole with put_page (which normalizes what it can).
  if (fence?.reason === 'target_fence_malformed') return { reason: 'invalid_fence', message: message!,
    suggestion: `The target page's stored ${fenceWhere(fence)} does not parse, so nothing was changed. Read the page with get_page, fix that fence `
      + '(or write the whole page with put_page, which normalizes what it can and names every row it cannot), then retry.' };
  if (fence) return { reason: 'invalid_fence', message: message!,
    suggestion: `Edit ${fenceWhere(fence)} in the file as the message says and commit the change, or preview its repair with gbrain repair fences --source <source>; never edit the frontmatter for it. `
      + 'A managed sync with sync.holds=hold holds such a file instead of blocking, and the maintenance run repairs the held fences it can; under sync.holds=fail and on company-brain sources it blocks until the file is fixed in the repository.' };
  // #6188 (UC3): a company-brain source names the fence correction it will not write; the repository commit is the fix.
  if (code === 'source_writeback_required' && message?.startsWith('Canonical preparation would normalize a facts or takes fence (')) return { reason: code, message,
    suggestion: 'A company-brain source never rewrites repository files: fix the named fence in the repository, commit it, and resume the sync.' };
  // Wave B: a page whose body is stored in segments refuses a whole-body write; a deliberate per-page verdict, never a server fault.
  if (code === 'page_body_segmented') return { reason: code, message: message ?? SEGMENTED_WRITE_MESSAGE, suggestion: message?.includes('24 MiB') ? SEGMENTED_WRITE_SUGGESTION : SEGMENTED_PATH_SUGGESTION };
  // #8522: a page whose segment rows readable here do not cover its body refuses every whole-body write the same way; the message names the page.
  if (code === 'page_body_rows_unreadable') return { reason: code, message: message ?? codeEntry(code)!.summary, suggestion: codeEntry(code)!.suggestion };
  // #5575: a purged claim or page content is refused for good; the owner alone can clear its tombstone.
  if (code === 'purged_content') return { reason: code, message: 'This content was purged from this source and cannot be saved again.',
    suggestion: PURGED_SUGGESTION };
  // GST-7048: trust_lowering_refused keeps its non-downgrading registry guidance on receipt reads.
  if (code === 'trust_lowering_refused') return { reason: code, message: message ?? codeEntry(code)!.summary, suggestion: codeEntry(code)!.suggestion! };
  // Flip lane C: the receipt names the attempts, the limit and the SQLSTATE; the next step is the read-only writer status.
  if (code === 'write_interrupted' && message) return { reason: code, message,
    suggestion: 'Inspect the owner with gbrain sources writer status --source <source> --json (read-only), then submit the write again with a new request_id once the database is less loaded; a held sync file needs gbrain sources retry-held <source> and the same sync.' };
  const memory = code === 'invalid_params' ? MEMORY_REFUSAL.exec(message ?? '') : null;
  if (memory) return { reason: code, message: message!, suggestion: MEMORY_REFUSAL_SUGGESTION[/, extracted from that conversation page\.$/.test(message!) ? 'replaces_cross_page_derived' : memory[1]!]! };
  const reason = isWriteErrorCode(code) ? code : 'storage_error';
  // #13271: a forget whose search timed out inside its publication reads the same as one refused before it.
  const limit = [FORGET_TIME_LIMIT, WITHDRAWAL_TIME_LIMIT].find(l => l.message === message);
  if (limit) return { reason, message: limit.message, suggestion: limit.suggestion };
  return { reason, message: `The write did not commit: it ended with ${reason}, and nothing was saved.`,
    suggestion: 'Resolve the reported write failure before starting a corrected attempt.' };
}

const SEGMENTED_WRITE_MESSAGE = 'The target page stores its body in segments, and this write needs the whole body as one string; nothing was changed.';
const SEGMENTED_WRITE_SUGGESTION = 'The target page stores its body in segments over the 24 MiB limit up to which this write reads the body whole, so retrying refuses the same way. '
  + 'For remember: save the claim without an entity (omit entity, infer_entity: false); it is filed under memory/unattributed, and remembering it with entity once that page accepts fact rows replaces that copy. '
  + "Read the page with get_page body: 'auto' or a window.";
/** A segmented target refused by a write path that reads the body whole (pageBodySegmentedError), below the ceiling too. */
const SEGMENTED_PATH_SUGGESTION = 'The target page stores its body in segments, and this write reads the body whole on a path that cannot read a page stored in segments yet, so retrying refuses the same way. '
  + 'For remember: save the claim without an entity (omit entity, infer_entity: false); it is filed under memory/unattributed, and remembering it with entity once that page accepts fact rows replaces that copy.';

/** What the unattributed retry must keep from the refused call, so the retry is never broader than the original. */
export interface RememberCarry { visibility: 'world' | 'private'; kind?: string; ttl?: string; valid_from?: string }

/**
 * The next step of a `remember` refused because its entity page stores its body in segments: save the claim unattributed.
 * With `carry` the retry names the refused call's resolved visibility, kind, ttl and valid_from; without it (a receipt-only
 * refusal) visibility is an input the caller must fill, never left to the world default.
 */
export function segmentedRememberFix(carry?: RememberCarry): Action {
  const extra: Record<string, string> = carry ? { visibility: carry.visibility, ...(carry.kind ? { kind: carry.kind } : {}),
    ...(carry.ttl ? { ttl: carry.ttl } : {}), ...(carry.valid_from ? { valid_from: carry.valid_from } : {}) } : { visibility: '<VISIBILITY>' };
  return { argv: ['gbrain', 'remember', '<FACT>', '--provenance', '<PROVENANCE>', '--infer-entity', 'false',
    ...Object.entries(extra).flatMap(([key, value]) => [`--${key.replace('_', '-')}`, value])],
    mcp: { tool: 'remember', arguments: { fact: '<FACT>', provenance: '<PROVENANCE>', infer_entity: false, ...extra } },
    inputs: [{ name: 'FACT', how: 'The claim you tried to remember, unchanged.' }, { name: 'PROVENANCE', how: 'The same provenance you passed.' },
      ...(carry ? [] : [{ name: 'VISIBILITY', how: 'The visibility you passed. If you passed none: private when the entity page is private or you are unsure, else world.' }])],
    consent: [], actor: 'agent', requires_exclusive: false,
    why: "Saves the claim without an entity: the entity page's facts fence cannot take a row while its body is stored in segments over 24 MiB. Remembering it with entity later replaces this copy." };
}

/** A `remember` whose entity (named or inferred) stores its body in segments: refused before admission with the unattributed-save fix. */
export function segmentedRememberRefusal(slug: string, sourceId: string, inferred: boolean, carry?: RememberCarry): OperationError {
  return opError('page_body_segmented',
    `remember: the entity page ${slug} (source ${sourceId})${inferred ? ', inferred from a mention in the fact,' : ''} stores its body in segments over the 24 MiB limit up to which remember reads it whole, so remember cannot add a row to its facts fence. Nothing was saved.`,
    SEGMENTED_WRITE_SUGGESTION, { fix: segmentedRememberFix(carry) });
}

const PURGED_SUGGESTION = 'Do not retry the same content. If it is still true, write it in new words; only the owner can clear a purge tombstone on the brain host.';

/** `remember` refusals decided at preparation (withdrawal, `replaces` under the target row lock) keep their code and next step. */
const MEMORY_REFUSAL = /^(fact_withdrawn|target_superseded|target_withdrawn|target_expired|replaces_entity_mismatch|replaces_cross_page|replaces_duplicate): /;
const MEMORY_REFUSAL_SUGGESTION: Record<string, string> = {
  fact_withdrawn: FACT_WITHDRAWN_SUGGESTION,
  target_superseded: 'Recall the entity to check the current fact, then pass replaces with the fact id named here if the new claim replaces that one.',
  target_withdrawn: 'Remember the new claim without replaces; the forgotten claim stays withdrawn.',
  target_expired: 'Remember the new claim without replaces.',
  replaces_entity_mismatch: 'Pass the same entity as the fact being replaced, or forget the old fact and remember the new one separately.',
  replaces_cross_page: 'Forget the old fact, then remember the new one.',
  replaces_cross_page_derived: 'Re-extract the conversation page named here to change its facts: preview with gbrain extract-conversation-facts --slugs <page> --force --dry-run, then run it with --max-cost-usd <n> (paid).',
  replaces_duplicate: 'Forget the replaced fact if it is no longer true; the existing fact named here already says the new claim.',
};

/** A memory verb's `wait_ms` (wireWaitLeft), refused in the frozen v1 vocabulary. */
export function memoryWaitLeft(value: unknown): (() => number) | undefined {
  try { return wireWaitLeft(value); } catch (error) {
    if (!(error instanceof OperationError)) throw error;
    throw Object.assign(verbError('invalid_params', error.message, error.suggestion ?? ''), { canonical: 'invalid_write_wait', docs: error.docs });
  }
}

/** Apply the frozen contract at the verb boundary for CLI and every transport. */
export async function runMemoryWrite<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); } catch (error) {
    if (!(error instanceof OperationError)) throw error;
    if (error.protocolVersion === 1 && ['invalid_params','provenance_required','not_found','scope_denied','unavailable','budget_unsatisfiable','internal'].includes(error.code)) throw error;
    if (error.writeRequest) {
      const frozen = frozenVerbWriteError(error.writeRequest, error.writeError, error.message);
      // #6188: the frozen v1 code stays; the fence refusal's reason, location and issues ride along additively.
      if (error.canonicalCode === 'invalid_fence') Object.assign(frozen, { reason: error.reason, fence: error.fence, fenceIssues: error.fenceIssues });
      if (error.withdrawn) frozen.withdrawn = error.withdrawn;
      // GBRA-133: a pending import keeps its read-only status fix (a remember's renders `next: wait`), additively.
      if (frozen.detail === 'pending_import' && error.fix) Object.assign(frozen, { docs: error.docs, fix: error.fix });
      if (error.reason === 'uncommitted_local_edit') Object.assign(frozen, { reason: 'uncommitted_local_edit', retryable: false, docs: error.docs ?? 'docs/guides/write-refusals.md#uncommitted_local_edit' });
      throw frozen;
    }
    // #5575: the frozen wire code stays invalid_params; the envelope's canonical code is purged_content.
    if ((error.canonical ?? error.code) === 'purged_content') {
      const purged = verbError('invalid_params', error.message, error.suggestion ?? PURGED_SUGGESTION);
      purged.canonical = 'purged_content'; purged.writeError = 'purged_content';
      throw purged;
    }
    // Wave B: a segmented target is a caller-class refusal; the frozen wire code is invalid_params and the canonical code says why.
    if (error.canonicalCode === 'page_body_segmented') {
      const readStep = readsPageInPieces(error.fix);
      const segmented = verbError('invalid_params', error.message, !readStep && error.suggestion ? error.suggestion : writeFailureDiagnostic('page_body_segmented', error.message).suggestion);
      Object.assign(segmented, { canonical: 'page_body_segmented', writeError: 'page_body_segmented', fix: !readStep && error.fix ? error.fix : segmentedRememberFix() });
      throw segmented;
    }
    // GST-1387: a refresh fence is a retryable wait, not an outage: the frozen code stays unavailable, and the canonical code,
    // its retry_after_ms detail and its wait fix ride along so the caller retries the same request_id.
    if (error.code === 'worktree_refreshing') {
      const fenced = verbError('unavailable', error.message, error.suggestion ?? 'Retry the same request_id after retry_after_ms.', error.detail);
      Object.assign(fenced, { canonical: 'worktree_refreshing', docs: error.docs, fix: error.fix, retryable: true, requestId: error.requestId });
      throw markNotAdmitted(fenced);
    }
    // GST-5715: pre-admission uncommitted local edit wait carries retryable: true + not_admitted: true + retry_after_ms.
    if (error.code === 'source_changed' && error.reason === 'uncommitted_local_edit' && error.retryable === true && provesNotAdmitted(error)) {
      const waiting = verbError('unavailable', error.message, error.suggestion ?? 'Retry the same request_id after retry_after_ms.', error.detail);
      Object.assign(waiting, { canonical: 'source_changed', reason: 'uncommitted_local_edit', docs: error.docs, fix: error.fix, retryable: true, requestId: error.requestId });
      throw markNotAdmitted(waiting);
    }
    // GST-2492: a strict source that has no file to hold the fact (an exact page rule on a page-less entity) or cannot read
    // its access state refuses before admission; the frozen code stays and the canonical code, reason and fix ride along.
    if (error.code === 'git_home_required' || error.code === 'access_policy_pending') {
      const strict = verbError(error.code === 'git_home_required' ? 'invalid_params' : 'unavailable', error.message, error.suggestion ?? 'Inspect writer status before retrying.');
      Object.assign(strict, { canonical: error.code, reason: error.reason, why: error.why, docs: error.docs, fix: error.fix });
      throw strict;
    }
    // GBRA-504: a guest-source refusal keeps its frozen code (scope_denied for a non-writer, invalid_params for a writer's
    // change); the canonical code and docs ride along.
    if (error.code === 'source_writer_restricted' || error.code === 'guest_page_immutable') {
      const guest = verbError(error.code === 'source_writer_restricted' ? 'scope_denied' : 'invalid_params', error.message, error.suggestion ?? 'Do not retry.');
      Object.assign(guest, { canonical: error.code, docs: error.docs });
      throw guest;
    }
    // secrets.on_write: a refused secret keeps the frozen invalid_params; the canonical code, docs and why ride along.
    if (error.code === 'secret_in_write') {
      const secret = verbError('invalid_params', error.message, error.suggestion ?? 'Remove the secret and send the write again with a new request_id.');
      Object.assign(secret, { canonical: 'secret_in_write', docs: error.docs, why: error.why, detail: error.detail });
      throw secret;
    }
    // A withdrawal that needs the owner's typed code keeps the frozen scope_denied; the canonical code and the owner's step ride along.
    if (error.code === 'policy_confirm_required') {
      const owner = verbError('scope_denied', error.message, error.suggestion ?? 'Ask the owner; do not retry.', error.detail);
      Object.assign(owner, { canonical: 'policy_confirm_required', reason: error.reason, docs: error.docs, fix: error.fix });
      throw markNotAdmitted(owner);
    }
    // GBRA-585: an entity page this connection cannot read or write keeps the frozen code; page_not_found is the canonical
    // code (a caller refusal, not an outage, so no doctor step), and the next step is the save this connection can make.
    if (error.code === 'page_not_found') {
      const hidden = verbError('unavailable', error.message, 'The entity page is not readable or writable by this connection: it may not exist for it, or another member may keep that slug. '
        + 'Nothing was saved. Do not retry with share: true or as a create; remember the fact without share to keep it on your own member page, or ask the user who can read that page.');
      Object.assign(hidden, { canonical: 'page_not_found', writeError: 'page_not_found' });
      throw hidden;
    }
    const code = ['permission_denied','scope_denied','source_changed','writer_registration_required'].includes(error.code)
      ? 'scope_denied' : ['revision_required','revision_conflict','idempotency_conflict','invalid_params','page_identity_changed'].includes(error.code)
        ? 'invalid_params' : 'unavailable';
    const diagnostic = error.code === 'source_changed' ? writeFailureDiagnostic(error.code, error.message) : null;
    const frozen = verbError(code,diagnostic?.message ?? error.message,diagnostic?.suggestion ?? error.suggestion ?? 'Inspect writer status before retrying.');
    if (diagnostic) frozen.detail = diagnostic.reason;
    if (error.code === 'idempotency_conflict' && error.fix) frozen.fix = error.fix;
    // GST-1113: a refusal's reason (scope_page_not_shared, source_not_attested) rides along additively; the frozen code stays.
    if (error.reason && !frozen.reason) frozen.reason = error.reason;
    // #6608: an unbound-source refusal keeps its detail, docs and ask-the-user fix additively; the frozen code stays.
    // #10067: so does its read-only-mirror form.
    if (error.detail === 'unbound_source' || error.detail === 'read_only_mirror') Object.assign(frozen, { detail: error.detail, docs: error.docs, fix: error.fix, retryable: error.retryable });
    // GBRA-200: a write-grant refusal keeps the caller's writable sources and its retry fix additively.
    if (error.writableSourceIds) Object.assign(frozen, { writableSourceIds: error.writableSourceIds, fix: error.fix });
    if (isWriteErrorCode(error.code)) frozen.writeError=error.code;
    throw frozen;
  }
}

/** Queue states are additive detail; frozen MEMORY_VERBS v1 error codes never widen. */
export function frozenVerbWriteError(receipt: WriteReceipt, reason?: WriteErrorCode, message?: string): OperationError {
  const pending = !isTerminalWriteState(receipt.state);
  const writeError = reason ?? (pending ? 'write_pending'
    : receipt.state === 'conflict' ? 'revision_conflict'
      : receipt.state === 'cancelled' ? 'cancelled' : 'storage_error');
  const code = ['source_changed','permission_denied','scope_denied','writer_registration_required'].includes(writeError) ? 'scope_denied'
    : ['revision_required', 'revision_conflict', 'idempotency_conflict','invalid_params','page_identity_changed','purged_content','page_body_segmented'].includes(writeError) || writeError.startsWith('core_')
      ? 'invalid_params' : 'unavailable';
  const failure = writeFailureDiagnostic(writeError, message);
  // GST-2517: a door commit that landed before the row put the write in Git, so "nothing was saved" would be false.
  const landed = receipt.outcome?.persistence as { landed_before_row?: unknown; git_commit?: unknown } | undefined;
  const diagnostic = !pending && landed?.landed_before_row === true && typeof landed.git_commit === 'string' ? { ...failure,
    message: `The write did not finish: it ended with ${failure.reason} after Git commit ${landed.git_commit.slice(0, 12)} took its file change, and the database has not recorded it.`,
    suggestion: 'Git holds the change, and the next sync of the source imports it. Read the target before writing again: an append submitted again with a new request_id '
      + `adds its text twice, while a forget submitted again records its withdrawal without a second commit. ${failure.suggestion}` } : failure;
  // Loop 3 #9: a retained replayable remember (pinned entity_slug) refused pending_import must NOT append the contradictory "Submit with a new request_id" trailer;
  // an unpinned remember (entity_slug == null) is NOT eligible for automatic sync replay and MUST tell the caller to resubmit with a new request_id.
  const rememberTarget = receipt.target;
  const retainedReplayableRemember = !pending && rememberTarget !== undefined && diagnostic.reason === 'pending_import' && typeof rememberTarget.entity_slug === 'string';
  const unpinnedPendingRemember = !pending && rememberTarget !== undefined && diagnostic.reason === 'pending_import' && typeof rememberTarget.entity_slug !== 'string';
  const suggestion = pending
    ? pendingWriteHint(receipt)
    : receipt.state === 'cancelled'
        ? 'This request was cancelled. Submit a new request_id only if you want to make a new write.'
        : retainedReplayableRemember
            ? diagnostic.suggestion
            : unpinnedPendingRemember
                ? `${PENDING_IMPORT_OWNER} This remember has no pinned entity page so it is not eligible for automatic sync replay; inspect gbrain repair failed-writes or resubmit with a new request_id after sync imports the file.`
                : `${diagnostic.suggestion} Submit any corrected write with a new request_id. Reusing this request_id returns the same ${receipt.state === 'conflict' ? 'conflict' : 'outcome'}.`;
  const error = verbError(code,
    pending ? 'The write is accepted and awaiting completion; it is not committed.' : diagnostic.message,
    suggestion);
  if (!pending) error.detail = diagnostic.reason;
  if (writeError === 'purged_content') error.canonical = 'purged_content';
  if (writeError === 'page_body_segmented') Object.assign(error, { canonical: 'page_body_segmented', fix: segmentedRememberFix() });
  if (writeError === 'page_body_rows_unreadable') error.canonical = 'page_body_rows_unreadable';
  error.writeError = writeError;
  error.writeRequest = receipt;
  return error;
}

/** A pending receipt can never become an inserted/expired MEMORY_VERBS success. */
export function committedVerbOutcome(receipt: WriteReceipt): Record<string, unknown> {
  if (receipt.state !== 'committed') throw frozenVerbWriteError(receipt);
  if (!receipt.outcome) {
    throw verbError('internal', 'The committed write receipt has no result.',
      'Inspect the write request on the host. Do not submit a second write while its committed outcome is being recovered.');
  }
  return receipt.outcome;
}
