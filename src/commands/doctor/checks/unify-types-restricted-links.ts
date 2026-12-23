/**
 * `unify_types_restricted_links`: before #13393, `unify-types` also turned relationship pages that not everyone may
 * read into links, and a link has no readers of its own. This check finds those pages again, among the stored pages and
 * among the Markdown files the purge left behind, and counts the saved links that say the same as one of them. A person
 * may have added such a link on purpose, so nothing is removed.
 *
 * It names restricted pages, so a remote caller gets nothing from it. Read-only and bounded: files are read only when a
 * link the migration could have made exists, and only those without a live page, at most RESTRICTED_LINK_FILE_LIMIT.
 * What could not be read or compared makes the result unknown.
 */
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import type { Check } from '../../doctor.ts';
import { agentFix, checkError } from '../check-fix.ts';
import { boundUnknownDetails } from '../bounded-unknown.ts';
import { connectedEngine, doctorSourceIds, type DoctorContext, type DoctorEntry } from '../context.ts';
import { checkoutOf } from './slug-path-mismatch.ts';
import { walkMarkdownFiles } from '../../extract.ts';
import type { BrainEngine } from '../../../core/engine.ts';
import { rethrowCapabilityRefusal } from '../../../core/engine-capability-refusal.ts';
import { withEngineScope } from '../../../core/engine-scope.ts';
import { listSavedLinksOfTypes, liveSlugsAmong, unarchivedSourceIds } from '../../../core/engine-sql/doctor-restricted-links.ts';
import { collectGitVisibleFiles } from '../../../core/git-visible-files.ts';
import { parseMarkdown } from '../../../core/markdown.ts';
import { isPathContained } from '../../../core/path-confine.ts';
import { loadActivePackForLocalEngine } from '../../../core/schema-pack/best-effort.ts';
import { loadActivePack } from '../../../core/schema-pack/load-active.ts';
import type { PackMappingRule, PackResolverSpec } from '../../../core/schema-pack/manifest-v1.ts';
import { readRestrictedPages } from '../../../core/schema-pack/page-conversion.ts';
import { isDerivationPrivate, withFolderRestricted } from '../../../core/search/private-visibility.ts';
import { resolveSlugForPath } from '../../../core/sync.ts';
import { scannerSourcePath } from '../../../core/write-through.ts';

const NAME = 'unify_types_restricted_links';
const DOCS = 'docs/architecture/pack-upgrade-mechanism.md#links-made-from-restricted-pages';
/** Links and pages one run compares, and files without a live page it reads. */
export const RESTRICTED_LINK_ROW_LIMIT = 20_000;
export const RESTRICTED_LINK_FILE_LIMIT = 5_000;
const LISTED = 50;
const FILE_MAX_BYTES = 1 << 20;
const BATCH = 1_000;

type LinkRule = Extract<PackMappingRule, { kind: 'page_to_link' }>;
interface OldPage { source_id: string; slug: string; type: string; compiled_truth: string; frontmatter: Record<string, unknown> }
interface Finding { source_id: string; from: string; to: string; link_type: string; also_in_page_text: boolean; page: string; page_source: string; page_state: 'live' | 'deleted' | 'file' }

/** The rules a migration on this brain can have used: those of the active pack and of the bundled successor pack. */
async function linkRules(engine: BrainEngine): Promise<LinkRule[]> {
  const packs = [await loadActivePackForLocalEngine(engine, {}), await loadActivePack({ cfg: null, remote: false, perCall: 'gbrain-base-v2' })];
  return packs.flatMap(pack => (pack?.manifest.mapping_rules ?? []).filter((rule): rule is LinkRule => rule.kind === 'page_to_link'));
}

/** The slug the migration read from a page before #13393; unlike today, a `[[wikilink]]` won over an earlier `[text](slug)`. */
function oldSlug(spec: PackResolverSpec, page: OldPage): string | undefined {
  if (spec === 'slug') return page.slug;
  if (spec === 'body_first_link') return (page.compiled_truth.match(/\[\[([^\]|]+)/) ?? page.compiled_truth.match(/\[[^\]]+\]\(([^)]+)\)/))?.[1]?.trim();
  const value = typeof spec === 'object' && 'frontmatter_field' in spec ? page.frontmatter[spec.frontmatter_field] : undefined;
  return typeof value === 'string' ? value.trim() : undefined;
}

