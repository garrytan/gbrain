/**
 * GST-2462: privacy labels gbrain does not read. A page with no `visibility` is private by an alias only when
 * `access` or `confidentiality` holds one of the values in PRIVACY_ALIASES (and `visibility.honor_aliases` is on).
 * Any other value is ignored: the page reads like an unlabelled page to remote callers, and git placement
 * (declaredDatabaseOnly) does not keep it out of the brain's git remote. Writers stamp these keys with their own
 * words (`access: personal`), so this module finds such pages and says so. It changes no read: the alias lists and
 * `visibility.honor_aliases` stay as they are.
 *
 * A page is reported when it has no `visibility`, no recognized alias value on either key (when aliases are honored),
 * no `readable_by` or folder rule restricting it, no other rule that makes it private by default (pinned questions,
 * atoms, synthesized concepts, life-chronicle events, pages whose privacy follows a declared origin), and a non-empty
 * value on `access` or `confidentiality`. ignoredPrivacyLabels and ignoredPrivacyLabelSql are the TypeScript and SQL
 * forms of that rule.
 */
import type { BrainEngine } from '../engine.ts';
import type { Action, Notice } from '../agent-output.ts';
import type { OperationContext } from '../ops/contract.ts';
import { hasReaders } from '../access/principals.ts';
import { parseMarkdown } from '../markdown.ts';
import { edgeTrimSql } from '../edge-whitespace.ts';
import { truncateUtf8 } from '../text-safe.ts';
import { folderRestrictedSql, isPrivacyDerivationPrivate, PRIVACY_ALIASES, privacyAliasSql, readHonorAliases } from './private-visibility.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';

export const PRIVACY_LABEL_IGNORED = 'privacy_label_ignored';
export const PRIVACY_LABEL_KEYS: readonly string[] = Object.keys(PRIVACY_ALIASES);

const COMPOUND_SUFFIX = '(?:s|es|ly|care|notes?|data|info|only|files?|docs?|documents?|records?|logs?|memos?|journals?|diar(?:y|ies)|vaults?|folders?|pages?|keys?|plans?|messages?|msgs?|chats?|dms?|items?|entr(?:y|ies)|histor(?:y|ies)|charts?|sessions?|access|content|material|details?|stuff|drafts?|reports?|briefs?|lists?|inbox|archives?|backups?|cop(?:y|ies)|mode|level|tier|tag|label|flag|mark|status|scope|group|rooms?|spaces?|channels?|threads?|projects?|codes?)?';
const INTENSIFIER = '(?:top|super|ultra|hyper|strictly|highly|very|most|my|own)';
const SECRET_PREFIX = '(?:top|super|ultra|trade|strictly|highly|deep|dark|company|my|own)';
const HEALTH_PREFIX = '(?:mental|tele|behavioral|behavioural|personal|private|physical|dental|reproductive|sexual|maternal|child|family|my)';
const MEDICAL_PREFIX = '(?:bio|tele|para|pre|post|personal|private|my)';
const PLAINLY_PRIVATE_STEMS = [
  `${SECRET_PREFIX}?secret`,
  '(?:(?!(?:non|not|un)[a-z]{0,20}(?:therapy|therapist))(?!no(?:therapy|therapist))[a-z]{0,20})(?:therapy|therapist)',
  `${HEALTH_PREFIX}?health`,
  `${MEDICAL_PREFIX}?medical`,
  `${INTENSIFIER}?(?:private|confidential(?:ity)?|restricted|classified|sensitive|privileged)`,
  'personal',
  'pii',
  'do[-_\\s]?not[-_\\s]?share',
  'owner[-_\\s]?only',
  'eyes[-_\\s]?only',
].join('|');
// #11975: between the negation and the noun it skips one intensifier or one prefix a compound stem accepts joined, so
// "not trade secret" is negated like "not tradesecret" instead of matching again on "secret".
const NEGATION_LOOKBEHIND = `(?<!\\b(?:non|not|un|no)[-_\\s]?(?:(?:${INTENSIFIER}|${SECRET_PREFIX}|${HEALTH_PREFIX}|${MEDICAL_PREFIX})[-_\\s])?)(?<!\\bde[-_]?)`;

