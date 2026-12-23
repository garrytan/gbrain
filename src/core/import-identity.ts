/**
 * File identity decisions for importFromContent: frontmatter.id dedup and
 * slug collisions. Pure reads; the importer applies the decision.
 */

import { existsSync, realpathSync } from 'fs';
import { basename, resolve, sep } from 'path';
import type { BrainEngine } from './engine.ts';
import type { Page } from './types.ts';
import { maintenanceBeliefTransaction } from './belief/writers.ts';
import { classifyPreservedSourcePath } from './classic-file-holds.ts';
import { bindOrigin } from './persistence/origin-guard.ts';
import {
  classicDbOnlyVerdict,
  hasClassicDbOnlyConfig,
  resolveSourceDbOnlyScope,
  type ClassicDbOnlyScope,
} from './persistence/source-storage.ts';
import { slugifyPath } from './sync.ts';
import { normalizeSlug } from './utils.ts';
import { hasReaders, NOBODY, normalizeReaders } from './access/principals.ts';
import { LABEL_KEYS, READERS_KEY, storedLabelsToKeep } from './persistence/label-edit.ts';
import { PRIVACY_ALIASES } from './search/private-visibility.ts';

export interface ImportIdentityInput {
  sourceId: string;
  slug: string;
  hash: string;
  /** The page text; a row written outside the importer carries a different hash for the same text. */
  body: { title: string; compiled_truth: string; timeline: string };
  frontmatterId: string | null;
  /** Repo-relative path and the directory it is relative to, when importing a file. */
  sourcePath?: string;
  sourceRoot?: string;
  dbOnlyScope?: ClassicDbOnlyScope;
}

export type ImportIdentityDecision =
  | { kind: 'none' }
  | { kind: 'move'; dupSlug: string; dupSourcePath: string }
  | { kind: 'duplicate'; dupSlug: string }
  | { kind: 'shared_id'; dupSlug: string; inheritLabelsFrom?: Record<string, unknown> }
  | { kind: 'shared_hash'; dupSlug: string };

/**
 * Identity-based cross-slug dedup (#1309, overlapping ingest roots): find
 * another page with this content_hash or external frontmatter.id.
 *
 *   - move: the id matches and the other page's own origin proves it moved
 *     (see hasMoveEvidence). The importer renames the row in place (page id,
 *     links, facts and timeline survive) and imports the new content onto it,
 *     so a full sync's delete-reconcile has nothing live to remove.
 *   - duplicate: the id matches and so does the content (hash, or title and
 *     body for a row written outside the importer) while the recorded file
 *     still exists (or no file is known). The importer skips.
 *   - shared_id: the id matches but the content differs. Templates and
 *     copy-paste reuse ids, so both pages index; an edit is never frozen.
 *   - shared_hash: same text, different identity. Both pages index.
 *
 * Content-only callers (put_page, transcripts) pass no sourceRoot, so they
 * never move a page. A lookup error fails closed.
 */
export async function decideImportIdentity(engine: BrainEngine, input: ImportIdentityInput): Promise<ImportIdentityDecision> {
  if (!engine.findDuplicatePage) return { kind: 'none' };
  let dup: { slug: string; id: number } | null;
  try {
    dup = await engine.findDuplicatePage(input.sourceId, { hash: input.hash, frontmatterId: input.frontmatterId, excludeSlug: input.slug });
  } catch (err) {
    throw new Error(
      `[import] dedup pre-check failed for ${input.sourcePath ?? input.slug}: ` +
      `${(err as Error).message}. Re-run import after DB recovery.`
    );
  }
  if (!dup) return { kind: 'none' };
  const dupPage = await engine.getPage(dup.slug, { sourceId: input.sourceId });
  const dupFmId = (dupPage?.frontmatter as Record<string, unknown> | undefined)?.id;
  const sameExternalId = input.frontmatterId !== null && dupFmId === input.frontmatterId;
  const dupSourcePath = dupPage?.source_path ?? null;
  if (!sameExternalId) return { kind: 'shared_hash', dupSlug: dup.slug };
  const sameContent = dupPage?.content_hash === input.hash || (!!dupPage && dupPage.title === input.body.title
    && dupPage.compiled_truth === input.body.compiled_truth && (dupPage.timeline ?? '') === input.body.timeline);
  let evidence: 'move' | 'db_only_absent' | 'none' = 'none';
  if (dupPage && dupSourcePath !== null && input.sourceRoot !== undefined && input.sourcePath !== undefined && dupSourcePath !== input.sourcePath) {
    evidence = await classifyMoveEvidence(engine, input.sourceId, dupPage, dupSourcePath, input.slug, input.sourceRoot, input.sourcePath, sameContent, input.body.title, input.dbOnlyScope);
  }
  if (evidence === 'move') return { kind: 'move', dupSlug: dup.slug, dupSourcePath: dupSourcePath! };
  if (sameContent) return { kind: 'duplicate', dupSlug: dup.slug };
  const inheritLabelsFrom = input.sourceRoot !== undefined && input.sourcePath !== undefined && input.frontmatterId !== null
    ? await collectProtectedAbsentIdLabels(engine, input.sourceId, input.frontmatterId, input.slug, input.sourceRoot, input.sourcePath, input.body, input.dbOnlyScope)
    : undefined;
  return {
    kind: 'shared_id',
    dupSlug: dup.slug,
    ...(inheritLabelsFrom ? { inheritLabelsFrom } : {}),
  };
}