const linkKey = (type: string, from: string, to: string) => JSON.stringify([type, from, to]);

/** Saved links of `types` between two live pages that are not private themselves, each with the sources that hold it. `shared`: a page's own text makes the same link. */
async function savedLinks(engine: BrainEngine, types: string[], scope: string[] | undefined) {
  const rows = await withEngineScope(engine, () => listSavedLinksOfTypes(engine.executeRaw.bind(engine), types, scope ?? null, RESTRICTED_LINK_ROW_LIMIT + 1));
  const links = new Map<string, Array<{ source_id: string; shared: boolean }>>();
  for (const row of rows.slice(0, RESTRICTED_LINK_ROW_LIMIT)) {
    const key = linkKey(row.link_type, row.from_slug, row.to_slug);
    links.set(key, [...links.get(key) ?? [], { source_id: row.source_id, shared: row.shared }]);
  }
  return { links, more: rows.length > RESTRICTED_LINK_ROW_LIMIT };
}

/** The restricted page of one of `types` that a file of the checkout holds, or null. A file that is no regular file of the checkout, or too large, is refused. */
async function restrictedPageOf(engine: BrainEngine, sourceId: string, root: string, { file, path, slug }: { file: string; path: string; slug: string }, types: ReadonlySet<string>): Promise<OldPage | null> {
  if (!isPathContained(file, root)) throw new Error('not a file of the checkout');
  const handle = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  let text: string;
  try {
    const stat = fstatSync(handle);
    if (!stat.isFile() || stat.size > FILE_MAX_BYTES) throw new Error('not a file this check reads');
    text = readFileSync(handle, 'utf8');
  } finally {
    closeSync(handle);
  }
  const parsed = parseMarkdown(text, path);
  const type = typeof parsed.frontmatter.type === 'string' ? parsed.frontmatter.type : parsed.type;
  if (!types.has(type)) return null;
  const page = { source_id: sourceId, slug: parsed.slug || slug, type, compiled_truth: parsed.compiled_truth, frontmatter: parsed.frontmatter };
  return isDerivationPrivate(await withFolderRestricted(engine, page)) ? page : null;
}

