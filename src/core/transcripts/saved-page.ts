/**
 * The part pages of a saved chat, read back: which lines are a message, and which someone added on the page (#13821). The
 * importer writes messages and nothing else, each below an anchor line that chat text cannot forge. So these were added, by
 * a person, `append`, `timeline-add`, `link` or an agent: the text above the first message, the text under a message's own
 * words, gbrain's fences and the page's timeline. They are no turn of the chat, and writing the page again keeps them
 * (`keepAddedText`): above the first message, where no speaker is read, so a note never becomes something that was said.
 */
import type { BrainEngine } from '../engine.ts';
import { TRUSTED_IMPORTER_VIAS } from '../persistence/content-author-schema.ts';
import { SPEAKER_OWNER_KEY } from '../identity/speaker-owner.ts';
import { parseMarkdown } from '../markdown.ts';
import { bodyLines } from '../page-body/segment-lines.ts';
import { inlineRegions } from '../page-body/tail-digest.ts';
import { isDatedTimelineLine } from '../timeline-citations.ts';
import { MESSAGE_ANCHOR_RE } from '../outside-content.ts';
import { importerWroteLiveTextSql } from './importer-provenance.ts';
import { renderPartContent, type RenderedPart } from './render.ts';

export interface SavedTurn { label: string; timestamp: string; text: string }

/** One live part page. `edited`: someone else wrote its text after the importer did, or nobody knows who. */
export interface SavedPart {
  slug: string;
  part: number;
  revision: string;
  edited: boolean;
  ownerKnown: boolean;
  lastTime?: string;
  readableBy?: string[];
  /** The text above the first message. */
  above: string;
  turns: SavedTurn[];
  /** gbrain's own fences from below a message. */
  fences: string;
  /** Dated rows of the page's own. */
  timeline: string;
}

function anchorIso(m: RegExpExecArray): string {
  const hour = (Number(m[3]) % 12) + (m[5]?.toUpperCase() === 'PM' ? 12 : 0);
  return `${m[2]}T${String(m[5] ? hour : Number(m[3])).padStart(2, '0')}:${m[4]}:00.000Z`;
}

/** The lines without the fences gbrain itself added (`## Facts`, `## Takes`, `## Links`). A turn's text never has a live marker (`neutralizeOutsideText`). */
function splitFences(lines: readonly string[]): { rest: string[]; fences: string[] } {
  const rest: string[] = [];
  const fences: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const kind = /^<!--- gbrain:([a-z-]+):begin -->/.exec(lines[i]!)?.[1];
    const end = kind ? lines.indexOf(`<!--- gbrain:${kind}:end -->`, i) : -1;
    if (end < 0) { rest.push(lines[i]!); continue; }
    let heading = rest.length - 1;
    while (heading >= 0 && !rest[heading]!.trim()) heading--;
    const from = /^## (Facts|Takes|Links)\s*$/.test(rest[heading] ?? '') ? heading : rest.length;
    fences.push([...rest.splice(from), ...lines.slice(i, end + 1)].join('\n'));
    i = end;
  }
  return { rest, fences };
}

/** The text above the first message of a page, its messages with everything under them, and the fences under those. */
export function pageTurns(lines: readonly string[]): { above: string; turns: SavedTurn[]; fences: string } {
  let start = lines.findIndex(line => MESSAGE_ANCHOR_RE.test(line));
  if (start < 0) start = lines.length;
  const { rest, fences } = splitFences(lines.slice(start));
  const turns: Array<Omit<SavedTurn, 'text'> & { lines: string[] }> = [];
  for (const line of rest) {
    const m = MESSAGE_ANCHOR_RE.exec(line);
    if (m) turns.push({ label: m[1]!, timestamp: anchorIso(m), lines: [m[6]!] });
    else turns[turns.length - 1]?.lines.push(line);
  }
  return {
    above: lines.slice(0, start).join('\n').trim(), fences: fences.join('\n\n'),
    turns: turns.map(({ lines: text, ...turn }) => ({ ...turn, text: text.join('\n').trimEnd() })),
  };
}

