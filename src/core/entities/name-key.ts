/**
 * GST-7207: the key a fact is saved under when its entity has no page yet, and the reads that belong to it.
 *
 * `fallbackSlugify` drops characters, so different names share a key: `dana-example.md` and "Dana Example, MD" are both
 * `dana-example-md`, and `C++`, `C#` and `C` are all `c`. A fact saved under a shared key then shows up on, or moves to,
 * a page its name did not mean. Two kinds of name keep what sets them apart: a markdown file name without a folder keeps
 * its extension (`dana-example.md`), and a `+` or a `#` that ends a word is written out (name-signs.ts). Every other name
 * keeps the key it has always had. The table both engines follow is test/fixtures/entity-name-keys.json.
 *
 * Facts saved before keep `oldKey`, so whatever compares keys takes both: a reader (nothing found before goes missing), a
 * withdrawal or a purge (a forgotten claim does not come back under the new key), `replaces`, and the page-privacy gate
 * with its access rules (`nameKeyPagesSql`, `factKeyRuledSql`).
 */
import type { BrainEngine } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { isOpPageSlug } from '../page-slug-grammar.ts';
import { isMissingSchemaObject, normalizeSlug } from '../utils.ts';
import { isSignedName, keyToName, slugWithSigns, withoutSigns } from './name-signs.ts';
import { fallbackSlugify, isMarkdownFileName, resolveEntitySlugWithSource, sameEntityName, type EntityResolveOpts, type ResolveResult } from './resolve.ts';

/** A reference to a file in a folder names the page that file holds. */
const withoutPathExtension = (name: string): string => /\S\/\S*\.mdx?$/i.test(name) ? name.replace(/\.mdx?$/i, '') : name;

/** The key a name had before, from the key it has now. The page-privacy conditions do the same in SQL (oldKeySql, basename-dirs.ts). */
const markersRemoved = (key: string): string => withoutSigns(key).replace(/\.(mdx?)$/, '-$1');

/** `./notes.md` and `/notes.md` name the file `notes.md`. Any other text stays as given: `/notes` is the page at that address. */
export const fileNameWithoutDotSlash = (raw: string): string => raw.trim().replace(/^(?:\.?\/)+(?=[^\s/]+\.mdx?$)/i, '');

/**
 * The key of an entity with no page. Null when the name holds no letter or number. A key is its own key.
 * A name takes a new key only when removing its markers gives exactly the key it had before, so whoever holds the key can
 * always tell what the old one was. A file name also has to be spelled as its key is: `chloe-notes.md` could not tell the
 * pages `chloë-notes` and `chloe-notes` apart. Any other name keeps the old key, and so does a reference with a folder.
 */
export function nameKey(raw: string): string | null {
  const name = keyToName(raw.trim().replace(/^(?:\.?\/)+/, ''));
  if (name.includes('/')) return fallbackSlugify(withoutPathExtension(name));
  const before = fallbackSlugify(name);
  const extension = isMarkdownFileName(name) ? /\.mdx?$/i.exec(name)![0].toLowerCase() : '';
  const base = extension ? name.slice(0, -extension.length) : name;
  const slug = (part: string) => fallbackSlugify(part) ?? '';
  if (extension && slug(base) !== normalizeSlug(base)) return before;
  const key = (isSignedName(base) ? slugWithSigns(base, slug) : slug(base)) + extension;
  return isOpPageSlug(key) && markersRemoved(key) === before ? key : before;
}

/** The key a name now saved under `key` had before GST-7207, when that was another one. */
export function oldKey(key: string | null | undefined): string | null {
  return key && !key.includes('/') && nameKey(key) === key && fallbackSlugify(keyToName(key)) !== key ? markersRemoved(key) : null;
}

/** The keys a reader of `raw` takes besides the ones its resolved slug gives; empty for a name that is neither a file name nor signed. */
export function namedKeys(raw: string | null | undefined): string[] {
  const name = raw?.trim().replace(/^(?:\.?\/)+/, '');
  const key = name && !name.includes('/') && (isMarkdownFileName(name) || isSignedName(name)) ? nameKey(name) : null;
  return key ? [key] : [];
}