export async function checkUnifyTypesRestrictedLinks(ctx: DoctorContext): Promise<Check> {
  const engine = connectedEngine(ctx);
  const rules = await linkRules(engine);
  const { links, more } = await savedLinks(engine, [...new Set(rules.map(rule => rule.link_type))], doctorSourceIds(ctx));
  const nothing = (message: string, details: Record<string, unknown> = {}): Check => ({ name: 'unify_types_restricted_links', status: 'ok', message, details: { count: 0, ...details, docs: DOCS } });
  if (!links.size) return nothing('No saved link has a type and form that unify-types could have made.');

  const types = [...new Set(rules.map(rule => rule.from_type))];
  const found = new Map<string, Finding>();
  const compare = (page: OldPage, state: Finding['page_state']) => {
    for (const rule of rules) {
      if (rule.from_type !== page.type) continue;
      const from = oldSlug(rule.source_slug_from, page), to = oldSlug(rule.target_slug_from, page);
      if (!from || !to) continue;
      // Links were written in `default` whatever source the page was in.
      for (const { source_id, shared } of links.get(linkKey(rule.link_type, from, to)) ?? []) {
        if (source_id !== 'default' && source_id !== page.source_id) continue;
        const key = `${source_id} ${linkKey(rule.link_type, from, to)}`;
        if (!found.has(key)) found.set(key, { source_id, from, to, link_type: rule.link_type, also_in_page_text: shared, page: page.slug, page_source: page.source_id, page_state: state });
      }
    }
  };

  const stored = await readRestrictedPages(engine, types, RESTRICTED_LINK_ROW_LIMIT + 1);
  let notCompared = 0;
  for (const page of stored.slice(0, RESTRICTED_LINK_ROW_LIMIT)) {
    if (page.compiled_truth === null || page.frontmatter === null) notCompared++;
    compare({ ...page, compiled_truth: page.compiled_truth ?? '', frontmatter: page.frontmatter ?? {} }, page.deleted ? 'deleted' : 'live');
  }

  let filesRead = 0, stopped = more || stored.length > RESTRICTED_LINK_ROW_LIMIT;
  const late = () => filesRead >= RESTRICTED_LINK_FILE_LIMIT || (ctx.entryDeadlineAt !== undefined && Date.now() >= ctx.entryDeadlineAt);
  const noCheckout: string[] = [];
  const typeSet = new Set(types);
  const raw = engine.executeRaw.bind(engine);
  scan: for (const id of await unarchivedSourceIds(raw)) {
    if (late()) { stopped = true; break; }
    const checkout = await checkoutOf(engine, id);
    if (!checkout) { noCheckout.push(id); continue; }
    const paths = collectGitVisibleFiles(checkout.root, path => /\.mdx?$/i.test(path)) ?? walkMarkdownFiles(checkout.root).map(file => file.path);
    for (let i = 0; i < paths.length; i += BATCH) {
      if (late()) { stopped = true; break scan; }
      const batch = paths.slice(i, i + BATCH).map(file => {
        const path = scannerSourcePath(checkout.root, file, checkout.mode);
        return { file, path, slug: resolveSlugForPath(path) };
      });
      const live = await liveSlugsAmong(raw, id, batch.map(file => file.slug));
      for (const file of batch.filter(({ slug }) => !live.has(slug))) {
        if (late()) { stopped = true; break scan; }
        try {
          const page = await restrictedPageOf(engine, id, checkout.root, file, typeSet);
          filesRead++;
          if (page) compare(page, 'file');
        } catch (error) {
          rethrowCapabilityRefusal(error);
          notCompared++;
        }
      }
    }
  }

  const findings = [...found.values()].sort((a, b) => Number(a.also_in_page_text) - Number(b.also_in_page_text));
  const listed = findings.slice(0, LISTED);
  const details = { count: findings.length, files_read: filesRead, not_compared: notCompared, sources_without_checkout: noCheckout, docs: DOCS, ...(listed.length ? { links: listed, listed: listed.length } : {}) };
  const partial = stopped || notCompared > 0;
  const unseen = `${stopped ? 'The check stopped before it had compared everything. ' : ''}${notCompared ? `${notCompared} page(s) or file(s) could not be read and compared. ` : ''}`;
  if (findings.length) {
    const first = findings[0]!;
    return { name: NAME, status: 'warn', details: { ...details, ...(partial ? { exact: false } : {}) },
      message: `${findings.length}${partial ? ' or more' : ''} saved link(s) say the same as a page that not everyone may read, most likely because unify-types made them from it before gbrain kept such pages. Everyone who may read the two linked pages sees the link. ${unseen}`
        + `For example ${first.source_id}: ${first.from} ${first.link_type} ${first.to}, from ${first.page_source}:${first.page}. details.links lists ${listed.length === findings.length ? 'all of them' : `the first ${listed.length}`}. Keep the ones you added on purpose; ${DOCS} says how to remove the others.`,
      // `gbrain unlink` also removes the same link written in a page's own text, so it is offered only when there is none.
      ...(first.also_in_page_text ? { fix_unavailable_reason: 'operator_judgement' as const }
        : { fix: agentFix(['gbrain', 'unlink', first.from, first.to, '--link-type', first.link_type, '--link-source', 'manual', '--source', first.source_id],
          'Removes the first link in details.links. The page it came from is not changed. Ask the user first: a person may have added the link on purpose.', NAME, { ask_user: true, docs: DOCS }) }) };
  }
  if (partial) return { name: NAME, status: 'warn', details: { ...details, ...boundUnknownDetails(stopped ? 'files' : 'unreadable') }, fix_unavailable_reason: 'operator_judgement',
    message: `Unknown: ${unseen}It found no link made from a restricted page so far.` };
  return nothing(`No saved link says the same as a page that not everyone may read (${filesRead} file(s) without a page read${noCheckout.length ? `; ${noCheckout.length} source(s) have no checkout on this host, so only their stored pages were compared` : ''}).`, details);
}

async function runUnifyTypesRestrictedLinks(ctx: DoctorContext): Promise<Check[]> {
  if (ctx.remote) return [];
  const checks: Check[] = [];
  try {
    checks.push(await checkUnifyTypesRestrictedLinks(ctx));
  } catch (error) {
    checks.push(checkError(NAME, 'compare saved links with restricted pages', error, { details: { count: 'unknown', docs: DOCS } }));
  }
  return checks;
}

export const unifyTypesRestrictedLinksEntry: DoctorEntry = {
  name: 'unify_types_restricted_links',
  emits: ['unify_types_restricted_links'],
  run: runUnifyTypesRestrictedLinks,
};