/** The text of a page's file, where the archive writes files into a git checkout: someone may have edited one that no sync has read yet. */
export type PageFile = (slug: string) => string | null;

/** The live pages `baseSlug`, `baseSlug-p2`, ... with the ids `${idPrefix}1`, ..., in order. */
export async function readSavedParts(engine: BrainEngine, sourceId: string, baseSlug: string, idPrefix: string, onDisk?: PageFile): Promise<SavedPart[]> {
  const wrote = (legacy: boolean) => TRUSTED_IMPORTER_VIAS.map((_, i) => importerWroteLiveTextSql('p', `$${i + 4}`, { legacy })).join(' OR ');
  const rows = await engine.executeRaw<{ id: number; slug: string; fid: string; revision: string; segmented: boolean; imported: boolean; owner_known: boolean; last_ts: string | null; readable_by: unknown }>(
    `SELECT p.id, p.slug, p.frontmatter->>'id' AS fid, p.knowledge_revision::text AS revision, p.body_storage = 'segmented' AS segmented, COALESCE(${wrote(false)}, false) AS imported,
            (p.frontmatter->'${SPEAKER_OWNER_KEY}') IS NOT NULL AND (${wrote(true)}) AS owner_known, p.frontmatter->'transcript_archive'->>'last_ts' AS last_ts, p.frontmatter->'readable_by' AS readable_by
       FROM pages p WHERE p.source_id = $1 AND p.deleted_at IS NULL AND (p.slug = $2 OR starts_with(p.slug, $3))`,
    [sourceId, baseSlug, `${baseSlug}-p`, ...TRUSTED_IMPORTER_VIAS]);
  const partOf = (row: { fid: string }) => (row.fid?.startsWith(idPrefix) ? Number(row.fid.slice(idPrefix.length)) : NaN);
  const out: SavedPart[] = [];
  for (const row of rows.filter(one => Number.isSafeInteger(partOf(one))).sort((a, b) => partOf(a) - partOf(b))) {
    let [lines, timeline]: [string[], string[]] = [[], []];
    if (row.segmented) {
      const page = { id: Number(row.id), slug: row.slug, source_id: sourceId };
      for await (const block of bodyLines(engine, page, { regions: ['truth'] })) for (const line of block) lines.push(line);
      for await (const block of bodyLines(engine, page, { regions: ['timeline'] })) for (const line of block) timeline.push(line);
    } else {
      const regions = await inlineRegions(engine, Number(row.id));
      lines.push(...regions.truth.split('\n'));
      timeline.push(...regions.timeline.split('\n'));
    }
    const file = onDisk?.(row.slug);
    const now = file ? parseMarkdown(file) : undefined;
    const changed = !!now && (now.compiled_truth !== lines.join('\n').trim() || now.timeline !== timeline.join('\n').trim());
    if (changed) [lines, timeline] = [now.compiled_truth.split('\n'), now.timeline.split('\n')];
    // A `## Timeline` line in the text put what follows it into the page's timeline; dated rows alone are a timeline of the page's own.
    const said = timeline.some(line => MESSAGE_ANCHOR_RE.test(line)) || !timeline.some(isDatedTimelineLine);
    out.push({
      slug: row.slug, part: partOf(row), revision: row.revision, edited: changed || !row.imported, ownerKnown: !changed && row.owner_known === true,
      ...(row.last_ts ? { lastTime: row.last_ts } : {}), ...(Array.isArray(row.readable_by) ? { readableBy: row.readable_by.map(String) } : {}),
      ...pageTurns(said ? [...lines, ...timeline] : lines), timeline: said ? '' : timeline.join('\n').trim(),
    });
  }
  return out;
}

/** Where a turn stands; a message without a time of its own can stand anywhere. */
const place = (turn: SavedTurn) => `${turn.label}\u0000${turn.timestamp}`;

