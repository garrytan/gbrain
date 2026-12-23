import { existsSync, readFileSync } from 'node:fs';
import { isUtf8 } from 'node:buffer';
import { join } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { fenceLockRow, syncLockId, tryAcquireDbLock } from '../db-lock.ts';
import type { GBrainConfig } from '../config.ts';
import { contentHash } from '../utils.ts';
import { opError, OperationError } from '../ops/contract.ts';
import { readFix, trustedCliRequired } from '../ops/op-fix.ts';
import { sha256, stableJson } from '../persistence/digest.ts';
import { clearApprovedSet, loadApprovedSet, previewChangedError, previewHash, saveApprovedSet } from '../persistence/preview-approval.ts';
import { managedPersistenceEnabled, getWorktreeBinding } from '../persistence/ownership.ts';
import { sourceSpeakerOwnerStamp, type SpeakerOwnerMarker } from './speaker-owner.ts';
import { positive, proveStoredSpeakerOwner, spliceSpeakerOwnerFrontmatter, type ProofPage } from './speaker-backfill-proof.ts';
import { ownerMemberId } from '../access/owner.ts';
import { readRecordedOwnerEntities } from './owner-entity-record.ts';
import { parseGoogleSourceConfig } from '../google/source-config.ts';
import { readProjectionSnapshot, preparePageProjection, installPageProjection } from '../page-state/projections.ts';
import { regularPageVersionToken, outcomeSession } from '../facts/conversation-window-extract.ts';
import { NON_EXTRACTABLE_AUDIT_SOURCE, TERMINAL_AUDIT_SOURCE } from '../facts/audit-sources.ts';
import { maintenanceTransaction } from '../persistence/attribution.ts';
import { withTrustKeep } from '../persistence/context.ts';
import { prepareFileTarget, fileMatchesSnapshot } from '../persistence/page-prepare.ts';
import { addsOnlyPageWrite } from '../persistence/pending-import.ts';
import { maintenancePreflight, submitMaintenanceIntent, submitDatabaseMaintenanceIntent } from '../persistence/prepared-maintenance.ts';
import type { PreparedMutation } from '../persistence/coordinator.ts';
import { isTerminal, type WriteRequest } from '../persistence/model.ts';
import { getWriteRequest } from '../persistence/journal.ts';
import { authorizeStoredRequest } from '../persistence/authority.ts';
import { waitForWrite, writeResponse } from '../persistence/service.ts';
import { isPrivacyPrivatePage } from '../search/private-visibility.ts';
import { isWriteThroughDisabled } from '../write-through.ts';
import { isSourceDbOnlySlug } from '../persistence/source-storage.ts';
import { assertLegacyFilesystemWriter } from '../persistence/filesystem-guard.ts';
import { isWriteTargetContained } from '../path-confine.ts';
import { replaceableFile } from '../facts/file-body-guard.ts';
import { atomicWriteFileSync } from '../atomic-write.ts';
import { resolveOwnedDestination } from '../owned-folder/destination.ts';
import { commitOwnedBatch, readOwnedState, writeOwnedState } from '../owned-folder/writer.ts';
import { acquireCommitLock, COMMIT_LOCK_ENV, commitAndPush } from '../git/commit-push.ts';
import { git } from '../git/git-run.ts';
import { literalPathspecs } from '../git-env.ts';

export { proveStoredSpeakerOwner, spliceSpeakerOwnerFrontmatter } from './speaker-backfill-proof.ts';
export const IDENTITY_BACKFILL_INTENT = 'managed_maintenance_identity_backfill';
const command = 'identity-backfill';
type Kind = 'imessage' | 'google';
type StoredPage = ProofPage & { id: number; revision: string; timeline: string; tags: string[] };
const gbrainCmd = (brainFlag?: string) => brainFlag ? ['gbrain', '--brain', brainFlag] : ['gbrain'];

