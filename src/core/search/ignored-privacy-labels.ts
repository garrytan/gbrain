/**
 * GST-2462: privacy labels gbrain does not read. A page with no `visibility` is private by an alias only when
 * `access` or `confidentiality` holds one of the values in PRIVACY_ALIASES. Any other value is ignored: the page
 * reads like an unlabelled page to remote callers, and git placement (declaredDatabaseOnly) does not keep it out of
 * the brain's git remote. Writers stamp these keys with their own words (`access: personal`), so this module
 * finds such pages and says so. It changes no read: the alias lists and `visibility.honor_aliases` stay as they are.
 *
 * A page is reported when it has no `visibility`, no recognized alias value on either key, no other rule that makes
 * it private by default (pinned questions, atoms, synthesized concepts, life-chronicle events, pages whose privacy
 * follows a declared origin), and a non-empty value on `access` or `confidentiality`. ignoredPrivacyLabels and
 * ignoredPrivacyLabelSql are the TypeScript and SQL forms of that rule.
 */
import type { BrainEngine } from '../engine.ts';
import type { Action, Notice } from '../agent-output.ts';
import type { OperationContext } from '../ops/contract.ts';
import { parseMarkdown } from '../markdown.ts';
import { edgeTrimSql } from '../edge-whitespace.ts';
import { isPrivacyDerivationPrivate, PRIVACY_ALIASES, privacyAliasSql } from './private-visibility.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';

export const PRIVACY_LABEL_IGNORED = 'privacy_label_ignored';
export const PRIVACY_LABEL_KEYS: readonly string[] = Object.keys(PRIVACY_ALIASES);
const PLAINLY_PRIVATE_WORDS = 'private|confidential|secret|restricted|personal|health|therapy|sensitive|classified|privileged|medical|pii|do[-_\\s]*not[-_\\s]*share|owner[-_\\s]*only';
/**
 * A value whose plain meaning is private: the doctor check warns on these and reports the rest as information. A word
 * counts on its own or with a plain ending ("secrets", "healthcare", "privateNotes"), not inside another word ("secretary",
 * "unrestricted") and not after a negation ("non-confidential", "not private").
 */
export const PLAINLY_PRIVATE_RE = new RegExp(`(?<![a-z])(?<!\\b(?:non|not|un|no)[-_\\s]*)(?:${PLAINLY_PRIVATE_WORDS})(?:s|es|ly|care)?(?![a-z])`, 'i');
export const plainlyPrivate = (value: string): boolean => PLAINLY_PRIVATE_RE.test(value.replace(/([a-z])([A-Z])/g, '$1 $2'));
const DISPLAY_CHARS = 80;
const NOTICE_VALUES = 5;
/** Pages a bulk run's notice or the doctor check reads at most. */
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

/** The `access` / `confidentiality` values gbrain ignores on this page; empty when none is ignored. */
export function ignoredPrivacyLabels(page: { type?: string | null; frontmatter?: unknown }): IgnoredPrivacyLabel[] {
  const fm = typeof page.frontmatter === 'object' && page.frontmatter !== null && !Array.isArray(page.frontmatter)
    ? page.frontmatter as Record<string, unknown> : null;
  if (!fm || fm.visibility != null || isPrivacyDerivationPrivate(page)) return [];
  if (fm.derived_from != null || fm.source_slug != null) return [];
  if (page.type === 'event' && typeof fm.captured_via === 'string' && fm.captured_via.startsWith('life-chronicle:')) return [];
  return PRIVACY_LABEL_KEYS.flatMap(key => {
    const value = labelText(fm[key]);
    return value === null ? [] : [{ key, value }];
  });
}

/**
 * SQL twin of ignoredPrivacyLabels (non-empty) on a page alias, a code-provided literal. `honorAliases: false` (the
 * brain's visibility.honor_aliases is off, so reads honor no alias) also counts the alias values as ignored.
 */
