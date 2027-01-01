/**
 * `gbrain repair frontmatter` (#5988): finds every file and page a broken
 * frontmatter block left behind and fixes what it can without guessing.
 *
 * Scope: the Git-visible `.md`/`.mdx` files of each source plus every Git
 * hold row, and (database side) pages whose body begins with an embedded
 * frontmatter block or whose title was derived from the slug while the file
 * names one. Per file it proposes one minimal line-level change, in two
 * classes:
 *
 *   - safe: changes no line of the file and no header value of its page. It
 *     stamps a missing `slug:`, or imports a held file as it is.
 *   - interpretive: changes a line a person wrote, so it needs their
 *     agreement: quoting a value, stripping NUL bytes, folding unquoted continuation lines into a value,
 *     resolving a duplicated key to the later line, quoting an unclosed
 *     `[`/`{`, quoting a `#`-leading title, inserting a missing closing
 *     fence, removing a frontmatter `slug:` that names another page,
 *     re-importing a page from its canonical file, and re-binding a held
 *     rename to the old page's current revision.
 *
 * Every preview prints each changed line. The default set is safe only;
 * `--include-ambiguous` adds interpretive changes and changes the preview hash. `--only <path>` / `--skip <path>`
 * select files and are bound into the hash too. Every change must leave a
 * file that strict-parses with no hold, and its publication result (the
 * exact bytes plus the page fields an import would store, bound to the page
 * revision) is hashed; a file whose import would need a canonical overlay,
 * or that no rule fixes, is `needs_review` with the exact manual fix and is
 * never written. LC-2: so is a file held for something other than its
 * frontmatter (its hold's own fix decides it) and a file whose import would
 * restore a deleted page or re-create a purged one.
 *
 * Explicit-only and preview-bound: `--apply --expect <hash>` (destructive
 * consent: `--yes`) re-derives each approved change from the file as it is
 * and applies it only when the file bytes, the proposal and the page still
 * match (`changed_since_preview` otherwise). Managed sources publish through
 * the owner-internal `managed_file_repair` intent (exact bytes, import, hold
 * clear and Git target effect in one coordinated write); legacy sources back
 * the file up, write it, import it, clear its hold, and print the commit
 * step. An apply refuses while an unfinished managed sync cursor still names
 * a selected file.
 */
import { writePageFileDirect } from '../replace-file.ts';
import { execFileSync } from '../spawn.ts';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { maintenanceTransaction } from '../persistence/attribution.ts';
import { purgedSlug } from '../page-state/rename-alias.ts';
import { hasExactPageAccessRestriction, isTombstoneRenameTarget, tombstoneAccessRuleMessage } from '../persistence/sync-rename-tombstone.ts';
import { join } from 'node:path';
import { scannerSlugRootMode, scannerSourcePath } from '../write-through.ts';
import type { BrainEngine } from '../engine.ts';
import { opError, OperationError, type OperationContext } from '../ops/contract.ts';
import { shellQuote, type Action } from '../agent-output.ts';
import { SERVER_STAMPED_KEYS } from '../ledger/action.ts';
import { autoFixFrontmatter, createFrontmatterBackup, lineDiff, makeFrontmatterBackupRunId, printable, repairRecoverableFrontmatter } from '../brain-writer.ts';
import { classifyImportHold, comparableFrontmatter, HOLD_CODES, parseMarkdown, type ContentHold, type ParsedMarkdown } from '../markdown.ts';
import { dataFrontmatter as matter } from '../data-frontmatter.ts';
import { MAX_FILE_SIZE, type ContentRefusal } from '../import-screen.ts';
import { importFromFile } from '../import-file.ts';
import { resolveSlugForPath, slugifyPath } from '../sync.ts';
import { isReservedSkillBundlePath } from '../skill-reserved-paths.ts';
import { digest, sha256 } from '../persistence/digest.ts';
import { managedPersistenceEnabled } from '../persistence/ownership.ts';
import { clearGitHold, fileDriftSide, gitHoldFix, readGitSourceHolds, type GitHoldRecord } from '../persistence/sync-holds.ts';
import { readOriginDeletedMarker } from '../persistence/sync-markers.ts';
import { loadRepairBusySet, repairBusy, repairBusyMessage, type RepairBusySet } from '../persistence/repair-busy.ts';
import { fenceWhere } from '../fence-repair/refusal.ts';
import type { SyncRename } from '../persistence/sync-discovery.ts';
import { withoutSafetyAssessments } from '../persistence/reconcile-safety.ts';
import { canonicalRepairFields, confinedRepairTarget, managedRepairRoot, prepareRepairPublication, repairScreenConfig, submitManagedFileRepair } from '../persistence/file-repair.ts';
import { loadApprovedSet, previewChangedError, previewHash, retireAfterLastItem, saveApprovedSet } from '../persistence/preview-approval.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { materializedSnapshot, segmentedOverCeiling } from '../persistence/segmented-apply.ts';
import { pageBodyOverCeilingError } from '../page-body/page-shape.ts';
import { afterCursor, repairRequestId, type RepairHandler, type RepairItem, type RepairItemOutcome, type RepairListing, type RepairPlan, type RepairScope } from './core.ts';
import { gitChildEnv } from '../git-env.ts';
import { commitPushCommand } from '../git/commit-push.ts';
import { bindOrigin, originConflictMessage, pickCanonicalOrigin } from '../persistence/origin-guard.ts';

type Mode = 'managed' | 'legacy';
type RepairClass = 'safe' | 'interpretive';
interface Selection { source_ids: string[]; include_ambiguous: boolean; only: string[]; skip: string[] }
interface SourceRoot { sourceId: string; incarnation: string; mode: Mode; root: string }

/** One approved change: everything the hash binds, never a raw frontmatter value. */
interface ApprovedRepair {
  source_id: string; mode: Mode; path: string; source_path: string; slug: string; class: RepairClass; fixes: string[];
  before: string; after: string; chars: number; page_id: number | null; revision: string | null; result_digest: string; rename_from?: SyncRename;
}
interface ApprovedSetItem extends ApprovedRepair { selection: Selection }
interface FrontmatterItem extends RepairItem { repair: ApprovedRepair; selection: Selection; hash: string; last: boolean }

export interface NeedsReview {
  source_id: string; path: string; code: string; reason?: string; key?: string; line?: number;
  /** The exact manual fix: the line to edit, or what to do with the file. */
  resolution: string;
  /** `imported_before_hold`: a page exists from a gbrain that imported this file before it was held. */
  flag?: string;
}
interface FileDiff { source_id: string; path: string; class: RepairClass; fixes: string[]; diff: string; selected: boolean }
export interface FrontmatterPreviewDetails {
  counts: { safe: number; interpretive: number; interpretive_pending: number; needs_review: number };
  samples: Partial<Record<RepairClass, FileDiff>>;
  diffs: FileDiff[];
  needs_review: NeedsReview[];
  next_actions: Action[];
}

const REPAIRABLE = new Set(['YAML_PARSE', 'NULL_BYTES', 'NESTED_QUOTES', 'MISSING_CLOSE']);

