/**
 * Forgotten facts in Git. `fact_withdrawals` (withdrawal-schema.ts) keeps a forgotten claim from being saved again, and a
 * brain rebuilt from its repository used to start with that table empty. Each row therefore has a file in the source's
 * repository, `.gbrain/withdrawals/<first two of id>/<id>-<day>.md`, frontmatter only:
 *
 *   visibility: world                the visibility the claim was forgotten at
 *   subject: "people/alice-example"  the page it was forgotten for, or "*" for every page
 *   fingerprint: "<64 hex>"          gbrain_fact_fingerprint of the claim, never the claim
 *   withdrawn_on: "2026-12-23"       the UTC day, as a struck fence row shows it
 *
 * The id is derived from the first three fields and the name ends in the last, so a path has one possible content: two
 * clones that forget the same claim on different days add two files instead of a merge conflict, and the earlier day counts.
 * Files are only ever added. The native engine reads and writes the same files (test/fixtures/withdrawal-files/examples.json). A
 * struck `forgotten:` row in a page is not read as a withdrawal: anyone who may write the page can type one, while no page
 * write reaches a dot folder.
 *
 * Reading: every sync loads the files committed at HEAD before it imports a page, so the insert guard and the read overlay
 * meet them, and again after a pull. Writing: after a forget commits and at the end of a sync, the rows without a file get
 * one, in one local commit that names only these files: through the door under the writer lock on a managed source
 * (persistence/git-door.ts), else as the dream cycle commits its files (cycle/derived-write-through.ts).
 * Only a source whose pages GBrain commits gets them: a git-canonical one or one with Git durability on. A commit in any
 * other checkout would stop its fast-forward pull. A read-only mirror and a brain with `sync.write_through` off get none.
 *
 * Not written: a subject under `storage.db_only`; a claim whose subject or origin page is private, unless Git holds that
 * page's file already; and one whose fact or page is gone, since nothing says any more whether it was private. Those rows
 * live in the database and its backup.
 * `gbrain sources git-gap` counts what has a file, what the next sync will write and what stays in the database, by reason.
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { JSON_SCHEMA } from 'js-yaml';
import { isOwnerOnlySourceConfig, ownerOnlyFactSql, ownerOnlyForm, ownerOnlyPageSql } from '../access/owner-only.ts';
import { sourcePolicyRoot } from '../access/policy-git.ts';
import { bumpWithdrawalVersion } from '../context/withdrawal-version.ts';
import { loadBoundedYaml } from '../data-frontmatter.ts';
import type { BrainEngine } from '../engine.ts';
import { commitPathsLocked } from '../git/commit-push.ts';
import { classifyGitCheckout } from '../git-checkout.ts';
import { holdingSlugSql } from '../facts-fence.ts';
import { hardenedGitStream } from '../hardened-git.ts';
import { schemaVersionSeen } from '../migrate-pending.ts';
import { maintenanceAttribution, withWriteAttribution } from '../persistence/attribution.ts';
import { withCoordinatedWrite } from '../persistence/context.ts';
import { declaredPathClass } from '../persistence/git-declared.ts';
import { commitThroughDoor } from '../persistence/git-door.ts';
import { gitDurabilityPolicy } from '../persistence/git-durability-policy.ts';
import { ignoredPaths, readBlobs, type TreeBlob } from '../persistence/git-gap.ts';
import { hostIdFor } from '../persistence/identity.ts';
import { acquireWorktree, getWorktreeBinding, managedPersistenceEnabled, type WorktreeBinding } from '../persistence/ownership.ts';
import { sourceMirrorReadOnly } from '../persistence/mirror-read-only.ts';
import { RestoreTargetError, restoreFilePath } from '../restore-target.ts';
import { privacyAliasSql, privacyPartSql, readHonorAliases } from '../search/private-visibility.ts';
import { parseSourceConfig } from '../sources-load.ts';
import { isWriteThroughDisabled, scannerSlugRootMode } from '../write-through.ts';
import { factDerivationInputPageJoinSql, factProvenancePagesAllowedSql, factProvenanceSlugSql } from './provenance-slug-sql.ts';
import { mayHaveBeenOpenSql } from './private-fact-pages.ts';
import { withdrawalCoversRowSql } from './withdrawal-schema.ts';
import { recordFactWithdrawal } from './withdrawal.ts';

export const WITHDRAWALS_DIR = '.gbrain/withdrawals';
const FILE = /^\.gbrain\/withdrawals\/([0-9a-f]{2})\/(\1[0-9a-f]{30})-(\d{4}-\d{2}-\d{2})\.md$/;
/** How long a write waits for another writer of the checkout. The next sync writes what a busy lock left out. */
const LOCK_WAIT_MS = 2_000;
/** The primary key of fact_withdrawals holds the subject, and one longer than an index row would stop every load. */
const MAX_SUBJECT_BYTES = 2_000;
/** A partial clone holds only the files its sparse checkout names, and GBrain fetches none on its own. */
const SPARSE_HINT = `They keep forgotten facts from coming back. If this is a sparse partial clone, run there: git sparse-checkout add ${WITHDRAWALS_DIR}`;

