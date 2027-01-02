import type { WriteRequest } from './model.ts';
import type { WithdrawalTarget } from '../facts/withdrawal-discovery.ts';
import { fenceRepairCommitSubject, type FenceRepairReceipt } from '../fence-repair/receipt.ts';
import { contentRepairCommitSubject, contentRepairTrailer, type ContentRepairReceipt } from '../content-repair/receipt.ts';

export type EffectKind = 'git' | 'embedding' | 'withdrawal-mirror' | 'facts-backstop' | 'links';
/**
 * GST-5715 (Loop 3 #1): typed pre-publication Git HEAD baseline pin carried in Git effect JSONB and strict-door targets.
 * Always a Git blob OID + canonical file mode (or proved `absent`), never a raw SHA-256 content digest.
 */
export type GitHeadPin =
  | { mode: 'absent'; head_blob_before: 'absent' }
  | { mode: '100644' | '100755'; head_blob_before: string };

export function isGitHeadPin(value: unknown): value is GitHeadPin {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (v.mode === 'absent') return v.head_blob_before === 'absent';
  if (v.mode === '100644' || v.mode === '100755') {
    return typeof v.head_blob_before === 'string' && /^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(v.head_blob_before);
  }
  return false;
}

export function sameGitHeadPin(a: GitHeadPin, b: GitHeadPin): boolean {
  return a.mode === b.mode && a.head_blob_before === b.head_blob_before;
}
/** Brain config key gating the remote mention-links effect; unset is on, false/0/no/off turns it off. */
export const REMOTE_AUTO_LINKS_KEY = 'mcp.remote_auto_links';
/** link_source owned by the `links` effect; reconciliation of this producer never touches other producers' edges. */
export const REMOTE_MENTION_LINK_SOURCE = 'mcp-remote-mention';
/**
 * Operations whose remote publications queue a whole-page `links` effect. #7122: a remote append_page queues one
 * scoped to the truth bytes it appended (`data.range`, effect-links.ts), so it never re-reads the page.
 */
export const REMOTE_MENTION_OPERATIONS: readonly string[] = ['put_page', 'capture', 'edit_page'];
/** #7122: the stored truth-region bytes [start, end) an append added and their SHA-256, the only text its `links` effect reads. */
export interface AppendedRange { start: number; end: number; sha256: string }
/**
 * Commit metadata a trusted local preparer attaches to a page file target
 * (a fence or content repair): the subject when the file commits alone, its
 * body line when it commits with other files, and the `gbrain-repair:` Git
 * trailer (`<hold_code> <tier> <confidence>`) the Git effect prints after a
 * blank line, so `git log --format=%(trailers)` finds every repair commit.
 * Location only, never page text.
 */
export interface GitCommitNote { subject: string; line: string; trailers?: string[] }
const safe = (path: string) => path.replace(/[\u0000-\u001f\u007f]/g, '?');
/** A fence-repaired file's note: `fenceRepairCommitSubject` alone, `<path> (<classes>)` as its line in a batched commit, trailer `gbrain-repair: invalid_fence <tier> high`. */
export function fenceRepairCommit(path: string, classes: readonly string[], tier: FenceRepairReceipt['tier'] = 'deterministic'): GitCommitNote {
  return { subject: fenceRepairCommitSubject(path, classes), line: `${safe(path)} (${classes.join(', ')})`, trailers: [`gbrain-repair: invalid_fence ${tier} high`] };
}
/** #6377 a slug-conflict repair's note: `gbrain: repair frontmatter slug in <path>`, `<path> (frontmatter_slug_conflict)` in a batch, trailer from the receipt's tier and confidence. */
export function contentRepairCommit(path: string, receipt: Pick<ContentRepairReceipt, 'tier' | 'confidence'>): GitCommitNote {
  return { subject: contentRepairCommitSubject(path), line: `${safe(path)} (frontmatter_slug_conflict)`, trailers: [contentRepairTrailer(receipt)] };
}
/** GST-1601: the trailer key of an adopted local edit's commit; its values ride the commit-ledger line (`adopted`). */
export const ADOPTED_TRAILER_KEY = 'gbrain-adopted';
/**
 * GST-1601 an adopted local edit's note: subject `gbrain: adopt local edit to <path>`, trailers
 * `gbrain-adopted: <path>: worktree blob <blob> over revision <revision>` and `gbrain-author: unknown` (nobody coordinated the edit).
 */
