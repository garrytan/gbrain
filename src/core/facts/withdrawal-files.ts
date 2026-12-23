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
 * A read-only mirror, a checkout fed from another writer's remote and a brain with `sync.write_through` off get none.
 *
 * Not written: a subject under `storage.db_only`, and a claim whose subject or origin page is private and has no file in
 * Git, which is every private page of a `canonical: git` source. There a claim whose page or fact is gone is left out too,
 * since nothing says any more whether it was private. Those rows live in the database and its backup, like the pages.
 * `gbrain sources git-gap` counts what has a file, what the next sync will write and what stays in the database, by reason.
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { JSON_SCHEMA } from 'js-yaml';
import { isOwnerOnlySourceConfig } from '../access/owner-only.ts';
import { sourcePolicyRoot } from '../access/policy-git.ts';
import { bumpWithdrawalVersion } from '../context/withdrawal-version.ts';
import { loadBoundedYaml } from '../data-frontmatter.ts';
import type { BrainEngine } from '../engine.ts';
import { commitPathsLocked } from '../git/commit-push.ts';
import { hardenedGitStream } from '../hardened-git.ts';
import { maintenanceAttribution, withWriteAttribution } from '../persistence/attribution.ts';
import { withCoordinatedWrite } from '../persistence/context.ts';
import { declaredPathClass } from '../persistence/git-declared.ts';
import { commitThroughDoor } from '../persistence/git-door.ts';
import { foreignCheckout } from '../persistence/git-durability-policy.ts';
import { ignoredPaths, readBlobs, type TreeBlob } from '../persistence/git-gap.ts';
import { acquireWorktree, getWorktreeBinding, managedPersistenceEnabled, type WorktreeBinding } from '../persistence/ownership.ts';
import { privacyPartSql, readHonorAliases } from '../search/private-visibility.ts';
import { parseSourceConfig } from '../sources-load.ts';
import { isWriteThroughDisabled } from '../write-through.ts';
import { factProvenancePagesAllowedSql } from './provenance-slug-sql.ts';
import { withdrawalCoversRowSql } from './withdrawal-schema.ts';
import { recordFactWithdrawal } from './withdrawal.ts';

export const WITHDRAWALS_DIR = '.gbrain/withdrawals';
const FILE = /^\.gbrain\/withdrawals\/([0-9a-f]{2})\/(\1[0-9a-f]{30})-(\d{4}-\d{2}-\d{2})\.md$/;
/** How long a write waits for another writer of the checkout. The next sync writes what a busy lock left out. */
const LOCK_WAIT_MS = 2_000;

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
  if ((visibility !== 'private' && visibility !== 'world') || typeof subject !== 'string' || !subject || subject.includes('\0')) return null;
  if (typeof fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(fingerprint)) return null;
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day))) return null;
  const parsed: FiledWithdrawal = { visibility, subject, fact_hash: fingerprint, withdrawn_on: day };
  return withdrawalPath(parsed) === path ? parsed : null;
}

interface WithdrawalFile extends TreeBlob { path: string }

/** The withdrawal files committed at `rev`, by id, the earliest day of each; null outside a repository or when Git cannot answer, so a failed read is never taken for "none". */
async function committedWithdrawals(root: string, rev: string): Promise<Map<string, WithdrawalFile> | null> {
  const pieces: Buffer[] = [];
  const listed = await hardenedGitStream(root, ['ls-tree', '-r', '-l', '-z', rev, '--', `${WITHDRAWALS_DIR}/`],
    { timeoutMs: 60_000, maxBytes: 256 * 1024 * 1024, onChunk: chunk => { pieces.push(chunk); } });
  if (!listed.ok) return null;
  const files = new Map<string, WithdrawalFile>();
  for (const record of Buffer.concat(pieces).toString('utf8').split('\0')) {
    const tab = record.indexOf('\t');
    const [mode = '', type = '', oid = '', size = ''] = record.slice(0, tab).split(/ +/);
    const path = record.slice(tab + 1), id = FILE.exec(path)?.[2];
    // ls-tree lists in name order, so the first file of an id has its earliest day.
    if (id && type === 'blob' && !files.has(id)) files.set(id, { path, oid, size: Number(size), mode });
  }
  return files;
}