/**
 * A value whose plain meaning is private: the doctor check warns on these and reports the rest as information.
 * Matches standalone words, plain endings ("secrets", "healthcare", "privateNotes"), and common joined/compound
 * private terms ("topsecret", "psychotherapy notes", "privatenotes", "mentalhealth", "strictlyconfidential"), while
 * rejecting unrelated substrings ("secretary", "personality", "unhealthy") and negations ("unrestricted",
 * "non-confidential", "not private", "declassified", "nonmedical", "not topsecret").
 */
export const PLAINLY_PRIVATE_RE = new RegExp(`(?<![a-z])${NEGATION_LOOKBEHIND}(?:${PLAINLY_PRIVATE_STEMS})${COMPOUND_SUFFIX}(?![a-z])`, 'i');

/**
 * Strict-superset PostgreSQL ARE regex for SQL candidate prefiltering (zero false negatives relative to
 * `plainlyPrivate`): Postgres `~*` has no lookbehinds, so SQL narrows to rows containing any private stem and JS
 * `plainlyPrivate` applies the exact word-boundary and negation rules.
 */
export const PLAINLY_PRIVATE_SQL_CANDIDATE_RE =
  '(private|confidential|secret|restricted|personal|health|therap|sensitive|classified|privileged|medical|pii|do[^a-z0-9]*not[^a-z0-9]*share|owner[^a-z0-9]*only|eyes[^a-z0-9]*only)';

export const plainlyPrivate = (value: string): boolean => {
  const normalized = value
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[-_\s]+/g, (m) => (m.includes('-') || m.includes('_') ? '-' : ' '));
  return PLAINLY_PRIVATE_RE.test(normalized);
};

/** Whether `key: value` is one of the built-in recognized privacy alias values (which git placement still keeps out of git even when visibility.honor_aliases is off). */
export function isRecognizedPrivacyAlias(key: string, value: string): boolean {
  const allowed = PRIVACY_ALIASES[key];
  return !!allowed && allowed.includes(value.trim().toLowerCase());
}

const DISPLAY_CHARS = 80;
const NOTICE_VALUES = 5;
/** Pages a bulk run's notice or the doctor check reads at most in its initial scan. */
export const SCAN_CAP = 100_000;
/** A notice read on a write or sync path ends on the server after this long, and a read it ends gives no notice. */
export const NOTICE_READ_TIMEOUT_MS = 1_000;
const LABEL_LINE_RE = new RegExp(`^\\s*["']?(?:${PRIVACY_LABEL_KEYS.join('|')})["']?\\s*:`, 'im');

export interface IgnoredPrivacyLabel { key: string; value: string }
export interface IgnoredLabelCount extends IgnoredPrivacyLabel { pages: number }

function labelText(value: unknown): string | null {
  if (value == null) return null;
  const text = typeof value === 'string' ? value.trim() : typeof value === 'object' ? JSON.stringify(value) : String(value);
  return text === '' ? null : text;
}

function isDefaultPrivateWithoutAliases(page: { type?: string | null }, fm: Record<string, unknown>): boolean {
  if (fm.pinned_question != null) return true;
  return page.type === 'atom' || page.type === 'question' || (page.type === 'concept' && fm.synthesized_by != null);
}

/**
 * The `access` / `confidentiality` values gbrain ignores on this page; empty when none is ignored.
 * Excludes pages with explicit `visibility`, `readable_by`, an applied folder rule (`folder_restricted`), or
 * default-private types/lineages. When `honorAliases: false`, recognized alias values (`access: private`, etc.)
 * are reported too because remote reads no longer treat them as private.
 */
