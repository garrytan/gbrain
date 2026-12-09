import type { BrainEngine } from './engine.ts';
import type { Page } from './types.ts';
import { TIMELINE_LINE_RE } from './timeline-citations.ts';
import { findTimelineSourceDelimiter } from './link-extraction.ts';
import { protectedRegions } from './fence-scan.ts';
import { PROTECTED_PAIRS } from './remote-body.ts';
import { comparableFrontmatter, parseMarkdown } from './markdown.ts';
import { inlineExportMarkdown } from './export-snapshot.ts';

/** The read and save paths use the same dated-bullet and indented-detail boundaries. */
function sourceBlocks(body: string): Array<{ source: string; text: string }> {
  const blocks: Array<{ source: string; text: string }> = [];
  const { regions, truncatedAt } = protectedRegions(body, PROTECTED_PAIRS);
  let offset = 0;
  for (const line of body.split('\n')) {
    const protectedLine = (truncatedAt >= 0 && offset >= truncatedAt) || regions.some(region => offset >= region.start && offset < region.end);
    offset += line.length + 1;
    const bullet = protectedLine ? null : TIMELINE_LINE_RE.exec(line);
    const at = bullet?.[2]?.includes('|') ? findTimelineSourceDelimiter(bullet[3]!) : -1;
    const source = at >= 0 ? bullet![3]!.slice(0, at).trim() : '';
    const prior = blocks.at(-1);
    if (!protectedLine && !bullet && prior?.source && /^\s+\S/.test(line)) prior.text += `\n${line}`;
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