export interface FiledWithdrawal { visibility: 'private' | 'world'; subject: string; fact_hash: string; withdrawn_on: string }

export function withdrawalId(w: Pick<FiledWithdrawal, 'visibility' | 'subject' | 'fact_hash'>): string {
  return createHash('sha256').update(`${w.visibility}\n${w.subject}\n${w.fact_hash}`).digest('hex').slice(0, 32);
}

export function withdrawalPath(w: FiledWithdrawal): string {
  const id = withdrawalId(w);
  return `${WITHDRAWALS_DIR}/${id.slice(0, 2)}/${id}-${w.withdrawn_on}.md`;
}

export function serializeWithdrawal(w: FiledWithdrawal): string {
  return `---\nvisibility: ${w.visibility}\nsubject: ${JSON.stringify(w.subject)}\nfingerprint: "${w.fact_hash}"\nwithdrawn_on: "${w.withdrawn_on}"\n---\n`;
}

/** A withdrawal file's content, or null when it does not validate or `path` is not the path its content gives. */
export function parseWithdrawal(text: string, path: string): FiledWithdrawal | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n?---\s*$/.exec(text);
  if (!match) return null;
  let fields: Record<string, unknown>;
  // silent-read-ok: not YAML means not a withdrawal file; the caller reports its path as invalid
  try { fields = loadBoundedYaml(match[1]!, { schema: JSON_SCHEMA }) as Record<string, unknown>; } catch { return null; }
  if (!fields || typeof fields !== 'object') return null;
  const { visibility, subject, fingerprint, withdrawn_on: day } = fields;
  if ((visibility !== 'private' && visibility !== 'world') || typeof subject !== 'string' || !subject || subject.includes('\0') || !subject.isWellFormed() || Buffer.byteLength(subject) > MAX_SUBJECT_BYTES) return null;
  if (typeof fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(fingerprint)) return null;
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) || day < '0001' || Number.isNaN(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) return null;
  const parsed: FiledWithdrawal = { visibility, subject, fact_hash: fingerprint, withdrawn_on: day };
  return withdrawalPath(parsed) === path ? parsed : null;
}

interface WithdrawalFile extends TreeBlob { path: string }

/** The withdrawal files committed at `rev`, by id, each id's earliest day first; none outside a repository or before its first commit. Throws when Git cannot answer, so a failed read is never taken for "none". */
async function committedWithdrawals(sourceId: string, root: string, rev: string): Promise<Map<string, WithdrawalFile[]>> {
  const pieces: Buffer[] = [];
  const listed = await hardenedGitStream(root, ['ls-tree', '-r', '-l', '-z', rev, '--', `${WITHDRAWALS_DIR}/`],
    { timeoutMs: 60_000, maxBytes: 256 * 1024 * 1024, onChunk: chunk => { pieces.push(chunk); } });
  const files = new Map<string, WithdrawalFile[]>();
  if (!listed.ok) {
    const head: Buffer[] = [];
    if (classifyGitCheckout(root) === 'not_git' || !(await hardenedGitStream(root, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], { timeoutMs: 60_000, maxBytes: 1024, onChunk: chunk => { head.push(chunk); } })).ok) return files;
    const { partialCloneTreeRefusal } = await import('../persistence/sync-discovery.ts');
    throw partialCloneTreeRefusal(root, sourceId, Buffer.concat(head).toString('utf8').trim()) ?? new Error(`Git could not list ${WITHDRAWALS_DIR} at ${rev} in ${root}. ${SPARSE_HINT}`);
  }
  for (const record of Buffer.concat(pieces).toString('utf8').split('\0')) {
    const tab = record.indexOf('\t');
    const [mode = '', type = '', oid = '', size = ''] = record.slice(0, tab).split(/ +/);
    const path = record.slice(tab + 1), id = FILE.exec(path)?.[2];
    // ls-tree lists in name order, and a name ends in the day.
    if (id && type === 'blob') files.set(id, [...files.get(id) ?? [], { path, oid, size: Number(size), mode }]);
  }
  return files;
}