export function ignoredPrivacyLabels(
  page: { type?: string | null; frontmatter?: unknown; folder_restricted?: boolean | null },
  opts: { honorAliases?: boolean; includeRestricted?: boolean } = {},
): IgnoredPrivacyLabel[] {
  const fm = typeof page.frontmatter === 'object' && page.frontmatter !== null && !Array.isArray(page.frontmatter)
    ? page.frontmatter as Record<string, unknown> : null;
  if (!fm || fm.visibility != null) return [];
  if (!opts.includeRestricted && (page.folder_restricted === true || hasReaders(fm))) return [];
  const honor = opts.honorAliases ?? true;
  if (honor ? isPrivacyDerivationPrivate(page) : isDefaultPrivateWithoutAliases(page, fm)) return [];
  if (fm.derived_from != null || fm.source_slug != null) return [];
  if (page.type === 'event' && typeof fm.captured_via === 'string' && fm.captured_via.startsWith('life-chronicle:')) return [];
  return PRIVACY_LABEL_KEYS.flatMap(key => {
    const value = labelText(fm[key]);
    return value === null ? [] : [{ key, value }];
  });
}

/**
 * SQL twin of ignoredPrivacyLabels (non-empty) on a page alias, a code-provided literal. By default excludes pages
 * restricted by `readable_by`, an applied folder rule, or a pending folder prefix (`folderRestrictedSql`); pass
 * `restrictedOnly: true` to select only restricted pages (used on git-backed sources to check git-only exposure).
 * `honorAliases: false` (the brain's visibility.honor_aliases is off, so reads honor no alias) also counts the alias
 * values as ignored.
 */
export function ignoredPrivacyLabelSql(
  p: string,
  opts: { honorAliases?: boolean; restrictedOnly?: boolean; includeRestricted?: boolean } = {},
): string {
  const fm = (key: string) => `${p}.frontmatter->>'${key}'`;
  const accessClause = opts.restrictedOnly
    ? `AND (${p}.frontmatter ? 'readable_by' OR ${folderRestrictedSql(p)})`
    : opts.includeRestricted
      ? ''
      : `AND NOT (${p}.frontmatter ? 'readable_by') AND NOT ${folderRestrictedSql(p)}`;
  return `(${fm('visibility')} IS NULL${opts.honorAliases === false ? '' : ` AND NOT ${privacyAliasSql(p)}`}
    ${accessClause}
    AND ${fm('pinned_question')} IS NULL AND COALESCE(${p}.type, '') NOT IN ('atom', 'question')
    AND NOT (COALESCE(${p}.type, '') = 'concept' AND ${fm('synthesized_by')} IS NOT NULL)
    AND NOT (COALESCE(${p}.type, '') = 'event' AND COALESCE(${fm('captured_via')}, '') LIKE 'life-chronicle:%')
    AND ${fm('derived_from')} IS NULL AND ${fm('source_slug')} IS NULL
    AND (${PRIVACY_LABEL_KEYS.map(key => `NULLIF(${edgeTrimSql(fm(key))}, '') IS NOT NULL`).join(' OR ')}))`;
}

/** GIN-servable prefilter (idx_pages_frontmatter, jsonb_ops): the page carries one of the label keys at all. */
export function privacyLabelKeySql(p: string): string {
  return `(${PRIVACY_LABEL_KEYS.map(key => `${p}.frontmatter ? '${key}'`).join(' OR ')})`;
}

export function displayLabelValue(value: string): string {
  const shown = value.length > DISPLAY_CHARS ? `${truncateUtf8(value, DISPLAY_CHARS)}…` : value;
  return JSON.stringify(shown);
}

function recognized(key: string): string {
  const values = [...(PRIVACY_ALIASES[key] ?? [])];
  const last = values.pop();
  return values.length ? `${values.join(', ')} or ${last}` : last ?? '';
}

/**
 * Does this source keep pages in a git checkout (its own path, canonical git, or the default source's sync.repo_path)?
 * A repo-less source answers false and its notice leaves out the git sentence. An unreadable answer counts as true.
 */
export interface SourceRepoMode { hasRepo: boolean; canonicalGit: boolean }

