/**
 * archive-day-pages.ts — what the pages of an archived day hold now: which are live, who wrote their text, and whether
 * a message is still on them. archive-openclaw-day.ts decides from it what may be written.
 *
 * A page's text is compared message by message: a page body is a row of blocks that each open with
 * **Speaker** (date time): , so two messages that read alike in one minute count as two, and a message that only
 * begins like another is not taken for it.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { splitBody } from '../markdown.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { LEGACY_AUTHOR_PREFIX } from '../persistence/content-author-schema.ts';
import { readMachineId } from '../persistence/identity.ts';

/** The author of a page the archive wrote and nobody changed since (pages.content_author). */
export const ARCHIVE_AUTHOR = 'cli:transcripts-archive';

/** Where the archive's pages are: a source, and the checkout when git is their parent (a page there can be ahead of its row, or not synced yet). */
export interface PagePlace { sourceId: string; checkout?: string }

export interface DayPage {
  slug: string;
  live: boolean;
  /** When the page was deleted, while its row is still there. */
  deleted?: string;
  /** The database says the archive wrote this text and nobody changed it. */
  ours: boolean;
  /** The database names somebody else as the writer of this text, or a file lacks the archive's header. */
  others: boolean;
  /** The text, or null when it can't be read as one string (a segmented page). */
  body: string | null;
  /** Checkout only: the database holds the same text as the file. */
  synced: boolean;
  /** Checkout only: the file's header says the archive made it. */
  marked?: boolean;
}

/** Which machine this is: files and an OpenClaw are of one machine, while the archive's records can be shared by several. */
export const thisMachine = (): string => createHash('sha256').update(readMachineId() ?? hostname()).digest('hex').slice(0, 16);

/** This checkout on this machine. */
export const checkoutId = (checkout: string | null | undefined): string => thisMachine() + ':' + textSum(checkout ?? '');

const squash = (text: string) => text.replace(/\s+/g, ' ').trim();
const joined = (page: { compiled_truth?: string | null; timeline?: string | null }) => [page.compiled_truth, page.timeline].filter(Boolean).join('\n\n');
/** A rendered body or a file's body as the database stores it. */
export const storedText = (body: string): string => joined(splitBody(body));
/** The fingerprint of a page's text (storedText). */
export const textSum = (text: string): string => createHash('sha256').update(squash(text)).digest('hex').slice(0, 16);

/** These pages as they are now, one for each slug, in order. */
export async function readDayPages(engine: BrainEngine, { sourceId, checkout }: PagePlace, slugs: string[]): Promise<DayPage[]> {
  if (!slugs.length) return [];
  const rows = new Map((await engine.executeRaw<{ slug: string; author: string | null; source_path: string | null; deleted: string | null }>(
    'SELECT slug, source_path, deleted_at::text AS deleted, CASE WHEN content_author_hash = content_hash THEN content_author END AS author FROM pages WHERE source_id = $1 AND slug = ANY($2::text[])', [sourceId, slugs])).map(r => [r.slug, r]));
  const out: DayPage[] = [];
  for (const slug of slugs) {
    const row = rows.get(slug);
    const stored = row && !row.deleted ? await engine.getPage(slug, { sourceId }) : null;
    const storedBody = stored && !isSegmentedPage(stored) ? joined(stored) : null;
    const file = checkout && join(checkout, slug + '.md');
    if (file && existsSync(file)) {
      const raw = readFileSync(file, 'utf8');
      const head = /^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(raw)?.[0] ?? '';
      const body = storedText(raw.slice(head.length));
      const marked = /^transcript_archive:/m.test(head);
      out.push({ slug, live: true, ours: false, others: !marked, marked, body, synced: storedBody !== null && squash(storedBody) === squash(body) });
      continue;
    }
    // In a checkout the file decides; only a page written before there was a checkout has no file to look for.
    const live = !!stored && !(checkout && row!.source_path);
    const author = live ? row!.author : null;
    const ours = author === ARCHIVE_AUTHOR;
    out.push({ slug, live, ...(row?.deleted ? { deleted: row.deleted } : {}), ours, others: !!author && !ours && !author.startsWith(LEGACY_AUTHOR_PREFIX), body: live ? storedBody : null, synced: live });
  }
  return out;
}

/** The part numbers of this day (from 2 on) that have a page or a file, whoever put it there. */
export async function livePartNumbers(engine: BrainEngine, { sourceId, checkout }: PagePlace, slug: string): Promise<number[]> {
  const rows = await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE source_id = $1 AND starts_with(slug, $2) AND deleted_at IS NULL AND ($3::boolean OR source_path IS NULL)', [sourceId, slug + '-p', !checkout]);
  const dir = checkout && dirname(join(checkout, slug + '.md'));
  const files = dir && existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith('.md')).map(f => dirname(slug) + '/' + f.slice(0, -3)) : [];
  const numbers = [...rows.map(r => r.slug), ...files].map(s => (s.startsWith(slug + '-p') && /^[1-9]\d*$/.test(s.slice(slug.length + 2)) ? Number(s.slice(slug.length + 2)) : 0));
  return [...new Set(numbers)].filter(n => n > 1).sort((a, b) => a - b);
}

const BLOCK_START = /(?=\*\*[^*]+\*\* \(\d{4}-\d{2}-\d{2} \d{1,2}:\d{2} [AP]M\): )/;
/** The message blocks of a text, each with its speaker and time. */
export const textBlocks = (text: string): string[] => squash(text).split(BLOCK_START).map(b => b.trim()).filter(Boolean);

const tally = (items: Iterable<string>): Map<string, number> => {
  const out = new Map<string, number>();
  for (const item of items) out.set(item, (out.get(item) ?? 0) + 1);
  return out;
};

export interface DayText {
  /** The message is on the pages. Of messages that read alike, all count as gone when one is. */
  holds: (id: string) => boolean;
  /** A message the pages should have is gone, or they have text that is none of these messages. */
  changed: boolean;
  /** Text on the pages that is none of these messages. */
  rest: string[];
  /** How many blocks the pages have, each repeated one once. */
  count: number;
}

/** The pages' text against the messages they should hold. blocks gives the blocks a message is written as, none when the source no longer has it. */
export function compareDayText(bodies: string[], ids: readonly string[], blocks: (id: string) => string[]): DayText {
  const pages = bodies.map(textBlocks);
  // A later part opens with up to two messages of the part before it.
  const found = tally(pages.flatMap((page, i) => {
    const before = i ? pages[i - 1]! : [];
    const repeated = [2, 1].find(n => page.length > n && before.length >= n && before.slice(-n).every((b, j) => b === page[j])) ?? 0;
    return page.slice(repeated);
  }));
  const expected = tally(ids.flatMap(blocks));
  const rest = [...found].flatMap(([block, n]) => Array<string>(Math.max(0, n - (expected.get(block) ?? 0))).fill(block));
  /** A block with a note written after it still holds its message. */
  const noted = (block: string) => rest.filter(r => r.startsWith(block + ' ')).length;
  const holds = (id: string) => { const own = blocks(id); return own.length > 0 && own.every(b => (found.get(b) ?? 0) + noted(b) >= (expected.get(b) ?? 1)); };
  return { holds, rest, count: [...found.values()].reduce((a, b) => a + b, 0), changed: rest.length > 0 || [...expected].some(([block, n]) => (found.get(block) ?? 0) < n) };
}