function isEnforcedPrivateValue(key: string, value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const lower = value.trim().toLowerCase();
  if (key === 'visibility') return lower === 'private';
  return PRIVACY_ALIASES[key]?.includes(lower) ?? false;
}

function isPrivacyPrivateFrontmatter(fm: Record<string, unknown>): boolean {
  if (isEnforcedPrivateValue('visibility', fm.visibility)) return true;
  if (fm.visibility != null) return false;
  return Object.keys(PRIVACY_ALIASES).some(k => isEnforcedPrivateValue(k, fm[k]));
}

const INHERITED_ACCESS_KEY = '_gbrain_inherited_access';

export function hasInheritedDbOnlyAccess(fm: Record<string, unknown> | null | undefined): boolean {
  return fm?.[INHERITED_ACCESS_KEY] === true;
}

/**
 * #13034: carries stored db_only privacy labels AND any previously inherited
 * db_only privacy labels on pages moved outside db_only (including across
 * soft-delete + restore, until the disk file explicitly states its own access
 * label), then applies any run-inherited labels.
 */
export function applyDbOnlyImportLabels(
  incoming: Record<string, unknown>,
  existing: Pick<Page, 'frontmatter' | 'deleted_at'> | null | undefined,
  preserveDbOnlyFences: boolean,
  inheritedLabels: Record<string, unknown> | undefined,
): void {
  const anyExistingFm = existing?.frontmatter as Record<string, unknown> | undefined;
  const liveExistingFm = existing && !existing.deleted_at ? anyExistingFm : undefined;
  const hadInherited = hasInheritedDbOnlyAccess(anyExistingFm);
  const carryFrom = preserveDbOnlyFences && liveExistingFm ? liveExistingFm : hadInherited ? anyExistingFm : undefined;
  if (carryFrom) {
    const kept = storedLabelsToKeep(carryFrom, incoming);
    for (const key of kept) incoming[key] = carryFrom[key];
    if (hadInherited && kept.length > 0) incoming[INHERITED_ACCESS_KEY] = true;
  }
  if (inheritedLabels && mergeStrictestAccessLabels(incoming, inheritedLabels) && !preserveDbOnlyFences) {
    incoming[INHERITED_ACCESS_KEY] = true;
  }
}

export function isRestrictedFrontmatter(fm: Record<string, unknown> | null | undefined): boolean {
  if (!fm) return false;
  return hasReaders(fm) || isPrivacyPrivateFrontmatter(fm);
}

/**
 * #13034: converts any restricted frontmatter into deny-only protection
 * (`visibility: 'private'` plus enforced private aliases, never positive
 * `readable_by` grants) for heuristic matches and edited hold destinations.
 */
export function denyOnlyAccessLabels(fm: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!fm || !isRestrictedFrontmatter(fm)) return null;
  const out: Record<string, unknown> = { visibility: 'private' };
  for (const key of LABEL_KEYS) {
    const val = fm[key];
    if (val !== undefined && val !== null && val !== '' && isEnforcedPrivateValue(key, val)) out[key] = val;
  }
  if (hasReaders(fm) && normalizeReaders(fm)?.includes(NOBODY)) out[READERS_KEY] = [];
  return out;
}

/**
 * Exact meet (strictest-wins merge) of page access labels: visibility +
 * PRIVACY_ALIASES (access/confidentiality) and canonical readable_by principal
 * intersection (scalar, array, or empty/malformed -> deny-all []).
 */