/**
 * Whether a `sources.config` value declares top-level `canonical: "git"` on a JSON object, matching the writer's
 * `getSourceStrictness` / `WORKTREE_BINDING_SQL` (`COALESCE(config->>'canonical', '') = 'git'`). A double-encoded
 * JSON string is NOT enforced by the writer, so it returns false here to avoid suppressing git-exposure warnings.
 */
export function isCanonicalGitConfig(rawConfig: unknown): boolean {
  return typeof rawConfig === 'object' && rawConfig !== null && !Array.isArray(rawConfig)
    && (rawConfig as Record<string, unknown>).canonical === 'git';
}

/** Fail-safe check for whether a double-encoded JSON string config names a git repo (never enables canonicalGit). */
function hasEncodedGitConfig(rawConfig: unknown): boolean {
  if (typeof rawConfig !== 'string') return false;
  try {
    return isCanonicalGitConfig(JSON.parse(rawConfig));
  } catch {
    return false;
  }
}

/**
 * Does this source keep pages in a git checkout, and is it a canonical-git binding (where private/alias pages stay
 * database-only via strictPageClass)? Distinguishing canonical-git from an ordinary checkout avoids claiming a
 * recognized alias stays out of git on a non-strict checkout. An unreadable answer counts as non-canonical repo.
 */
export async function sourceRepoMode(engine: Pick<BrainEngine, 'getSource' | 'getConfig'>, sourceId: string): Promise<SourceRepoMode> {
  try {
    const source = await engine.getSource(sourceId, { timeoutMs: NOTICE_READ_TIMEOUT_MS });
    if (!source) return { hasRepo: false, canonicalGit: false };
    const canonicalGit = isCanonicalGitConfig(source.config);
    if ((source.local_path ?? '') !== '' || canonicalGit || hasEncodedGitConfig(source.config)) {
      return { hasRepo: true, canonicalGit };
    }
    if (sourceId !== 'default') return { hasRepo: false, canonicalGit: false };
    const repoPath = await engine.getConfig('sync.repo_path', { timeoutMs: NOTICE_READ_TIMEOUT_MS });
    return { hasRepo: (repoPath ?? '') !== '', canonicalGit: false };
  } catch (err) {
    rethrowCapabilityRefusal(err);
    return { hasRepo: true, canonicalGit: false };
  }
}

export async function sourceHasRepo(engine: Pick<BrainEngine, 'getSource' | 'getConfig'>, sourceId: string): Promise<boolean> {
  return (await sourceRepoMode(engine, sourceId)).hasRepo;
}

/**
 * The one notice for a write that stored ignored labels: a single page (`slug`) or a bulk run (counts by value, never
 * slugs). It names each key and value, says what remote callers see and (with a repo) whether git holds the page
 * back, and asks to add `visibility: private`. It quotes no page content.
 */
