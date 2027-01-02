/**
 * The owner's duplicate-people decisions (plan autoplan-20261117192252, Decision B and review round 2): "same person"
 * (gbrain dedupe confirm) and "different people" (gbrain dedupe reject) on a group of person or company pages, kept by
 * (source_id, slug).
 *
 * Where they live. On a brain whose home source (the default source, when it is writable and its root is a git work tree)
 * has a repository, each decision is `.gbrain/identity/<decision_id>.md` there, frontmatter
 * only, committed through the one door (gbrain git commit-push's commit lock and push) before anything reaches the
 * database: the entity_identity_reviews rows are its projection, read from the committed files at HEAD (sync repeats it),
 * so a failed commit leaves no row and a database rebuilt from git gets every decision back. A pair whose pages sit in a
 * read-only source is recorded in the home source, never in that source. On a brain with no repository the rows are the
 * record. Either way engine.applyIdentityDecisions materializes a "same" decision into entity_identities rows
 * ('dedupe:confirm') for the pages that exist, in the same transaction.
 *
 * A decision file names every member's (source_id, slug), so a decision across sources writes each member's source and
 * slug into the default source's repository; recordDecisions therefore refuses a group with a page in an owner-only
 * source there (dedupe_group_not_confirmable, reason owner_only_source), while a repo-less brain records it as a row.
 *
 * A store mismatch (decisions projected from git, but this host sees no repository for the brain) refuses with
 * dedupe_decision_store_mismatch instead of writing a decision only the database would hold.
 */
import { createHash } from 'node:crypto';
import { pagePrint } from './duplicates.ts';
import { isOwnerOnlySourceConfig } from '../access/owner-only.ts';
import { withEngineScope } from '../engine-scope.ts';
import { listEntityIdentities } from '../entity-identity.ts';
import { DEFAULT_SOURCE_ID } from '../sync-failure-ledger.ts';
import { isConnectorSourceKind } from '../persistence/connector-kinds.ts';
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sha256 } from '../persistence/digest.ts';
import { replaceFile, writePageFileDirect } from '../replace-file.ts';
import { dump, JSON_SCHEMA } from 'js-yaml';
import { loadBoundedYaml } from '../data-frontmatter.ts';
import type { BrainEngine } from '../engine.ts';
import { decisionOrder } from '../engine-sql/identity-decisions.ts';
import type { ApplyIdentityDecisionsResult, IdentityDecision, IdentityDecisionsRead, IdentityMemberRef, IdentityRename, IdentityVerdict, PendingIdentityMember } from '../engine-sql/identity-decisions.ts';
import { opError, OperationError } from '../ops/contract.ts';
import { isGitWorkTree, sourcePolicyRoot } from '../access/policy-git.ts';
import { acquireCommitLock, checkoutRoot, commitAndPush, COMMIT_LOCK_ENV } from '../git/commit-push.ts';
import { execFileBounded } from '../bounded-child-exec.ts';
import { gitChildEnv } from '../git-env.ts';
import { HARDENED_GIT_ARGS, NO_LAZY_FETCH_ENV } from '../hardened-git.ts';
import { parseSourceConfig } from '../sources-load.ts';
import { spawnSync } from '../spawn.ts';

export const IDENTITY_DIR = '.gbrain/identity';
const DECISION_ID = /^[0-9a-f]{16}$/;

/** A decision before it is stored: who, what and when, without where it lives. */
export type DecisionInput = Pick<IdentityDecision, 'verdict' | 'members' | 'group_id' | 'entity_id' | 'canonical' | 'decided_by'> & { evidence?: string[] | null };

/** A decision as its file has it. renamed_before: see decisionFiles. */
type FiledDecision = DecisionInput & { decided_at: string; renamed_before?: string[] };

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export const memberKey = (m: IdentityMemberRef) => `${m.source_id}\t${m.slug}`;

export function sortMembers(members: readonly IdentityMemberRef[]): IdentityMemberRef[] {
  return [...new Map(members.map(m => [memberKey(m), { source_id: m.source_id, slug: m.slug }])).values()]
    .sort((a, b) => cmp(a.source_id, b.source_id) || cmp(a.slug, b.slug));
}

/** The decision id of a member set: 16 hex of sha256 over the sorted member lines, so one set has one decision and one file. */
export function decisionId(members: readonly IdentityMemberRef[]): string {
  return createHash('sha256').update(sortMembers(members).map(memberKey).join('\n')).digest('hex').slice(0, 16);
}

/** A decision's pages by the names they have now (#13325). Its own `members` stay as recorded, since its id is a hash of them. */
export const membersNow = (d: Pick<IdentityDecision, 'members' | 'members_now'>): IdentityMemberRef[] => d.members_now ?? d.members;

export const decisionPath = (id: string) => `${IDENTITY_DIR}/${id}.md`;

export function serializeDecision(d: FiledDecision): string {
  const fm: Record<string, unknown> = { verdict: d.verdict, members: sortMembers(d.members) };
  if (d.group_id) fm.group_id = d.group_id;
  if (d.entity_id) fm.entity_id = d.entity_id;
  if (d.canonical) fm.canonical = { source_id: d.canonical.source_id, slug: d.canonical.slug };
  if (d.verdict === 'different' && d.evidence?.length) fm.evidence = [...d.evidence].sort();
  fm.decided_by = d.decided_by;
  fm.decided_at = d.decided_at;
  if (d.renamed_before?.length) fm.renamed_before = d.renamed_before;
  return `---\n${dump(fm, { lineWidth: -1, noRefs: true })}---\n`;
}

const isRef = (v: unknown): v is IdentityMemberRef => !!v && typeof v === 'object'
  && typeof (v as IdentityMemberRef).source_id === 'string' && typeof (v as IdentityMemberRef).slug === 'string';