export function mergeStrictestAccessLabels(target: Record<string, unknown>, source: Record<string, unknown>): boolean {
  let found = false;
  const wasPrivate = isPrivacyPrivateFrontmatter(target) || isPrivacyPrivateFrontmatter(source);
  for (const key of LABEL_KEYS) {
    const val = source[key];
    if (val === undefined || val === null || val === '') continue;
    found = true;
    const prev = target[key];
    if (prev === undefined || (isEnforcedPrivateValue(key, val) && !isEnforcedPrivateValue(key, prev))) {
      target[key] = val;
    }
  }
  if (wasPrivate && !isPrivacyPrivateFrontmatter(target)) {
    target.visibility = 'private';
    found = true;
  }
  if (hasReaders(source)) {
    found = true;
    const srcReaders = normalizeReaders(source)!;
    if (!hasReaders(target)) {
      target[READERS_KEY] = srcReaders.includes(NOBODY) ? [] : srcReaders;
    } else {
      const dstReaders = normalizeReaders(target)!;
      if (srcReaders.includes(NOBODY) || dstReaders.includes(NOBODY)) {
        target[READERS_KEY] = [];
      } else {
        const dstSet = new Set(dstReaders);
        target[READERS_KEY] = srcReaders.filter(r => dstSet.has(r));
      }
    }
  }
  return found;
}

