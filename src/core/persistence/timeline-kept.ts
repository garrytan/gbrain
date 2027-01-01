/**
 * What a save leaves out of a page's Timeline: the one rule for it, the same in Rust
 * (`rust-next/stage1-integrated/crates/gbrain-save/src/left_out.rs`). Both run test/fixtures/timeline-kept/examples.json.
 *
 * A page is read as sections, one per `#` or `##` heading outside code. Its Timeline is everything below the mark, a
 * section called `## Timeline`, and a section anywhere that holds dated entries. Each of those is either in the new text
 * again or left out, and left out is never deleted without a word: a remote save is refused, a local one keeps the text.
 * In doubt a section is left out: a refusal can be answered, deleted text is gone from the page.
 */
import { bareTimelineSectionLine, findTimelineSplitIndex, timelineSentinelKind } from '../markdown.ts';
import { findLineOutsideFencedCode, scanMarkdownCode, stepCodeFence } from '../fence-scan.ts';
import { TIMELINE_HEADING_RE } from '../link-extraction.ts';
import { isMaterializedMarkerLine } from '../timeline-marker.ts';
import { firstSpacedDash, isDatedTimelineLine } from '../timeline-citations.ts';

const HEADING = /^ {0,3}(##?)(?:\s+(.*))?$/;
const TIMELINE = '## timeline', HISTORY = '## history';
const IS_TIMELINE_NAME = /^## (?:timeline|history)\b/;
const COMMENT = /^<!--.*-->$/, FENCE_LINE = /^(?:`{3,}[^`]*|~{3,}.*)$/;
const CITED_BULLET = /^\s*[-*+]\s.*\[Source:[^\]]*\d{4}-\d{2}-\d{2}\s*\]/i;
const TABLE_MARK = /^<!-{2,}\s*gbrain:(facts|takes|links):(begin|end)\s*-->$/;
const DAY_FIRST = /^(?:\d{4}年\d{1,2}月\d{1,2}日?|\d{4}(?:-\d{2}){0,2})([\s:|–—-]*)(.*)$/;

/** A line that says something. `key`: what happened, without its day, its source and its citation. */
interface Said { text: string; key: string }
/**
 * `said` is empty for a section that says nothing, `bare` is true if nothing at all stands in it. `dated`: it has a dated
 * line. `entries`: one GBrain stores, or nothing but dated lines. `doubtful`: one way to read the code fences puts its
 * heading in an example.
 */
interface Section { name: string; named: boolean; said: Said[]; bare: boolean; dated: boolean; entries: boolean; below: boolean; written: boolean; doubtful: boolean; from: number; to: number; joined?: Section }
type Held = 'closed' | 'open' | undefined;
interface Outline { lines: string[]; table: boolean[]; mark: number; held: Held[]; sections: Section[]; said: string[] }

/** The lines of a closed code block, where every fence of the text can be trusted. */
function codeLines(text: string, lines: string[]): boolean[] {
  const { fenced } = scanMarkdownCode(text);
  let at = 0, next = 0;
  return lines.map(line => {
    while (next < fenced.length && fenced[next]![1] <= at) next++;
    const inside = next < fenced.length && fenced[next]![0] <= at;
    at += line.length + 1;
    return inside;
  });
}

/** What stands in a code block if its fences are paired line by line, as they are and as inside a list: one that closes, or one that never does. */
function heldLines(lines: string[]): Held[] {
  const held = new Array<Held>(lines.length).fill(undefined);
  for (const read of [(line: string) => line, (line: string) => line.trimStart()]) {
    let fence: string | null = null, from = 0;
    for (const [i, line] of lines.entries()) {
      const { open } = stepCodeFence(read(line), fence);
      if (fence === null && open !== null) from = i;
      else if (fence !== null && open === null) held.fill('closed', from, i + 1);
      fence = open;
    }
    if (fence !== null) for (let i = from; i < lines.length; i++) held[i] ??= 'open';
  }
  return held;
}

/** The lines of GBrain's own tables, which are kept by themselves. */
function tableLines(lines: string[], code: boolean[]): boolean[] {
  const marks = lines.map((line, i) => code[i] ? null : TABLE_MARK.exec(line.trim()));
  const ends: Record<string, number> = {}, out = new Array<boolean>(lines.length).fill(false);
  for (let i = lines.length - 1; i >= 0; i--) {
    const mark = marks[i];
    if (mark?.[2] === 'end') ends[mark[1]!] = i;
    else if (mark && ends[mark[1]!] !== undefined) out.fill(true, i, ends[mark[1]!]! + 1);
  }
  return out;
}

