/**
 * Records what today's GBrain reads from some made-up pages, for the Rust reader to read the same: tests/today.rs compares them, and
 * test/rust-pages-reader.test.ts says when GBrain reads them in another way than recorded. Add a page with its `path` and `text`, then run at the
 * root of the repository:
 *   bun rust-next/stage1-integrated/crates/gbrain-pages/tests/record-today.ts
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { parseMarkdown } from '../../../../../src/core/markdown.ts';
import { prepareProseChunks } from '../../../../../src/core/markdown-chunks.ts';
import { parseAllFactsFencesFor } from '../../../../../src/core/facts-fence.ts';
import { duplicateActiveFenceRows, extractFactsFromFenceText, pageFactDate } from '../../../../../src/core/facts/extract-from-fence.ts';
import { normalizeWeightForStorage, parseTakesFence } from '../../../../../src/core/takes-fence.ts';
import { parseLinksFence } from '../../../../../src/core/links-fence.ts';
import { extractPageLinks, parseTimelineEntries, type SlugResolver } from '../../../../../src/core/link-extraction.ts';
import { ownerPageTrust } from '../../../../../src/core/trust/channel.ts';
import { isNestedSkipMetafile, isSyncable, metafileIsPage, slugifyPath } from '../../../../../src/core/sync.ts';

export const FILE = new URL('today.json', import.meta.url);
interface Recorded { path: string; text: string; today?: unknown }
const day = (d: unknown) => d instanceof Date ? d.toISOString().slice(0, 10) : String(d ?? '');
const same = (_: string, v: unknown) => typeof v === 'string' && /T00:00:00\.000Z$/.test(v) ? v.slice(0, 10) : v;

/**
 * The links to pages that there are. Rust doesn't guess a link's kind from the words around it, so those in the text are all `mentions` here. And
 * it takes a bare `people/alice-example` in the text for no link.
 */
async function links(slug: string, page: ReturnType<typeof parseMarkdown>, all: Set<string>) {
  const resolver: SlugResolver = { resolve: async (name, folders) => {
    const bare = slugifyPath(name.trim());
    const found = [folders ?? ''].flat().map(f => f && !bare.includes('/') ? `${f}/${bare}` : bare);
    return found.find(s => all.has(s)) ?? null;
  } };
  const { candidates } = await extractPageLinks(slug, `${page.compiled_truth}\n${page.timeline}`, page.frontmatter, page.type, resolver);
  const found = candidates.filter(l => !l.targetSourceId && (l.linkSource === 'frontmatter' || l.authoredRef)).map(l => l.linkSource === 'frontmatter'
    ? l.fromSlug === slug ? [l.targetSlug, l.linkType, 'frontmatter'] : [l.fromSlug!, l.originField!, 'frontmatter']
    : [l.targetSlug, 'mentions', 'markdown']);
  const written = parseLinksFence(page.compiled_truth).rows.map(r => [r.to, r.type, r.source, r.validFrom ?? '', r.validUntil ?? '', r.context]);
  const unique = new Set([...written, ...found.filter(l => all.has(l[0]) && l[0] !== slug)].map(l => JSON.stringify(l)));
  return [...unique].sort().map(l => JSON.parse(l));
}

/** Before an import reads the facts it gives a later row whose number is there already the next free one (`renumber` in src/core/fence-repair). */
const numbered = (text: string) => text.replace(/<!--- gbrain:facts:begin -->[^]*?<!--- gbrain:facts:end -->/g, table => {
  const taken = new Set<number>(), row = /^\| *(\d+) *(?=\|)/gm;
  let last = Math.max(0, ...[...table.matchAll(row)].map(m => Number(m[1])));
  return table.replace(row, (cell, n) => {
    if (!taken.has(Number(n))) { taken.add(Number(n)); return cell; }
    return `| ${++last} `;
  });
});

export async function record(pages: Recorded[]): Promise<Recorded[]> {
  const is = (p: Recorded) => isNestedSkipMetafile(p.path) ? metafileIsPage(p.path, p.text, 'typed') : isSyncable(p.path);
  const all = new Set(pages.filter(is).map(p => slugifyPath(p.path)));
  const out: Recorded[] = [];
  for (const { path, text } of pages) {
    if (!is({ path, text })) { out.push({ path, text, today: 'no page' }); continue; }
    const page = parseMarkdown(text, path, { validate: true });
    if (page.errors?.some(e => e.code === 'YAML_PARSE') && !page.warnings?.length) { out.push({ path, text, today: 'held' }); continue; }
    const slug = slugifyPath(path);
    const { facts: read } = parseAllFactsFencesFor(numbered(text), { slug });
    const twice = duplicateActiveFenceRows(read);
    const facts = extractFactsFromFenceText(read.filter(f => !twice.has(f.rowNum)), slug, 's', { pageEffectiveDate: pageFactDate({ slug, frontmatter: page.frontmatter }) });
    const today = {
      slug, type: page.type, title: page.title, trust: ownerPageTrust({ frontmatter: { ...page.frontmatter, type: page.type }, channel: 'sync' }).tier,
      frontmatter: { ...page.frontmatter, ...(page.tags.length ? { tags: page.tags } : {}) },
      truth: page.compiled_truth, timeline: page.timeline,
      passages: (await prepareProseChunks(page, 100_000)).map(c => [c.chunk_source, c.chunk_text]),
      facts: facts.map(f => [f.row_num, f.fact, f.kind, f.visibility, f.confidence, day(f.valid_from), f.entity_slug ?? '']),
      believed: read.filter(f => f.active && !twice.has(f.rowNum)).map(f => f.rowNum),
      takes: parseTakesFence(page.compiled_truth).takes.map(t => [t.rowNum, t.claim, t.kind, t.holder, normalizeWeightForStorage(t.weight).weight, t.active, t.sinceDate ?? '', t.untilDate ?? '']),
      // The database keeps one of two that say the same.
      entries: [...new Map(parseTimelineEntries(`${page.compiled_truth}\n${page.timeline}`)
        .reverse().map(e => [`${e.date} ${e.source} ${e.summary}`, [e.date, e.source ?? '', e.summary, e.detail ?? '']])).values()].reverse(),
      links: await links(slug, page, all),
    };
    out.push({ path, text, today: JSON.parse(JSON.stringify(today), same) });
  }
  return out;
}
export const text = (pages: Recorded[]) => `[\n${pages.map(p => JSON.stringify(p)).join(',\n')}\n]\n`;

if (import.meta.main) writeFileSync(FILE, text(await record(JSON.parse(readFileSync(FILE, 'utf8')))));