/** A decision file's content, or null when it does not validate (wrong shape, or its name is not its members' id). */
export function parseDecisionFile(text: string, id: string): FiledDecision | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n?---\s*$/.exec(text);
  if (!m) return null;
  let fm: unknown;
  try { fm = loadBoundedYaml(m[1]!, { schema: JSON_SCHEMA }); } catch { return null; }
  if (!fm || typeof fm !== 'object') return null;
  const f = fm as Record<string, unknown>;
  const verdict = f.verdict;
  if (verdict !== 'same' && verdict !== 'different') return null;
  if (!Array.isArray(f.members) || !f.members.every(isRef)) return null;
  const members = sortMembers(f.members as IdentityMemberRef[]);
  if (members.length < (verdict === 'different' ? 1 : 2) || decisionId(members) !== id) return null;
  const entityId = typeof f.entity_id === 'string' ? f.entity_id : null;
  if (verdict === 'same' && !entityId) return null;
  const canonical = isRef(f.canonical) && members.some(x => memberKey(x) === memberKey(f.canonical as IdentityMemberRef)) ? f.canonical as IdentityMemberRef : null;
  const decidedAt = typeof f.decided_at === 'string' ? Date.parse(f.decided_at) : 0;
  if (Number.isNaN(decidedAt)) return null;
  const evidence = Array.isArray(f.evidence) ? f.evidence.filter((e): e is string => typeof e === 'string' && /^[0-9a-f]{32}$/.test(e)).sort() : [];
  const before = Array.isArray(f.renamed_before) ? f.renamed_before.filter((x): x is string => typeof x === 'string' && DECISION_ID.test(x)) : [];
  return {
    ...(before.length ? { renamed_before: before } : {}),
    verdict: verdict as IdentityVerdict, members, group_id: typeof f.group_id === 'string' ? f.group_id : null,
    entity_id: verdict === 'same' ? entityId : null, canonical: verdict === 'same' ? canonical : null,
    decided_by: typeof f.decided_by === 'string' ? f.decided_by : 'unknown', decided_at: new Date(decidedAt).toISOString(),
    evidence: verdict === 'different' && evidence.length ? evidence : null,
  };
}

/** When a page last left one of these names (epoch ms), the first millisecond after it; 0 when none did. */
const lastLeft = (renames: readonly IdentityRename[], members: readonly IdentityMemberRef[], counts: (r: IdentityRename) => boolean = () => true): number => {
  const names = new Set(members.map(memberKey));
  return Math.max(0, ...renames.filter(r => names.has(memberKey(r)) && counts(r)).map(r => Date.parse(r.at) + 1));
};
/** The ids of the names a renamed page had, the last one first; a purge leaves only them of its names (keepDecisionRenames). */
const PURGED = /^~purged\/[^/]+\/([0-9a-f.]+)$/;
const nameIds = (r: IdentityRename): string[] => PURGED.exec(r.names[0]!)?.[1]!.split('.') ?? r.names.map(slug => decisionId([{ source_id: r.source_id, slug }]));
const laterOf = (time: string, at: number) => new Date(Math.max(Date.parse(time), at)).toISOString();

/**
 * The files of these decisions. renamed_before lists the renames away from a decision's names that were known when it was
 * made, as the id of each page's new name: those moved other pages. A second database that reads the same repository
 * learns of a rename only when it syncs, which can be after decided_at. A page whose name must stay out of the repository
 * is left out, and so is a purged page of another source: nothing tells any more who could read it.
 */
async function decisionFiles(engine: BrainEngine, home: IdentityHome, decisions: readonly FiledDecision[]): Promise<BrainFile[]> {
  const { renames } = await engine.listIdentityDecisions(decisions.flatMap(d => d.members));
  const hidden = await unpublishableMembers(engine, home.sourceId, renames.map(r => ({ members: [{ source_id: r.source_id, slug: r.names[0]! }] })));
  const known = renames.filter((r, i) => hidden[i] === null && (r.source_id === home.sourceId || !PURGED.test(r.names[0]!)));
  return decisions.map(d => {
    const names = new Set(d.members.map(memberKey));
    const before = known.filter(r => names.has(memberKey(r)) && Date.parse(r.at) < Date.parse(d.decided_at));
    return { path: decisionPath(decisionId(d.members)),
      text: serializeDecision({ ...d, renamed_before: before.map(r => nameIds(r)[0]!).sort() }) };
  });
}

export interface IdentityHome { sourceId: string; root: string }

/** The source whose repository holds the decisions: the default source, when it is not a read-only mirror and is a git work tree. */
export async function identityHome(engine: BrainEngine): Promise<IdentityHome | null> {
  const s = (await engine.listAllSources()).find(x => x.id === DEFAULT_SOURCE_ID);
  if (!s || parseSourceConfig(s.config).mirror_read_only === true) return null;
  const root = await sourcePolicyRoot(engine, s.id);
  return root && isGitWorkTree(root) ? { sourceId: s.id, root } : null;
}