export function ignoredPrivacyLabelNotice(input: {
  labels: IgnoredLabelCount[];
  pages: number;
  repo: boolean;
  canonicalGit?: boolean;
  sourceId: string;
  slug?: string;
  run?: 'import' | 'sync';
  honorAliases?: boolean;
  restrictedRemoteOnly?: boolean;
  folderCheckUnknown?: boolean;
}): Notice {
  const honorAliases = input.honorAliases ?? true;
  const canonicalGit = input.canonicalGit === true;
  const sorted = [...input.labels].sort((a, b) => b.pages - a.pages || a.key.localeCompare(b.key) || a.value.localeCompare(b.value));
  const shown = sorted.slice(0, NOTICE_VALUES).map(l => `${l.key}: ${displayLabelValue(l.value)}${input.slug ? '' : ` (${l.pages} page${l.pages === 1 ? '' : 's'})`}`);
  const more = sorted.length > NOTICE_VALUES ? `, and ${sorted.length - NOTICE_VALUES} more value(s)` : '';
  const keys = [...new Set(sorted.map(l => l.key))];
  const them = input.slug ? 'it' : 'them';
  const hasAlias = !honorAliases && sorted.some(l => isRecognizedPrivacyAlias(l.key, l.value));
  const hasUnrecognized = honorAliases || sorted.some(l => !isRecognizedPrivacyAlias(l.key, l.value));
  const aliasKeptOutOfGit = canonicalGit && hasAlias;
  // On a single page, any recognized alias keeps the entire page database-only under strictPageClass.
  const pageKeptOutOfGit = Boolean(input.slug) && aliasKeptOutOfGit;
  const canReachGit = input.repo && !pageKeptOutOfGit && (hasUnrecognized || !aliasKeptOutOfGit);

  let why: string;
  let user_message: string;
  if (input.restrictedRemoteOnly) {
    const subject = input.slug
      ? `Page ${input.slug} has ${shown.join(' and ')} and no visibility key`
      : `${input.pages}${input.pages >= SCAN_CAP ? '+' : ''} restricted page(s) in source ${input.sourceId} carry an ignored privacy label and no visibility key: ${shown.join(', ')}${more}`;
    why = `${subject}. readable_by or a folder rule limits remote callers, but member and folder access do not govern git placement, so the label does not keep ${them} out of git and ${them} can be committed and pushed to the brain's git remote. To keep ${input.slug ? 'the page' : 'a page'} out of git on canonical-git sources, add visibility: private to its frontmatter.`;
    user_message = input.slug
      ? `The page ${input.slug} is labelled ${shown.join(' and ')}. readable_by or a folder rule limits remote callers, but the label does not keep it out of git, so it can be pushed to git. Should I add visibility: private to it?`
      : `${input.pages} page(s) are limited for remote callers by readable_by or a folder rule, but their ignored privacy label (${shown.join(', ')}${more}) does not keep them out of git. Should I add visibility: private to the ones that should stay out of git?`;
  } else if (honorAliases) {
    const known = keys.map(key => `${key} as private only when it is ${recognized(key)}`).join(', and ');
    const subject = input.slug
      ? `Page ${input.slug} has ${shown.join(' and ')} and no visibility key`
      : `${input.pages}${input.pages >= SCAN_CAP ? '+' : ''} page(s) written to source ${input.sourceId} during this ${input.run ?? 'run'} carry a privacy label gbrain does not recognize and no visibility key: ${shown.join(', ')}${more}`;
    why = `${subject}. gbrain reads ${known}; it ignores any other value, so the label does not make ${input.slug ? 'the page' : 'these pages'} private: `
      + `every remote caller that can read the source can read ${them} (unless readable_by or a folder rule limits ${them})`
      + (input.repo ? `, and the label does not keep ${them} out of git, so ${them} can be committed and pushed to the brain's git remote` : '')
      + `. To keep ${input.slug ? 'the page' : 'a page'} private, add visibility: private to its frontmatter.`;
    const mcpReadability = input.folderCheckUnknown ? 'may be readable over MCP (unless a folder rule limits it)' : 'is readable over MCP';
    user_message = input.slug
      ? `The page ${input.slug} is labelled ${shown.join(' and ')}, but gbrain doesn't treat that label as private, so it ${mcpReadability}${input.repo ? ' and can be pushed to git' : ''}. Should I add visibility: private to it?`
      : `${input.pages} page(s) are labelled with a privacy value gbrain doesn't recognize (${shown.join(', ')}${more}), so they are readable over MCP${input.repo ? ' and can be pushed to git' : ''}. Should I add visibility: private to the ones that should stay private?`;
  } else {
    const subject = input.slug
      ? `Page ${input.slug} has ${shown.join(' and ')} and no visibility key`
      : `${input.pages}${input.pages >= SCAN_CAP ? '+' : ''} page(s) written to source ${input.sourceId} during this ${input.run ?? 'run'} carry a privacy label gbrain does not honor and no visibility key: ${shown.join(', ')}${more}`;
    const gitWhy = !input.repo
      ? ''
      : pageKeptOutOfGit || (aliasKeptOutOfGit && !hasUnrecognized)
        ? ', although canonical-git placement still keeps recognized alias values out of git'
        : aliasKeptOutOfGit && hasUnrecognized
          ? `; unrecognized values do not keep ${them} out of git, so those pages can be committed and pushed to the brain's git remote (recognized alias values still stay out of git on canonical-git sources)`
          : `, and the label does not keep ${them} out of git, so ${them} can be committed and pushed to the brain's git remote`;
    const gitUser = canReachGit ? ' and can be pushed to git' : '';
    why = `${subject}. visibility.honor_aliases is off, so gbrain reads no ${keys.join(' or ')} value as private for remote callers: `
      + `every remote caller that can read the source can read ${them} (unless readable_by or a folder rule limits ${them})${gitWhy}. `
      + `To keep ${input.slug ? 'the page' : 'a page'} private, add visibility: private to its frontmatter.`;
    const mcpReadability = input.folderCheckUnknown ? 'may be readable over MCP (unless a folder rule limits it)' : 'is readable over MCP';
    user_message = input.slug
      ? `The page ${input.slug} is labelled ${shown.join(' and ')}, but visibility.honor_aliases is off so gbrain doesn't treat that label as private for remote callers, so it ${mcpReadability}${gitUser}. Should I add visibility: private to it?`
      : `${input.pages} page(s) carry a privacy label gbrain doesn't treat as private while visibility.honor_aliases is off (${shown.join(', ')}${more}), so they are readable over MCP${gitUser}. Should I add visibility: private to the ones that should stay private?`;
  }

  const fix: Action = {
    ask_user: true, consent: [], actor: 'agent', requires_exclusive: false, user_message,
    why: canReachGit
      ? 'Adding visibility: private makes the page private to remote callers and keeps it out of git on canonical-git sources; it narrows who can read the page, so ask first.'
      : 'Adding visibility: private makes the page private to remote callers; it narrows who can read the page, so ask first.',
    verify: input.slug
      ? { argv: ['gbrain', 'get', input.slug, '--source', input.sourceId], mcp: { tool: 'get_page', arguments: { slug: input.slug, source_id: input.sourceId } } }
      : { argv: ['gbrain', 'doctor', '--only', PRIVACY_LABEL_IGNORED, '--json'] },
    docs: 'docs/guides/access-designations.md#unrecognized-label-values',
  };
  return { code: PRIVACY_LABEL_IGNORED, kind: 'safety', why, user_message, fix };
}