async function collectProtectedAbsentIdLabels(
  engine: BrainEngine,
  sourceId: string,
  frontmatterId: string,
  excludeSlug: string,
  sourceRoot: string,
  sourcePath: string,
  body: { title: string; compiled_truth: string; timeline: string },
  dbOnlyScope?: ClassicDbOnlyScope,
): Promise<Record<string, unknown> | undefined> {
  const rows = await engine.executeRaw<Pick<Page, 'slug' | 'source_path' | 'source_uri' | 'title' | 'compiled_truth' | 'timeline' | 'frontmatter'>>(
    `SELECT slug, source_path, source_uri, title, compiled_truth, timeline, frontmatter FROM pages
      WHERE source_id = $1 AND deleted_at IS NULL AND frontmatter->>'id' = $2 AND slug <> $3
      ORDER BY id DESC`,
    [sourceId, frontmatterId, excludeSlug],
  );
  const normBody = (s: string | null | undefined): string =>
    (s ?? '').replace(/^#+\s+.*$/gm, '').replace(/\s+/g, ' ').trim().toLowerCase();
  const newText = normBody([body.compiled_truth, body.timeline].filter(Boolean).join('\n'));
  const merged: Record<string, unknown> = {};
  let anyLabel = false;
  for (const row of rows) {
    if (!row.source_path || row.source_path === sourcePath || !row.frontmatter) continue;
    const origin = await recordedOrigin(engine, sourceId, row as Page, row.source_path);
    if (!origin || existsSync(origin.file) || canonicalPath(origin.root) !== canonicalPath(sourceRoot)) continue;
    const scope = await resolveSourceDbOnlyScope(engine, sourceId, origin.root, dbOnlyScope);
    if (!scope || !hasClassicDbOnlyConfig(scope) || classicDbOnlyVerdict(scope, row.slug, { recordedPath: row.source_path }) === false) continue;
    const rowFm = row.frontmatter as Record<string, unknown>;
    const oldText = normBody([row.compiled_truth ?? '', row.timeline ?? ''].filter(Boolean).join('\n'));
    const sameTextMove = row.title === body.title && oldText.length > 0 && newText.length > 0
      && (oldText === newText
        || (newText.includes(oldText) && oldText.length * 10 >= newText.length * 7)
        || (oldText.includes(newText) && newText.length * 10 >= oldText.length * 7));
    const labels = sameTextMove ? rowFm : denyOnlyAccessLabels(rowFm);
    if (labels && mergeStrictestAccessLabels(merged, labels)) anyLabel = true;
  }
  return anyLabel ? merged : undefined;
}

/**
 * Move evidence is bound to the filesystem root the other page was imported
 * from (#5675), never to this import's root: a path that is missing under a
 * different root proves nothing.
 *
 *   - Its origin still exists: a move only when it is this very file, reached
 *     through another relative path (overlapping import roots converge).
 *   - Its origin is gone: this file must live under that same root. Differing
 *     content also needs continuity (the same file name or the same title), so
 *     a new note that reuses a deleted note's template id stays its own page,
 *     and an origin that is gone, not hidden by a sparse checkout or a symlink (#12406).
 */
async function classifyMoveEvidence(engine: BrainEngine, sourceId: string, dup: Page, dupSourcePath: string,
  _destSlug: string, sourceRoot: string, sourcePath: string, sameContent: boolean, title: string, dbOnlyScope?: ClassicDbOnlyScope): Promise<'move' | 'db_only_absent' | 'none'> {
  const origin = await recordedOrigin(engine, sourceId, dup, dupSourcePath);
  const incoming = pathUnderRoot(sourceRoot, sourcePath);
  if (!origin || !incoming) return 'none';
  if (existsSync(origin.file)) return canonicalPath(origin.file) === canonicalPath(incoming) ? 'move' : 'none';
  if (canonicalPath(origin.root) !== canonicalPath(sourceRoot)) return 'none';
  // #13034: an absent file under a declared storage.db_only or invalid-config
  // directory is the normal steady state of a DB-only page, never move evidence
  // (preserving the existing page from template-id hijacks). Still tag the
  // absent protected origin so shared_id inherits stored privacy labels.
  const scope = await resolveSourceDbOnlyScope(engine, sourceId, origin.root, dbOnlyScope);
  if (scope && hasClassicDbOnlyConfig(scope) && classicDbOnlyVerdict(scope, dup.slug, { recordedPath: dupSourcePath }) !== false) {
    return 'db_only_absent';
  }
  if (sameContent) return 'move';
  return (basename(dupSourcePath) === basename(sourcePath) || dup.title === title) && !classifyPreservedSourcePath(origin.root, dupSourcePath) ? 'move' : 'none';
}

/**
 * The root and file a page was imported from: the `file://` origin
 * importFromFile records in `source_uri`, else the source's configured root
 * (`local_path`, or the legacy `sync.repo_path` anchor of the default source).
 * Null when neither is known.
 */
async function recordedOrigin(engine: BrainEngine, sourceId: string, page: Page, sourcePath: string): Promise<{ root: string; file: string } | null> {
  if (page.source_uri?.startsWith(FILE_URI)) {
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- normalizes the file:// origin importFromFile recorded; it is only compared with other paths and accepted when rejoining the relative path under the derived root lands on it
    const file = resolve(page.source_uri.slice(FILE_URI.length));
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- walks up from the recorded origin by the depth of its own relative path; the result is only accepted when rejoining the relative path lands on the same file
    const root = resolve(file, ...sourcePath.split(/[\\/]/).map(() => '..'));
    if (pathUnderRoot(root, sourcePath) === file) return { root, file };
  }
  const source = await engine.getSource(sourceId);
  const configured = source?.local_path || (sourceId === 'default' ? await engine.getConfig('sync.repo_path') : null);
  if (!configured) return null;
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- the operator's configured source root (sources.local_path or sync.repo_path); every probe under it goes through pathUnderRoot confinement
  const root = resolve(configured);
  const file = pathUnderRoot(root, sourcePath);
  return file ? { root, file } : null;
}

const FILE_URI = 'file://';

/**
 * The `source_uri` recording where a file import came from, so a later import
 * can bind move inference to it. Non-file provenance (a capture URI, a message
 * id) is never replaced.
 */
export function fileOriginUri(existingUri: string | null | undefined, sourceRoot: string | undefined, sourcePath: string | undefined): string | null {
  if (sourceRoot === undefined || sourcePath === undefined || (existingUri && !existingUri.startsWith(FILE_URI))) return null;
  const file = pathUnderRoot(sourceRoot, sourcePath);
  return file ? FILE_URI + file : null;
}

function canonicalPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- normalizes an already-derived path for equality comparison only; nothing is read or written through it
    return resolve(path);
  }
}

/**
 * The live file that already owns `slug`, when it is not the file being
 * imported. Two files that slugify to one slug (`notes/Foo Bar.md`,
 * `notes/foo-bar.md`) would otherwise overwrite each other on every edit. The
 * file named exactly like the slug owns it (the file the link extractor reads
 * for that slug); otherwise the current owner keeps it. An owner path that is
 * gone, or resolves to the same file (a case-only rename on a case-insensitive
 * filesystem), is no collision.
 */