function saidOf(line: string, code: boolean): Said | null {
  const trimmed = line.trim();
  if (FENCE_LINE.test(trimmed) || (!code && COMMENT.test(trimmed))) return null;
  const text = trimmed.replace(/^[-*+#\s]+/, '').replace(/[\s*]+/g, ' ').trim();
  if (!text) return null;
  const [, between, rest] = DAY_FIRST.exec(text) ?? [];
  const at = between?.includes('|') ? firstSpacedDash(rest!) : -1;
  const key = (rest ? rest.slice(at + 1) : text).replace(/\s*\[Source:[^\]]*\]/gi, '').trim();
  return { text, key: key || text };
}

/** `mark`: the line that begins the Timeline, or -1. */
function outlineOf(lines: string[], code: boolean[], mark: number): Outline {
  const held = heldLines(lines), table = tableLines(lines, code), sections: Section[] = [], all: string[] = [];
  let section: Section | null = null, listed = false;
  const open = (name: string, named: boolean, from: number) => {
    section = { name, named, said: [], bare: true, dated: false, entries: false, below: mark !== -1 && from >= mark, written: false, doubtful: held[from] !== undefined, from, to: lines.length };
    sections.push(section);
    listed = true;
  };
  const close = (to: number) => { if (section) { section.to = to; section.entries ||= listed && section.dated; } };
  for (const [i, line] of lines.entries()) {
    if (i === mark) { close(i); open(TIMELINE, false, i); continue; }
    const heading = code[i] || table[i] ? null : HEADING.exec(line.trimEnd());
    if (heading) {
      const name = `${heading[1]} ${(heading[2] ?? '').toLowerCase().replace(/\s+/g, ' ').trim()}`.trim();
      const last = section as Section | null;
      // The heading right below the mark belongs to it.
      if (last && last.from === mark && !last.named && lines.slice(mark + 1, i).every(each => !each.trim())) { last.name = name; last.named = true; continue; }
      close(i); open(name, true, i);
      continue;
    }
    const own = section as Section | null, said = table[i] ? null : saidOf(line, code[i]!);
    if (said) all.push(said.text);
    if (!own || !line.trim()) continue;
    const written = !code[i] && isMaterializedMarkerLine(line);
    if (written) own.written = true;
    if (said || table[i] || FENCE_LINE.test(line.trim())) own.bare = false;
    const step = code[i] ? 'other' : bareTimelineSectionLine(line, own.dated ? 1 : 0);
    const stored = !code[i] && !table[i] && (isDatedTimelineLine(line) || TIMELINE_HEADING_RE.test(line) || CITED_BULLET.test(line));
    if (stored) own.entries = true;
    if (stored || step === 'bullet') own.dated = true;
    else if (step === 'other' && !written) listed = false;
    if (said) own.said.push(said);
  }
  close(lines.length);
  return { lines, table, mark, held, sections, said: all };
}

/** A page as it's stored: what it says, and its Timeline apart from it. */
export interface StoredText { compiled_truth: string; timeline: string }

const markerOf = (lines: string[]): number => findLineOutsideFencedCode(lines, i => timelineSentinelKind(lines[i]!.trim()) === 'marker');

function storedOutline({ compiled_truth, timeline }: StoredText): Outline {
  const above = compiled_truth.split('\n');
  if (!timeline.trim()) return outlineOf(above, codeLines(compiled_truth, above), -1);
  // A mark further down: the `---` above it, where the page was split, is a rule in its text.
  const below = timeline.split('\n'), code = [...codeLines(compiled_truth, above), false, ...codeLines(timeline, below)], marker = markerOf(below);
  return outlineOf([...above, marker === -1 ? '<!-- timeline -->' : '---', ...below], code, above.length + 1 + marker);
}

function sentOutline(body: string): Outline {
  const lines = body.split('\n'), marker = markerOf(lines);
  return outlineOf(lines, codeLines(body, lines), marker === -1 ? findTimelineSplitIndex(lines) : marker);
}

const isKept = (section: Section): boolean => section.said.length > 0 && (section.below || section.name === TIMELINE || section.entries);

/**
 * Does the new text bring a Timeline of its own, so that it counts as it is? With a mark it does. A mark that could stand
 * in an example needs an entry of the old Timeline below it, and a `---` counts only above the heading the old one has.
 */
function bringsItsOwn(was: Outline, now: Outline, kept: Section[]): boolean {
  const mine = now.sections.find(section => section.from === now.mark);
  if (!mine) return false;
  if (timelineSentinelKind(now.lines[now.mark]!.trim()) === 'dash') {
    const old = was.sections.find(section => section.from === was.mark);
    if (!old?.named || old.name !== mine.name) return false;
  }
  const held = now.held[now.mark], below = now.sections.filter(section => section.below);
  if (!held || (held === 'open' && was.mark !== -1 && was.held[was.mark] === 'open') || below.every(section => section.bare)) return true;
  const known = new Set(kept.flatMap(section => section.said.map(line => line.key)));
  return below.some(section => section.said.some(line => known.has(line.key)));
}

/** An empty `## Timeline` or `## History` takes everything away, unless the page had it empty too. */
const empties = (was: Outline, now: Outline): boolean => [TIMELINE, HISTORY].some(name => {
  const old = was.sections.filter(section => section.name === name), bare = old.filter(section => section.bare).length;
  return now.sections.filter(section => section.name === name && section.bare && !section.doubtful).length
    >= bare + Math.max(1, old.filter(section => section.dated).length);
});

const countOf = (sections: Iterable<string>): Map<string, number> => {
  const count = new Map<string, number>();
  for (const each of sections) count.set(each, (count.get(each) ?? 0) + 1);
  return count;
};

/** The sections of one name that the new text has again, by what they say or by standing where they stood. */
function cameBack(was: Section[], now: Section[]): Set<Section> {
  const back = new Set<Section>(), owners = new Map<string, Set<Section>>(), shared = new Set<Section>(), fresh: Section[] = [];
  const ofTimeline = IS_TIMELINE_NAME.test(was[0]!.name), isText = (section: Section) => ofTimeline && !section.dated && !section.bare;
  for (const old of was) for (const { key } of old.said) owners.set(key, (owners.get(key) ?? new Set()).add(old));
  for (const section of now) {
    const keys = new Set(section.said.map(line => line.key)), of = new Set([...keys].flatMap(key => [...owners.get(key) ?? []]));
    if (!of.size && !section.doubtful) fresh.push(section);
    for (const old of of) {
      shared.add(old);
      if ((isText(old) || !isText(section)) && (of.size === 1 || old.said.every(line => keys.has(line.key)))) back.add(old);
    }
  }
  const gone = was.filter(old => old.said.length && !shared.has(old)), bare = (all: Section[]) => all.filter(section => section.bare).length;
  const places = fresh.filter(section => !section.bare).length + Math.max(0, bare(fresh) - bare(was));
  const text = fresh.filter(isText).length, entries = gone.filter(old => !isText(old)).length;
  for (const old of gone) {
    if (places >= gone.length && (isText(old) || places - text >= entries)) back.add(old);
    // Text above the mark is the page's own: new words under its heading are an edit of it.
    else if (isText(old) && !old.below && now.some(section => !section.doubtful)) back.add(old);
  }
  return back;
}

/**
 * `left`: the sections of the page's Timeline that the new text leaves out, each as it stood. `had`: the page has a
 * Timeline with something in it. `own`: the new text brings its own, maybe an empty one, so nothing counts as left out.
 * `named`: it has a mark or a heading of a Timeline, whatever the page had.
 */
export interface LeftOut { left: string[]; had: boolean; own: boolean; named: boolean }

/** What a section says, with GBrain's tables taken out of it. */
const textOf = ({ lines, table, mark }: Outline, { from, to, joined }: Section): string =>
  [[from === mark ? from + 1 : from, to], ...(joined ? [[joined.from + 1, joined.to]] : [])]
    .map(([start, end]) => lines.slice(start, end).filter((_, i) => !table[start! + i]).join('\n').replace(/^(?:[ \t\r]*\n)+/, '').trimEnd()).join('\n\n');

/** `body`: the new text below the fields. */
export function leftOut(page: StoredText, body: string): LeftOut {
  const was = storedOutline(page), rest = was.sections.find(section => section.from === was.mark && !section.named);
  // Entries that GBrain wrote under the text's own `## Timeline`, and the ones below the mark, are one Timeline.
  const written = rest && was.sections.find(section => section.name === TIMELINE && section.written && !section.below);
  if (written) {
    written.said.push(...rest.said);
    written.joined = rest;
    was.sections.splice(was.sections.indexOf(rest), 1);
  }
  const kept = was.sections.filter(isKept), had = kept.some(section => section.below || IS_TIMELINE_NAME.test(section.name));
  const now = sentOutline(body), isMark = now.mark !== -1 && (now.held[now.mark] === undefined || (now.held[now.mark] === 'open' && timelineSentinelKind(now.lines[now.mark]!.trim()) === 'marker'));
  const said = { had, named: isMark || now.sections.some(section => IS_TIMELINE_NAME.test(section.name) && section.from !== now.mark && !section.doubtful) };
  if (!kept.length || bringsItsOwn(was, now, kept) || empties(was, now)) return { ...said, left: [], own: kept.length > 0 };
  const before = countOf(was.said), after = countOf(now.said), back = new Set<Section>();
  const byName = (outline: Outline) => Map.groupBy(outline.sections, section => section.name), old = byName(was), sent = byName(now);
  for (const name of new Set(kept.map(section => section.name))) for (const section of cameBack(old.get(name)!, sent.get(name) ?? [])) back.add(section);
  const isSent = (section: Section) => back.has(section) || section.said.every(({ text }) => (after.get(text) ?? 0) >= before.get(text)!);
  return { ...said, left: kept.filter(section => !isSent(section)).map(section => textOf(was, section)), own: false };
}