async function storedWithdrawals(engine: BrainEngine, sourceId: string): Promise<Map<string, FiledWithdrawal>> {
  const rows = await engine.executeRaw<FiledWithdrawal>(`SELECT visibility, subject, fact_hash, to_char(withdrawn_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS withdrawn_on
    FROM fact_withdrawals WHERE source_id = $1`, [sourceId]);
  return new Map(rows.map(row => [withdrawalId(row), row]));
}

/** Withdraws the active facts a loaded withdrawal covers, as a forget here would, then records the loaded rows. */
async function recordLoaded(engine: BrainEngine, sourceId: string, loaded: readonly FiledWithdrawal[]): Promise<void> {
  const rows = JSON.stringify(loaded);
  const active = await engine.executeRaw<{ id: number }>(`SELECT DISTINCT f.id FROM jsonb_to_recordset($2::text::jsonb) AS w(visibility text, subject text, fact_hash text)
    JOIN facts f ON f.source_id = $1 AND f.visibility = w.visibility AND gbrain_fact_fingerprint(f.fact) = w.fact_hash AND ${withdrawalCoversRowSql('w', 'f')}
    WHERE f.expired_at IS NULL ORDER BY f.id`, [sourceId, rows]);
  if (active.length) {
    const managed = await managedPersistenceEnabled(engine);
    const attribution = await maintenanceAttribution(engine);
    for (const { id } of active) {
      await engine.transaction(tx => {
        const withdraw = () => recordFactWithdrawal(tx, Number(id), sourceId, false, { publicationId: randomUUID(), semanticReview: false });
        return managed ? withCoordinatedWrite(tx, [sourceId], withdraw, attribution) : withWriteAttribution(tx, attribution, withdraw);
      });
    }
  }
  await engine.executeRaw(`INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash, withdrawn_at)
    SELECT $1, w.visibility, w.subject, w.fact_hash, w.withdrawn_on::timestamp AT TIME ZONE 'UTC'
    FROM jsonb_to_recordset($2::text::jsonb) AS w(visibility text, subject text, fact_hash text, withdrawn_on text) ON CONFLICT DO NOTHING`, [sourceId, rows]);
  bumpWithdrawalVersion();
}

/** Reads the withdrawals committed at `rev` that the database lacks. Returns how many were loaded and the paths of files that do not validate. */
export async function loadWithdrawalFiles(engine: BrainEngine, sourceId: string, root: string, rev = 'HEAD'): Promise<{ loaded: number; invalid: string[] }> {
  const files = await committedWithdrawals(root, rev);
  if (!files?.size) return { loaded: 0, invalid: [] };
  const stored = await storedWithdrawals(engine, sourceId);
  const unknown = [...files].filter(([id]) => !stored.has(id));
  if (!unknown.length) return { loaded: 0, invalid: [] };
  const blobs = await readBlobs(root, unknown.map(([, blob]) => blob));
  if (!blobs) throw new Error(`Git could not read the files under ${WITHDRAWALS_DIR} at ${rev}`);
  const loaded: FiledWithdrawal[] = [], invalid: string[] = [];
  for (const [, { oid, path }] of unknown) {
    const parsed = parseWithdrawal(blobs.get(oid)!.toString('utf8'), path);
    if (parsed) loaded.push(parsed); else invalid.push(path);
  }
  if (loaded.length) await recordLoaded(engine, sourceId, loaded);
  return { loaded: loaded.length, invalid };
}

/**
 * Why each of `rows` may not be named in the repository, by its index; a row without an entry may. `private_page`: its
 * subject, or a page a fact it covers came from, is private and has no committed file (in a `canonical: git` source no
 * private page has one). `origin_unknown`, for such a source only: the fact is gone, or the page it was on, or its subject
 * has no page and the fact no row on one, so nothing says whether they were private.
 */
