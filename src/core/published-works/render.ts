import { createHash } from 'node:crypto';
import { dump as dumpYaml } from 'js-yaml';
import { connectorRender } from '../connectors/connector-text.ts';
import { replaceOrInsertLinksFence } from '../links-fence.ts';
import { slugifySegment } from '../sync.ts';
import { sanitizeExternalText, sanitizeInlineTitle } from './feed-parse.ts';
import type { LinkedWorkEdges } from './linker.ts';
import type {
  NormalizedWorkItem,
  PublishedWorkOrigin,
  PublishedWorkRole,
  PublishedWorkSubtype,
  TranscriptStatus,
} from './types.ts';

/**
 * Assign a canonical slug ONCE on first sight (Plan §3.1):
 * `media/<subtype>/<YYYY-MM-DD>-<slugified-title>-<short-hash>`.
 */
export function assignPinnedSlug(
  workKey: string,
  subtype: PublishedWorkSubtype,
  publishedAt: string | null,
  title: string,
): { slug: string; relPath: string } {
  const datePart = publishedAt && /^\d{4}-\d{2}-\d{2}$/.test(publishedAt) ? publishedAt : 'undated';
  const titleSlug = slugifySegment(title).slice(0, 60).replace(/-+$/g, '') || 'work';
  const shortHash = createHash('sha256').update(workKey, 'utf8').digest('hex').slice(0, 8);
  const slug = `media/${subtype}/${datePart}-${titleSlug}-${shortHash}`;
  return { slug, relPath: `${slug}.md` };
}

const ATTRIBUTION_LINE_RE = /^\*\*Published:\*\* .*\*\*Role:\*\* /;

/**
 * Rewrites the role and origin on the renderer's own metadata line (`**Published:** … | **Role:** … | **Origin:** …`),
 * the first such line above the first `## ` section, so the body agrees with a role confirmed in frontmatter. Every
 * other byte of the body (Description, Content, Transcript, fences) is returned as it was.
 */
export function updateAttributionLine(body: string, ownerRole: PublishedWorkRole, origin: PublishedWorkOrigin): string {
  const lines = body.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^##\s+/.test(line.trim())) break;
    if (!ATTRIBUTION_LINE_RE.test(line)) continue;
    lines[i] = line
      .replace(/(\*\*Role:\*\* )[A-Za-z_]+/, `$1${ownerRole}`)
      .replace(/(\*\*Origin:\*\* )[A-Za-z_]+/, `$1${origin}`);
    return lines.join('\n');
  }
  return body;
}

export interface RenderPublishedWorkInput {
  item: NormalizedWorkItem;
  slug: string;
  origin: PublishedWorkOrigin;
  ownerRole: PublishedWorkRole;
  links: LinkedWorkEdges;
  transcriptText?: string | null;
  /** Article text the page already holds, kept word for word in place of the item's `body_text`. */
  savedArticle?: string | null;
  /** The timeline the page already holds: dated notes are never the item's. */
  savedTimeline?: string | null;
  /** The links table the page already holds. */
  savedLinks?: string | null;
  ownerTranscriptBlock?: string | null;
  aliasOf?: string | null;
}

export interface RenderedPublishedWork {
  markdown: string;
  transcriptStatus: TranscriptStatus;
}

/** An item's own words as its page shows them. A line that would read as the page's `## Content` heading is escaped. */
export function renderedItemText(item: NormalizedWorkItem): { text: string; description: string } {
  return {
    text: item.body_text ? sanitizeExternalText(item.body_text) : '',
    description: item.description ? sanitizeExternalText(item.description).replace(/^(?=## Content[ \t]*$)/gm, '\\') : '',
  };
}

export function renderPublishedWorkPage(input: RenderPublishedWorkInput): RenderedPublishedWork {
  const { item, slug, origin, ownerRole, links } = input;
  const title = sanitizeInlineTitle(item.title) || item.work_key;
  const transcriptText = input.transcriptText?.trim() ? sanitizeExternalText(input.transcriptText) : null;
  const hasOwnerTranscript = Boolean(input.ownerTranscriptBlock);
  const transcriptStatus: TranscriptStatus = hasOwnerTranscript
    ? 'owner_attached'
    : transcriptText
      ? 'available'
      : 'unavailable';

  const fm: Record<string, unknown> = {
    type: 'media',
    subtype: item.subtype,
    title,
    url: item.display_url,
    ...(item.published_at ? { published_at: item.published_at } : {}),
    visibility: 'world',
    origin,
    owner_role: ownerRole,
    work_key: item.work_key,
    ...(item.source_channel ? { source_channel: sanitizeInlineTitle(item.source_channel) } : {}),
    ...(item.duration ? { duration: sanitizeInlineTitle(item.duration) } : {}),
    transcript_status: transcriptStatus,
    ...(item.tags && item.tags.length > 0 ? { tags: [...new Set(item.tags.map(sanitizeInlineTitle).filter(Boolean))].slice(0, 20) } : {}),
    ...(links.hosted_by.length > 0 ? { hosted_by: links.hosted_by } : {}),
    ...(links.authored_by.length > 0 ? { authored_by: links.authored_by } : {}),
    ...(links.features.length > 0 ? { features: links.features } : {}),
    ...(links.discusses.length > 0 ? { discusses: links.discusses } : {}),
    ...(input.aliasOf ? { related: [input.aliasOf] } : {}),
  };

  const frontmatterYaml = dumpYaml(fm, { lineWidth: -1, noRefs: true, quotingType: '"' }).trimEnd();
  const sections: string[] = [
    `# ${title}`,
    `**Published:** ${item.published_at ?? 'unknown'} | **Role:** ${ownerRole} | **Origin:** ${origin} | **Link:** ${item.display_url}`,
  ];

  const { text, description: desc } = renderedItemText(item);
  if (desc) {
    sections.push(`## Description\n\n${desc}`);
  }

  const body = input.savedArticle ?? text;
  if (body && body !== desc) {
    sections.push(`## Content\n\n${body}`);
  }

  if (hasOwnerTranscript && input.ownerTranscriptBlock) {
    sections.push(`## Transcript (Owner Attached)\n\n${input.ownerTranscriptBlock}`);
  } else if (transcriptText) {
    sections.push(`## Transcript\n\n${transcriptText}`);
  }

  const ownText = sections.join('\n\n');
  const rawMarkdown = `---\n${frontmatterYaml}\n---\n\n${(input.savedLinks ? replaceOrInsertLinksFence(ownText, input.savedLinks) : ownText).trimEnd()}\n${input.savedTimeline?.trim() ? `\n<!-- timeline -->\n\n${input.savedTimeline.trim()}\n` : ''}`;
  const markdown = connectorRender(rawMarkdown, {
    work_key: item.work_key,
    slug,
    url: item.display_url,
  });
  return { markdown, transcriptStatus };
}