async function storedWithdrawals(engine: BrainEngine, sourceId: string): Promise<Map<string, FiledWithdrawal>> {
  const rows = await engine.executeRaw<FiledWithdrawal>(`SELECT visibility, subject, fact_hash, to_char(withdrawn_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS withdrawn_on
    FROM fact_withdrawals WHERE source_id = $1`, [sourceId]);
  return new Map(rows.map(row => [withdrawalId(row), row]));
}

/** The rows alone: no fact ends by them. */
export async function insertWithdrawals(db: BrainEngine, sourceId: string, withdrawals: readonly FiledWithdrawal[]): Promise<void> {
  await db.executeRaw(`INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash, withdrawn_at)
    SELECT $1, w.visibility, w.subject, w.fact_hash, w.withdrawn_on::timestamp AT TIME ZONE 'UTC'
    FROM jsonb_to_recordset($2::text::jsonb) AS w(visibility text, subject text, fact_hash text, withdrawn_on text) ON CONFLICT DO NOTHING`, [sourceId, JSON.stringify(withdrawals)]);
}

/**
 * Records loaded withdrawals and ends the active facts they cover, as the forget that wrote them would have here: each
 * under its own subject and day, and a private fact that lost a page it came from under a `world` withdrawal too (privateFactLostInput). A fact whose pages cannot be changed (a facts table that does not parse) stops neither
 * the others nor the rows; it still ends, and is counted.
 */
async function recordLoaded(engine: BrainEngine, sourceId: string, loaded: readonly FiledWithdrawal[]): Promise<number> {
  const rows = JSON.stringify(loaded);
  const [schema] = await engine.executeRaw<{ inputs: boolean }>("SELECT pg_catalog.to_regclass('public.derivation_inputs') IS NOT NULL AS inputs");
  // One arm per fingerprint version: an OR of the two keeps either from being looked up, and compares every pair.
  const active = await engine.executeRaw<{ id: number; fact: string; visibility: FiledWithdrawal['visibility']; subject: string; fact_hash: string; withdrawn_on: string; lost_input: boolean }>(`WITH w AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset($2::text::jsonb) AS r(visibility text, subject text, fact_hash text, withdrawn_on text)),
    older AS MATERIALIZED (SELECT f.id, gbrain_fact_fingerprint_v1(f.fact) AS fact_hash FROM facts f WHERE f.source_id = $1 AND f.expired_at IS NULL),
    matched AS (SELECT f.id, w.visibility, w.subject, w.withdrawn_on, w.fact_hash FROM w JOIN facts f ON f.source_id = $1 AND f.visibility = w.visibility AND gbrain_fact_fingerprint(f.fact) = w.fact_hash
      UNION SELECT f.id, w.visibility, w.subject, w.withdrawn_on, w.fact_hash FROM w JOIN facts f ON w.visibility = 'world' AND f.source_id = $1 AND f.visibility = 'private' AND gbrain_fact_fingerprint(f.fact) = w.fact_hash
      UNION SELECT o.id, w.visibility, w.subject, w.withdrawn_on, w.fact_hash FROM w JOIN older o ON o.fact_hash = w.fact_hash)
    SELECT DISTINCT f.id, f.fact, f.visibility, w.subject, w.fact_hash, w.withdrawn_on, g.lost AS lost_input FROM matched w JOIN facts f ON f.id = w.id
      CROSS JOIN LATERAL (SELECT f.visibility = 'private' AND ${schema?.inputs ? mayHaveBeenOpenSql('f') : 'false'} AS lost) g
    WHERE f.source_id = $1 AND (f.visibility = w.visibility OR (w.visibility = 'world' AND g.lost)) AND f.expired_at IS NULL AND ${withdrawalCoversRowSql('w', 'f')} ORDER BY f.id, w.subject`, [sourceId, rows]);
  const managed = active.length > 0 && await managedPersistenceEnabled(engine);
  const attribution = await maintenanceAttribution(engine);
  const write = <T>(run: (tx: BrainEngine) => Promise<T>) => engine.transaction(tx => managed ? withCoordinatedWrite(tx, [sourceId], () => run(tx), attribution) : withWriteAttribution(tx, attribution, () => run(tx)));
  let pagesLeft = 0;
  for (const { id, fact, visibility, subject, fact_hash, withdrawn_on, lost_input } of active) {
    try {
      await write(tx => recordFactWithdrawal(tx, Number(id), sourceId, false, { publicationId: randomUUID(), semanticReview: false, loaded: { subject, withdrawnAt: `${withdrawn_on}T00:00:00Z` } }));
    } catch {
      pagesLeft++;
      const labels = lost_input ? ['private', 'world'] as const : [visibility];
      await write(async tx => {
        for (const label of labels) await tx.expireFactsByWithdrawal(sourceId, label, fact, subject);
        if (lost_input) await insertWithdrawals(tx, sourceId, labels.map(label => ({ visibility: label, subject, fact_hash, withdrawn_on })));
      });
    }
  }
  await insertWithdrawals(engine, sourceId, loaded);
  bumpWithdrawalVersion();
  return pagesLeft;
}