async function privateReasons(engine: BrainEngine, sourceId: string, rows: readonly FiledWithdrawal[], strict: boolean): Promise<Map<number, 'private_page' | 'origin_unknown'>> {
  await readHonorAliases(engine);
  const open = (p: string) => strict ? privacyPartSql(p) : `(${privacyPartSql(p)} OR EXISTS (SELECT 1 FROM pages filed WHERE filed.id = ${p}.id AND filed.source_path IS NOT NULL))`;
  const covered = `f.source_id = $1 AND f.visibility = w.visibility AND gbrain_fact_fingerprint(f.fact) = w.fact_hash AND ${withdrawalCoversRowSql('w', 'f')}`;
  const page = (slug: string) => `EXISTS (SELECT 1 FROM pages known WHERE known.source_id = $1 AND known.slug = ${slug})`;
  const unknown = `NOT EXISTS (SELECT 1 FROM facts f WHERE ${covered})
      OR EXISTS (SELECT 1 FROM facts f WHERE ${covered} AND f.source_markdown_slug IS NOT NULL AND NOT ${page('f.source_markdown_slug')})
      OR (w.subject <> '*' AND NOT ${page('w.subject')} AND NOT EXISTS (SELECT 1 FROM facts f WHERE ${covered} AND ${page('f.source_markdown_slug')}))`;
  const found = await engine.executeRaw<{ n: number; reason: 'private_page' | 'origin_unknown' | null }>(`SELECT w.n, CASE
      WHEN EXISTS (SELECT 1 FROM pages p WHERE p.source_id = $1 AND p.slug = w.subject AND NOT ${open('p')})
        OR EXISTS (SELECT 1 FROM facts f WHERE ${covered} AND NOT ${factProvenancePagesAllowedSql('f', open('pp'))}) THEN 'private_page'
      ${strict ? `WHEN ${unknown} THEN 'origin_unknown'` : ''} END AS reason
    FROM jsonb_to_recordset($2::text::jsonb) AS w(n integer, visibility text, subject text, fact_hash text)`,
  [sourceId, JSON.stringify(rows.map((row, n) => ({ n, ...row })))]);
  return new Map(found.flatMap(row => row.reason ? [[Number(row.n), row.reason] as const] : []));
}

/** Why a withdrawal without a file stays in the database: one of these holds for the whole source, or for its page. */
export type WithdrawalKeptReason = 'no_checkout' | 'write_through_off' | 'mirror_source' | 'other_writer' | 'db_only_prefix' | 'git_ignored' | 'private_page' | 'origin_unknown';
/** `in_git` and `to_commit` count the rows with a committed file and the ones the next sync writes one for. */
export interface WithdrawalFileCounts { in_git: number; to_commit: number; kept_in_database: Partial<Record<WithdrawalKeptReason, number>> }

/** The rows that have no committed file and may have one, and the counts of all others. Null when Git cannot answer. Writes nothing. */
async function planWithdrawalFiles(engine: BrainEngine, sourceId: string, root: string | null): Promise<{ rows: FiledWithdrawal[]; counts: WithdrawalFileCounts; binding?: WorktreeBinding } | null> {
  const stored = await storedWithdrawals(engine, sourceId);
  const counts: WithdrawalFileCounts = { in_git: 0, to_commit: 0, kept_in_database: {} };
  if (!stored.size) return { rows: [], counts };
  const committed = root ? await committedWithdrawals(root, 'HEAD') : new Map<string, WithdrawalFile>();
  if (!committed) return null;
  let rows = [...stored].filter(([id]) => !committed.has(id)).map(([, row]) => row);
  counts.in_git = stored.size - rows.length;
  const keep = (reason: WithdrawalKeptReason, left: FiledWithdrawal[] = []) => {
    if (rows.length > left.length) counts.kept_in_database[reason] = rows.length - left.length;
    rows = left;
  };
  if (!rows.length) return { rows, counts };
  const source = (await engine.listAllSources()).find(candidate => candidate.id === sourceId);
  const config = parseSourceConfig(source?.config);
  let binding: WorktreeBinding | undefined;
  if (!root) keep('no_checkout');
  else if (await isWriteThroughDisabled(engine)) keep('write_through_off');
  else if (!source || config.mirror_read_only === true || config.mirror_read_only === 'true') keep('mirror_source');
  else if (await managedPersistenceEnabled(engine)) {
    binding = await getWorktreeBinding(engine, sourceId) ?? undefined;
    if (!binding?.local_path || await foreignCheckout(engine, sourceId, binding)) keep('other_writer');
  }
  if (!root || !rows.length) return { rows, counts };
  keep('db_only_prefix', rows.filter(row => row.subject === '*' || declaredPathClass(root, row.subject, null) !== 'db_only_prefix'));
  if (rows.length && !isOwnerOnlySourceConfig(config)) {
    const reasons = await privateReasons(engine, sourceId, rows, config.canonical === 'git');
    const checked = rows;
    keep('private_page', checked.filter((_, n) => reasons.get(n) !== 'private_page'));
    keep('origin_unknown', checked.filter((_, n) => !reasons.has(n)));
  }
  if (rows.length) {
    const ignored = await ignoredPaths(root, rows.map(withdrawalPath));
    if (!ignored) return null;
    keep('git_ignored', rows.filter(row => !ignored.ignored.has(withdrawalPath(row))));
  }
  counts.to_commit = rows.length;
  return { rows, counts, binding };
}