/**
 * LC-2 (decision E1): the hold codes a frontmatter repair settles, the content refusals a file causes by itself, which a
 * clean read of the file answers. Every other hold (a `file_drift` of a deleted or purged page, a page identity or origin
 * conflict, a write that raced the database, ...) is a decision its own fix puts to the user: importing the file "as it is
 * now" would make that decision for them, so such a file is `needs_review` with the hold's own fix, never a proposal.
 */
const FRONTMATTER_HOLD_CODES: ReadonlySet<string> = new Set<string>([...HOLD_CODES, 'invalid_fence', 'content_rejected', 'purged_content', 'write_gate_rejected',
  'visibility_noncanonical', 'frontmatter_alias_limit', 'content_null_bytes']);

/** The `needs_review` text of a hold another decision owns: its own fix (`gitHoldFix`), which the repair never applies. */
function heldElsewhere(hold: GitHoldRecord): string {
  const fix = gitHoldFix(hold);
  const side = hold.code === 'file_drift' ? fileDriftSide(hold.meta) : undefined;
  const what = `${hold.code}${side ? ` (side ${side}${hold.meta.state ? `, state ${hold.meta.state}` : ''})` : ''}`;
  return `${hold.path} is held ${what}, which is not a frontmatter problem, so frontmatter repair does not import it (that would decide the hold without the user). `
    + `${fix.user_message ? `${fix.user_message} ` : ''}${fix.argv ? `Next: ${shellQuote(fix.argv)}. ` : ''}${fix.why}`;
}

const RESCUE_KEYS = new Set(['title', 'name', 'description', 'summary']);

function previewArgv(scope: RepairScope, selection: Pick<Selection, 'only' | 'skip'>, includeAmbiguous: boolean): string[] {
  return ['gbrain', 'repair', 'frontmatter', ...(scope.source_ids.length === 1 ? ['--source', scope.source_ids[0]!] : []),
    ...selection.only.flatMap(path => ['--only', path]), ...selection.skip.flatMap(path => ['--skip', path]), ...(includeAmbiguous ? ['--include-ambiguous'] : [])];
}

/** What ingestion reads from the file: the values a slug stamp must keep (NUL bytes aside). */
function reading(content: string, path: string): string {
  const parsed = parseMarkdown(content.replace(/\x00/g, ''), path, { validate: true });
  return JSON.stringify([parsed.frontmatter, parsed.title, parsed.type, parsed.tags]);
}

interface SlugContext { expectedSlug: string; slugExempt: (declared: string) => boolean }

function inspect(content: string, path: string, ctx: SlugContext, byteLength: number): { parsed: ParsedMarkdown; errors: string[]; hold: ContentHold | null; recovered: number; comments: number } {
  const parsed = parseMarkdown(content, path, { validate: true });
  return { parsed, errors: [...new Set((parsed.errors ?? []).filter(error => REPAIRABLE.has(error.code)).map(error => error.code))],
    hold: classifyImportHold(parsed, { ...ctx, byteLength, maxBytes: MAX_FILE_SIZE }),
    recovered: (parsed.warnings ?? []).filter(w => w.code === 'FRONTMATTER_RECOVERED').length,
    comments: (parsed.warnings ?? []).filter(w => w.code === 'FRONTMATTER_COMMENT_VALUE' && RESCUE_KEYS.has(w.key)).length };
}

/** Strict-parses with no YAML error and earns no hold: the gate every change must pass. */
function clean(content: string, path: string, ctx: SlugContext): boolean {
  const found = inspect(content, path, ctx, Buffer.byteLength(content));
  return found.errors.length === 0 && found.hold === null;
}

/** The rewrite of one file, kept only when it passes the gate. It changes lines a person wrote, so it is never the safe class. */
export function frontmatterRewrite(content: string, path: string, ctx: SlugContext): { content: string; fixes: string[] } | null {
  const found = inspect(content, path, ctx, Buffer.byteLength(content));
  const has = (code: string) => found.errors.includes(code);
  let rewritten = content.replace(/\x00/g, '');
  const fixes = has('NULL_BYTES') ? ['Stripped null bytes'] : [];
  const slugConflict = found.hold?.code === 'frontmatter_slug_conflict';
  if (has('NESTED_QUOTES') || has('MISSING_CLOSE') || slugConflict) {
    const fixed = autoFixFrontmatter(rewritten, slugConflict ? { filePath: path } : undefined);
    rewritten = fixed.content;
    fixes.push(...fixed.fixes.map(fix => fix.description));
  }
  const rescued = repairRecoverableFrontmatter(rewritten, { includeAmbiguous: true });
  rewritten = rescued.content;
  fixes.push(...rescued.fixes.map(fix => fix.description));
  return rewritten !== content && clean(rewritten, path, ctx) ? { content: rewritten, fixes } : null;
}

/** The exact manual fix for a file no rule repairs. */
function resolution(hold: Pick<ContentRefusal, 'code' | 'reason' | 'key' | 'line' | 'fence'> | null, path: string, sourceId: string): string {
  if (!hold) return `Edit the frontmatter of ${path} by hand (one line per key, the whole value quoted), then preview again.`;
  const where = `${hold.line !== undefined ? `line ${hold.line}` : 'the frontmatter'}${hold.key ? ` (key "${hold.key}")` : ''} of ${path}`;
  switch (hold.code) {
    // #6188: frontmatter repair never rewrites a fence; the fence repair does.
    case 'invalid_fence': return `${path}: ${fenceWhere(hold.fence)} is malformed (${hold.fence?.reason ?? hold.reason ?? 'invalid_fence'}), and frontmatter repair does not change fences. `
      + `Preview its repair with gbrain repair fences --source ${sourceId} --only ${path} (read-only; it names the exact edit when gbrain will not repair it).`;
    case 'file_too_large': return `${path} is over the ${MAX_FILE_SIZE}-byte page limit, which no repair changes; every page under it imports and is searchable. Leave it out of the source with sync.exclude, or split it into files under the limit and commit.`;
    case 'frontmatter_slug_conflict': return `Remove the slug: line of ${path} (the path decides the slug), or move the file to the path its slug names.`;
    case 'content_rejected': return `Remove the junk the content-sanity gate matched in ${path}, or ask the user whether junk_disposition should stay reject.`;
    case 'purged_content': return `${path} carries purged page content; delete or edit it and commit, or the owner clears the tombstone with gbrain pages unpurge.`;
    case 'write_gate_rejected': return `The write gate refused ${path} as external instruction-like content; ask the user whether to edit it, to allow it (gbrain trust allow --source ${sourceId} --uri-prefix ${path}), or whether write_gate.external_mode should stay reject.`;
    case 'rename_held': return `Re-run the preview with --include-ambiguous to re-bind the rename of ${path} to the current page, or restore the old file name.`;
    case 'tag_too_long': return `${path} has a frontmatter tag over the tag size limit, which no repair shortens; shorten it or split it into shorter tags and commit.`;
    case 'slug_too_long': return `${path} gives its page a slug over 255 characters, which no repair shortens; move it to a shorter path (or give it a shorter slug: line) and commit.`;
    case 'visibility_noncanonical': return `${path} asks for visibility: private in a spelling page privacy does not read, which no repair rewrites; write visibility: private on its own frontmatter line (lowercase) and commit.`;
    case 'readers_noncanonical': return `${path} names its readers with a key page access does not read, which no repair rewrites; write the key as readable_by (lowercase, with an underscore) on its own frontmatter line and commit.`;
    case 'parser_regression': return `This is a gbrain bug: report the gbrain version, ${path} and the code; upgrade, or keep GBRAIN_SYNC_PARSER_REGRESSION=hold set for the process that syncs; never pin a release older than 0.60.305.0.`;
    default: return hold.reason === 'ambiguous_protected_key' ? `Write ${where} on one line with one quoted value; gbrain never guesses who may read a page or where it came from.`
      : hold.reason === 'ambiguous_identity_key' ? `Keep exactly one line for ${where}; gbrain never guesses which page a file is.`
      : `Fix ${where} by hand: one line per key, the whole value quoted on that line.`;
  }
}

