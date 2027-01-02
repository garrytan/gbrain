/** What every engine does with a collector's page before it saves it. */
import { isDeepStrictEqual } from 'node:util';
import { sanitizeForJsonb } from '../batch-rows.ts';
import { parseMarkdown } from '../markdown.ts';
import { COLLECTOR_KIND } from './collector-config.ts';
import { withLabels } from './owner-labels.ts';
import type { CollectorPage } from './saving.ts';

/** gbrain's marks in the text of a service are words, whether or not the collector escaped them: read as marks, `page()` would take what is between them for somebody's. */
export const withoutMarks = (text: string) => sanitizeForJsonb(text).replace(/(<!---\s*gbrain\s*):/gi, '$1\\:');
export const pageWithoutMarks = (markdown: string) => {
  const header = Math.max(0, markdown.indexOf('\n---', 3));
  return sanitizeForJsonb(markdown.slice(0, header)) + withoutMarks(markdown.slice(header));
};

/** Whether the header says that a connector made the page. */
export const isByConnector = ({ ingested_via: via }: Record<string, unknown>) => typeof via === 'string' && via.startsWith('connector:');

/** The page with the lines that name its item in the header, or null when its header can't take them. */
export function withItem(page: CollectorPage, service: string): string | null {
  const parsed = parseMarkdown(page.markdown, page.path);
  const before = parsed.frontmatter;
  const other = (key: string, value?: string) => before[key] !== undefined && before[key] !== value;
  if (!page.markdown.startsWith('---\n') || other('collector_item', page.item) || other('collector_part', page.part) || before.ingested_via != null && !isByConnector(before)) return null;
  const lines = { ...(before.collector_item === undefined ? { collector_item: page.item } : {}), ...(page.part === undefined || before.collector_part !== undefined ? {} : { collector_part: page.part }),
    ...(before.source_kind == null ? { source_kind: service } : {}), ...(before.ingested_via == null ? { ingested_via: `connector:${COLLECTOR_KIND}` } : {}) };
  const markdown = `---\n${Object.entries(lines).map(([key, value]) => `${key}: ${JSON.stringify(value)}\n`).join('')}${page.markdown.slice(4)}`;
  if (!isDeepStrictEqual(parseMarkdown(markdown, page.path), { ...parsed, frontmatter: { ...before, ...lines } })) return null;
  return page.private ? withLabels(markdown, { visibility: 'private' }) : markdown;
}

/** A page whose item is gone at its service: its title and day. What somebody wrote on it is put back when it is saved. */
export const withoutItsItem = <P extends { title: string; frontmatter: Record<string, unknown> }>(page: P, service: string) => ({ ...page, frontmatter: page.frontmatter.date === undefined ? {} : { date: page.frontmatter.date },
  compiled_truth: `# ${page.title}\n\nThis was deleted at ${service}. What was added to this page stays.`, timeline: '' });