/** A one-word file name's key cannot tell `CLAUDE.md` from `claude.md`, so its facts never move to a page by themselves. */
export const isOneWordFileKey = (key: string): boolean => isMarkdownFileName(key) && !key.includes('-');

/** The title and aliases of the live page at `slug`; null when no live page is there. */
async function pageNames(engine: BrainEngine, sourceId: string, slug: string): Promise<string[] | null> {
  const page = await engine.readPageSnapshot(slug, { sourceId });
  if (!page) return null;
  const aliases = await engine.readEntityAliasRows(sourceId, [slug]).catch(err => {
    rethrowCapabilityRefusal(err);
    if (isMissingSchemaObject(err, 'table', 'page_aliases')) return [];
    throw err;
  });
  return [page.page.title ?? '', ...aliases.map(a => a.alias_norm)].filter(Boolean);
}

const isNamed = (names: string[], raw: string): boolean =>
  names.some(name => isMarkdownFileName(raw) ? normalizeSlug(name) === normalizeSlug(raw) : sameEntityName(raw, name, '', true));

/** The page at the bare slug `key` when a name without a folder only happens to share it ("guide md" and a meeting at `guide-md`), else null. */
export async function pageSharingKey(engine: BrainEngine, sourceId: string, raw: string, key: string): Promise<string | null> {
  const name = fileNameWithoutDotSlash(raw);
  if (key.includes('/') || name.includes('/') || name === key) return null;
  const names = await pageNames(engine, sourceId, key);
  return names && !isNamed(names, name) ? key : null;
}

/** resolveEntitySlugWithSource for a writer: the page the name means, else the key its fact is saved under (`fallback_slugify`). */
export async function resolveNameForSave(engine: BrainEngine, sourceId: string, given: string, opts?: EntityResolveOpts): Promise<ResolveResult | null> {
  const raw = fileNameWithoutDotSlash(given);
  const name = keyToName(raw);
  const signed = !name.includes('/') && isSignedName(name);
  const forSave = { ...opts, forSave: true };
  const found = signed || isMarkdownFileName(name) ? await resolveEntitySlugWithSource(engine, sourceId, raw, forSave)
    : await resolveEntitySlugWithSource(engine, sourceId, raw, ...(opts ? [opts] : []));
  // "Acme C" is not the page "Acme C++": a page found by a likeness of names must also agree on the signs.
  if (!signed && found?.source === 'fuzzy_match') return await resolveEntitySlugWithSource(engine, sourceId, raw, forSave);
  if (found?.source !== 'fallback_slugify') return found;
  const key = namedKeys(name)[0];
  if (!key || (isMarkdownFileName(name) && isNamed(await pageNames(engine, sourceId, found.slug) ?? [], name))) return found;
  return { slug: key, source: 'fallback_slugify' };
}

/** resolveNameForSave, or null when an unrelated page sits at the key: the caller then saves the fact with no entity instead of on that page. */
export async function resolveEntityForSave(engine: BrainEngine, sourceId: string, raw: string, opts?: EntityResolveOpts): Promise<ResolveResult | null> {
  const found = await resolveNameForSave(engine, sourceId, raw, opts);
  return found?.source === 'fallback_slugify' && await pageSharingKey(engine, sourceId, raw, found.slug) ? null : found;
}

/**
 * Where else a reader of the name `raw` looks besides the page it resolves to: the key the name saves under, and for a
 * signed name the page a save of it picks. A reader takes `C++` for `c` first, so it still finds what was saved before.
 */
export async function savedNameSlugs(engine: BrainEngine, sourceId: string, raw: string | null | undefined, opts: { excludePrivate?: boolean } = {}): Promise<string[]> {
  const keys = namedKeys(raw);
  if (!keys.length || !isSignedName(raw!)) return keys;
  const page = await resolveNameForSave(engine, sourceId, raw!, { excludePrivate: opts.excludePrivate });
  return page && page.source !== 'fallback_slugify' ? [...new Set([...keys, page.slug])] : keys;
}
