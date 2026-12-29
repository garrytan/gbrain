/**
 * #13358: a note written, committed and then moved between two syncs. The range between the two synced commits names its new
 * path alone, as a plain addition, so its page (gbrain wrote it, or a sync of uncommitted files did) would lose the file and
 * everything saved on it. The range's own commits name the move: they are read, and the pairs join the range's renames.
 */
import type { BrainEngine } from './engine.ts';
import { ruleCovers } from './access/folder-rules.ts';
import { listAccessCoverage, listAccessRules, readAccessStateUnreadable } from './engine-sql/access-policy.ts';
import { serr } from './console-prefix.ts';
import { gitAsync } from './sync-git.ts';
import { confirmRenameIdentities, type ConfirmedManifest, type ConfirmRenameOpts } from './sync-rename-identity.ts';
import { isMarkdownFilePath, resolveSlugForPath, type SyncManifest } from './sync.ts';

/**
 * Whether every folder rule of a page name holds at another one too, and none there is pending or can't be read (an empty
 * prefix is the whole source). A move out of a rule would take records that are only in the database to people it keeps out.
 */
export async function keepsReaders(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string): Promise<(from: string, to: string) => boolean> {
  if (await readAccessStateUnreadable(engine)) return () => false;
  const [rules, unsettled] = await Promise.all([listAccessRules(engine, sourceId), listAccessCoverage(engine, sourceId)]);
  return (from, to) => rules.every(rule => !ruleCovers(from, rule.prefix) || ruleCovers(to, rule.prefix)) && !unsettled.some(({ prefix }) => prefix === '' || ruleCovers(from, prefix));
}

interface Move { from: string; commit: string; similarity: number }

/**
 * The files a commit of the range moved, by the name they end with. The range is read as the line of first parents from
 * `from` to `to`, where a merge is one step, so no change is left out; when `from` is not on that line, there is no answer. A file
 * counts only when each name on its way was used once: no other file ever had one of them in the range, and none came back.
 */
async function readMoves(repo: string, from: string, to: string): Promise<Map<string, Move>> {
  const log = await gitAsync(repo, ['log', '--reverse', '--first-parent', '-m', '-z', '--format=%x1e%H %P', '-M', '--name-status', `${from}..${to}`], { raw: true, silenceStderr: true })
    .catch((error: Error) => { serr(`[sync] the moves between ${from.slice(0, 8)} and ${to.slice(0, 8)} could not be read from Git (${error.message.slice(0, 160)}): a note moved right after it was written may become a new page.`); return ''; });
  const moves = new Map<string, Move>(), uses = new Map<string, string>(), edited = new Set<string>(), tokens = log.split('\0');
  const use = (path: string, what: string) => uses.set(path, (uses.get(path) ?? '') + what);
  let commit = '';
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!.replace(/^\n+/, '');
    if (token.startsWith('\x1e')) {
      const [hash = '', parent] = token.slice(1).split(' ');
      if (!commit && parent !== from) return new Map();
      commit = hash;
    } else if (/^[A-Z]\d*$/.test(token)) {
      const path = tokens[++index]!, move = moves.get(path);
      if (token === 'M') { edited.add(path); if (move) move.similarity = Math.min(move.similarity, 99); continue; }
      if (token[0] !== 'R') { use(path, token[0]!); continue; }
      const now = tokens[++index]!, similarity = Math.min(Number(token.slice(1)), edited.has(path) ? 99 : 100);
      use(path, 'o'); use(now, 'i');
      moves.delete(path);
      moves.set(now, move ? { ...move, similarity: Math.min(move.similarity, similarity) } : { from: path, commit, similarity });
      if (move && uses.get(path) !== 'io') use(now, '!');
    }
  }
  for (const [path, move] of moves) if (uses.get(path) !== 'i' || !['o', 'Ao'].includes(uses.get(move.from)!)) moves.delete(path);
  return moves;
}

/**
 * The manifest of `from..to` with those moves among its renames: only for an added note whose first name has a live page, and
 * none whose readers a folder rule of that page limits more. An edited one is confirmed against the commit before its move, as
 * every rename with an edit is (#6729).
 */
export async function withUnseenMoves(engine: Pick<BrainEngine, 'executeRaw'>, repo: string, from: string, to: string, manifest: ConfirmedManifest, opts: ConfirmRenameOpts): Promise<ConfirmedManifest> {
  const added = new Set(manifest.added.filter(isMarkdownFilePath));
  if (!added.size) return manifest;
  const decided = new Set([...manifest.renamed, ...manifest.downgradedRenames ?? [], ...manifest.heldRenames ?? []].map(pair => pair.from));
  const moves = [...await readMoves(repo, from, to)].flatMap(([path, move]) => added.has(path) && isMarkdownFilePath(move.from) && !/\n/.test(move.from + path) && !decided.has(move.from) ? [{ ...move, to: path }] : []);
  if (!moves.length) return manifest;
  const sourcePathOf = opts.sourcePathOf ?? ((path: string) => path);
  const live = Map.groupBy(await engine.executeRaw<{ slug: string; source_path: string }>('SELECT slug, source_path FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND source_path = ANY($2::text[])',
    [opts.sourceId, moves.map(move => sourcePathOf(move.from))]), page => page.source_path);
  if (!live.size) return manifest;
  const allowed = await keepsReaders(engine, opts.sourceId);
  const byCommit = Map.groupBy(moves.filter(move => live.get(sourcePathOf(move.from))?.every(page => allowed(page.slug, resolveSlugForPath(sourcePathOf(move.to))))), move => move.commit);
  const renamed: SyncManifest['renamed'] = [];
  for (const [commit, pairs] of byCommit) {
    const others = [...added].filter(path => !pairs.some(pair => pair.to === path));
    const confirmed = await confirmRenameIdentities(engine, repo, `${commit}^`, to, { added: others, modified: [], deleted: [], renamed: pairs.map(pair => ({ from: pair.from, to: pair.to, similarity: pair.similarity })) }, { ...opts, holdUnreadable: true });
    renamed.push(...confirmed.renamed.filter(pair => pairs.some(({ from: old, to: now }) => old === pair.from && now === pair.to)));
  }
  const gone = new Set(renamed.map(pair => pair.from)), taken = new Set(renamed.map(pair => pair.to));
  return { ...manifest, added: manifest.added.filter(path => !taken.has(path)), deleted: manifest.deleted.filter(path => !gone.has(path)), renamed: [...manifest.renamed, ...renamed] };
}