/** Tally ignored labels over pages (each page counted once per key and value). */
export function tallyIgnoredLabels(pages: Iterable<IgnoredPrivacyLabel[]>): { labels: IgnoredLabelCount[]; pages: number } {
  const counts = new Map<string, IgnoredLabelCount>();
  let total = 0;
  for (const labels of pages) {
    if (!labels.length) continue;
    total++;
    for (const l of labels) {
      const id = `${l.key}\u0000${l.value}`;
      const hit = counts.get(id);
      if (hit) hit.pages++;
      else counts.set(id, { ...l, pages: 1 });
    }
  }
  return { labels: [...counts.values()], pages: total };
}

/**
 * A bulk run's one notice over the pages it stored in `sourceId`: by slug (`slugs`, the run's own list) or, when the run
 * keeps no list (a managed sync), the source's pages updated since the run started (`since`, a database timestamp).
 * Only pages that carry a label key are read (the GIN prefilter), at most SCAN_CAP of them; null when there are none or
 * the read fails, so the notice never fails a run.
 */
export async function ignoredPrivacyLabelRunNotice(engine: Pick<BrainEngine, 'getSource' | 'getConfig' | 'readIgnoredPrivacyLabelPages'>, sourceId: string,
  scope: { slugs: readonly string[] } | { since: string }, run: 'import' | 'sync'): Promise<Notice | null> {
  if ('slugs' in scope && !scope.slugs.length) return null;
  try {
    const honorAliases = await readHonorAliases(engine as BrainEngine, { timeoutMs: NOTICE_READ_TIMEOUT_MS });
    const rows = await engine.readIgnoredPrivacyLabelPages(sourceId, scope, { honorAliases });
    const tally = tallyIgnoredLabels(rows.map(row => ignoredPrivacyLabels(row, { honorAliases })));
    if (!tally.pages) return null;
    const repoMode = await sourceRepoMode(engine, sourceId);
    return ignoredPrivacyLabelNotice({ ...tally, repo: repoMode.hasRepo, canonicalGit: repoMode.canonicalGit, sourceId, run, honorAliases });
  } catch {
    return null;
  }
}