/** The longest of `texts` that `text` is, or begins with and goes on after on a new line. */
function ownWords(texts: Iterable<string>, text: string): string | undefined {
  let own: string | undefined;
  for (const one of texts) if (one && (text === one || text.startsWith(`${one}\n`)) && one.length > (own?.length ?? 0)) own = one;
  return own;
}

/**
 * How many characters of each of the page's turns are the message's own words; what follows was added under it. They are
 * the words of the chat's message (`now`) or of the oldest version of the page that has it, whichever is more. A turn
 * neither of them knows stays whole.
 */
async function ownLengths(engine: BrainEngine, sourceId: string, part: SavedPart, now: readonly SavedTurn[]): Promise<number[]> {
  const at = new Map<string, Set<string>>();
  for (const turn of now) at.set(place(turn), (at.get(place(turn)) ?? new Set()).add(turn.text.trimEnd()));
  let oldest: Array<Map<string, string[]>> | undefined;
  const out: number[] = [];
  for (const turn of part.turns) {
    const said = new Set([...(at.get(place(turn)) ?? []), ...(at.get(place({ ...turn, timestamp: '' })) ?? [])]);
    if (!part.edited || said.has(turn.text)) { out.push(turn.text.length); continue; }
    oldest ??= (await engine.getVersions(part.slug, { sourceId })).reverse().map(version => {
      const texts = new Map<string, string[]>();
      for (const one of pageTurns((version.compiled_truth ?? '').split('\n')).turns) texts.set(place(one), [...(texts.get(place(one)) ?? []), one.text]);
      return texts;
    });
    let first: string | undefined;
    for (const version of oldest) if ((first = ownWords(version.get(place(turn)) ?? [], turn.text)) !== undefined) break;
    out.push(Math.max(first?.length ?? 0, ownWords(said, turn.text)?.length ?? 0) || turn.text.length);
  }
  return out;
}

/** The part's turns without what someone added under them. `now`: the chat's messages as the page would show them. */
export async function withoutAddedText(engine: BrainEngine, sourceId: string, part: SavedPart, now: readonly SavedTurn[]): Promise<SavedTurn[]> {
  const own = await ownLengths(engine, sourceId, part, now);
  return part.turns.map((turn, i) => ({ ...turn, text: turn.text.slice(0, own[i]) }));
}

/**
 * Puts what someone added on the saved pages `baseSlug`, `baseSlug-p2`, ... into the pages about to replace them. A page
 * that no longer has a part of its own gives its text to the last one. The revision goes along, so that a write that
 * checks it refuses when someone wrote on the page in between.
 */
export async function keepAddedText(engine: BrainEngine, sourceId: string, baseSlug: string, parts: readonly RenderedPart[], onDisk?: PageFile): Promise<void> {
  const first = parts[0];
  if (!first) return;
  const now = parts.flatMap(part => pageTurns(part.body.split('\n')).turns);
  const notes = parts.map((): string[] => []);
  const rows = parts.map((): string[] => []);
  for (const saved of await readSavedParts(engine, sourceId, baseSlug, first.frontmatterId.replace(/\d+$/, ''), onDisk)) {
    const to = Math.min(saved.part, parts.length) - 1;
    if (parts[to]!.slug === saved.slug) parts[to]!.revision = saved.revision;
    const own = await ownLengths(engine, sourceId, saved, now);
    notes[to]!.push(...[saved.above, ...saved.turns.map((turn, i) => turn.text.slice(own[i]).trim()), saved.fences].filter(Boolean));
    if (saved.timeline) rows[to]!.push(saved.timeline);
  }
  parts.forEach((part, i) => {
    if (!notes[i]!.length && !rows[i]!.length) return;
    part.body = [...notes[i]!, part.body, ...(rows[i]!.length ? ['<!-- timeline -->', rows[i]!.join('\n')] : [])].join('\n\n');
    part.content = renderPartContent(part.frontmatter, part.body);
  });
}