/** Reads the withdrawals committed at `rev` that the database lacks. Returns how many were loaded, the paths of files that do not validate and how many ended facts still stand on a page. */
export async function loadWithdrawalFiles(engine: BrainEngine, sourceId: string, root: string, rev = 'HEAD'): Promise<{ loaded: number; invalid: string[]; pagesLeft: number }> {
  const files = await committedWithdrawals(sourceId, root, rev);
  if (!files.size) return { loaded: 0, invalid: [], pagesLeft: 0 };
  const stored = await storedWithdrawals(engine, sourceId);
  const unknown = [...files].filter(([id]) => !stored.has(id)).map(([, candidates]) => candidates);
  if (!unknown.length) return { loaded: 0, invalid: [], pagesLeft: 0 };
  const blobs = await readBlobs(root, unknown.flat());
  if (!blobs) throw new Error(`Git could not read the files under ${WITHDRAWALS_DIR} at ${rev} in ${root}. ${SPARSE_HINT}`);
  const loaded: FiledWithdrawal[] = [], invalid: string[] = [];
  for (const candidates of unknown) {
    for (const { oid, path } of candidates) {
      const parsed = parseWithdrawal(blobs.get(oid)!.toString('utf8'), path);
      if (parsed) { loaded.push(parsed); break; }
      invalid.push(path);
    }
  }
  const pagesLeft = loaded.length ? await recordLoaded(engine, sourceId, loaded) : 0;
  return { loaded: loaded.length, invalid, pagesLeft };
}

/**
 * SQL: page `p` is one everybody who reads the source may know: not private by any rule that keeps a page out of Git
 * (persistence/git-declared.ts), and not derived from an owner-only source. In a source that is `ownerOnly` itself only
 * the owner reads the repository, so its lineage says nothing there.
 */
function openPageSql(engine: BrainEngine, p: string, ownerOnly: boolean): string {
  return `(${privacyPartSql(p)} AND NOT ${privacyAliasSql(p)}${ownerOnly ? '' : ` AND NOT ${ownerOnlyPageSql(p, ownerOnlyForm(schemaVersionSeen(engine)))}`})`;
}

/** The ids of the source's private pages whose file is committed at HEAD, so Git names them already. */
async function committedPrivatePages(engine: BrainEngine, sourceId: string, root: string, ownerOnly: boolean): Promise<number[]> {
  const pages = await engine.executeRaw<{ id: number; slug: string; source_path: string; bytes: number }>(`SELECT p.id, p.slug, p.source_path, octet_length(p.source_path) AS bytes
    FROM pages p WHERE p.source_id = $1 AND p.source_path IS NOT NULL AND p.deleted_at IS NULL AND NOT ${openPageSql(engine, 'p', ownerOnly)}`, [sourceId]);
  if (!pages.length) return [];
  const mode = await scannerSlugRootMode(engine, sourceId, root);
  const named = pages.flatMap(page => {
    try {
      const path = relative(root, restoreFilePath(root, page.slug, page.source_path, Number(page.bytes), mode)).split(sep).join('/');
      return path.includes('\n') ? [] : [{ id: Number(page.id), path }];
    } catch (error) { if (error instanceof RestoreTargetError) return []; throw error; }
  });
  const answers: Buffer[] = [];
  const checked = await hardenedGitStream(root, ['cat-file', '--batch-check'],
    { stdin: named.map(page => `HEAD:./${page.path}\n`), timeoutMs: 60_000, maxBytes: 64 * 1024 * 1024, onChunk: chunk => { answers.push(chunk); } });
  if (!checked.ok) throw new Error(`Git could not check the files of private pages in ${root}.`);
  const lines = Buffer.concat(answers).toString('utf8').split('\n');
  return named.filter((_, n) => /^[0-9a-f]+ blob \d+$/.test(lines[n] ?? '')).map(page => page.id);
}