export function ignoredPrivacyLabelSql(p: string, opts: { honorAliases?: boolean } = {}): string {
  const fm = (key: string) => `${p}.frontmatter->>'${key}'`;
  return `(${fm('visibility')} IS NULL${opts.honorAliases === false ? '' : ` AND NOT ${privacyAliasSql(p)}`}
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
  const shown = value.length > DISPLAY_CHARS ? `${value.slice(0, DISPLAY_CHARS)}…` : value;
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
export async function sourceHasRepo(engine: Pick<BrainEngine, 'getSource' | 'getConfig'>, sourceId: string): Promise<boolean> {
  try {
    // Bounded as the one statement it replaced was: the source read ends on the server after NOTICE_READ_TIMEOUT_MS, and so is the config read.
    const source = await engine.getSource(sourceId, { timeoutMs: NOTICE_READ_TIMEOUT_MS });
    if (!source) return false;
    let config: Record<string, unknown> | null;
    try { config = typeof source.config === 'string' ? JSON.parse(source.config) as Record<string, unknown> : source.config as Record<string, unknown> | null; } catch { config = null; }
    if ((source.local_path ?? '') !== '' || config?.canonical === 'git') return true;
    if (sourceId !== 'default') return false;
    const repoPath = await engine.getConfig('sync.repo_path', { timeoutMs: NOTICE_READ_TIMEOUT_MS });
    return (repoPath ?? '') !== '';
  } catch {
    return true;
  }
}

/**
 * The one notice for a write that stored ignored labels: a single page (`slug`) or a bulk run (counts by value, never
 * slugs). It names each key and value, says what remote callers see and (with a repo) that git does not hold the page
 * back, and asks to add `visibility: private`. It quotes no page content.
 */
export function ignoredPrivacyLabelNotice(input: { labels: IgnoredLabelCount[]; pages: number; repo: boolean; sourceId: string; slug?: string; run?: 'import' | 'sync' }): Notice {
  const sorted = [...input.labels].sort((a, b) => b.pages - a.pages || a.key.localeCompare(b.key) || a.value.localeCompare(b.value));
  const shown = sorted.slice(0, NOTICE_VALUES).map(l => `${l.key}: ${displayLabelValue(l.value)}${input.slug ? '' : ` (${l.pages} page${l.pages === 1 ? '' : 's'})`}`);
  const more = sorted.length > NOTICE_VALUES ? `, and ${sorted.length - NOTICE_VALUES} more value(s)` : '';
  const keys = [...new Set(sorted.map(l => l.key))];
  const known = keys.map(key => `${key} as private only when it is ${recognized(key)}`).join(', and ');
  const subject = input.slug
    ? `Page ${input.slug} has ${shown.join(' and ')} and no visibility key`
    : `${input.pages}${input.pages >= SCAN_CAP ? '+' : ''} page(s) written to source ${input.sourceId} during this ${input.run ?? 'run'} carry a privacy label gbrain does not recognize and no visibility key: ${shown.join(', ')}${more}`;
  const them = input.slug ? 'it' : 'them';
  const why = `${subject}. gbrain reads ${known}; it ignores any other value, so the label does not make ${input.slug ? 'the page' : 'these pages'} private: `
    + `every remote caller that can read the source can read ${them} (unless readable_by or a folder rule limits ${them})`
    + (input.repo ? `, and the label does not keep ${them} out of git, so ${them} can be committed and pushed to the brain's git remote` : '')
    + `. To keep ${input.slug ? 'the page' : 'a page'} private, add visibility: private to its frontmatter.`;
  const user_message = input.slug
    ? `The page ${input.slug} is labelled ${shown.join(' and ')}, but gbrain doesn't treat that label as private, so it is readable over MCP${input.repo ? ' and can be pushed to git' : ''}. Should I add visibility: private to it?`
    : `${input.pages} page(s) are labelled with a privacy value gbrain doesn't recognize (${shown.join(', ')}${more}), so they are readable over MCP${input.repo ? ' and can be pushed to git' : ''}. Should I add visibility: private to the ones that should stay private?`;
  const fix: Action = {
    ask_user: true, consent: [], actor: 'agent', requires_exclusive: false, user_message,
    why: 'Adding visibility: private makes the page private to remote callers and keeps it out of git; it narrows who can read the page, so ask first.',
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
    const rows = await engine.readIgnoredPrivacyLabelPages(sourceId, scope);
    const tally = tallyIgnoredLabels(rows.map(row => ignoredPrivacyLabels(row)));
    if (!tally.pages) return null;
    return ignoredPrivacyLabelNotice({ ...tally, repo: await sourceHasRepo(engine, sourceId), sourceId, run });
  } catch {
    return null;
  }
}

/**
 * put_page: one notice when the page it stored carries ignored labels, then the write's own result. Reads the committed
 * page back (the stored frontmatter decides, not the request), or parses the request while the write is still pending.
 * Skips content with no label line, and never throws.
 */
export async function withIgnoredPrivacyLabelNotice<R>(ctx: Pick<OperationContext, 'engine' | 'emitNotice'>, sourceId: string,
  params: Record<string, unknown>, result: R): Promise<R> {
  const content = params.content;
  if (!ctx.emitNotice || typeof content !== 'string' || !LABEL_LINE_RE.test(content)) return result;
  try {
    const written = (result ?? {}) as Record<string, unknown>;
    const stored = typeof written.slug === 'string' ? written.slug : String(params.slug);
    const committed = written.status === 'created_or_updated' || written.status === 'skipped';
    const page = committed ? await ctx.engine.readLivePageFrontmatter(sourceId, stored, { timeoutMs: NOTICE_READ_TIMEOUT_MS }) : null;
    const labels = ignoredPrivacyLabels(page ?? parseMarkdown(content, `${stored}.md`));
    if (labels.length) ctx.emitNotice(ignoredPrivacyLabelNotice({ labels: labels.map(l => ({ ...l, pages: 1 })), pages: 1,
      repo: await sourceHasRepo(ctx.engine, sourceId), sourceId, slug: stored }));
  } catch (err) {
    // An engine that cannot read the page back says so; any other failure never fails a write.
    rethrowCapabilityRefusal(err);
  }
  return result;
}