export function localEditAdoptionCommit(path: string, blob: string, revision: string): GitCommitNote {
  return { subject: `gbrain: adopt local edit to ${safe(path)}`, line: `${safe(path)} (adopted local edit)`,
    trailers: [`${ADOPTED_TRAILER_KEY}: ${safe(path)}: worktree blob ${blob} over revision ${revision}`, 'gbrain-author: unknown'] };
}
/** The note of a write that keeps a frontmatter edit made in the file outside gbrain; its commit is checked like that edit's own would be. */
export function keptFrontmatterCommit(path: string): GitCommitNote {
  return { subject: '', line: `${safe(path)} (kept local frontmatter)`, trailers: [`${ADOPTED_TRAILER_KEY}: ${safe(path)}: frontmatter edited outside gbrain`] };
}
/** `note` with the trailers of `kept` as well. */
export const withNoteOf = (kept: GitCommitNote | undefined, note: GitCommitNote): GitCommitNote =>
  kept?.trailers ? { ...note, trailers: [...note.trailers ?? [], ...kept.trailers] } : note;
/** The `gbrain-adopted:` values among a commit's notes, for its ledger line. */
export function adoptedBy(trailers: Iterable<string>): string[] {
  const key = `${ADOPTED_TRAILER_KEY}: `;
  return [...trailers].filter(trailer => trailer.startsWith(key)).map(trailer => trailer.slice(key.length));
}
/** `rule`: for `git_target_ignored`, the .gitignore rule that excludes the file (`<file>:<line>: <pattern>`); for `git_hook_refused`, the hook and what it said. */
export interface ParkedTarget { slug?: string; error_code: string; rule?: string }
/** #7423 / #7378: a settled target: under a declared db_only dir (`declared`), or its current bytes proved on the fetched remote (effect-settle.ts). */
export type SettledTarget = { slug: string; declared: string }
  | { slug: string; path: string; remote_ref: string; remote_commit: string; blob: string; receipt_request_id: string };
/** #7985: a target of a retired former-binding effect: its page is gone, deleted, replaced or past the revision the effect owed, or its source was replaced. */
export type RetiredTarget = { slug: string; page: 'source_replaced' | 'absent' | 'deleted' | 'replaced' | 'moved'; owed_revision: string | null; current_revision?: string };
export type SettlementProof = { kind: 'db_only'; worktree_id: string; targets: SettledTarget[] }
  | { kind: 'superseded_remote'; former_worktree_id: string; worktree_id: string; targets: SettledTarget[] }
  | { kind: 'former_binding_retired'; reason: 'source_replaced' | 'page_moved'; former_worktree_id: string | null; former_incarnation: string;
    worktree_id: string; source_incarnation: string | null; targets: RetiredTarget[] };
/** The disposition `gbrain sources writer settle-effects` records on a Git effect whose retry can never succeed. */
export interface EffectSettlement { reason: SettlementProof['kind']; at: string; host_id: string; plan_hash: string; proof: SettlementProof }
/** `page_body_segmented`: a segmented page an older binary's mirror or Git scan passed by; this one mirrors and commits it. */
/** `preview_changed`: a `gbrain repair segmented-mirror` target whose file or render no longer has the hash its preview approved (`data.approved_file`). */
export interface SkippedTarget { slug: string; reason: 'metafile' | 'file_database_drift' | 'page_body_segmented' | 'withdrawal_not_mirrored' | 'preview_changed' }
/** The code a page behind a failed withdrawal mirror is parked with: its file may still hold the withdrawn text. */
export const WITHHELD_BY_MIRROR = 'withdrawal_mirror_failed';
/** A Git or withdrawal target parks after this many consecutive execution failures. */
export const PARK_AFTER_FAILURES = 5;
/**
 * A withdrawal mirror's recovery record. Version 1 embeds the mirrored file (`after`, base64). Version 2 is a segmented
 * page's file, never held whole: `after` is null and `staging.publication` names the file streamed from the page's
 * segments by path, SHA-256 (`afterHash`) and length, written once the record is durable (effect-recovery.ts).
 */
export interface EffectRecovery {
  version: 1 | 2;
  kind: 'withdrawal-mirror';
  path: string;
  root: string;
  beforeHash: string | null;
  afterHash: string;
  after: string | null;
  mode: number | null;
  ownerEpoch: string;
  pageId: number;
  sourceIncarnation: string;
  slug: string;
  revision: string;
  staging?: import('./staging.ts').RecoveryStaging;
}
/** At most this many skipped scan targets are recorded on one effect. */
export const SKIPPED_TARGET_LIMIT = 100;