/**
 * Why each of `rows` may not be named in the repository, by its index; a row without an entry may. `private_page`: its
 * subject (under its present name after a rename), or a page a fact it covers came from, is private, and Git does not
 * hold that page's file already. `origin_unknown`: nothing says whether they were private, because the fact is gone, or a
 * page it came from, or its subject has no page and no holding page (memory/unattributed) in Git names it.
 */
async function privateReasons(engine: BrainEngine, sourceId: string, root: string, ownerOnly: boolean, rows: readonly FiledWithdrawal[]): Promise<Map<number, 'private_page' | 'origin_unknown'>> {
  await readHonorAliases(engine);
  const committed = await committedPrivatePages(engine, sourceId, root, ownerOnly);
  const open = (p: string) => `(${openPageSql(engine, p, ownerOnly)} OR ${p}.id = ANY($3::bigint[]))`;
  const covered = `f.source_id = $1 AND f.visibility = w.visibility AND gbrain_fact_fingerprint(f.fact) = w.fact_hash AND ${withdrawalCoversRowSql('w', 'f')}`;
  const named = (p: string, slug: string) => `${p}.source_id = $1 AND ${p}.slug = ANY(ARRAY(SELECT ${slug} UNION ALL SELECT h.new_slug FROM slug_rename_history h WHERE h.source_id = $1 AND h.old_slug = ${slug}
    UNION ALL SELECT a.canonical_slug FROM slug_aliases a WHERE a.source_id = $1 AND a.alias_slug = ${slug}))`;
  const gone = (slug: string) => `(${slug} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pages known WHERE ${named('known', slug)}))`;
  const unknown = `NOT EXISTS (SELECT 1 FROM facts f WHERE ${covered})
      OR EXISTS (SELECT 1 FROM facts f WHERE ${covered} AND (${gone('f.source_markdown_slug')} OR ${gone(factProvenanceSlugSql('f'))}
        OR EXISTS (SELECT 1 ${factDerivationInputPageJoinSql('f', 'di', 'dp', { leftJoin: true })} AND dp.id IS NULL)))
      OR (w.subject <> '*' AND ${gone('w.subject')} AND NOT EXISTS (SELECT 1 FROM facts f JOIN pages hp ON hp.source_id = f.source_id AND hp.slug = f.source_markdown_slug
        WHERE ${covered} AND ${holdingSlugSql('hp.slug')} AND ${open('hp')}))`;
  const found = await engine.executeRaw<{ n: number; reason: 'private_page' | 'origin_unknown' | null }>(`SELECT w.n, CASE
      WHEN EXISTS (SELECT 1 FROM pages p WHERE ${named('p', 'w.subject')} AND NOT ${open('p')})
        OR EXISTS (SELECT 1 FROM facts f WHERE ${covered} AND (${ownerOnly ? 'false' : ownerOnlyFactSql('f', ownerOnlyForm(schemaVersionSeen(engine)))} OR NOT ${factProvenancePagesAllowedSql('f', open('pp'))})) THEN 'private_page'
      WHEN ${unknown} THEN 'origin_unknown' END AS reason
    FROM jsonb_to_recordset($2::text::jsonb) AS w(n integer, visibility text, subject text, fact_hash text)`,
  [sourceId, JSON.stringify(rows.map((row, n) => ({ n, ...row }))), committed]);
  return new Map(found.flatMap(row => row.reason ? [[Number(row.n), row.reason] as const] : []));
}

/** Why a withdrawal without a file stays in the database: one of these holds for the whole source, or for its page. */
export type WithdrawalKeptReason = 'no_checkout' | 'write_through_off' | 'mirror_source' | 'other_writer' | 'commits_off' | 'db_only_prefix' | 'git_ignored' | 'private_page' | 'origin_unknown';
/** `in_git` and `to_commit` count the rows with a committed file and the ones the next sync writes one for. */
export interface WithdrawalFileCounts { in_git: number; to_commit: number; kept_in_database: Partial<Record<WithdrawalKeptReason, number>> }