/** The managed owner root, or the legacy checkout, of each source in scope; others are residuals. */
async function sourceRoots(engine: BrainEngine, scope: RepairScope, residuals: Record<string, number>, warnings: string[]): Promise<SourceRoot[]> {
  const managed = await managedPersistenceEnabled(engine);
  const rows = await engine.executeRaw<{ id: string; incarnation: string; local_path: string | null }>(
    'SELECT id, incarnation::text AS incarnation, local_path FROM sources WHERE id = ANY($1::text[]) ORDER BY id', [scope.source_ids]);
  const roots: SourceRoot[] = [];
  for (const row of rows) {
    if (managed) {
      try { roots.push({ sourceId: row.id, incarnation: row.incarnation, mode: 'managed', root: (await managedRepairRoot(engine, row.id)).root }); }
      catch (error) {
        if (!(error instanceof OperationError)) throw error;
        residuals.owner_elsewhere = (residuals.owner_elsewhere ?? 0) + 1;
        warnings.push(`Source ${row.id}: this host is not its active canonical owner; run the preview on the owner host (gbrain sources writer status --source ${row.id}).`);
      }
      continue;
    }
    const root = row.local_path ?? (row.id === 'default' ? await engine.getConfig('sync.repo_path') : null);
    if (root && existsSync(root)) roots.push({ sourceId: row.id, incarnation: row.incarnation, mode: 'legacy', root });
  }
  return roots;
}