interface BackfillOptions { sourceId: string; slugs?: string[]; limit?: number; brainId?: string; brainFlag?: string; retryDelayMs?: number }
interface Source { id: string; kind: Kind; incarnation: string; account: string | null; local_path: string | null; config: Record<string, unknown> }
interface Item {
  page_id: number; slug: string; revision: string; old_content_hash: string; new_content_hash: string; content_author: string; marker: SpeakerOwnerMarker;
  file_mode: 'database' | 'managed' | 'google_git' | 'google_file' | 'owned_folder'; expected_file_sha: string | null; post_file_sha: string | null;
}
export interface IdentityBackfillPreview {
  source_id: string; source_kind: Kind; source_incarnation: string; member: string | null; bound_members: string[];
  brain_id: string | null; limit: number; slugs_filter: string[] | null;
  dry_run: true; estimated_spend_usd: 0; preview_hash: string; eligible: number; skipped: Record<string, number>;
  sample: string[]; has_more: boolean; items: Item[]; apply_argv: string[];
}
function baseArgv(opts: BackfillOptions) {
  return [...gbrainCmd(opts.brainFlag ?? opts.brainId), 'identity', 'backfill', '--source', opts.sourceId,
    ...(opts.slugs?.length ? ['--slugs', opts.slugs.join(',')] : []), ...(opts.limit !== undefined ? ['--limit', String(opts.limit)] : [])];
}
function previewArgv(opts: BackfillOptions) { return [...baseArgv(opts), '--json']; }
function refusal(code: string, message: string, suggestion: string, argv: string[]) {
  return Object.assign(new OperationError(code, message, suggestion), { fix: readFix(message, { argv }) });
}
async function sourceFor(engine: BrainEngine, id: string, brainFlag?: string): Promise<Source> {
  const [source] = await engine.executeRaw<Source>(`SELECT id, incarnation, local_path, config, config->>'kind' AS kind, config->>'g_account' AS account
    FROM sources WHERE id=$1 AND NOT archived`, [id]);
  if (source?.kind !== 'imessage' && source?.kind !== 'google') throw refusal('invalid_params', 'Choose an active Google or iMessage source.',
    'List active sources with gbrain sources list --json, then pass a Google or iMessage source id.', [...gbrainCmd(brainFlag), 'sources', 'list', '--json']);
  return source;
}
async function isMemberRebound(engine: BrainEngine, source: Source, member: string | null): Promise<boolean> {
  if (source.kind !== 'imessage') return false;
  const recorded = await readRecordedOwnerEntities(engine, source.id);
  if (!recorded.length) return false;
  const brainOwner = member !== null ? await ownerMemberId(engine) : null;
  return recorded.some(entry => (entry.member !== null && entry.member !== member)
    || (entry.member === null && member !== null && member !== brainOwner));
}
const storedSelect = `SELECT p.id,p.slug,p.type,p.title,p.compiled_truth,p.timeline,p.frontmatter,p.source_path,p.body_storage,
  p.knowledge_revision AS revision,p.content_hash,p.content_author,p.content_author_hash,ARRAY(SELECT t.tag FROM tags t WHERE t.page_id=p.id) AS tags
  FROM pages p WHERE p.source_id=$1 AND p.deleted_at IS NULL`;
const drift = (sourceId: string, slug: string, brainFlag?: string) => refusal('file_database_drift', 'The reviewed file and database page no longer match: ' + slug,
  `Preview ${slug} again with gbrain identity backfill --source ${sourceId} --slugs ${slug} --json after syncing the file and database.`, previewArgv({ sourceId, slugs: [slug], brainFlag }));

function readReviewedFile(path: string, sourceId: string, slug: string, brainFlag?: string): string {
  const bytes = readFileSync(path);
  if (!isUtf8(bytes)) throw drift(sourceId, slug, brainFlag);
  return bytes.toString('utf8');
}
function markedHash(page: StoredPage, marker: SpeakerOwnerMarker) {
  return contentHash({ type: page.type, title: page.title, compiled_truth: page.compiled_truth, timeline: page.timeline,
    tags: page.tags, frontmatter: { ...page.frontmatter, speaker_owner: marker } });
}