/** The rows that have no committed file and may have one, and the counts of all others. Throws when Git cannot answer. Writes nothing. */
async function planWithdrawalFiles(engine: BrainEngine, sourceId: string, root: string | null): Promise<{ rows: FiledWithdrawal[]; counts: WithdrawalFileCounts; binding?: WorktreeBinding }> {
  const stored = await storedWithdrawals(engine, sourceId);
  const counts: WithdrawalFileCounts = { in_git: 0, to_commit: 0, kept_in_database: {} };
  if (!stored.size) return { rows: [], counts };
  const committed = root ? await committedWithdrawals(sourceId, root, 'HEAD') : new Map<string, WithdrawalFile[]>();
  let rows = [...stored].filter(([id]) => !committed.has(id)).map(([, row]) => row);
  counts.in_git = stored.size - rows.length;
  const keep = (reason: WithdrawalKeptReason, left: FiledWithdrawal[] = []) => {
    if (rows.length > left.length) counts.kept_in_database[reason] = rows.length - left.length;
    rows = left;
  };
  if (!rows.length) return { rows, counts };
  const config = parseSourceConfig((await engine.listAllSources()).find(candidate => candidate.id === sourceId)?.config);
  let binding: WorktreeBinding | undefined;
  if (!root) keep('no_checkout');
  else if (await isWriteThroughDisabled(engine)) keep('write_through_off');
  else if (await sourceMirrorReadOnly(engine, sourceId)) keep('mirror_source');
  else {
    const managed = await managedPersistenceEnabled(engine);
    if (managed) binding = await getWorktreeBinding(engine, sourceId) ?? undefined;
    if (managed && !binding?.local_path) keep('other_writer');
    else if (config.canonical !== 'git' && !(await gitDurabilityPolicy(binding, root)).durable) keep('commits_off');
  }
  if (!root || !rows.length) return { rows, counts };
  keep('db_only_prefix', rows.filter(row => row.subject === '*' || declaredPathClass(root, row.subject, null) !== 'db_only_prefix'));
  if (rows.length) {
    const reasons = await privateReasons(engine, sourceId, root, isOwnerOnlySourceConfig(config), rows);
    const checked = rows;
    keep('private_page', checked.filter((_, n) => reasons.get(n) !== 'private_page'));
    keep('origin_unknown', checked.filter((_, n) => !reasons.has(n)));
  }
  if (rows.length) {
    const ignored = await ignoredPaths(root, rows.map(withdrawalPath));
    if (!ignored) throw new Error(`Git could not check the ignore rules of ${root}.`);
    keep('git_ignored', rows.filter(row => !ignored.ignored.has(withdrawalPath(row))));
  }
  counts.to_commit = rows.length;
  return { rows, counts, binding };
}

/** What the next sync would do with the source's withdrawals (`gbrain sources git-gap`); null when Git cannot answer. */
export async function countWithdrawalFiles(engine: BrainEngine, sourceId: string, root: string | null): Promise<WithdrawalFileCounts | null> {
  // silent-read-ok: null is the typed "Git could not answer", which the census prints as such
  try { return (await planWithdrawalFiles(engine, sourceId, root && existsSync(root) ? realpathSync(root) : root)).counts; } catch { return null; }
}

export const isWithdrawalFile = (path: string): boolean => FILE.test(path);
/** Whether the brain has each forgotten fact that these files say, by their names, which are made from what is in them. */
export async function hasWithdrawalsOf(engine: BrainEngine, sourceId: string, paths: readonly string[]): Promise<boolean> {
  const stored = paths.length ? await storedWithdrawals(engine, sourceId) : null;
  return paths.every(path => stored!.has(FILE.exec(path)![2]!));
}

/** Writes one file and returns whether it was not there before. A link or another content at the path is replaced: a path has one possible content. */
function putFile(root: string, rel: string, bytes: string): boolean {
  for (const dir of ['.gbrain', WITHDRAWALS_DIR, dirname(rel)]) {
    const at = lstatSync(join(root, dir), { throwIfNoEntry: false });
    if (at && !at.isDirectory()) throw new Error(`${dir} in ${root} is not a folder`);
  }
  const path = join(root, rel), at = lstatSync(path, { throwIfNoEntry: false });
  if (at?.isFile() && readFileSync(path, 'utf8') === bytes) return false;
  mkdirSync(dirname(path), { recursive: true });
  rmSync(path, { force: true });
  writeFileSync(path, bytes, { flag: 'wx' });
  return !at;
}

