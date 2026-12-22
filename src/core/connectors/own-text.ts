/**
 * The text gbrain itself left uncommitted in a connector page's file (unmanaged Git-recorded sources): the facts rows
 * it extracted from the page, or struck because the item changed. Sync may replace or remove such a file, and nothing
 * in the file can tell those rows from a person's, so the writer records each text it writes, never the text
 * itself: its SHA-256, with the committed blob it was written on top of. A text is recorded only when the file held that blob, or an already
 * recorded text on top of it, right before the write. An edit made before or after the write therefore never matches,
 * and neither does a text whose base is no longer in the latest commit. One `op_checkpoints` row per page.
 */
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { literalPathspecs } from '../git-env.ts';
import type { git as runGit } from '../git/git-run.ts';
import { OperationError } from '../ops/contract.ts';

export const CONNECTOR_OWN_TEXT_OP = 'connector-own-text';
const KEPT_TEXTS = 50;

export type GitRunner = typeof runGit;
type Exec = Pick<BrainEngine, 'executeRaw'>;

export const textSha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

export const gitUnavailable = (root: string, command: string, stderr: string) =>
  new OperationError('git_unavailable', `git ${command} failed in ${root}: ${stderr.trim().slice(0, 300)}`, 'Check that git works in this checkout (git status).');

/** The path's blob in the latest commit ('' when it has none). A Git failure throws: it is never read as "not there". */
export function headBlob(git: GitRunner, root: string, path: string): string {
  const entry = git(root, ['ls-tree', '-z', 'HEAD', '--', ...literalPathspecs([path])]);
  if (entry.code === 0) return /^\d+ blob ([0-9a-f]+)\t/.exec(entry.stdout)?.[1] ?? '';
  if (git(root, ['rev-parse', '--verify', '--quiet', 'HEAD']).code === 1) return '';
  throw gitUnavailable(root, 'ls-tree', entry.stderr);
}

/** Whether a text, by its SHA-256, is one gbrain wrote: on top of the committed blob `base`, or of any (`anyBase`). */
export interface OwnText { (sha: string, base: string): boolean; anyBase(sha: string): boolean }

async function readRecorded(engine: Exec, sourceId: string, slug: string): Promise<string[]> {
  const [row] = await engine.executeRaw<{ texts: unknown }>('SELECT completed_keys AS texts FROM op_checkpoints WHERE op=$1 AND fingerprint=$2', [CONNECTOR_OWN_TEXT_OP, `${sourceId}:${slug}`]);
  return Array.isArray(row?.texts) ? row.texts.map(String) : [];
}

export async function ownTextOf(engine: Exec, sourceId: string, slug: string): Promise<OwnText> {
  const recorded = new Set(await readRecorded(engine, sourceId, slug));
  return Object.assign((sha: string, base: string) => base !== '' && recorded.has(`${base}:${sha}`),
    { anyBase: (sha: string) => [...recorded].some(entry => entry.endsWith(`:${sha}`)) });
}

/** Drops the page's record once its file is gone. */
export async function dropOwnText(engine: Exec, sourceId: string, slug: string): Promise<void> {
  await engine.executeRaw('DELETE FROM op_checkpoints WHERE op=$1 AND fingerprint=$2', [CONNECTOR_OWN_TEXT_OP, `${sourceId}:${slug}`]);
}

/**
 * Called by gbrain's own facts writers, under the page lock and before `after` replaces `before` in the file. When Git
 * cannot say what is committed, nothing is recorded and the text counts as a person's edit.
 */
export async function recordOwnText(engine: Exec, page: { sourceId: string; slug: string; filePath: string }, before: string, after: string): Promise<void> {
  const [{ git }, { checkoutRoot }] = await Promise.all([import('../git/git-run.ts'), import('../git/commit-push.ts')]);
  const recorded = await readRecorded(engine, page.sourceId, page.slug);
  let base: string;
  try {
    const dir = realpathSync(dirname(page.filePath));
    const root = realpathSync(checkoutRoot(dir));
    const path = relative(root, join(dir, basename(page.filePath))).split('\\').join('/');
    base = headBlob(git, root, path);
    if (!base) return;
    if (!recorded.includes(`${base}:${textSha(before)}`)) {
      const blob = git(root, ['hash-object', '--stdin', '--path', path], { input: before });
      if (blob.code !== 0 || blob.stdout.trim() !== base) return;
    }
  } catch { return; }
  const texts = [...new Set([...recorded, `${base}:${textSha(after)}`])].slice(-KEPT_TEXTS);
  await engine.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES($1,$2,$3::text::jsonb)
    ON CONFLICT(op,fingerprint) DO UPDATE SET completed_keys=EXCLUDED.completed_keys,updated_at=now()`, [CONNECTOR_OWN_TEXT_OP, `${page.sourceId}:${page.slug}`, JSON.stringify(texts)]);
}