/**
 * put_page: one notice when the page it stored carries ignored labels, then the write's own result. Reads the committed
 * page back (the stored frontmatter decides, not the request), or parses the request while the write is still pending.
 * Skips content with no label line, pages restricted by `readable_by` or a folder rule, and never throws (except
 * engine capability refusals).
 */
export async function withIgnoredPrivacyLabelNotice<R>(ctx: Pick<OperationContext, 'engine' | 'emitNotice'>, sourceId: string,
  params: Record<string, unknown>, result: R): Promise<R> {
  const content = params.content;
  if (!ctx.emitNotice || typeof content !== 'string' || !LABEL_LINE_RE.test(content)) return result;
  try {
    const written = (result ?? {}) as Record<string, unknown>;
    const stored = typeof written.slug === 'string' ? written.slug : String(params.slug);
    const committed = written.status === 'created_or_updated' || written.status === 'skipped';
    const honorAliases = await readHonorAliases(ctx.engine, { timeoutMs: NOTICE_READ_TIMEOUT_MS });
    const page = committed ? await ctx.engine.readLivePageFrontmatter(sourceId, stored, { timeoutMs: NOTICE_READ_TIMEOUT_MS }) : null;
    const target = page ?? parseMarkdown(content, `${stored}.md`);
    const allLabels = ignoredPrivacyLabels(target, { honorAliases, includeRestricted: true });
    if (!allLabels.length) return result;
    let folderRestricted = false;
    let folderCheckUnknown = false;
    if (typeof ctx.engine.isFolderRestricted === 'function') {
      try {
        folderRestricted = await ctx.engine.isFolderRestricted(sourceId, stored, { timeoutMs: NOTICE_READ_TIMEOUT_MS });
      // silent-read-ok: advisory privacy notice falls back to cautious warning when bounded folder check fails
      } catch (err) {
        rethrowCapabilityRefusal(err);
        folderRestricted = false;
        folderCheckUnknown = true;
      }
    }
    const restricted = folderRestricted || hasReaders(target.frontmatter);
    const repoMode = await sourceRepoMode(ctx.engine, sourceId);
    if (restricted) {
      if (!repoMode.hasRepo) return result;
      // Canonical-git placement is per-page: any recognized privacy alias keeps the entire page database-only.
      if (repoMode.canonicalGit && isPrivacyDerivationPrivate(target)) return result;
      ctx.emitNotice(ignoredPrivacyLabelNotice({
        labels: allLabels.map(l => ({ ...l, pages: 1 })),
        pages: 1,
        repo: true,
        canonicalGit: repoMode.canonicalGit,
        sourceId,
        slug: stored,
        honorAliases,
        restrictedRemoteOnly: true,
      }));
      return result;
    }
    ctx.emitNotice(ignoredPrivacyLabelNotice({
      labels: allLabels.map(l => ({ ...l, pages: 1 })),
      pages: 1,
      repo: repoMode.hasRepo,
      canonicalGit: repoMode.canonicalGit,
      sourceId,
      slug: stored,
      honorAliases,
      ...(folderCheckUnknown ? { folderCheckUnknown: true } : {}),
    }));
  } catch (err) {
    // An engine that cannot read the page back says so; any other failure never fails a write.
    rethrowCapabilityRefusal(err);
  }
  return result;
}