/** Commits a file for every withdrawal of the source that has none and may have one. Returns how many it committed. */
export async function writeWithdrawalFiles(engine: BrainEngine, sourceId: string, root: string): Promise<number> {
  const plan = await planWithdrawalFiles(engine, sourceId, root);
  if (!plan.rows.length) return 0;
  const lock = plan.binding ? await acquireWorktree(plan.binding, LOCK_WAIT_MS, undefined, engine, { yieldLanes: true }) : null;
  if (plan.binding && !lock) throw new Error(`Another write held the checkout ${root} for ${LOCK_WAIT_MS / 1000} s.`);
  const added: string[] = [];
  try {
    // Planned again under the lock: a write that held it may have made a page private.
    const rows = lock ? (await planWithdrawalFiles(engine, sourceId, root)).rows : plan.rows;
    if (!rows.length) return 0;
    const files = rows.map(row => {
      const rel = withdrawalPath(row), path = join(root, rel), bytes = serializeWithdrawal(row);
      if (putFile(root, rel, bytes)) added.push(path);
      return { path, planned: createHash('sha256').update(bytes).digest('hex') };
    });
    if (lock) await commitThroughDoor(root, files, lock);
    else commitPathsLocked(root, files.map(file => file.path), `gbrain: record ${rows.length} forgotten fact(s)`, { lockWaitMs: LOCK_WAIT_MS, noQueue: true });
    return rows.length;
  } catch (error) {
    // A file left uncommitted would stop a pull that brings the same path. One whose commit did land stays.
    const landed = added.length ? new Set([...await committedWithdrawals(sourceId, root, 'HEAD')].flatMap(([, held]) => held.map(file => join(root, file.path)))) : null;
    for (const path of added) if (!landed!.has(path)) rmSync(path, { force: true });
    throw error;
  } finally { await lock?.release(); }
}

/** The folder of the source on this host: on a managed brain the checkout this host owns, which `sources.local_path` need not name. */
async function sourceRoot(engine: BrainEngine, sourceId: string): Promise<string | null> {
  if (!await managedPersistenceEnabled(engine)) return sourcePolicyRoot(engine, sourceId);
  const binding = await getWorktreeBinding(engine, sourceId);
  return binding?.local_path && binding.state === 'active' && binding.owner_host_id === hostIdFor(engine) ? resolve(binding.local_path, binding.relative_path) : null;
}

/**
 * Sync's and forget's hook: loads what Git has and the database lacks (`rev`), and with `write` files what Git lacks.
 * `required` is the load before a sync imports pages: it throws, because an import without the withdrawals would bring
 * forgotten facts back. Otherwise a failure is logged and the next sync tries again.
 */
export async function syncWithdrawalFiles(engine: BrainEngine, sourceId: string, root: string | null | undefined,
  opts: { rev?: string; write?: boolean; required?: boolean; log?: (line: string) => void } = {}): Promise<void> {
  try {
    const given = root ?? await sourceRoot(engine, sourceId);
    if (!given || !existsSync(given)) return;
    // Git names a file by its real path: through a link, a commit leaves the index without it.
    const dir = realpathSync(given);
    const { invalid, pagesLeft } = await loadWithdrawalFiles(engine, sourceId, dir, opts.rev);
    if (invalid.length) opts.log?.(`[facts] ${invalid.length} file(s) of forgotten facts in source ${sourceId} do not validate and were skipped: ${invalid.slice(0, 5).join(', ')}`);
    if (pagesLeft) opts.log?.(`[facts] ${pagesLeft} fact(s) of source ${sourceId} forgotten in another clone ended here, but a page that holds one could not be changed. Repair its facts table: gbrain repair fences --source ${sourceId}`);
    if (opts.write) await writeWithdrawalFiles(engine, sourceId, dir);
  } catch (error) {
    if (opts.required) throw error;
    opts.log?.(`[facts] the forgotten facts of source ${sourceId} are not all in Git yet: ${error instanceof Error ? error.message : String(error)} The next sync tries again.`);
  }
}