export async function git(root: string, args: string[]): Promise<string> {
  const r = await execFileBounded('git', ['-c', 'core.quotepath=false', ...HARDENED_GIT_ARGS, '-C', root, ...args],
    { env: gitChildEnv(NO_LAZY_FETCH_ENV), timeout: 30_000, maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new Error(`git ${args[0]} failed in ${root}: ${String(r.stderr).trim() || r.error.message}`);
  return r.stdout;
}

/**
 * The decision files committed at `rev`: id, path and blob. A commit with no such folder has none, and so does HEAD of a
 * repository with no commit yet; any other failed read throws, so it is never taken for "every file was deleted".
 */
export async function committedDecisionFiles(root: string, rev = 'HEAD'): Promise<Array<{ id: string; path: string; blob: string }>> {
  let out: string;
  try {
    out = await git(root, ['ls-tree', '-r', '-z', rev, '--', `${IDENTITY_DIR}/`]);
  } catch (e) {
    if (rev === 'HEAD' && (await git(root, ['for-each-ref'])).trim() === '') return [];
    throw e;
  }
  const files: Array<{ id: string; path: string; blob: string }> = [];
  for (const entry of out.split('\0')) {
    const m = /^\d+ blob ([0-9a-f]+)\t(.+)$/.exec(entry);
    if (!m) continue;
    const id = /^\.gbrain\/identity\/([0-9a-f]{16})\.md$/.exec(m[2]!)?.[1];
    if (id) files.push({ id, path: m[2]!, blob: m[1]! });
  }
  return files;
}

/** The decisions committed at HEAD in the home source's repository (only `ids` when given), read from the files themselves rather than their projection. */
export async function committedDecisions(home: IdentityHome, ids?: ReadonlySet<string>): Promise<Array<DecisionInput & { decided_at: string; decision_id: string; git_blob: string }>> {
  const out: Array<DecisionInput & { decided_at: string; decision_id: string; git_blob: string }> = [];
  for (const f of (await committedDecisionFiles(home.root)).filter(x => !ids || ids.has(x.id))) {
    const parsed = parseDecisionFile(await git(home.root, ['cat-file', 'blob', f.blob]), f.id);
    if (parsed) out.push({ ...parsed, decision_id: f.id, git_blob: f.blob });
  }
  return out;
}

export interface ProjectionResult { source_id: string; upserted: number; removed: number; invalid: string[]; linked: number; unlinked: number }

/**
 * Reads the decision files committed at `rev` in the home source and makes the git-origin rows of that source match them
 * (a changed blob is re-read, a file removed in git removes its row), then reconciles the identity rows; one transaction.
 */
export async function projectIdentityDecisions(engine: BrainEngine, home: IdentityHome, rev = 'HEAD'): Promise<ProjectionResult> {
  for (let attempt = 1; ; attempt++) {
    const r = await applyIdentityProjection(engine, await planIdentityProjection(engine, home, rev));
    if (!r.stale) return r;
    if (attempt === PROJECTION_ATTEMPTS) throw new Error(`the duplicate decisions changed while they were being projected, ${PROJECTION_ATTEMPTS} times in a row; nothing was applied (gbrain dedupe reconcile retries)`);
  }
}

const PROJECTION_ATTEMPTS = 5;

/** Links the pages a "same" decision waits for; with a home repository through the projection, which knows the renames made before each decision. */
export async function linkPendingDecisions(engine: BrainEngine): Promise<void> {
  const home = await identityHome(engine);
  if (home) await projectIdentityDecisions(engine, home); else await engine.applyIdentityDecisions({});
}

export interface IdentityProjectionPlan { home: IdentityHome; upsert: Array<Omit<IdentityDecision, 'evidence'> & { evidence?: string[] | null }>; remove: string[]; invalid: string[]; pending: number; unsettled: boolean; revision: string }

/** What a projection of the files committed at `rev` would write, read against the current rows. Writes nothing. */
export async function planIdentityProjection(engine: BrainEngine, home: IdentityHome, rev = 'HEAD'): Promise<IdentityProjectionPlan> {
  const { decisions, pending, unsettled, revision } = await engine.listIdentityDecisions();
  const mine = new Map(decisions.filter(d => d.origin === 'git' && d.home_source_id === home.sourceId).map(d => [d.decision_id, d]));
  const files = await committedDecisionFiles(home.root, rev);
  const upsert: IdentityProjectionPlan['upsert'] = [];
  const invalid: string[] = [];
  const read: Array<{ filed: FiledDecision; f: typeof files[number]; row: IdentityDecision | null }> = [];
  for (const f of files) {
    const row = mine.get(f.id)?.git_blob === f.blob ? mine.get(f.id)! : null;
    // A rename can reach this database after the decision about the page that took the name (another source's sync).
    if (row && !row.members_now) continue;
    const filed = parseDecisionFile(await git(home.root, ['cat-file', 'blob', f.blob]), f.id);
    if (!filed) { invalid.push(f.path); continue; }
    read.push({ filed, f, row });
  }
  const moved = read.flatMap(x => (x.filed.renamed_before ? x.filed.members : []));
  const renames = moved.length ? (await engine.listIdentityDecisions(moved)).renames : [];
  for (const { filed: { renamed_before, ...parsed }, f, row } of read) {
    // This database may have learned of those renames after the decision was made; each member counts from after its own.
    const before = new Set(renamed_before);
    const members = parsed.members.map(m => {
      const at = lastLeft(renames, [m], r => nameIds(r).some(id => before.has(id)));
      return at > Date.parse(parsed.decided_at) ? { ...m, since: new Date(at).toISOString() } : m;
    });
    if (row) {
      if (members.some((m, i) => 'since' in m && m.since !== row.members[i]!.since)) upsert.push({ ...row, members });
      continue;
    }
    upsert.push({ ...parsed, members, decision_id: f.id, origin: 'git', home_source_id: home.sourceId, git_blob: f.blob });
  }
  const present = new Set(files.map(f => f.id));
  const remove = [...mine.keys()].filter(id => !present.has(id));
  return { home, upsert, remove, invalid, pending: pending.length, unsettled, revision };
}

/** Applies a projection plan in one transaction, unless the rows changed since the plan read them: then it writes nothing and is stale. */
export async function applyIdentityProjection(engine: BrainEngine, plan: IdentityProjectionPlan): Promise<ProjectionResult & { stale?: true }> {
  const { home, upsert, remove, invalid } = plan;
  if (!upsert.length && !remove.length && !plan.pending && !plan.unsettled) return { source_id: home.sourceId, upserted: 0, removed: 0, invalid, linked: 0, unlinked: 0 };
  const r = await engine.applyIdentityDecisions({ upsert, remove, expectRevision: plan.revision });
  if (r.stale) return { source_id: home.sourceId, upserted: 0, removed: 0, invalid, linked: 0, unlinked: 0, stale: true };
  return { source_id: home.sourceId, upserted: upsert.length, removed: remove.length, invalid, linked: r.linked, unlinked: r.unlinked };
}

export interface DecisionCommitReceipt { outcome: string; commit: string | null; paths: string[]; note?: string }

/** `read`: what the caller read in the file and made `text` from. */
export interface BrainFile { path: string; text: string | null; create?: true; read?: string }

/**
 * Writes files (text) and removes others (null) under the checkout's commit lock and commits them through the door; a
 * failed commit restores them. `recheck`, when given, runs once the lock is held and returns the files to write after
 * all (read what the write depends on there, so a writer that took the lock first is seen); with none, nothing is
 * written and the result is null.
 */
export async function commitBrainFiles(root: string, files: BrainFile[], message: string, recheck?: () => Promise<BrainFile[]>): Promise<DecisionCommitReceipt | null> {
  const attempt = async (): Promise<DecisionCommitReceipt | null> => {
    const lock = acquireCommitLock(checkoutRoot(root));
    const prior = process.env[COMMIT_LOCK_ENV];
    process.env[COMMIT_LOCK_ENV] = lock.lockPath;
    const before = new Map<string, Uint8Array | null>(); // the bytes as they were, to put back
    try {
      if (recheck) files = await recheck();
      if (!files.length) return null;
      const identity = files.some(f => f.path.startsWith(`${IDENTITY_DIR}/`)) ? ['.gbrain', IDENTITY_DIR] : [];
      for (const rel of new Set([...identity, ...files.map(f => dirname(f.path)), ...files.map(f => f.path)])) {
        const st = lstatSync(join(root, rel), { throwIfNoEntry: false });
        if (st && !(rel.endsWith('.md') ? st.isFile() : st.isDirectory())) {
          throw opError('commit_paths_invalid', `gbrain dedupe: ${rel} in ${root} is a symlink or not a regular ${rel.endsWith('.md') ? 'file' : 'folder'}, so no decision file is written through it; nothing was written.`,
            'Replace it with a regular file or folder in the checkout, then run the command again.');
        }
      }
      const taken = files.find(f => f.create && lstatSync(join(root, f.path), { throwIfNoEntry: false }));
      if (taken) {
        throw opError('commit_paths_invalid', `gbrain dedupe: ${taken.path} already exists in ${root}, so the new page is not written over it; nothing was written.`,
          'Run the command again: it picks the next free name.');
      }
      for (const dir of new Set(files.map(f => dirname(f.path)))) mkdirSync(join(root, dir), { recursive: true });
      try {
        for (const f of files) {
          const abs = join(root, f.path);
          before.set(abs, existsSync(abs) ? readFileSync(abs) : null);
          const read = f.read ?? before.get(abs)!, seen = read === null ? null : sha256(read);
          if (!f.create) { if (f.text === null) replaceFile(abs, null, seen); else writePageFileDirect(abs, f.text, seen); continue; }
          try { writeFileSync(abs, f.text!, { flag: 'wx', mode: 0o644 }); } catch (e) {
            before.delete(abs); // nothing to take back: another program's file, or the cut-off start of this one
            if ((e as NodeJS.ErrnoException).code !== 'EEXIST') rmSync(abs, { force: true });
            throw e;
          }
        }
        const r = commitAndPush({ repo: root, cwd: root, paths: [...before.keys()], message, written: true });
        return { outcome: r.outcome, commit: r.committed ?? r.sha, paths: files.map(f => f.path),
          ...(r.outcome === 'committed_local' ? { note: 'Committed locally; this checkout has no remote or is managed, so nothing was pushed.' } : {}) };
      } catch (e) {
        const landed = committedAll(root, files);
        if (landed === null) throw e;
        if (landed && e instanceof OperationError && (e.code === 'push_unconfirmed' || e.code === 'push_credential_refused'
          || e.code === 'publish_secret_found' || e.code === 'publish_scan_unreadable' || e.code === 'git_hook_refused' || e.code === 'upstream_rewritten')) {
          return { outcome: 'committed_not_pushed', commit: null, paths: files.map(f => f.path), note: `Committed locally; nothing was pushed. ${e.code}: ${e.message}` };
        }
        if (!landed) for (const { path, text: wrote } of files) {
          const abs = join(root, path), seen = wrote === null ? null : sha256(wrote);
          if (!before.has(abs)) continue;
          const text = before.get(abs)!;
          try { if (text === null) replaceFile(abs, null, seen); else writePageFileDirect(abs, text, seen); } catch { /* silent-read-ok: the others are still taken back, and the first failure is the one to report */ }
        }
        throw e;
      }
    } finally {
      if (prior === undefined) delete process.env[COMMIT_LOCK_ENV]; else process.env[COMMIT_LOCK_ENV] = prior;
      lock.release();
    }
  };
  try {
    return await attempt();
  } catch (e) {
    if ((e as { code?: string }).code === 'commit_lock_busy') return attempt();
    throw e;
  }
}

const commitDecisionFiles = async (root: string, files: BrainFile[], message: string) => (await commitBrainFiles(root, files, message))!;

/** Whether HEAD holds every file as written (a removed one absent): true, false, or null when git could not be read (then nothing is restored). */
function committedAll(root: string, files: Array<{ path: string; text: string | null }>): boolean | null {
  for (const f of files) {
    const r = spawnSync('git', ['-C', root, 'show', `HEAD:./${f.path}`], { encoding: 'utf8', env: gitChildEnv() });
    if (r.status === 0) { if (r.stdout !== f.text) return false; continue; }
    if (r.status === 128 && /does not exist in|exists on disk, but not in|invalid object name 'HEAD'/.test(String(r.stderr))) { if (f.text !== null) return false; continue; }
    return null;
  }
  return true;
}

export function storeMismatch(rows: IdentityDecision[]): OperationError {
  const sourceId = rows.find(d => d.origin === 'git')?.home_source_id ?? 'default';
  return opError('dedupe_decision_store_mismatch',
    `This brain's duplicate decisions are kept in git in source ${sourceId}, but this host sees no git work tree for it, so nothing was written.`,
    `Run the command on the host that holds the checkout of source ${sourceId}, or restore the checkout and run gbrain dedupe reconcile.`,
    { fix: { argv: ['gbrain', 'sources', 'status', sourceId, '--json'], consent: [], actor: 'user', requires_exclusive: false,
      why: 'Shows where the source lives and whether this host has its checkout; changes nothing.' } });
}

export interface UnpublishableMember { member: IdentityMemberRef; reason: 'owner_only_source' | 'restricted_page' | 'private_evidence'; why: string }

/**
 * For each decision, the first member whose source and slug must stay out of the home source's repository, or null: a page
 * in an owner-only source (archived ones included), in a source that no longer exists, or a page outside the home source
 * that not every reader of it may read (readable_by, a folder rule or a private label); and every member of a decision
 * marked git_export 'never' (a people reject or hold built on private or owner-only evidence). One check for record, reconcile,
 * drift and the bulk confirm list. The page test runs in the engine's scope, so it judges each page's own owner-only
 * lineage instead of refusing every page while the brain holds any owner-only source.
 */
export async function unpublishableMembers(engine: BrainEngine, homeSourceId: string, decisions: ReadonlyArray<{ members: IdentityMemberRef[]; git_export?: 'never' | null }>): Promise<Array<UnpublishableMember | null>> {
  const sources = new Map((await engine.listAllSources({ includeArchived: true })).map(s => [s.id, s]));
  const outside = decisions.flatMap(d => d.members).filter(m => m.source_id !== homeSourceId && sources.has(m.source_id));
  const restricted = new Set((await withEngineScope(engine, () => engine.listRestrictedIdentityMembers(outside))).map(r => `${r.source_id}:${r.slug}`));
  return decisions.map(d => {
    if (d.git_export === 'never') return { member: d.members[0]!, reason: 'private_evidence', why: 'a decision built on private or owner-only evidence' };
    for (const member of d.members) {
      const source = sources.get(member.source_id);
      if (!source) return { member, reason: 'owner_only_source', why: 'a page in a source that no longer exists' };
      if (isOwnerOnlySourceConfig(source.config)) return { member, reason: 'owner_only_source', why: 'a page in an owner-only source' };
    }
    const member = d.members.find(m => m.source_id !== homeSourceId && restricted.has(`${m.source_id}:${m.slug}`));
    return member ? { member, reason: 'restricted_page', why: 'a page outside the default source that not every reader of it may read' } : null;
  });
}

export interface RecordResult { store: 'git' | 'database'; home: IdentityHome | null; receipt?: DecisionCommitReceipt; projection?: ProjectionResult; applied?: ApplyIdentityDecisionsResult;
  /** With a recheck: the ids of the decisions it kept, the ones actually recorded. */
  recorded?: string[] }

/**
 * Checks decisions again inside the write that records them (after the commit lock is taken on a brain with a home
 * repository, against the revision the database write requires otherwise) and returns the ones still to record.
 */
export type DecisionRecheck = (decisions: DecisionInput[], read: IdentityDecisionsRead) => Promise<DecisionInput[]>;

const RECORD_ATTEMPTS = 5;

type MovedDecision = DecisionInput & Pick<IdentityDecision, 'git_export' | 'decided_at'>;

/**
 * What recording `decisions` does to older decisions whose pages were renamed since (#13325). One about the same pages is
 * replaced. One whose recorded names now belong to other pages shares its id with the new decision, so it is recorded
 * again under the names its pages have now instead of being written over; a decision that holds that id moves on the same
 * way. An overruled one doesn't move: the decision that counts instead is about its pages already.
 */
function renamedDecisions(read: IdentityDecisionsRead, decisions: readonly DecisionInput[]): { again: MovedDecision[]; replaced: IdentityDecision[] } {
  const rows = new Map(read.decisions.map(d => [d.decision_id, d]));
  const ids = new Set(decisions.map(d => decisionId(d.members)));
  const idNow = (d: IdentityDecision) => {
    const now = sortMembers(membersNow(d));
    return now.length < 2 && d.members.length > 1 ? null : decisionId(now);
  };
  const moved = new Map<string, IdentityDecision>();
  const queue = [...ids].flatMap(id => rows.get(id) ?? []);
  for (let d = queue.pop(); d; d = queue.pop()) {
    const to = idNow(d);
    if (d.overruled || !to || to === d.decision_id || ids.has(to)) continue;
    const holder = moved.get(to) ?? rows.get(to);
    if (holder && idNow(holder) !== to) queue.push(holder);
    else if (holder && decisionOrder(holder, d) < 0) continue;
    moved.set(to, d);
  }
  return {
    again: [...moved.values()].map(d => {
      const now = membersNow(d);
      const at = d.canonical ? d.members.findIndex(m => memberKey(m) === memberKey(d.canonical!)) : -1;
      return { verdict: d.verdict, members: now, group_id: d.group_id, entity_id: d.entity_id, canonical: now[at] ?? null,
        decided_by: d.decided_by, decided_at: new Date(d.decided_at).toISOString(), evidence: d.evidence, git_export: d.git_export };
    }),
    replaced: read.decisions.filter(d => !ids.has(d.decision_id) && !moved.has(d.decision_id) && ids.has(idNow(d) ?? '')),
  };
}

/**
 * Records decisions: on a brain with a home repository, the files first and then their projection; otherwise the rows.
 * What it does to older decisions (renamedDecisions) is planned inside the write: under the commit lock, against the rows
 * projected from HEAD, or against the revision the database write requires.
 * pageFiles: on a brain with a home repository, new page files (repository-relative; refused if one exists) written and committed in the same
 * commit as the decisions, such as a person page a decision links; ignored on a brain without one.
 * recheck: see DecisionRecheck; on a brain with a home repository it never sees a decision whose file already exists, so
 * nothing recorded meanwhile (a reject of the same pages) is written over.
 */
export async function recordDecisions(engine: BrainEngine, decisions: DecisionInput[], message: string, pageFiles: Array<{ path: string; text: string }> = [],
  opts: { recheck?: DecisionRecheck } = {}): Promise<RecordResult> {
  const home = await identityHome(engine);
  // Renames carry the database's clock, so a decision's time does too; a host whose clock is off would lose or misplace it.
  const decidedAt = new Date(Date.parse(await engine.readDatabaseClock()) + 1).toISOString();
  const plan = async (candidates: DecisionInput[], now: IdentityDecisionsRead) => {
    const kept = (opts.recheck ? await opts.recheck(candidates, now) : candidates).map(d => ({ ...d, members: sortMembers(d.members), decided_at: decidedAt }));
    const { again, replaced } = opts.recheck ? { again: [], replaced: [] } : renamedDecisions(now, kept);
    // A decision that moves keeps its date, or counts from the last time a page left one of its new names.
    const { renames } = again.length ? await engine.listIdentityDecisions(again.flatMap(d => d.members)) : { renames: [] };
    return { again: again.map(d => ({ ...d, members: sortMembers(d.members), decided_at: laterOf(d.decided_at, lastLeft(renames, d.members)) })), replaced, kept };
  };
  const idsOf = (ds: DecisionInput[]) => (opts.recheck ? { recorded: ds.map(d => decisionId(d.members)) } : {});
  const row = (d: DecisionInput & { decided_at: string }) => ({ ...d, decision_id: decisionId(d.members), origin: 'database' as const, home_source_id: null, git_blob: null });
  if (!home) {
    for (let attempt = 1; ; attempt++) {
      const now = await engine.listIdentityDecisions();
      if (now.decisions.some(d => d.origin === 'git')) throw storeMismatch(now.decisions);
      const { kept, again, replaced } = await plan(decisions, now);
      if (opts.recheck && !kept.length) return { store: 'database', home: null, recorded: [] };
      const applied = await engine.applyIdentityDecisions({ upsert: [...kept, ...again].map(row), remove: replaced.map(d => d.decision_id), expectRevision: now.revision });
      if (!applied.stale) return { store: 'database', home: null, applied, ...idsOf(kept) };
      if (attempt === RECORD_ATTEMPTS) throw new Error(`the duplicate decisions changed while they were being recorded, ${RECORD_ATTEMPTS} times in a row; nothing was recorded (run the command again)`);
    }
  }
  const blocked = await unpublishableMembers(engine, home.sourceId, decisions);
  const at = blocked.findIndex(b => b !== null);
  if (at >= 0) {
    const { member, reason, why } = blocked[at]!, exposed = decisions[at]!;
    throw opError('dedupe_group_not_confirmable',
      `gbrain dedupe: ${exposed.group_id ?? decisionId(exposed.members)} has ${member.source_id}:${member.slug}, ${why}; this brain keeps duplicate decisions in the default source's repository, where that page's source and slug would be readable by anyone who reads the repository, so nothing was written.`,
      'Leave such a group undecided on a brain whose default source has a repository.',
      { reason, fix: { argv: ['gbrain', 'dedupe', 'confirm'], consent: [], actor: 'agent', requires_exclusive: false, why: 'Prints the confirm list with a hint line per entry; changes nothing.' } });
  }
  let recorded: DecisionInput[] = [];
  let left: IdentityDecision[] = [];
  const receipt = await commitBrainFiles(home.root, [], message, async () => {
    await projectIdentityDecisions(engine, home);
    const inGit = (id: string) => existsSync(join(home.root, decisionPath(id)));
    const { kept, again, replaced } = await plan(opts.recheck ? decisions.filter(d => !inGit(decisionId(d.members))) : decisions, await engine.listIdentityDecisions());
    if (!kept.length) return [];
    recorded = kept;
    left = replaced.filter(d => !inGit(d.decision_id));
    // The rows first, all of them: a failed commit then loses no decision that only the database had. One whose page may
    // not be named in the repository any more stays a row.
    if (again.length) await engine.applyIdentityDecisions({ upsert: again.map(row) });
    const hidden = await unpublishableMembers(engine, home.sourceId, again);
    const rows = again.filter((_, i) => hidden[i] !== null).map(row);
    return [...pageFiles.map(f => ({ ...f, create: true as const })),
      ...await decisionFiles(engine, home, [...kept, ...again.filter((_, i) => hidden[i] === null)]),
      ...[...replaced, ...rows].filter(d => inGit(d.decision_id)).map(d => ({ path: decisionPath(d.decision_id), text: null }))];
  });
  if (!receipt) return { store: 'git', home, recorded: [] };
  const projection = await projectIdentityDecisions(engine, home);
  if (left.length) {
    const now = await engine.listIdentityDecisions();
    const same = new Map(now.decisions.map(d => [d.decision_id, d.decided_at]));
    await engine.applyIdentityDecisions({ remove: left.filter(d => same.get(d.decision_id) === d.decided_at).map(d => d.decision_id), expectRevision: now.revision });
  }
  return { store: 'git', home, receipt, projection, ...idsOf(recorded) };
}

/**
 * `base` as the id of a new identity of `members`, or a variant of it when other pages hold it. Ids are made from page
 * names, so a page that took a renamed page's old name would otherwise join that page's identity (#13325).
 */
export async function freeEntityId(engine: BrainEngine, base: string, members: readonly IdentityMemberRef[]): Promise<string> {
  const mine = new Set(members.map(memberKey));
  const { decisions } = await engine.listIdentityDecisions();
  for (let n = 1; ; n++) {
    const id = n === 1 ? base : `${base}-${n}`;
    const held = [...await listEntityIdentities(engine, { entityId: id }), ...decisions.filter(d => d.entity_id === id && !d.overruled).flatMap(membersNow)];
    if (!held.length || held.some(m => mine.has(memberKey(m)))) return id;
  }
}

/**
 * Removes decisions by id (gbrain dedupe undo): on a brain with a home repository the files are removed in one commit and
 * the committed decisions re-read (a row the database held alone is removed with them); otherwise the rows. A removed
 * "same" decision unlinks the pages it linked. Refuses an id that is not recorded, writing nothing.
 */
export async function forgetDecisions(engine: BrainEngine, ids: string[], message: string): Promise<RecordResult & { removed: string[] }> {
  const read = await engine.listIdentityDecisions();
  const known = new Map(read.decisions.map(d => [d.decision_id, d]));
  const home = await identityHome(engine);
  const committed = new Set(home ? (await committedDecisionFiles(home.root)).map(f => f.id) : []);
  const removed = [...new Set(ids)];
  const unknown = removed.filter(id => !known.has(id) && !committed.has(id));
  if (unknown.length) {
    throw opError('dedupe_decision_unknown', `gbrain dedupe undo: no decision ${unknown.join(', ')} is recorded; nothing was removed.`,
      'Pass the decision ids gbrain dedupe decide printed (16 hex characters each).',
      { fix: { argv: ['gbrain', 'entity-identity-list', '--json'], consent: [], actor: 'agent', requires_exclusive: false, why: 'Lists identity groups and their members; changes nothing.' } });
  }
  if (!home) {
    if (read.decisions.some(d => d.origin === 'git')) throw storeMismatch(read.decisions);
    return { store: 'database', home: null, applied: await engine.applyIdentityDecisions({ remove: removed }), removed };
  }
  const inGit = removed.filter(id => committed.has(id));
  const receipt = inGit.length ? await commitDecisionFiles(home.root, inGit.map(id => ({ path: decisionPath(id), text: null })), message) : undefined;
  const alone = removed.filter(id => !committed.has(id));
  if (alone.length) await engine.applyIdentityDecisions({ remove: alone });
  const projection = await projectIdentityDecisions(engine, home);
  return { store: 'git', home, ...(receipt ? { receipt } : {}), projection, removed };
}

export interface ReconcileResult { store: 'git' | 'database'; written: number; git_kept?: string[]; receipt?: DecisionCommitReceipt; projection?: ProjectionResult; applied?: ApplyIdentityDecisionsResult; pending: PendingIdentityMember[] }

/**
 * gbrain dedupe reconcile: on a brain with a home repository, writes every decision the database holds alone into git
 * (a database brain that gained a repository) and re-projects the committed files; everywhere, retries the members a
 * "same" decision could not link yet. Git wins: a decision already committed is never rewritten from its row; the
 * projection gives the row the file's verdict, and git_kept names the decisions whose row disagreed.
 */
export async function reconcileDecisions(engine: BrainEngine): Promise<ReconcileResult> {
  await fillDecisionEvidence(engine);
  const read = await engine.listIdentityDecisions();
  const home = await identityHome(engine);
  if (!home) {
    if (read.decisions.some(d => d.origin === 'git')) throw storeMismatch(read.decisions);
    const applied = await engine.applyIdentityDecisions({});
    return { store: 'database', written: 0, applied, pending: (await engine.listIdentityDecisions()).pending };
  }
  const { dbOnly, committed } = await databaseOnly(engine, home, read.decisions);
  const gitKept: string[] = [];
  for (const d of read.decisions) {
    const file = d.origin === 'database' ? committed.get(d.decision_id) : undefined;
    if (!file) continue;
    const parsed = parseDecisionFile(await git(home.root, ['cat-file', 'blob', file.blob]), file.id);
    if (!parsed || parsed.verdict !== d.verdict || parsed.entity_id !== d.entity_id) gitKept.push(d.decision_id);
  }
  const receipt = dbOnly.length ? await commitDecisionFiles(home.root, await decisionFiles(engine, home, dbOnly), `dedupe: record ${dbOnly.length} duplicate decision(s) kept only in the database`) : undefined;
  const projection = await projectIdentityDecisions(engine, home);
  return { store: 'git', written: dbOnly.length, git_kept: gitKept, ...(receipt ? { receipt } : {}), projection, pending: (await engine.listIdentityDecisions()).pending };
}

/** The database-origin decisions reconcile may write into git: no committed file for them yet, and every member publishable. */
async function databaseOnly(engine: BrainEngine, home: IdentityHome, decisions: IdentityDecision[]) {
  const committed = new Map((await committedDecisionFiles(home.root)).map(f => [f.id, f]));
  const rows = decisions.filter(d => d.origin === 'database' && !committed.has(d.decision_id));
  const blocked = await unpublishableMembers(engine, home.sourceId, rows.map(d => ({ ...d, members: [...d.members, ...membersNow(d)] })));
  return { dbOnly: rows.filter((_, i) => blocked[i] === null), committed };
}

/**
 * Sync's hook: re-project the home source's decisions and retry pending members after any sync, fill the
 * fingerprints of "different" decisions recorded before they were kept, then run the company sweep from the pages the
 * sync changed. Never throws.
 */
export async function syncIdentityDecisions(engine: BrainEngine, sourceId: string, log?: (line: string) => void, changedSlugs?: readonly string[] | 'all'): Promise<void> {
  try {
    const home = await identityHome(engine);
    if (home) {
      const r = await projectIdentityDecisions(engine, home);
      if (r.invalid.length && home.sourceId === sourceId) log?.(`[dedupe] ${r.invalid.length} decision file(s) in source ${sourceId} do not validate and were skipped: ${r.invalid.slice(0, 5).join(', ')}`);
    } else {
      const { pending, unsettled } = await engine.listIdentityDecisions();
      if (pending.length || unsettled) await engine.applyIdentityDecisions({});
    }
    await fillDecisionEvidence(engine);
  } catch (e) {
    log?.(`[dedupe] duplicate decisions were not reconciled after this sync: ${e instanceof Error ? e.message : String(e)} (gbrain dedupe reconcile retries)`);
  }
  if (!changedSlugs?.length) return;
  try {
    const { autoLinkCompanies } = await import('./company-auto-link.ts');
    const r = await autoLinkCompanies(engine, { ...(changedSlugs === 'all' ? {} : { near: changedSlugs.map(slug => ({ source_id: sourceId, slug })) }), log });
    if (r.linked || r.unlinked) log?.(`[dedupe] linked ${r.linked} and unlinked ${r.unlinked} company group(s) that share an id`);
  } catch (e) {
    log?.(`[dedupe] companies that share an id were not linked after this sync: ${e instanceof Error ? e.message : String(e)} (gbrain dedupe reconcile retries)`);
  }
}

/**
 * Fills the fingerprints of "different" decisions that have none (recorded before they were kept) from their current
 * pages, in the database only: the decision file is not rewritten. Returns how many decisions were filled.
 */
export async function fillDecisionEvidence(engine: BrainEngine): Promise<number> {
  const read = await engine.listIdentityDecisions();
  const bare = read.decisions.filter(d => d.verdict === 'different' && !d.evidence?.length);
  if (!bare.length) return 0;
  const { entityPagesOf } = await import('./duplicates.ts');
  const pages = await entityPagesOf(engine, bare.flatMap(membersNow));
  const upsert = bare.map(d => ({ ...d, evidence: membersNow(d).map(m => pages.get(`${m.source_id}\t${m.slug}`)?.fingerprint).filter((f): f is string => !!f) }))
    .filter(d => d.evidence.length > 1);
  if (!upsert.length) return 0;
  const r = await engine.applyIdentityDecisions({ upsert, expectRevision: read.revision });
  return r.stale ? 0 : upsert.length;
}

export interface IdentityDrift {
  home: string | null;
  /** Decisions projected from git, while this host sees no repository for the brain. */
  store_mismatch: boolean;
  /** Decisions the database holds alone on a brain that has a home repository. */
  database_only: number;
  /** Committed decision files that validate but have no row, or whose row was read from another blob (not synced yet). */
  unsynced_files: number;
  /** Committed decision files that do not validate: a projection skips them, so only an edit to the file clears them. */
  invalid_files: string[];
  /** Rows projected from git whose file is no longer committed. */
  rows_without_file: number;
  pending: PendingIdentityMember[];
}

/** Read-only: where the decisions and their projection disagree (doctor's entity_duplicates line). */
export async function identityDrift(engine: BrainEngine, read?: IdentityDecisionsRead): Promise<IdentityDrift> {
  const r = read ?? await engine.listIdentityDecisions();
  const home = await identityHome(engine);
  const gitRows = r.decisions.filter(d => d.origin === 'git');
  if (!home) return { home: null, store_mismatch: gitRows.length > 0, database_only: 0, unsynced_files: 0, invalid_files: [], rows_without_file: 0, pending: r.pending };
  const files = await committedDecisionFiles(home.root);
  const { dbOnly } = await databaseOnly(engine, home, r.decisions);
  const rows = new Map(gitRows.filter(d => d.home_source_id === home.sourceId).map(d => [d.decision_id, d.git_blob]));
  const fileIds = new Set(files.map(f => f.id));
  const invalid: string[] = [];
  let unsynced = 0;
  for (const f of files.filter(x => rows.get(x.id) !== x.blob)) {
    if (parseDecisionFile(await git(home.root, ['cat-file', 'blob', f.blob]), f.id)) unsynced++;
    else invalid.push(f.path);
  }
  return {
    home: home.sourceId, store_mismatch: false,
    database_only: dbOnly.length,
    unsynced_files: unsynced,
    invalid_files: invalid,
    rows_without_file: [...rows.keys()].filter(id => !fileIds.has(id)).length,
    pending: r.pending,
  };
}

/**
 * The canonical member: the page in the brain's home source when one is, else the oldest non-connector page, else the
 * oldest page, else the first. Body length never decides, so a longer imported copy never takes over the page the owner keeps.
 */
export async function canonicalOf(engine: BrainEngine, members: IdentityMemberRef[], homeSource: string | null): Promise<IdentityMemberRef> {
  const home = members.find(m => m.source_id === homeSource);
  if (home) return home;
  const sources = new Map((await engine.listAllSources({ includeArchived: true })).map(s => [s.id, s]));
  const nonConnector = members.filter(m => !isConnectorSourceKind(parseSourceConfig(sources.get(m.source_id)?.config).kind));
  const pool = nonConnector.length ? nonConnector : members;
  let best = pool[0]!;
  let oldest = Infinity;
  for (const m of pool) {
    const p = await engine.getPage(m.slug, { sourceId: m.source_id });
    const at = p?.created_at ? new Date(p.created_at).getTime() : Infinity;
    if (at < oldest) { best = m; oldest = at; }
  }
  return best;
}

/**
 * The pages a "different" decision keeps apart. When renames and merges left one page of several, the recorded names stay:
 * one page alone would read as "not a person" (NOT_A_PERSON).
 */
export function apartNow(d: IdentityDecision): IdentityMemberRef[] {
  const now = sortMembers(membersNow(d));
  return now.length > 1 || d.members.length === 1 ? now : d.members;
}

/**
 * The finder's view of the decisions that count, by the names the pages have now: pairs kept apart (idOf names a set's
 * decision), member sets already decided as one, and the group and identity ids in use (a new group never gets one).
 */
export function decidedSets(read: IdentityDecisionsRead): { apart: IdentityMemberRef[][]; idOf: ReadonlyMap<IdentityMemberRef[], string>; confirmed: IdentityMemberRef[][]; apartEvidence: string[][]; heldIds: ReadonlySet<string> } {
  const decisions = read.decisions.filter(d => !d.overruled);
  const idOf = new Map(decisions.filter(d => d.verdict === 'different').map(d => [apartNow(d), d.decision_id]));
  return {
    apart: [...idOf.keys()], idOf, heldIds: new Set(read.decisions.flatMap(d => [d.group_id, d.entity_id]).filter((id): id is string => !!id)),
    apartEvidence: decisions.filter(d => d.verdict === 'different' && d.evidence?.length).map(d =>
      d.evidence!.length < d.members.length ? [...d.evidence!, ...apartNow(d).map(pagePrint)] : d.evidence!),
    confirmed: [...decisions.filter(d => d.verdict === 'same').reduce((byEntity, d) => {
      const key = d.entity_id ?? d.decision_id;
      return byEntity.set(key, [...(byEntity.get(key) ?? []), ...membersNow(d)]);
    }, new Map<string, IdentityMemberRef[]>()).values()],
  };
}