/** What the next sync would do with the source's withdrawals (`gbrain sources git-gap`); null when Git cannot answer. */
export async function countWithdrawalFiles(engine: BrainEngine, sourceId: string, root: string | null): Promise<WithdrawalFileCounts | null> {
  return (await planWithdrawalFiles(engine, sourceId, root))?.counts ?? null;
}

/** Commits a file for every withdrawal of the source that has none and may have one. Returns how many it committed. */
export async function writeWithdrawalFiles(engine: BrainEngine, sourceId: string, root: string): Promise<number> {
  const plan = await planWithdrawalFiles(engine, sourceId, root);
  if (!plan) throw new Error(`Git could not list ${WITHDRAWALS_DIR} in ${root}.`);
  const { rows } = plan;
  if (!rows.length) return 0;
  const { binding } = plan;
  const lock = binding ? await acquireWorktree(binding, LOCK_WAIT_MS, undefined, engine, { yieldLanes: true }) : null;
  if (binding && !lock) throw new Error(`Another write held the checkout ${root} for ${LOCK_WAIT_MS / 1000} s.`);
  try {
    const files = rows.map(row => {
      const rel = withdrawalPath(row), path = join(root, rel), bytes = serializeWithdrawal(row);
      for (const dir of ['.gbrain', WITHDRAWALS_DIR, dirname(rel)]) {
        const at = lstatSync(join(root, dir), { throwIfNoEntry: false });
        if (at && !at.isDirectory()) throw new Error(`${dir} in ${root} is not a folder`);
      }
      mkdirSync(dirname(path), { recursive: true });
      rmSync(path, { force: true });
      writeFileSync(path, bytes, { flag: 'wx' });
      return { path, planned: createHash('sha256').update(bytes).digest('hex') };
    });
    if (lock) await commitThroughDoor(root, files, lock);
    else commitPathsLocked(root, files.map(file => file.path), `gbrain: record ${rows.length} forgotten fact(s)`, { lockWaitMs: LOCK_WAIT_MS });
  } finally { await lock?.release(); }
  return rows.length;
}

/** Sync's and forget's hook: loads what Git has and the database lacks (`rev`), and with `write` files what Git lacks. Never throws; the next sync retries. */
export async function syncWithdrawalFiles(engine: BrainEngine, sourceId: string, root: string | null | undefined,
  opts: { rev?: string; write?: boolean; log?: (line: string) => void } = {}): Promise<void> {
  try {
    const dir = root ?? await sourcePolicyRoot(engine, sourceId);
    if (!dir || !existsSync(dir)) return;
    const { invalid } = await loadWithdrawalFiles(engine, sourceId, dir, opts.rev);
    if (invalid.length) opts.log?.(`[facts] ${invalid.length} file(s) of forgotten facts in source ${sourceId} do not validate and were skipped: ${invalid.slice(0, 5).join(', ')}`);
    if (opts.write) await writeWithdrawalFiles(engine, sourceId, dir);
  } catch (error) {
    opts.log?.(`[facts] the forgotten facts of source ${sourceId} are not all in Git yet: ${error instanceof Error ? error.message : String(error)} The next sync tries again.`);
  }
}