export interface PersistenceEffect {
  id: string | number;
  request_id: string;
  kind: EffectKind;
  revision: string | null;
  source_id: string;
  source_incarnation: string;
  worktree_id: string | null;
  data: { version?: 2; targets?: WithdrawalTarget[]; slug?: string; page_id?: number; relative_path?: string; expected_hash?: string | null; after_slug?: string; source_id?: string; source_scan?: boolean; visibility?: 'private' | 'world'; embedding_attempt_base?: number; embedding_retry_base?: number;
    /** #13031: a multi-page Git target written by a version that changes facts tables line by line (unimported-file.ts). */
    facts_in_place?: boolean;
    /** Wave B: the occurrences a segmented write added; its embedding effect embeds only their chunk rows. */
    occurrence_ids?: number[];
    /** #7122: an append's `links` effect mines only these appended truth bytes and never removes an edge. */
    range?: AppendedRange;
    /** A single-file Git target's GitCommitNote, when its preparer gave one. */
    commit_subject?: string;
    commit_line?: string;
    /** One Git trailer line each (a repair's and a reason's). An effect an older release queued carries one `commit_trailer`. */
    commit_trailers?: string[];
    commit_trailer?: string;
    /** G2 (git-door.ts): the file was committed with its publication (a strict source); the effect only pushes. */
    push_only?: boolean;
    /** #12022: page A's deleted canonical file committed ahead of walking rewritten derived target pages B. */
    deleted_target?: { relative_path: string; slug?: string; expected_hash?: string | null; head_pin?: GitHeadPin; push_only?: boolean };
    deleted_target_done?: boolean;
    /** #12022: text-free hashes of non-tombstoned derived fence rows stripped from target pages B so withdrawal-mirror matches clean pre-scrub files (inline and segmented, including mixed tombstoned + multi-input). */
    stripped_rows?: Record<string, Array<{ row_num: number; claim_sha256: string; visibility: string }>>;
    /** #10357: coordinated multi-file Git target for a shared-skill bundle publication. */
    skill_bundle?: boolean;
    bundle_files?: Array<{ relative_path: string; expected_hash: string | null }>;
    /** GST-5715 (Loop 3 #1): V1 pre-publication Git HEAD baseline pin verified under the worktree lock in commitGitTargets. */
    head_pin?: GitHeadPin;
    /** GST-5715 (Loop 3 #1): V2 per-path pre-publication Git HEAD baseline pins (worktree-relative path -> pin, including removals). */
    head_pins?: Record<string, GitHeadPin>;
    /** #13743: files committed while no branch was checked out, by path, with the commit; put back if the way back to a branch dropped it. */
    waited?: Record<string, string>;
    /** The same, for the page walk in progress. */
    passing?: Record<string, string>;
    /** Consecutive execution failures of the current Git or withdrawal target. */
    target_failures?: number;
    /** GBRA-133: consecutive `writer_busy` retries of this streak, when the streak began and when its last retry was recorded (ISO). */
    busy_retries?: number;
    busy_since?: string;
    busy_at?: string;
    /** The target `target_failures` belongs to; a different target starts from zero. */
    failing_target?: string;
    /** Targets set aside after repeated failures; a slugless entry parks the whole effect. */
    parked?: ParkedTarget[];
    /** Parked scan targets an explicit retry authorized for one more attempt. */
    retry_slugs?: string[];
    /** Explicit retry authorizations granted to this effect's parked targets. */
    retried?: number;
    /** #5396: scan targets passed without a file publication (a sync-skip metafile, or a file with an uncoordinated local edit). */
    skipped?: SkippedTarget[];
    /** A `gbrain repair segmented-mirror` target: the file and render SHA-256 its preview approved; the mirror rewrites the file only while both still match. */
    approved_file?: { slug: string; file_sha256: string; expected_sha256: string };
    /** GBRA-130 A-12: pages whose file this withdrawal mirror rewrote, recorded by its recovery with the cursor step. */
    published?: string[];
    /** The SHA-256 of the bytes this mirror wrote to each published page's file, at the page revision it rendered. */
    published_files?: Record<string, { hash: string; revision: string }>;
    /** #7423 / #7378: present while the effect is settled; every reader of parked and held effects skips it. */
    settled?: EffectSettlement;
    /** Every settle and unsettle of this effect, oldest first; never trimmed. */
    settlements?: Array<Record<string, unknown> & { action: 'settled' | 'unsettled'; at: string; host_id: string; plan_hash: string }> };
  state: 'queued' | 'running' | 'committed' | 'failed';
  execution_token: string | null;
  claim_expires_at: string | Date | null;
  attempts: number;
  error_code: string | null;
  recovery: EffectRecovery | null;
  recovery_bytes: string | number;
  outcome: Record<string, unknown> | null;
}
export type EffectRequest = Pick<WriteRequest, 'id' | 'source_id' | 'source_incarnation' | 'slug' | 'worktree_id'>;
