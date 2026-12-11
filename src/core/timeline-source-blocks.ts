import type { BrainEngine } from './engine.ts';
import type { Page } from './types.ts';
import { TIMELINE_LINE_RE, TIMELINE_LINE_RE_CN } from './timeline-citations.ts';
import { findTimelineSourceDelimiter } from './link-extraction.ts';
import { protectedRegions } from './fence-scan.ts';
import { PROTECTED_PAIRS } from './remote-body.ts';
import { comparableFrontmatter, parseMarkdown } from './markdown.ts';
import { inlineExportMarkdown } from './export-snapshot.ts';
import { isMaterializedMarkerLine } from './timeline-marker.ts';

/** The read and save paths use the same dated-bullet and indented-detail boundaries. */
export function sourceBlocks(body: string): Array<{ source: string; text: string }> {
  const blocks: Array<{ source: string; text: string }> = [];
  const { regions, truncatedAt } = protectedRegions(body, PROTECTED_PAIRS);
  let offset = 0;
  for (const line of body.split('\n')) {
    const protectedLine = (truncatedAt >= 0 && offset >= truncatedAt) || regions.some(region => offset >= region.start && offset < region.end);
    offset += line.length + 1;
    const en = protectedLine ? null : TIMELINE_LINE_RE.exec(line);
    const cn = protectedLine || en ? null : TIMELINE_LINE_RE_CN.exec(line);
    const bullet = en ?? cn;
    const at = en ? (en[2]!.includes('|') ? findTimelineSourceDelimiter(en[3]!) : -1)
      : cn ? (cn[4]!.includes('|') ? findTimelineSourceDelimiter(cn[5]!) : -1) : -1;
    const source = at >= 0 ? (en ? en[3]! : cn![5]!).slice(0, at).trim() : '';
    const prior = blocks.at(-1);
    if (!protectedLine && !bullet && prior?.source && /^\s+\S/.test(line)) prior.text += `\n${line}`;
    // A materialized marker line stands directly above its bullet and belongs to that bullet's block, so a cited
    // bullet the reader cannot see hides its marker with it (the hash digests the hidden date, slug and summary).
    else if (source && prior && !prior.source && isMaterializedMarkerLine(prior.text)) { prior.source = source; prior.text += `\n${line}`; }
    else blocks.push({ source, text: line });
  }
  return blocks;
}

/** Resolve each source once, under the caller's own visibility policy. */
async function hiddenBlocks(engine: BrainEngine, sourceId: string, body: string, hidden: (slug: string) => Promise<boolean>) {
  const seen = new Map<string, boolean>();
  const blocks = sourceBlocks(body);
  for (const block of blocks) {
    if (block.source && !seen.has(block.source)) seen.set(block.source, await hidden(await engine.resolveSlugWithAlias(block.source, sourceId)));
  }
  return blocks.map(block => ({ ...block, hidden: seen.get(block.source) === true }));
}

export async function filterSourceBlocks(engine: BrainEngine, sourceId: string, body: string, hidden: (slug: string) => Promise<boolean>): Promise<string> {
  if (!body.includes('|')) return body;
  return (await hiddenBlocks(engine, sourceId, body, hidden)).filter(block => !block.hidden).map(block => block.text).join('\n');
}

/** C3-5: the UTF-8 byte ranges of `body` that hold a citation block `hidden` hides (offsets relative to `body`). */
export async function hiddenBlockRanges(engine: BrainEngine, sourceId: string, body: string, hidden: (slug: string) => Promise<boolean>): Promise<Array<{ start: number; end: number }>> {
  if (!body.includes('|')) return [];
  const ranges: Array<{ start: number; end: number }> = [];
  let at = 0;
  for (const block of await hiddenBlocks(engine, sourceId, body, hidden)) {
    const bytes = Buffer.byteLength(block.text, 'utf8');
    if (block.hidden) ranges.push({ start: at, end: at + bytes });
    at += bytes + 1;
  }
  return ranges;
}

/** C3-4: the line numbers of `body` that a citation block `hidden` hides. */
export async function hiddenBlockLines(engine: BrainEngine, sourceId: string, body: string, hidden: (slug: string) => Promise<boolean>): Promise<Set<number>> {
  const lines = new Set<number>();
  if (!body.includes('|')) return lines;
  let at = 0;
  for (const block of await hiddenBlocks(engine, sourceId, body, hidden)) {
    const n = block.text.split('\n').length;
    if (block.hidden) for (let i = 0; i < n; i++) lines.add(at + i);
    at += n;
  }
  return lines;
}

/** Missing or reworded unseen blocks are not a request to delete them. Visible blocks remain caller-owned. */
export async function restoreSourceBlocks(engine: BrainEngine, sourceId: string, slug: string, content: string, existing: Page,
  hidden: (slug: string) => Promise<boolean>): Promise<string> {
  const parsed = parseMarkdown(content, slug);
  let changed = false;
  for (const column of ['compiled_truth', 'timeline'] as const) {
    const blocks = (await hiddenBlocks(engine, sourceId, existing[column] ?? '', hidden)).filter(block => block.hidden);
    const incoming = sourceBlocks(parsed[column] ?? '');
    for (const block of blocks) {
      const present = incoming.findIndex(candidate => candidate.source === block.source && candidate.text === block.text);
      if (present >= 0) { incoming.splice(present, 1); continue; }
      parsed[column] = `${parsed[column] ?? ''}${parsed[column] ? '\n' : ''}${block.text}`;
      changed = true;
    }
  }
  return changed ? inlineExportMarkdown({ page: { ...existing, ...parsed,
    frontmatter: { ...comparableFrontmatter(parsed.frontmatter), ...(parsed.frontmatter.slug !== undefined ? { slug: parsed.frontmatter.slug } : {}) },
    type: parsed.typeExplicit ? parsed.type : existing.type }, tags: parsed.tags }) : content;
}

/** Source names whose citation blocks the current edit view must protect. */
export async function hiddenSourceSlugs(engine: BrainEngine, sourceId: string, bodies: readonly string[], hidden: (slug: string) => Promise<boolean>): Promise<ReadonlySet<string>> {
  const blocks = await hiddenBlocks(engine, sourceId, bodies.join('\n'), hidden);
  return new Set(blocks.filter(block => block.hidden).map(block => block.source));
}