/** Git-visible Markdown under the root (tracked and untracked, ignored files excluded); a plain walk outside Git. */
function markdownFiles(root: string): string[] {
  let paths: string[];
  try {
    paths = execFileSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { env: gitChildEnv(), encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\0').filter(Boolean);
  } catch {
    paths = (readdirSync(root, { recursive: true }) as string[]).map(path => path.split('\\').join('/'));
  }
  return [...new Set(paths)].filter(path => /\.mdx?$/i.test(path) && !path.split('/').some(part => part.startsWith('.')) && !isReservedSkillBundlePath(path)).sort();
}

interface PageRow { id: number; slug: string; source_path: string; revision: string; title: string; head: string }

/**
 * Each recorded origin's canonical live page (#6948: twins resolve to the page whose slug the file derives, else stay ambiguous),
 * and each recorded origin's soft-deleted page slugs, from one read.
 */
async function pagesByOrigin(engine: BrainEngine, sourceId: string): Promise<{ live: Map<string, PageRow | { ambiguous: string[] }>; deleted: Map<string, string[]> }> {
  const rows = await engine.executeRaw<PageRow & { gone: boolean }>(`SELECT id, slug, source_path, knowledge_revision::text AS revision, title,
      CASE WHEN deleted_at IS NULL THEN left(compiled_truth, 400) ELSE '' END AS head, deleted_at IS NOT NULL AS gone
    FROM pages WHERE source_id=$1 AND source_path IS NOT NULL ORDER BY slug`, [sourceId]);
  const grouped = new Map<string, PageRow[]>();
  const deleted = new Map<string, string[]>();
  for (const { gone, ...row } of rows) {
    if (gone) deleted.set(row.source_path, [...deleted.get(row.source_path) ?? [], row.slug]);
    else grouped.set(row.source_path, [...grouped.get(row.source_path) ?? [], { ...row, id: Number(row.id) }]);
  }
  return { live: new Map([...grouped].map(([path, pages]) => [path, pickCanonicalOrigin(pages, path)!])), deleted };
}

/**
 * Wave B decision #10: a page stored in segments has no stored head (its body
 * columns are NULL), so the database-side embedded-block check does not read
 * it. The preview and the apply report how many (`skipped_segmented`).
 */
async function reportSkippedSegmented(engine: BrainEngine, sourceIds: string[], residuals: Record<string, number>, warnings: string[]): Promise<void> {
  const [row] = await engine.executeRaw<{ n: number }>(`SELECT COUNT(*)::int AS n FROM pages
    WHERE source_id=ANY($1::text[]) AND deleted_at IS NULL AND source_path IS NOT NULL AND body_storage='segmented'`, [sourceIds]);
  const n = Number(row?.n ?? 0);
  if (!n) return;
  residuals.skipped_segmented = n;
  warnings.push(`skipped (segmented): ${n} page(s) store their body in segments, so the database-side check for a stored body that begins with its own frontmatter block `
    + 'did not read them; their files were checked.');
}

/** #4526: a body that begins with its own frontmatter block. */
const EMBEDDED_BLOCK = /^\s*---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?[A-Za-z_][\w-]*:[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;

/** The title parseMarkdown falls back to when a file names none: the humanized slug. */
function slugTitle(slug: string): string {
  const name = slug.split('/').pop() ?? '';
  return name.replace(/[-_]/g, ' ').trim().replace(/\b\w/g, c => c.toUpperCase()) || 'Untitled';
}

/** Database-side damage worth a re-import from the canonical file. */
function pageDamage(page: PageRow | undefined, content: string): string | null {
  if (!page) return null;
  if (EMBEDDED_BLOCK.test(page.head)) return 'its stored body begins with an embedded frontmatter block';
  const titleLine = /^---[^\n]*\n[\s\S]*?^title:[ \t]*\S/m.test(content.replace(/^\uFEFF/, ''));
  if (titleLine && page.title === slugTitle(page.slug)) return 'its stored title was derived from the slug although the file names a title';
  return null;
}

/**
 * #5966 (W14 P1.7): a file an earlier gbrain rendered for a slug its path
 * cannot derive (a doubled hyphen the path collapses to one) carries no `slug:`
 * stamp, so every path-derived reader loses the page. The stamp is a SAFE
 * candidate only when the file is the page's recorded `source_path` (one page
 * records a path), the file declares no slug and the page slug is not the
 * derived one; nothing is ever normalized or guessed. Inserted as
 * `serializeMarkdown` would write it, right after the opening `---`.
 */
function slugStampCandidate(content: string, path: string, sourcePath: string, page: PageRow | undefined, parsed: ParsedMarkdown, ctx: SlugContext): { content: string; fixes: string[] } | null {
  if (!page || page.source_path !== sourcePath || slugifyPath(sourcePath) === page.slug || parsed.slug === page.slug) return null;
  const open = /^(\uFEFF?---[ \t]*\r?\n)/.exec(content);
  if (!open) return null;
  const eol = open[1].endsWith('\r\n') ? '\r\n' : '\n';
  const line = matter.stringify('', { slug: page.slug }).split('\n')[1] ?? `slug: ${page.slug}`;
  const stamped = open[1] + line + eol + content.slice(open[1].length);
  if (!clean(stamped, path, ctx) || reading(stamped, path) !== reading(content, path) || parseMarkdown(stamped, path).slug !== page.slug) return null;
  return { content: stamped, fixes: [`Stamp slug: ${page.slug} (the path ${sourcePath} derives ${slugifyPath(sourcePath)}, so readers lose the page without it)`] };
}

interface Analysis {
  proposal?: { content: string; fixes: string[]; class: RepairClass; rename_from?: SyncRename; reimport?: string };
  pending?: { content: string; fixes: string[]; rename_from?: SyncRename };
  review?: NeedsReview;
}

interface FileContext {
  engine: BrainEngine; src: SourceRoot; includeAmbiguous: boolean; pages: Map<string, PageRow | { ambiguous: string[] }>;
  /** Each recorded origin's soft-deleted page slugs. */
  deleted: Map<string, string[]>;
  /** Each file's other spellings that differ only by case and name the same page (sync holds them page_identity_changed). */
  twins: Map<string, string[]>;
}

async function fileContext(engine: BrainEngine, src: SourceRoot, includeAmbiguous: boolean): Promise<FileContext> {
  const { live: pages, deleted } = await pagesByOrigin(engine, src.sourceId);
  return { engine, src, includeAmbiguous, pages, deleted, twins: spellingTwins(markdownFiles(src.root), pages) };
}

/** Files whose paths fold to one spelling and name one page: a live origin's page slug, else the slug the path names. */
function spellingTwins(files: string[], pages: FileContext['pages']): Map<string, string[]> {
  const byFold = new Map<string, string[]>();
  for (const path of files) byFold.set(path.toLowerCase(), [...byFold.get(path.toLowerCase()) ?? [], path]);
  const twins = new Map<string, string[]>();
  for (const group of byFold.values()) {
    if (group.length < 2) continue;
    const slugOf = (path: string) => { const page = pages.get(path); return page && !('ambiguous' in page) ? page.slug : resolveSlugForPath(path); };
    for (const path of group) {
      const others = group.filter(other => other !== path && slugOf(other) === slugOf(path));
      if (others.length) twins.set(path, others);
    }
  }
  return twins;
}

/**
 * One file's proposal, pending interpretation, or manual fix; null when it needs nothing. A header value of the page that
 * the import would change is named, since the file's own diff can't show it, and such a change is never safe.
 */
async function analyzeWithPage(ctx: FileContext, path: string, hold: GitHoldRecord | undefined): Promise<Analysis | null> {
  const found = await analyzeFile(ctx, path, hold);
  const change = found?.proposal ?? found?.pending;
  if (!found || !change) return found;
  const target = await importTarget(ctx, path, hold, change.rename_from);
  const written = [target.base, target.snapshot];
  // A legacy import may write the page the file's own `slug:` names instead (revivesDeletedPage).
  for (const slug of declaredImportSlug(change.content, path)) written.push(await ctx.engine.readPageSnapshot(slug, { sourceId: ctx.src.sourceId }));
  const now = parseMarkdown(change.content, path).frontmatter;
  const show = (value: unknown) => value === undefined ? 'nothing' : JSON.stringify(value);
  const lost = written.flatMap(entry => entry && !entry.page.deleted_at ? Object.entries(comparableFrontmatter(withoutSafetyAssessments(entry.page.frontmatter))) : [])
    .filter(([key, value]) => !SERVER_STAMPED_KEYS.includes(key) && digest(value ?? null) !== digest(JSON.parse(JSON.stringify(now[key] ?? null))));
  if (!lost.length) return found;
  const fixes = [...change.fixes, ...new Set(lost.map(([key, value]) => printable(`This changes the page's ${JSON.stringify(key)} from ${show(value)} to ${show(now[key])}, as the file says`)))];
  if (!found.proposal || !ctx.includeAmbiguous) return { ...found, proposal: undefined, pending: { ...change, fixes } };
  return { ...found, proposal: { ...found.proposal, fixes, class: 'interpretive' } };
}

/** The page an import of the file writes (`snapshot`, also when deleted), and the page its content replaces (`base`: a renamed file's old page). */
async function importTarget(ctx: FileContext, path: string, hold: GitHoldRecord | undefined, rename: SyncRename | undefined) {
  const sourcePath = hold?.source_path ?? path;
  const page = ctx.pages.get(sourcePath);
  const slug = page && !('ambiguous' in page) ? page.slug : rename ? resolveSlugForPath(sourcePath) : hold?.slug ?? resolveSlugForPath(sourcePath);
  const read = (of: string) => ctx.engine.readPageSnapshot(of, { sourceId: ctx.src.sourceId, includeDeleted: true });
  const snapshot = await read(slug);
  const base: PageSnapshot | null = rename ? await read(rename.slug) : snapshot;
  return { slug, snapshot, base };
}

async function analyzeFile(ctx: FileContext, path: string, hold: GitHoldRecord | undefined): Promise<Analysis | null> {
  const { src, includeAmbiguous } = ctx;
  const abs = join(src.root, path);
  const review = (code: string, text: string, extra: Partial<NeedsReview> = {}): Analysis => ({ review: { source_id: src.sourceId, path, code, resolution: text, ...extra } });
  if (hold && (!FRONTMATTER_HOLD_CODES.has(hold.code) || hold.meta.reason === 'page_name_taken')) return review(hold.code, heldElsewhere(hold), hold.meta.reason ? { reason: hold.meta.reason } : {});
  if (!existsSync(abs)) return hold ? review(hold.code, `${path} is gone; the next gbrain sync --source ${src.sourceId} --no-pull clears its hold.`) : null;
  try { confinedRepairTarget(src.root, path, src.sourceId); } catch (error) {
    if (!(error instanceof OperationError)) throw error;
    return hold ? review(hold.code, `${path} is a symlink, sits under one, or resolves outside the source root; gbrain never writes through one. Replace it with the real file, then preview again.`) : null;
  }
  const size = lstatSync(abs).size;
  if (size > MAX_FILE_SIZE) return review('file_too_large', resolution({ code: 'file_too_large' }, path, src.sourceId));
  const bytes = readFileSync(abs);
  const content = bytes.toString('utf8');
  if (!Buffer.from(content, 'utf8').equals(bytes)) return review(hold?.code ?? 'invalid_frontmatter', `${path} is not valid UTF-8, so gbrain will not rewrite it; re-save it as UTF-8, then preview again.`);
  const sourcePath = hold?.source_path ?? path;
  const page = ctx.pages.get(sourcePath);
  if (page && 'ambiguous' in page) return review('origin_conflict', originConflictMessage(src.sourceId, sourcePath, page.ambiguous));
  const slugCtx: SlugContext = { expectedSlug: resolveSlugForPath(sourcePath), slugExempt: declared => page?.source_path === sourcePath && declared === page.slug };
  const found = inspect(content, path, slugCtx, size);
  const heldBefore = hold && hold.page_id !== null && ['ambiguous_protected_key', 'ambiguous_identity_key'].includes(hold.meta.reason ?? '')
    ? { flag: 'imported_before_hold' } : {};
  let renameFrom = hold?.meta.rename_from;
  let rebind = hold?.code === 'rename_held';
  if (renameFrom) {
    const old = await ctx.engine.readPageSnapshot(renameFrom.slug, { sourceId: src.sourceId });
    if (!old || old.page.id !== renameFrom.pageId) { renameFrom = undefined; rebind = false; }
    else if (old.revision !== renameFrom.revision) { renameFrom = { ...renameFrom, revision: old.revision }; rebind = true; }
  }
  const problem = found.errors.length > 0 || found.hold !== null || found.recovered > 0 || found.comments > 0;
  const damage = !problem && !hold ? pageDamage(page, content) : null;
  const stamp = !problem && !hold && !damage ? slugStampCandidate(content, path, sourcePath, page, found.parsed, slugCtx) : null;
  if (stamp) return { proposal: { ...stamp, class: 'safe' } };
  if (!problem && !hold && !damage) return null;
  if (damage) {
    const body = parseMarkdown(content, path).compiled_truth;
    if (EMBEDDED_BLOCK.test(body)) return review('embedded_frontmatter', `${path} itself carries a second frontmatter block at the top of its body; merge the two blocks by hand, then preview again.`);
    const reimport = { content, fixes: [`Re-import ${path}: ${damage}`], class: 'interpretive' as const, reimport: damage };
    return includeAmbiguous ? { proposal: reimport } : { pending: reimport };
  }
  const rewrite = frontmatterRewrite(content, path, slugCtx);
  const unchanged = found.hold === null && !found.errors.length ? { content, fixes: [] as string[] } : null;
  if (rebind) {
    const base = rewrite ?? unchanged;
    if (!base) return review(found.hold?.code ?? hold!.code, resolution(found.hold, path, src.sourceId));
    const proposal = { content: base.content, fixes: [...base.fixes, `Re-bind the rename of ${path} to page ${renameFrom!.slug} at its current revision`], class: 'interpretive' as const, rename_from: renameFrom };
    return includeAmbiguous ? { proposal } : { pending: proposal };
  }
  const withRename = renameFrom ? { rename_from: renameFrom } : {};
  if (rewrite) return includeAmbiguous ? { proposal: { ...rewrite, class: 'interpretive', ...withRename } } : { pending: { ...rewrite, ...withRename } };
  if (hold && unchanged) return { proposal: { content, fixes: [`Import ${path} as it is now`], class: 'safe', ...withRename } };
  if (!found.hold && !hold && !found.errors.length) return null;
  const blocking = found.hold ?? (hold ? { code: hold.code as ContentRefusal['code'], reason: hold.meta.reason as ContentRefusal['reason'], key: hold.meta.key, line: hold.meta.line,
    fence: hold.meta.fence, message: hold.message } : null);
  return review(blocking?.code ?? 'invalid_frontmatter', resolution(blocking, path, src.sourceId), {
    ...(blocking?.reason ? { reason: blocking.reason } : {}), ...(blocking?.key ? { key: blocking.key } : {}), ...(blocking?.line !== undefined ? { line: blocking.line } : {}), ...heldBefore });
}

interface Prepared { approved: ApprovedRepair; content: string; original: string }

/** Binds a proposal to its publication result; a refusal or an overlay makes it `needs_review`. */
async function bindProposal(ctx: FileContext, path: string, hold: GitHoldRecord | undefined, proposal: NonNullable<Analysis['proposal']>,
  screenConfig: Awaited<ReturnType<typeof repairScreenConfig>>): Promise<Prepared | NeedsReview> {
  const { engine, src } = ctx;
  const sourcePath = hold?.source_path ?? path;
  const page = ctx.pages.get(sourcePath);
  const twins = ctx.twins.get(path);
  if (twins) {
    return { source_id: src.sourceId, path, code: 'page_identity_changed', reason: 'spelling', resolution: `${path} and ${twins.join(', ')} differ only by case and name one page, so importing one would pick a spelling, `
      + `which frontmatter repair never does. Keep one spelling, rename or remove the others and commit, then run gbrain sync --source ${src.sourceId} --no-pull.` };
  }
  if (page && 'ambiguous' in page) return { source_id: src.sourceId, path, code: 'origin_conflict', resolution: originConflictMessage(src.sourceId, sourcePath, page.ambiguous) };
  const { slug, snapshot, base } = await importTarget(ctx, path, hold, proposal.rename_from);
  const revives = await revivesDeletedPage(ctx, { path, sourcePath, slug, snapshot, content: proposal.content, bound: !!page, renameFrom: proposal.rename_from });
  if (revives) return revives;
  // Wave B decision #1: the re-import compares the stored body whole, which a page stored in segments allows up to 24 MiB.
  if (proposal.reimport && snapshot && segmentedOverCeiling(snapshot.page)) {
    const refusal = pageBodyOverCeilingError(snapshot.page, `gbrain repair frontmatter (re-import of ${path})`);
    return { source_id: src.sourceId, path, code: refusal.code, resolution: `${refusal.message} ${refusal.suggestion}` };
  }
  const publication = await prepareRepairPublication(engine, { sourceId: src.sourceId, slug, sourcePath, path, root: src.root, content: proposal.content,
    snapshot, base, ...screenConfig });
  if (publication.status === 'refused') return { source_id: src.sourceId, path, code: publication.refusal.code, ...(publication.refusal.reason ? { reason: publication.refusal.reason } : {}),
    ...(publication.refusal.line !== undefined ? { line: publication.refusal.line } : {}), resolution: resolution(publication.refusal, path, src.sourceId) };
  if (publication.status === 'overlay') return { source_id: src.sourceId, path, code: 'canonical_overlay',
    resolution: `Importing the repaired ${path} would keep page data the file does not carry (tags added outside the file, a withdrawal or sanitized text), so it is not written. Edit the file by hand to carry them (gbrain get --source ${src.sourceId} -- ${slug} shows the page), then preview again.` };
  const stored = proposal.reimport ? await materializedSnapshot(engine, snapshot) : null;
  if (stored && digest(canonicalRepairFields(stored.page, stored.tags)) === publication.digest) {
    return { source_id: src.sourceId, path, code: 'embedded_frontmatter', resolution: `The page of ${path} already matches its file; nothing to re-import.` };
  }
  const original = readFileSync(join(src.root, path));
  return { content: proposal.content, original: original.toString('utf8'), approved: { source_id: src.sourceId, mode: src.mode, path, source_path: sourcePath, slug, class: proposal.class, fixes: proposal.fixes,
    before: sha256(original), after: sha256(Buffer.from(proposal.content, 'utf8')), chars: proposal.content.length, page_id: snapshot?.page.id ?? null, revision: snapshot?.revision ?? null,
    result_digest: publication.digest, ...(proposal.rename_from ? { rename_from: proposal.rename_from } : {}) } };
}

/**
 * LC-2 (decision E1): an import that would bring a deleted page back. A soft-deleted page at the slug would be restored,
 * and on a managed source a deletion marker at the origin (its page was purged) would come back as a new page. Either is
 * the user's decision, made through the file-drift consent step (or `gbrain restore`), never by a frontmatter repair.
 */
async function revivesDeletedPage(ctx: FileContext,
  target: { path: string; sourcePath: string; slug: string; snapshot: PageSnapshot | null; content: string; bound: boolean; renameFrom?: SyncRename }): Promise<NeedsReview | null> {
  const { engine, src } = ctx;
  const { path, sourcePath, slug, snapshot } = target;
  const managed = src.mode === 'managed';
  // With no hold naming it, the origin sync records is the Git-root spelling when the source pins slug_root_mode git-root.
  const origins = [...new Set([sourcePath, managed && sourcePath === path
    ? scannerSourcePath(src.root, join(src.root, path), await scannerSlugRootMode(engine, src.sourceId, src.root)) : sourcePath])];
  // With no live page at the origin, the import may write another slug: the origin's, or a deleted page that records the origin.
  // Legacy apply runs importFromFile, which writes the file's own `slug:` when it is a spelling of the path's, bound page or not.
  const slugs = [...new Set([slug, ...(target.bound ? [] : origins.flatMap(origin => [resolveSlugForPath(origin), ...ctx.deleted.get(origin) ?? []])),
    ...(target.bound && managed ? [] : declaredImportSlug(target.content, path))])];
  const drift = (state: 'tombstone_edited' | 'purged_differs') => `gbrain sync --source ${src.sourceId} --no-pull holds the file file_drift when it differs from the deleted page, and `
    + `${shellQuote(['gbrain', 'repair', 'file-drift', '--source', src.sourceId, '--held', '--side', 'deleted', '--state', state, '--only', path, '--prefer', 'file'])} previews `
    + `${state === 'tombstone_edited' ? 'restoring the page' : 'importing it as a new page'} (--prefer database keeps the deletion and removes the file); decide with the user.`;
  for (const candidate of slugs) {
    const found = candidate === slug ? snapshot : await engine.readPageSnapshot(candidate, { sourceId: src.sourceId, includeDeleted: true });
    if (!found?.page.deleted_at) continue;
    if (managed && candidate === slug && isTombstoneRenameTarget(target.renameFrom, slug, found)) {
      if (await hasExactPageAccessRestriction(engine, src.sourceId, slug, purgedSlug(slug, found.page.id))) {
        return { source_id: src.sourceId, path, code: 'page_identity_changed', reason: 'tombstone_access_rule',
          resolution: tombstoneAccessRuleMessage(src.sourceId, path, slug) };
      }
      continue;
    }
    return { source_id: src.sourceId, path, code: 'page_deleted', resolution: `Page ${candidate} is deleted, so importing ${path} would restore it, and that is the user's decision, which frontmatter repair never makes. `
      + `${managed ? `${drift('tombstone_edited')} ` : ''}If the user wants the page back, restore it with gbrain restore ${candidate} --source-id ${src.sourceId} --force, then preview again; to keep the deletion, remove ${path}.` };
  }
  if (snapshot || !managed) return null;
  for (const origin of origins) {
    if (!await readOriginDeletedMarker(engine, src.sourceId, src.incarnation, origin)) continue;
    return { source_id: src.sourceId, path, code: 'page_purged', resolution: `The page of ${path} was purged, so importing it would bring purged content back as a new page, and only the user decides that. ${drift('purged_differs')}` };
  }
  return null;
}

/** The frontmatter `slug:` importFromFile writes instead of the path's slug: a normalization-equivalent spelling, or any slug when the path has none. */
function declaredImportSlug(content: string, path: string): string[] {
  const expected = slugifyPath(path);
  let declared: string;
  try { declared = parseMarkdown(content, path).slug; } catch { return []; }
  return declared && declared !== expected && (expected === '' || slugifyPath(declared) === expected) ? [declared] : [];
}

interface ScanResult { prepared: Prepared[]; pending: FileDiff[]; review: NeedsReview[]; unknownOnly: string[] }

/** Analyzes every selected file of every source and binds each proposal. */
async function scan(engine: BrainEngine, scope: RepairScope, selection: Selection, residuals: Record<string, number>, warnings: string[]): Promise<ScanResult> {
  const out: ScanResult = { prepared: [], pending: [], review: [], unknownOnly: [] };
  const seen = new Set<string>();
  for (const src of await sourceRoots(engine, scope, residuals, warnings)) {
    const holds = new Map(((await readGitSourceHolds(engine, { sourceIds: [src.sourceId] }))[0]?.holds ?? []).map(hold => [hold.path, hold]));
    const ctx = await fileContext(engine, src, selection.include_ambiguous);
    const screenConfig = await repairScreenConfig(engine, src.sourceId);
    const paths = [...new Set([...markdownFiles(src.root), ...holds.keys()])].sort()
      .filter(path => (!selection.only.length || selection.only.includes(path)) && !selection.skip.includes(path));
    for (const path of paths) {
      seen.add(path);
      const hold = holds.get(path);
      const analysis = await analyzeWithPage(ctx, path, hold);
      if (!analysis) continue;
      if (analysis.review) out.review.push(analysis.review);
      if (analysis.pending) {
        const before = readFileSync(join(src.root, path), 'utf8');
        out.pending.push({ source_id: src.sourceId, path, class: 'interpretive', fixes: analysis.pending.fixes, diff: lineDiff(path, before, analysis.pending.content), selected: false });
      }
      if (!analysis.proposal) continue;
      const bound = await bindProposal(ctx, path, hold, analysis.proposal, screenConfig);
      if ('approved' in bound) out.prepared.push(bound);
      else out.review.push(bound);
    }
  }
  out.unknownOnly = selection.only.filter(path => !seen.has(path));
  return out;
}

/**
 * E9: the first approved file a sync or write of the source still names, read through the repair busy set (#6712 PR 4b,
 * design v3.2 §3.7: one interlock for every repair; an unreadable set names the first file).
 */
async function busySyncPath(engine: BrainEngine, sourceId: string, items: Array<{ path: string; source_path?: string | null; slug?: string | null }>): Promise<{ path: string; busy: RepairBusySet } | null> {
  const [source] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', [sourceId]);
  const busy = await loadRepairBusySet(engine, sourceId, source?.incarnation ?? '');
  const named = items.find(entry => repairBusy(busy, { path: entry.path, sourcePath: entry.source_path, slug: entry.slug }));
  return named ? { path: named.path, busy } : null;
}

function item(repair: ApprovedRepair, selection: Selection, hash: string, index: number, last: boolean): FrontmatterItem {
  return { cursor: { phase: 1, id: index + 1 }, source_id: repair.source_id, slug: repair.slug, chars: repair.chars, action: `${repair.class}:${repair.path}`, repair, selection, hash, last };
}

function sameSelection(a: Selection, b: Selection): boolean {
  return digest(a) === digest(b);
}

export const frontmatterRepair: RepairHandler = {
  kind: 'frontmatter',
  outcomeItemsLimit: 1000,
  async plan(engine, scope, after, opts): Promise<RepairPlan> {
    const selection: Selection = { source_ids: scope.source_ids, include_ambiguous: opts?.includeAmbiguous === true, only: [...(opts?.only ?? [])].sort(), skip: [...(opts?.skip ?? [])].sort() };
    const preview = previewArgv(scope, selection, selection.include_ambiguous);
    if (opts?.apply) {
      if (!opts.expect) {
        throw opError('invalid_params', 'gbrain repair frontmatter --apply writes only the set a preview printed.',
          `Preview first: ${shellQuote(preview)} — show the user the per-file diffs, then run the apply command it prints (with --yes --expect <preview-hash>).`);
      }
      const approved = await loadApprovedSet<ApprovedSetItem>(engine, { command: 'frontmatter', hash: opts.expect, previewCommand: shellQuote(preview),
        emptyHash: async () => previewHash({ kind: 'frontmatter-v1', brain_id: scope.brain_id, sources: (await engine.executeRaw<{ id: string; incarnation: string }>('SELECT id, incarnation::text AS incarnation FROM sources WHERE id=ANY($1::text[]) ORDER BY id', [scope.source_ids])), selection, items: [] }) });
      if (approved.items.some(entry => !sameSelection(entry.selection, selection))) throw previewChangedError(opts.expect, shellQuote(preview));
      for (const sourceId of new Set(approved.items.map(entry => entry.source_id))) {
        const named = await busySyncPath(engine, sourceId, approved.items.filter(entry => entry.source_id === sourceId));
        if (named) throw opError('sync_in_progress', named.busy.unknown !== null ? `${repairBusyMessage(named.busy, sourceId, named.path)} The repair wrote nothing.`
          : `Source ${sourceId} has an unfinished managed sync or write that still names ${named.path}, so the repair wrote nothing.`,
          `Finish that sync first: gbrain sync --source ${sourceId} --no-pull — then preview the repair again (${shellQuote(preview)}) and approve its new hash.`,
          { fix: { argv: ['gbrain', 'sync', '--source', sourceId, '--no-pull'], consent: [], actor: 'agent', requires_exclusive: false,
            why: `Finishes source ${sourceId}'s unfinished sync cursor, which would otherwise race the repair of a file it still names.` } });
      }
      const items = approved.items.map(({ selection: chosen, ...repair }, index) => item(repair, chosen, opts.expect!, index, index === approved.items.length - 1));
      const residuals: Record<string, number> = {};
      const warnings: string[] = [];
      await reportSkippedSegmented(engine, scope.source_ids, residuals, warnings);
      return { items: items.filter(entry => afterCursor(entry.cursor, after)), preview_hash: opts.expect, residuals, ...(warnings.length ? { warnings } : {}) };
    }
    const residuals: Record<string, number> = {};
    const warnings: string[] = [];
    const found = await scan(engine, scope, selection, residuals, warnings);
    await reportSkippedSegmented(engine, scope.source_ids, residuals, warnings);
    for (const path of found.unknownOnly) warnings.push(`--only ${path}: no such Markdown file or hold in scope; check the source-relative path.`);
    const sources = await engine.executeRaw<{ id: string; incarnation: string }>('SELECT id, incarnation::text AS incarnation FROM sources WHERE id=ANY($1::text[]) ORDER BY id', [scope.source_ids]);
    const approvedItems = found.prepared.map(entry => entry.approved);
    const hash = previewHash({ kind: 'frontmatter-v1', brain_id: scope.brain_id, sources, selection, items: approvedItems });
    if (approvedItems.length) await saveApprovedSet<ApprovedSetItem>(engine, { command: 'frontmatter', hash }, approvedItems.map(entry => ({ ...entry, selection })));
    const diffs: FileDiff[] = [
      ...found.prepared.map(entry => ({ source_id: entry.approved.source_id, path: entry.approved.path, class: entry.approved.class, fixes: entry.approved.fixes,
        diff: lineDiff(entry.approved.path, entry.original, entry.content), selected: true })),
      ...found.pending,
    ];
    const counts = { safe: approvedItems.filter(entry => entry.class === 'safe').length, interpretive: approvedItems.filter(entry => entry.class === 'interpretive').length,
      interpretive_pending: diffs.filter(entry => !entry.selected).length, needs_review: found.review.length };
    for (const review of found.review) residuals[`needs_review:${review.code}`] = (residuals[`needs_review:${review.code}`] ?? 0) + 1;
    if (counts.interpretive_pending) residuals.interpretive_pending = counts.interpretive_pending;
    const listing: RepairListing[] = [
      ...diffs.map(entry => ({ item: `${entry.source_id}:${entry.path}`, class: entry.selected ? entry.class : 'interpretive_pending', detail: entry.fixes.join('; ') })),
      ...found.review.map(entry => ({ item: `${entry.source_id}:${entry.path}`, class: 'needs_review', detail: `${entry.code}${entry.reason ? `/${entry.reason}` : ''}: ${entry.resolution}` })),
    ];
    const applyArgv = [...preview, '--apply', '--expect', hash, '--yes'];
    const next_actions: Action[] = [];
    if (approvedItems.length) next_actions.push({ argv: applyArgv, consent: ['destructive'], actor: 'agent', requires_exclusive: false, plan_hash: hash, preview_argv: preview,
      why: `Writes exactly the ${approvedItems.length} previewed file change(s) (${counts.safe} safe, ${counts.interpretive} interpretive) and imports them; a file that changed since this preview is skipped.`,
      user_message: `Repair the frontmatter of ${approvedItems.length} file(s) exactly as the preview showed? Each file is rewritten on disk (only the lines shown change) and imported again.`,
      verify: { argv: ['gbrain', 'sources', 'status', ...(scope.source_ids.length === 1 ? [scope.source_ids[0]!] : []), '--json'] } });
    if (!selection.include_ambiguous && counts.interpretive_pending) next_actions.push({ argv: previewArgv(scope, selection, true), consent: [], actor: 'agent', requires_exclusive: false,
      why: `${counts.interpretive_pending} file(s) need the user's agreement: the repair would change lines they wrote, re-import a page or re-bind a rename. Show the user each diff; this preview selects them for approval and writes nothing.` });
    const details: FrontmatterPreviewDetails = { counts, samples: Object.fromEntries((['safe', 'interpretive'] as const).flatMap(cls => {
      const sample = diffs.find(entry => entry.class === cls && (entry.selected || cls === 'interpretive'));
      return sample ? [[cls, sample]] : [];
    })), diffs, needs_review: found.review, next_actions };
    return { items: approvedItems.map((repair, index) => item(repair, selection, hash, index, index === approvedItems.length - 1)), preview_hash: hash, residuals, listing,
      ...(warnings.length ? { warnings } : {}), details: details as unknown as Record<string, unknown> };
  },
  async apply(ctx, entry, opts): Promise<RepairItemOutcome> {
    const { repair, selection, hash, last } = entry as FrontmatterItem;
    return retireAfterLastItem(ctx.engine, 'frontmatter', hash, last, () => applyRepair(ctx, repair, selection, opts?.embed === true));
  },
  render(details) {
    const d = details as unknown as FrontmatterPreviewDetails;
    const lines = [`  classes: safe=${d.counts.safe}, interpretive=${d.counts.interpretive}, interpretive (left alone; changes your lines, needs --include-ambiguous)=${d.counts.interpretive_pending}, needs_review=${d.counts.needs_review}`];
    for (const diff of d.diffs) lines.push(`  ${diff.selected ? diff.class : 'interpretive, not selected'}: ${diff.source_id}:${diff.path}`, ...diff.diff.split('\n').map(line => `    ${line}`));
    for (const review of d.needs_review) lines.push(`  needs_review ${review.source_id}:${review.path} [${review.code}${review.reason ? `/${review.reason}` : ''}${review.line !== undefined ? ` line ${review.line}` : ''}]${review.flag ? ` (${review.flag})` : ''}: ${review.resolution}`);
    for (const action of d.next_actions) lines.push(`  next: ${shellQuote(action.argv!)}${action.consent.length ? ' (asks the user first: destructive)' : ''}`);
    return lines;
  },
};

async function rootFor(engine: BrainEngine, repair: ApprovedRepair): Promise<{ root: string; incarnation: string }> {
  if (repair.mode === 'managed') return managedRepairRoot(engine, repair.source_id);
  const root = await engine.readSourceLocalPath(repair.source_id) ?? (repair.source_id === 'default' ? await engine.getConfig('sync.repo_path') : null);
  if (!root) throw opError('source_changed', `Source ${repair.source_id} has no local checkout any more, so nothing was written.`, 'Preview the repair again on the host that holds the checkout.');
  return { root, incarnation: '' };
}

/** Re-derives one approved change from the file as it is and applies it only when everything still matches. */
async function applyRepair(ctx: OperationContext, repair: ApprovedRepair, selection: Selection, embed: boolean): Promise<RepairItemOutcome> {
  const changed = (reason: string): RepairItemOutcome => ({ applied: false, outcome: 'changed_since_preview', reason, detail: { path: repair.path } });
  const { root, incarnation } = await rootFor(ctx.engine, repair);
  const target = join(root, repair.path);
  if (!existsSync(target) || sha256(readFileSync(target)) !== repair.before) return changed(`${repair.path} changed on disk since the preview`);
  const src: SourceRoot = { sourceId: repair.source_id, incarnation, mode: repair.mode, root };
  const holds = (await readGitSourceHolds(ctx.engine, { sourceIds: [repair.source_id] }))[0]?.holds ?? [];
  const hold = holds.find(entry => entry.path === repair.path);
  const fileCtx = await fileContext(ctx.engine, src, selection.include_ambiguous);
  const analysis = await analyzeWithPage(fileCtx, repair.path, hold);
  if (!analysis?.proposal) return changed('the file no longer needs this change');
  const bound = await bindProposal(fileCtx, repair.path, hold, analysis.proposal, await repairScreenConfig(ctx.engine, repair.source_id));
  if (!('approved' in bound)) return { applied: false, outcome: 'needs_review', reason: bound.resolution, detail: { path: repair.path, code: bound.code } };
  const now = bound.approved;
  if (now.after !== repair.after || now.class !== repair.class || now.revision !== repair.revision || now.result_digest !== repair.result_digest || now.slug !== repair.slug) {
    return changed('the proposal or the page it publishes differs from the preview');
  }
  if (repair.mode === 'managed') {
    try {
      const outcome = await submitManagedFileRepair({ ...ctx, remote: false }, { sourceId: repair.source_id, requestId: await repairRequestId(ctx, 'frontmatter', repair, `${repair.before}:${repair.after}`),
        slug: repair.slug, path: repair.path, sourcePath: repair.source_path, content: bound.content, beforeHash: repair.before, resultDigest: repair.result_digest,
        ...(repair.revision ? { expected_revision: repair.revision } : {}), ...(repair.rename_from ? { renameFrom: repair.rename_from } : {}), noEmbed: !embed });
      const persistence = outcome.persistence as { git_state?: string } | undefined;
      return { applied: true, outcome: 'repaired', detail: { path: repair.path, written: repair.before !== repair.after, imported: outcome.status, hold_cleared: outcome.hold_cleared === true,
        committed: persistence?.git_state ?? 'not_requested' } };
    } catch (error) {
      if (error instanceof OperationError && ['changed_since_preview', 'revision_conflict', 'page_identity_changed'].includes(error.code)) return changed(error.message);
      // #6278: a sync that started since the preview and still names the file is refused at admission, not written.
      if (error instanceof OperationError && (error.code === 'source_changed' || error.code === 'sync_in_progress')) return { applied: false, outcome: 'refused', reason: error.message, detail: { path: repair.path } };
      throw error;
    }
  }
  confinedRepairTarget(root, repair.path, repair.source_id);
  let backup: string | undefined;
  if (repair.before !== repair.after) {
    backup = createFrontmatterBackup(target, { sourcePath: root, runId: makeFrontmatterBackupRunId() });
    writePageFileDirect(target, bound.content, repair.before);
  }
  if (repair.rename_from) {
    const from = repair.rename_from;
    await maintenanceTransaction(ctx.engine, async tx => {
      if (await tx.updateSlug(from.slug, repair.slug, { sourceId: repair.source_id }) === 1) {
        await bindOrigin(tx, { sourceId: repair.source_id, pageId: from.pageId, sourcePath: repair.source_path });
      }
    });
  }
  const imported = await importFromFile(ctx.engine, target, repair.source_path, { sourceId: repair.source_id, noEmbed: !embed });
  const ok = imported.status !== 'error' && !imported.refusal;
  const holdCleared = ok && await clearGitHold(ctx.engine, { sourceId: repair.source_id, incarnation: (await ctx.engine.executeRaw<{ incarnation: string }>(
    'SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', [repair.source_id]))[0]!.incarnation, path: repair.path, observedAt: new Date().toISOString() });
  return { applied: ok, outcome: ok ? 'repaired' : 'import_refused', ...(ok ? {} : { reason: imported.error ?? 'the import refused the repaired file' }),
    detail: { path: repair.path, written: repair.before !== repair.after, ...(backup ? { backup } : {}), imported: imported.status, hold_cleared: holdCleared,
      committed: 'commit_step', commit_step: commitPushCommand(root, [repair.path], [`fix(frontmatter): repair ${repair.path}`]) } };
}