export function collidingSlugOwner(existing: Pick<Page, 'source_path' | 'deleted_at'> | null, slug: string,
  sourceRoot: string | undefined, sourcePath: string | undefined): string | null {
  const owner = existing?.source_path;
  if (!owner || existing?.deleted_at || sourceRoot === undefined || sourcePath === undefined) return null;
  if (owner === sourcePath || sourcePath === `${slug}.md` || slugifyPath(owner) !== slug) return null;
  const ownerFile = pathUnderRoot(sourceRoot, owner);
  const candidateFile = pathUnderRoot(sourceRoot, sourcePath);
  if (ownerFile === null || candidateFile === null) return null;
  try {
    return realpathSync.native(ownerFile) !== realpathSync.native(candidateFile) ? owner : null;
  } catch {
    return null;
  }
}

/**
 * #13034: when a live page is owned by a different `source_path` whose stored
 * origin is protected by `storage.db_only` (or fail-closed invalid `gbrain.yml`),
 * an incoming file at another path resolving to the same canonical slug (e.g.
 * `meeting-notes/a.md` vs untracked `Meeting Notes/a.md`, or `reunions/m.md`
 * with `slug: réunions/m` vs `Réunions/m.md`) must never overwrite the
 * canonical DB page or strip its private visibility labels — including on later
 * edits and `gbrain sync --full`.
 */
export async function protectedDbOnlySlugCollisionOwner(
  engine: Pick<BrainEngine, 'getSource' | 'getConfig'>,
  sourceId: string,
  existing: Pick<Page, 'slug' | 'source_path' | 'deleted_at'> | null,
  sourceRoot: string | undefined,
  sourcePath: string | undefined,
  dbOnlyScope?: ClassicDbOnlyScope,
): Promise<string | null> {
  const owner = existing?.source_path;
  if (!owner || existing?.deleted_at || sourceRoot === undefined || sourcePath === undefined || owner === sourcePath) return null;
  const ownerFile = pathUnderRoot(sourceRoot, owner);
  const candidateFile = pathUnderRoot(sourceRoot, sourcePath);
  if (ownerFile && candidateFile && existsSync(ownerFile) && existsSync(candidateFile)) {
    try {
      if (realpathSync.native(ownerFile) === realpathSync.native(candidateFile)) return null;
    } catch { // silent-read-ok: treat unresolvable paths as distinct
    }
  }
  const scope = await resolveSourceDbOnlyScope(engine, sourceId, sourceRoot, dbOnlyScope);
  if (!scope || !hasClassicDbOnlyConfig(scope)) return null;
  return classicDbOnlyVerdict(scope, existing.slug, { recordedPath: owner }) !== false ? owner : null;
}

export async function skipOnProtectedDbOnlySlugCollision(
  engine: Pick<BrainEngine, 'getSource' | 'getConfig'>,
  sourceId: string,
  existing: Pick<Page, 'slug' | 'source_path' | 'deleted_at'> | null,
  slug: string,
  sourceRoot: string | undefined,
  sourcePath: string | undefined,
  dbOnlyScope?: ClassicDbOnlyScope,
): Promise<{ slug: string; status: 'skipped'; chunks: 0; skip_reason: 'slug_collision' } | null> {
  const owner = await protectedDbOnlySlugCollisionOwner(engine, sourceId, existing, sourceRoot, sourcePath, dbOnlyScope);
  if (!owner) return null;
  process.stderr.write(
    `[import] slug collision: ${sourcePath} and ${owner} both map to ${slug} ` +
    `in source ${sourceId}; keeping ${owner}. Rename one file to import both.\n`
  );
  return { slug, status: 'skipped', chunks: 0, skip_reason: 'slug_collision' };
}

export async function applyImportIdentityMove(
  engine: BrainEngine,
  input: { sourceId: string; fromSlug: string; toSlug: string; sourcePath?: string },
): Promise<boolean> {
  const moved = await maintenanceBeliefTransaction(
    engine,
    { sourceId: input.sourceId, slugs: [input.fromSlug, input.toSlug], op: 'import_move' },
    async (tx) => {
      const n = await tx.updateSlug(input.fromSlug, input.toSlug, { sourceId: input.sourceId });
      if (n > 0 && input.sourcePath) {
        await bindOrigin(tx, { sourceId: input.sourceId, slug: input.toSlug, sourcePath: input.sourcePath });
      }
      return n;
    },
  );
  return moved > 0;
}

/**
 * A repo-relative path joined to its (absolute, normalized) import root, or
 * null when it would escape the root.
 */
function pathUnderRoot(root: string, relativePath: string): string | null {
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- the joined path is checked to stay inside `root` on the next line before any filesystem probe, and it is only ever used for existsSync/realpath, never read or written
  const full = resolve(root, relativePath);
  return full.startsWith(root.endsWith(sep) ? root : root + sep) ? full : null;
}