async function fileLocation(engine: BrainEngine, source: Source, page: StoredPage, brainFlag?: string) {
  const rel = page.source_path || page.slug + '.md';
  if (await managedPersistenceEnabled(engine)) {
    if (source.kind === 'imessage' || isPrivacyPrivatePage(page) || await isWriteThroughDisabled(engine)) return null;
    const binding = await getWorktreeBinding(engine, source.id);
    if (!binding) return null;
    const snapshot = await engine.readPageSnapshot(page.slug, { sourceId: source.id });
    if (!snapshot || snapshot.revision !== page.revision) throw drift(source.id, page.slug, brainFlag);
    const file = await prepareFileTarget(engine, { source_id: source.id, slug: page.slug, worktree_id: binding.worktree_id }, snapshot, null);
    return file ? { mode: 'managed' as const, path: file.path, root: file.root, rel } : null;
  }
  if (source.kind === 'imessage') {
    const owned = await readOwnedState(engine, source.id, source.incarnation, source.kind);
    if (!owned?.files[rel]) return null;
    const dest = await resolveOwnedDestination(engine, source.id, owned.push_urls);
    if (dest.record !== 'folder' || owned.held?.[rel]) throw drift(source.id, page.slug, brainFlag);
    return { mode: 'owned_folder' as const, root: dest.folder, path: join(dest.folder, rel), rel, owned, dest };
  }
  const dir = parseGoogleSourceConfig(source.config ?? {}, source.local_path ?? '').dir;
  if (!dir || await isWriteThroughDisabled(engine) || isSourceDbOnlySlug(dir, page.slug, 'refuse')) return null;
  const path = join(dir, rel);
  if (!isWriteTargetContained(path, dir)) throw drift(source.id, page.slug, brainFlag);
  const top = git(dir, ['rev-parse', '--show-toplevel']);
  if (top.code !== 0) {
    if (/not a git repository \(or any /i.test(top.stderr)) return { mode: 'google_file' as const, path, root: dir, rel };
    throw opError('git_unavailable', `Could not inspect Git state for ${dir}: ${top.stderr.trim() || 'git rev-parse failed'}`,
      'Fix the Git repository permissions or safe.directory configuration before retrying.');
  }
  const repo = top.stdout.trim();
  const tracked = git(repo, ['ls-files', '--error-unmatch', '--', ...literalPathspecs([path])]);
  if (tracked.code === 0) return { mode: 'google_git' as const, path, root: dir, rel, repo };
  if (tracked.code === 1) return { mode: 'google_file' as const, path, root: dir, rel };
  throw opError('git_unavailable', `Could not check Git tracking state for ${path}: ${tracked.stderr.trim() || 'git ls-files failed'}`,
    'Fix the Git repository state before retrying.');
}

const isDriftError = (error: unknown) => error instanceof OperationError
  && (error.code === 'file_database_drift' || error.detail === 'file_database_drift' || error.detail === 'canonical_file_missing');

async function fileEvidence(engine: BrainEngine, source: Source, page: StoredPage, marker: SpeakerOwnerMarker, brainFlag?: string): Promise<
  { ok: true; file_mode: Item['file_mode']; expected_file_sha: string | null; post_file_sha: string | null } | { ok: false }
> {
  try {
    const loc = await fileLocation(engine, source, page, brainFlag);
    if (!loc) return { ok: true, file_mode: 'database', expected_file_sha: null, post_file_sha: null };
    if (!isWriteTargetContained(loc.path, loc.root) || !existsSync(loc.path)) return { ok: false };
    const bytes = readReviewedFile(loc.path, source.id, page.slug, brainFlag);
    const content = spliceSpeakerOwnerFrontmatter(bytes, marker);
    const snapshot = await engine.readPageSnapshot(page.slug, { sourceId: source.id });
    if (!content || !snapshot || snapshot.revision !== page.revision || !await fileMatchesSnapshot(engine, page.slug, bytes, snapshot, loc.rel)) return { ok: false };
    return { ok: true, file_mode: loc.mode, expected_file_sha: sha256(bytes), post_file_sha: sha256(content) };
  } catch (error) {
    if (isDriftError(error)) return { ok: false };
    throw error;
  }
}
function manifestHash(m: Omit<IdentityBackfillPreview, 'preview_hash' | 'apply_argv'>) {
  return previewHash({ kind: 'identity-backfill-v1', brain_id: m.brain_id, source_id: m.source_id, source_incarnation: m.source_incarnation,
    source_kind: m.source_kind, member: m.member, bound_members: m.bound_members, limit: m.limit, slugs_filter: m.slugs_filter, skipped: m.skipped,
    items: m.items.map(i => [i.page_id, i.slug, i.revision, i.old_content_hash, i.new_content_hash, i.content_author, i.marker, i.file_mode, i.expected_file_sha]) });
}

export async function previewIdentityBackfill(engine: BrainEngine, opts: BackfillOptions): Promise<IdentityBackfillPreview> {
  const source = await sourceFor(engine, opts.sourceId, opts.brainFlag ?? opts.brainId);
  const stamp = await sourceSpeakerOwnerStamp(engine, source.id);
  const idFix = [...gbrainCmd(opts.brainFlag ?? opts.brainId), 'identity', '--json'];
  if (!stamp) throw refusal('shared_source_unowned', 'This source does not belong to one person. No owner speaker can be proven.',
    'Inspect owner and source bindings with gbrain identity --json, or bind the source to one member.', idFix);
  if (await isMemberRebound(engine, source, stamp.member)) throw refusal('shared_source_unowned',
    'This iMessage source previously recorded owner facts for another member on the same incarnation, so historical "Me" turns cannot be reassigned safely.',
    'Inspect owner and source bindings with gbrain identity --json before backfilling.', idFix);
  const limit = Math.min(1000, opts.limit ?? 200);
  if (!positive(limit)) throw refusal('invalid_params', 'Use a positive whole number for --limit.',
    `Pass --limit between 1 and 1000, then run gbrain identity backfill --source ${opts.sourceId} --json.`, previewArgv({ sourceId: opts.sourceId, brainFlag: opts.brainFlag ?? opts.brainId }));
  const slugs = opts.slugs ? [...new Set(opts.slugs)].sort() : null;
  const bound = await engine.executeRaw<{ member_id: string }>('SELECT member_id FROM access_member_sources WHERE source_id=$1 ORDER BY member_id', [source.id]);
  const items: Item[] = [];
  const skipped: Record<string, number> = {};
  let cursor = 0, has_more = false;
  for (;;) {
    const pages = await engine.executeRaw<StoredPage>(storedSelect + ' AND ($2::text[] IS NULL OR slug=ANY($2)) AND id>$3 ORDER BY id LIMIT 32', [source.id, slugs, cursor]);
    for (const page of pages) {
      cursor = Number(page.id);
      const proof = proveStoredSpeakerOwner(page, source.kind, stamp, source.account);
      if ('reason' in proof) { skipped[proof.reason] = (skipped[proof.reason] ?? 0) + 1; continue; }
      const marker = proof.marker;
      const file = await fileEvidence(engine, source, page, marker, opts.brainFlag ?? opts.brainId);
      if (!file.ok) { skipped.file_drift = (skipped.file_drift ?? 0) + 1; continue; }
      if (items.length === limit) { has_more = true; break; }
      items.push({ page_id: cursor, slug: page.slug, revision: page.revision, old_content_hash: page.content_hash!,
        new_content_hash: markedHash(page, marker), content_author: page.content_author!, marker,
        file_mode: file.file_mode, expected_file_sha: file.expected_file_sha, post_file_sha: file.post_file_sha });
    }
    if (has_more || pages.length < 32) break;
  }
  const manifest = { source_id: source.id, source_kind: source.kind, source_incarnation: source.incarnation, member: stamp.member,
    brain_id: opts.brainId ?? await engine.readPersistenceBrainId(), bound_members: bound.map(r => r.member_id), limit, slugs_filter: slugs,
    dry_run: true as const, estimated_spend_usd: 0 as const, eligible: items.length, skipped, sample: items.slice(0, 10).map(i => i.slug), has_more, items };
  const hash = manifestHash(manifest);
  return { ...manifest, preview_hash: hash, apply_argv: [...baseArgv(opts), '--apply', '--expect', hash] };
}

type Outcome = 'applied' | 'already_applied' | 'changed' | 'file_drift';
type Manifest = Pick<IdentityBackfillPreview, 'source_id' | 'source_incarnation' | 'source_kind' | 'member'>;

async function checkItem(engine: BrainEngine, manifest: Manifest, item: Item, brainFlag?: string, verifyFile = true) {
  const source = await sourceFor(engine, manifest.source_id, brainFlag);
  if (source.incarnation !== manifest.source_incarnation || source.kind !== manifest.source_kind
      || (await sourceSpeakerOwnerStamp(engine, source.id))?.member !== manifest.member
      || await isMemberRebound(engine, source, manifest.member)) return 'changed' as const;
  const [page] = await engine.executeRaw<StoredPage>(storedSelect + ' AND p.slug=$2', [source.id, item.slug]);
  if (!page || Number(page.id) !== item.page_id || page.content_author !== 'connector:' + source.kind || page.content_author !== item.content_author
      || !page.content_hash || page.content_author_hash !== page.content_hash) return 'changed' as const;
  if (page.content_hash === item.new_content_hash && stableJson(page.frontmatter.speaker_owner ?? null) === stableJson(item.marker)) return 'already_applied' as const;
  if (page.revision !== item.revision || page.content_hash !== item.old_content_hash) return 'changed' as const;
  const proof = proveStoredSpeakerOwner(page, source.kind, { member: manifest.member }, source.account);
  if (!('marker' in proof) || stableJson(proof.marker) !== stableJson(item.marker)
      || markedHash(page, proof.marker) !== item.new_content_hash) return 'changed' as const;
  if (verifyFile) {
    try {
      const loc = await fileLocation(engine, source, page, brainFlag);
      if ((loc?.mode ?? 'database') !== item.file_mode) return 'file_drift' as const;
    } catch (error) {
      if (isDriftError(error)) return 'file_drift' as const;
      throw error;
    }
  }
  return { source, page };
}

async function applySpeakerOwnerPatchInTx(tx: BrainEngine, manifest: Manifest, item: Item, beforePatch?: (source: Source, page: StoredPage) => Promise<void>, verifyFile = false): Promise<Outcome> {
  const checked = await checkItem(tx, manifest, item, undefined, verifyFile);
  if (typeof checked === 'string') return checked;
  const { source, page } = checked;
  const current = await readProjectionSnapshot(tx, item.slug, source.id, { allowUnsealed: true });
  if (!current || current.snapshot.revision !== item.revision || current.snapshot.sourceIncarnation !== manifest.source_incarnation) return 'changed';
  const chunks = await preparePageProjection(current);
  if (beforePatch) await beforePatch(source, page);
  await tx.createVersion(item.slug, { sourceId: source.id });
  const patched = await tx.executeRaw(`UPDATE pages SET frontmatter=jsonb_set(frontmatter,'{speaker_owner}',$3::text::jsonb),
    content_hash=$4,updated_at=now(),content_author=$8,content_author_hash=NULL WHERE source_id=$1 AND slug=$2 AND id=$5
    AND knowledge_revision=$6::uuid AND content_hash=$7 AND deleted_at IS NULL AND NOT(frontmatter ? 'speaker_owner')
    AND content_author=$8 AND content_author_hash=content_hash RETURNING id`,
  [source.id,item.slug,JSON.stringify(item.marker),item.new_content_hash,item.page_id,item.revision,item.old_content_hash,item.content_author]);
  if (!patched.length) throw new OperationError('revision_conflict', 'The reviewed page changed before its marker was written.',
    `Preview the source again with gbrain identity backfill --source ${source.id} --json.`);
  const next = await readProjectionSnapshot(tx, item.slug, source.id, { allowUnsealed: true });
  if (!next) throw new OperationError('revision_conflict', 'The marked page could not be sealed.',
    `Preview the source again with gbrain identity backfill --source ${source.id} --json.`);
  await installPageProjection(tx, next, chunks.chunks, { seal: true, preserveEmbeddings: true, code: chunks.code });
  const oldToken = regularPageVersionToken(current.snapshot.page);
  const newToken = regularPageVersionToken(next.snapshot.page);
  const t = TERMINAL_AUDIT_SOURCE, n = NON_EXTRACTABLE_AUDIT_SOURCE;
  await tx.executeRaw(`UPDATE facts SET source_session=CASE WHEN source=$3 THEN $5 WHEN source=$4 THEN $6 END
    WHERE source_id=$1 AND source_markdown_slug=$2 AND expired_at IS NULL AND source=ANY(ARRAY[$3,$4]::text[]) AND starts_with(source_session, source || ':') AND right(source_session, length($7::text) + 1) = ':' || $7::text`,
  [source.id,item.slug,t,n,outcomeSession(t,item.slug,newToken),outcomeSession(n,item.slug,newToken),oldToken]);
  await tx.executeRaw(`INSERT INTO extract_atoms_page_state(source_incarnation,page_id,content_hash,fail_count,tombstoned,partial_input_chars,input_sha256,updated_at)
    SELECT source_incarnation,page_id,$4,fail_count,tombstoned,partial_input_chars,input_sha256,updated_at FROM extract_atoms_page_state
    WHERE source_incarnation=$1 AND page_id=$2 AND content_hash=$3 ON CONFLICT DO NOTHING`, [source.incarnation,item.page_id,item.old_content_hash,item.new_content_hash]);
  await tx.executeRaw(`INSERT INTO chronicle_page_state(source_id,page_id,content_hash,extractor_version,slug,state,reason,trigger,principal_kind,principal_id,
    no_extract,attempts,next_attempt_at,cost_usd,unpriced,event_slugs,event_hashes,decided_at,updated_at,pricing_policy,judge_input_hash,judge_window_chars,judge_window_hash,judge_input_failures)
    SELECT source_id,page_id,$4,extractor_version,slug,state,reason,trigger,principal_kind,principal_id,
    no_extract,attempts,next_attempt_at,0,false,event_slugs,event_hashes,decided_at,updated_at,pricing_policy,judge_input_hash,judge_window_chars,judge_window_hash,judge_input_failures
    FROM chronicle_page_state WHERE source_id=$1 AND page_id=$2 AND content_hash=$3 AND state IN ('extracted','skipped') ON CONFLICT DO NOTHING`,
  [source.id,item.page_id,item.old_content_hash,item.new_content_hash]);
  return 'applied';
}

export async function prepareIdentityBackfill(engine: BrainEngine, row: WriteRequest): Promise<PreparedMutation> {
  if (row.authority.remote || row.intent?.kind !== IDENTITY_BACKFILL_INTENT) throw trustedCliRequired('Backfilling speaker identity requires a trusted local writer.');
  await authorizeStoredRequest(engine, row);
  const hash = String(row.intent.preview_hash);
  const saved = await loadApprovedSet<IdentityBackfillPreview>(engine, { command, hash, previewCommand: previewArgv({ sourceId: row.source_id }).join(' ') });
  const m = saved.items[0];
  const item = m?.items.find(i => i.slug === row.slug);
  if (!m || manifestHash(m) !== hash || m.source_id !== row.source_id || m.source_incarnation !== row.source_incarnation || !item
      || item.page_id !== Number(row.page_id) || item.revision !== row.intent.expected_revision) throw new OperationError('revision_conflict', 'The admitted page does not match its approved revision.',
    `Preview the source again with gbrain identity backfill --source ${row.source_id} --json.`);
  const check = await checkItem(engine, m, item);
  if (check === 'file_drift') throw drift(m.source_id, item.slug);
  if (typeof check === 'string') throw new OperationError('revision_conflict', 'The page or its owner changed before publication.',
    `Preview the source again with gbrain identity backfill --source ${row.source_id} --json.`);
  let file: PreparedMutation['file'];
  if (row.worktree_id && check.source.kind !== 'imessage' && !isPrivacyPrivatePage(check.page)) {
    const snapshot = await engine.readPageSnapshot(item.slug, { sourceId: m.source_id });
    if (!snapshot || snapshot.revision !== item.revision) throw new OperationError('revision_conflict', 'The reviewed page changed.',
      `Preview the source again with gbrain identity backfill --source ${m.source_id} --json.`);
    const target = await prepareFileTarget(engine, row, snapshot, null);
    if (target) {
      if (item.file_mode !== 'managed' || !item.expected_file_sha || target.expectedBeforeHash !== item.expected_file_sha) throw drift(m.source_id, item.slug);
      const bytes = readReviewedFile(target.path, m.source_id, item.slug);
      const content = spliceSpeakerOwnerFrontmatter(bytes, item.marker);
      if (!content || sha256(bytes) !== item.expected_file_sha || sha256(content) !== item.post_file_sha) throw drift(m.source_id, item.slug);
      file = await prepareFileTarget(engine, row, snapshot, content, undefined, { exactContent: true });
      if (!file || file.expectedBeforeHash !== item.expected_file_sha || file.content !== content) throw drift(m.source_id, item.slug);
      const insertedLine = `speaker_owner: ${JSON.stringify({ label: item.marker.label, basis: item.marker.basis, turns: item.marker.turns, ...(item.marker.member && { member: item.marker.member }) })}`;
      if (!await addsOnlyPageWrite(file.root, file.path, content, insertedLine)) {
        file.unverifiedRawFrontmatter = true;
      }
      file.publishMode = 0o600;
    }
  }
  if (!file && item.file_mode !== 'database') throw drift(m.source_id, item.slug);
  const validate = async (tx: BrainEngine) => {
    if (item.file_mode !== 'database') return;
    const live = await checkItem(tx, m, item, undefined, true);
    if (live === 'file_drift') throw drift(m.source_id, item.slug);
    if (typeof live === 'string') throw new OperationError('revision_conflict', 'The page or its owner changed before publication.',
      `Preview the source again with gbrain identity backfill --source ${m.source_id} --json.`);
  };
  return { file, observedRevision: item.revision, deferEmbedding: true, validate, apply: tx => withTrustKeep(tx, ['pages','facts'], async () => {
    const status = await applySpeakerOwnerPatchInTx(tx, m, item, undefined, item.file_mode === 'database');
    if (status === 'file_drift') throw drift(m.source_id, item.slug);
    if (status !== 'applied') throw new OperationError('revision_conflict', 'The page or its owner changed before publication.',
      `Preview the source again with gbrain identity backfill --source ${m.source_id} --json.`);
    return { status };
  }) };
}

/** Bounded retry (1 retry = 2 attempts total) with a short backoff when another writer holds the checkout's commit lock (Gate J). */
async function retryCommit<T>(applyArgv: string[], work: () => Promise<T> | T, delayMs = 150): Promise<T> {
  try { return await work(); }
  catch (first) { if (!(first instanceof OperationError) || first.code !== 'commit_lock_busy') throw first; }
  if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
  try { return await work(); }
  catch (second) {
    if (second instanceof OperationError && second.code === 'commit_lock_busy') {
      throw Object.assign(second, { fix: readFix('The commit lock is busy. Resume the same approved apply once the writer finishes.', { argv: applyArgv }) });
    }
    throw second;
  }
}

async function replaceGoogleFile(tx: BrainEngine, source: Source, item: Item, locPath: string, brainFlag?: string): Promise<string> {
  const bytes = readReviewedFile(locPath, source.id, item.slug, brainFlag);
  const hash = sha256(bytes);
  const content = hash === item.post_file_sha ? bytes : hash === item.expected_file_sha ? spliceSpeakerOwnerFrontmatter(bytes, item.marker) : null;
  if (content === null || sha256(content) !== item.post_file_sha) throw drift(source.id, item.slug, brainFlag);
  if (hash !== item.post_file_sha) {
    const guard = await replaceableFile(tx, source.id, item.slug, locPath);
    if (!guard.ok || guard.expectedFileBytes !== bytes || readReviewedFile(locPath, source.id, item.slug, brainFlag) !== bytes) throw drift(source.id, item.slug, brainFlag);
    atomicWriteFileSync(locPath, content, { mode: 0o600 });
  }
  return content;
}

async function writeUnmanagedFile(tx: BrainEngine, source: Source, page: StoredPage, item: Item, applyArgv: string[], brainFlag?: string, retryDelayMs?: number) {
  const loc = await fileLocation(tx, source, page, brainFlag);
  if ((loc?.mode ?? 'database') !== item.file_mode) throw drift(source.id, item.slug, brainFlag);
  if (!loc) return;
  if (loc.mode === 'managed') throw new OperationError('writer_coordinator_required', 'The source is now managed.',
    `Inspect the registered writer with gbrain sources writer status --source ${source.id} --json, then resume through its writer.`);
  await assertLegacyFilesystemWriter(tx, loc.path);
  if (!isWriteTargetContained(loc.path, loc.root) || !existsSync(loc.path)) throw drift(source.id, item.slug, brainFlag);
  const message = 'Record the verified owner speaker for ' + item.slug;
  if (loc.mode === 'owned_folder') {
    const bytes = readReviewedFile(loc.path, source.id, item.slug, brainFlag);
    const hash = sha256(bytes);
    const content = hash === item.post_file_sha ? bytes : hash === item.expected_file_sha ? spliceSpeakerOwnerFrontmatter(bytes, item.marker) : null;
    if (content === null || sha256(content) !== item.post_file_sha) throw drift(source.id, item.slug, brainFlag);
    const { owned, dest } = loc;
    const batch = await retryCommit(applyArgv, () => commitOwnedBatch({ root: dest.root, rel: dest.rel, sourceId: source.id, kind: source.kind,
      incarnation: source.incarnation, pushUrls: dest.pushUrls, writes: new Map([[loc.rel, content]]), removes: [], message }, owned), retryDelayMs);
    if (batch.held[loc.rel] || !batch.written[loc.rel]) throw drift(source.id, item.slug, brainFlag);
    await writeOwnedState(tx, source.id, 'imessage', { ...owned, files: { ...owned.files, ...batch.written }, last_batch: batch.sha ?? owned.last_batch,
      last_batch_at: batch.sha ? new Date().toISOString() : owned.last_batch_at });
    if (dest.pushUrls.length) await retryCommit(applyArgv, () => commitAndPush({ repo: dest.root, pushOnly: true }), retryDelayMs);
    return;
  }
  if (loc.mode === 'google_file') {
    const content = await replaceGoogleFile(tx, source, item, loc.path, brainFlag);
    if (readReviewedFile(loc.path, source.id, item.slug, brainFlag) !== content) throw drift(source.id, item.slug, brainFlag);
    return;
  }
  await retryCommit(applyArgv, async () => {
    const lock = acquireCommitLock(loc.repo);
    const prev = process.env[COMMIT_LOCK_ENV];
    process.env[COMMIT_LOCK_ENV] = lock.lockPath;
    try {
      const liveLoc = await fileLocation(tx, source, page, brainFlag);
      if (liveLoc?.mode !== 'google_git' || liveLoc.repo !== loc.repo || liveLoc.path !== loc.path) throw drift(source.id, item.slug, brainFlag);
      const content = await replaceGoogleFile(tx, source, item, loc.path, brainFlag);
      commitAndPush({ repo: loc.repo, paths: [loc.path], message });
      if (readReviewedFile(loc.path, source.id, item.slug, brainFlag) !== content) throw drift(source.id, item.slug, brainFlag);
    } finally {
      if (prev === undefined) delete process.env[COMMIT_LOCK_ENV];
      else process.env[COMMIT_LOCK_ENV] = prev;
      lock.release();
    }
  }, retryDelayMs);
}

async function nextBackfillSlot(engine: BrainEngine, principal: Parameters<typeof getWriteRequest>[1], hash: string, m: IdentityBackfillPreview, item: Item) {
  for (let attempt = 0; ; attempt++) {
    const d = previewHash([hash, m.source_id, item.slug, item.revision, item.new_content_hash, attempt]);
    const id = `${d.slice(0,8)}-${d.slice(8,12)}-4${d.slice(13,16)}-a${d.slice(17,20)}-${d.slice(20,32)}`;
    const prior = await getWriteRequest(engine, principal, id);
    if (!prior || !isTerminal(prior) || prior.state === 'committed') return { id, prior };
  }
}

async function applyOneBackfillItem(
  engine: BrainEngine, config: GBrainConfig, auth: Awaited<ReturnType<typeof maintenancePreflight>>,
  m: IdentityBackfillPreview, hash: string, item: Item, pendingRequests: { slug: string; request_id: string }[],
  brainFlag?: string, retryDelayMs?: number,
): Promise<Outcome> {
  const cmd = gbrainCmd(brainFlag);
  try {
    if (!auth) {
      const lock = item.file_mode === 'database' ? null : await tryAcquireDbLock(engine, syncLockId(m.source_id));
      const busy = () => refusal('lock_busy', 'The connector is syncing. Wait for its writer, then resume the approved backfill.',
        `Check connector sync status with gbrain sync status --source ${m.source_id} --json, then resume the approved apply.`,
        [...cmd, 'sync', 'status', '--source', m.source_id, '--json']);
      if (item.file_mode !== 'database' && !lock) throw busy();
      try {
        return await maintenanceTransaction(engine, async tx => {
          if (lock && !(await fenceLockRow(tx, lock.id, lock.acquisitionToken)).length) throw busy();
          await tx.lockPageKeys([{ sourceId: m.source_id, slug: item.slug }]);
          if (await managedPersistenceEnabled(tx)) throw new OperationError('writer_coordinator_required', 'The source is now managed. Resume through its writer.',
            `Inspect the registered writer with gbrain sources writer status --source ${m.source_id} --json, then resume through its writer.`);
          return withTrustKeep(tx, ['pages','facts'], () => applySpeakerOwnerPatchInTx(tx, m, item,
            (source, page) => writeUnmanagedFile(tx, source, page, item, m.apply_argv, brainFlag, retryDelayMs)));
        });
      } finally { await lock?.release(); }
    }
    const { id, prior } = await nextBackfillSlot(engine, auth.writer.principal, hash, m, item);
    try {
      if (prior) {
        await authorizeStoredRequest(engine, prior);
        writeResponse(await waitForWrite(engine, prior, config, auth.wait?.ms()));
        return 'already_applied';
      }
      const checked = await checkItem(engine, m, item, brainFlag);
      if (typeof checked === 'string') return checked;
      const submit = item.file_mode === 'database' ? submitDatabaseMaintenanceIntent : submitMaintenanceIntent;
      await submit(engine, auth, item.slug, { kind: IDENTITY_BACKFILL_INTENT, expected_revision: item.revision, preview_hash: hash }, id);
      return 'applied';
    } catch (error) {
      if (error instanceof OperationError && error.code === 'write_pending') {
        pendingRequests.push({ slug: item.slug, request_id: id });
        throw Object.assign(error, { requestId: id, pending_requests: pendingRequests,
          fix: readFix('Read the pending receipt, then resume the same approved apply.', { argv: [...cmd, 'write-request', '--', id] }) });
      }
      throw error;
    }
  } catch (error) {
    if (!(error instanceof OperationError)) throw error;
    if (error.code === 'writer_coordinator_required') error.fix ??= readFix('Inspect the registered writer before resuming.', { argv: [...cmd, 'sources', 'writer', 'status', '--source', m.source_id, '--json'] });
    if (['file_database_drift','owned_folder_conflict'].includes(error.code) || error.detail === 'file_database_drift') return 'file_drift';
    if (['revision_conflict','page_not_found','page_identity_changed'].includes(error.code)) return 'changed';
    throw error;
  }
}

export async function applyIdentityBackfill(engine: BrainEngine, config: GBrainConfig, opts: BackfillOptions & { expect?: string }) {
  const brainFlag = opts.brainFlag ?? opts.brainId;
  const argv = previewArgv(opts), previewCommand = argv.join(' ');
  if (!opts.expect) throw refusal('invalid_params', 'Preview the pages first, then pass --apply --expect with the preview hash.',
    `Run ${previewCommand} to preview the pages and obtain the --expect hash.`, argv);
  const hash = opts.expect;
  const changed = () => Object.assign(previewChangedError(hash, previewCommand), { fix: readFix('Preview the current set before approving it.', { argv }) });
  const key = { command, hash } as const;
  let m: IdentityBackfillPreview;
  try {
    const saved = await loadApprovedSet<IdentityBackfillPreview>(engine, { ...key, previewCommand });
    m = saved.items[0]!;
  } catch (error) {
    if (!(error instanceof OperationError) || error.code !== 'preview_changed') throw error;
    m = await previewIdentityBackfill(engine, opts);
    if (m.preview_hash !== hash) throw changed();
    if (m.eligible > 0) await saveApprovedSet(engine, key, [m]);
  }
  if (!m || manifestHash(m) !== hash || m.source_id !== opts.sourceId || m.limit !== Math.min(1000, opts.limit ?? 200)
      || stableJson(m.slugs_filter) !== stableJson(opts.slugs ? [...new Set(opts.slugs)].sort() : null)
      || m.brain_id !== (opts.brainId ?? await engine.readPersistenceBrainId())) throw changed();
  const result = { source_id: m.source_id, applied: 0, already_applied: 0, changed: 0, file_drift: 0, pending_requests: [] as { slug: string; request_id: string }[] };
  if (!m.items.length) return result;
  const auth = await maintenancePreflight(engine, m.source_id).catch(error => {
    if (error instanceof OperationError && error.code === 'writer_coordinator_required') {
      error.fix ??= readFix('Inspect the registered writer before resuming.', { argv: [...gbrainCmd(brainFlag), 'sources', 'writer', 'status', '--source', m.source_id, '--json'] });
    }
    throw error;
  });
  for (const item of m.items) {
    const outcome = await applyOneBackfillItem(engine, config, auth, m, hash, item, result.pending_requests, brainFlag, opts.retryDelayMs);
    result[outcome]++;
  }
  await clearApprovedSet(engine, key);
  return result;
}
