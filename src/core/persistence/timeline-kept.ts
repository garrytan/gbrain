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
import { scanMarkdownCode, stepCodeFence } from '../fence-scan.ts';
import { TIMELINE_HEADING_RE } from '../link-extraction.ts';
import { isMaterializedMarkerLine } from '../timeline-marker.ts';
import { firstSpacedDash, isDatedTimelineLine } from '../timeline-citations.ts';

const HEADING = /^ {0,3}(##?)(?:\s+(.*))?$/;
const TIMELINE = '## timeline', HISTORY = '## history';
const IS_TIMELINE_NAME = /^## (?:timeline|history)\b/;
const IN_A_LIST = /^\s*(?:(?:[-*+]|\d{1,9}[.)])\s+)*/;
const COMMENT = /^<!--.*-->$/, FENCE_LINE = /^(?:`{3,}[^`]*|~{3,}.*)$/;
const CITED_BULLET = /^\s*[-*+]\s.*\[Source:[^\]]*\d{4}-\d{2}-\d{2}\s*\]/i;
const TABLE_MARK = /<!--- gbrain:(facts|takes|links):(begin|end) -->/g;
const FULL_DAY = /^(?:\d{4}年\d{1,2}月\d{1,2}|\d{4}-\d{2}-\d{2})/;
const DAY_FIRST = /^(?:\d{4}年\d{1,2}月\d{1,2}日?|\d{4}(?:-\d{2}){0,2})([\s:|–—-]*)(.*)$/;

/** A line that says something. `key`: what happened, without its day, its source and its citation. `dated`: it is an entry. */
interface Said { text: string; key: string; code: boolean; dated?: boolean }
/**
 * `said` is empty for a section that says nothing, `bare` is true if nothing at all stands in it. `dated`: it has a dated
 * line. `stored`: one GBrain stores. `entries`: it holds entries of the Timeline. `doubtful`: one way to read the code fences puts its heading
 * in an example.
 */
interface Section { name: string; named: boolean; said: Said[]; bare: boolean; dated: boolean; stored: boolean; entries: boolean; below: boolean; written: boolean; doubtful: boolean; from: number; to: number; joined?: Section }
type Held = 'closed' | 'open' | undefined;
/** `marks`: the lines that begin the Timeline, and any further mark below the first one. */
interface Outline { lines: string[]; table: boolean[]; hidden: boolean[]; marks: number[]; held: Held[]; sections: Section[]; said: Said[] }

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
  for (const read of [(line: string) => line, (line: string) => line.replace(IN_A_LIST, '')]) {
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

/**
 * `table`: the lines of GBrain's own tables, which are kept by themselves. `hidden`: from the first mark of a kind to its
 * last, or to the end of the page if they don't come in pairs, once one of them is no such table. Other readers don't see
 * what stands there, so it can't go back in the open.
 */
function tablesOf(lines: string[], code: boolean[]): { table: boolean[]; hidden: boolean[] } {
  const table = new Array<boolean>(lines.length).fill(false), hidden = [...table];
  const isRow = (text: string) => !text || text.startsWith('|') || (COMMENT.test(text) && timelineSentinelKind(text) !== 'marker');
  const marks = lines.flatMap((line, at) => [...line.matchAll(TABLE_MARK)]
    .map(([token, kind, side]) => ({ at, kind, ends: side === 'end', alone: !code[at] && line.trim() === token, clean: false })));
  for (const [i, end] of marks.entries()) {
    const begin = marks[i - 1];
    if (!begin?.alone || begin.ends || !end.alone || !end.ends || begin.kind !== end.kind) continue;
    if (!lines.slice(begin.at, end.at).every((line, n) => !code[begin.at + n] && isRow(line.trim()))) continue;
    begin.clean = end.clean = true;
    table.fill(true, begin.at, end.at + 1);
  }
  for (const all of Map.groupBy(marks, mark => mark.kind).values()) {
    const broken = all.filter(mark => !mark.clean), inCode = broken.every(mark => code[mark.at]), its = inCode ? broken : all;
    if (!broken.length) continue;
    const isPaired = its.length % 2 === 0 && its.every((mark, i) => mark.ends === (i % 2 === 1) && (inCode || mark.alone));
    hidden.fill(true, its[0]!.at, isPaired ? its.at(-1)!.at + 1 : lines.length);
  }
  return { table, hidden };
}

/** `code`: it stands in a code block, or could. */
function saidOf(line: string, code: boolean, held: Held): Said | null {
  const trimmed = line.trim();
  if (FENCE_LINE.test(trimmed) || (!code && COMMENT.test(trimmed))) return null;
  const text = trimmed.replace(/^[-*+#\s]+/, '').replace(/[\s*]+/g, ' ').trim();
  if (!text) return null;
  const [, between, rest] = DAY_FIRST.exec(text) ?? [];
  const at = between?.includes('|') ? firstSpacedDash(rest!) : -1;
  const key = (rest ? rest.slice(at + 1) : text).replace(/\s*\[Source:[^\]]*\]/gi, '').trim();
  return { text, key: key || text, code: code || held === 'closed' };
}

function outlineOf(lines: string[], code: boolean[], marks: number[]): Outline {
  const held = heldLines(lines), { table, hidden } = tablesOf(lines, code), sections: Section[] = [], all: Said[] = [];
  let section: Section | null = null, listed = false;
  const open = (name: string, named: boolean, from: number) => {
    section = { name, named, said: [], bare: true, dated: false, stored: false, entries: false, below: marks.length > 0 && from >= marks[0]!, written: false, doubtful: held[from] !== undefined, from, to: lines.length };
    sections.push(section);
    listed = true;
  };
  const close = (to: number) => {
    if (!section) return;
    section.to = to;
    section.entries = section.stored || (listed && section.dated && (section.below || IS_TIMELINE_NAME.test(section.name)));
  };
  // Entries may stand above every heading.
  if (!marks.includes(0)) open('', true, 0);
  for (const [i, line] of lines.entries()) {
    if (marks.includes(i)) { close(i); open(TIMELINE, false, i); continue; }
    const heading = code[i] ? null : HEADING.exec(line.trimEnd());
    if (heading) {
      const name = `${heading[1]} ${(heading[2] ?? '').toLowerCase().replace(/\s+/g, ' ').trim()}`.trim();
      const last = section as Section | null;
      // The heading right below a mark belongs to it.
      if (last && !last.named && lines.slice(last.from + 1, i).every(each => !each.trim())) { last.name = name; last.named = true; continue; }
      close(i); open(name, true, i);
      continue;
    }
    const own = section as Section | null, said = table[i] ? null : saidOf(line, code[i]!, held[i]);
    if (said) all.push(said);
    if (!own || !line.trim()) continue;
    const written = !code[i] && isMaterializedMarkerLine(line.trimEnd());
    if (written) own.written = true;
    if (said || table[i] || FENCE_LINE.test(line.trim())) own.bare = false;
    const step = code[i] ? 'other' : bareTimelineSectionLine(line, own.dated ? 1 : 0);
    const stored = !code[i] && !table[i] && (isDatedTimelineLine(line) || TIMELINE_HEADING_RE.test(line) || CITED_BULLET.test(line));
    const dated = stored || step === 'bullet' || Boolean(said && !code[i] && FULL_DAY.test(said.text));
    if (stored) own.stored = true;
    if (dated) own.dated = true;
    if (said && dated) said.dated = true;
    if (!stored && step === 'other' && !written) listed = false;
    if (said) own.said.push(said);
  }
  close(lines.length);
  return { lines, table, hidden, marks, held, sections, said: all };
}

/** A page as it's stored: what it says, and its Timeline apart from it. */
export interface StoredText { compiled_truth: string; timeline: string }

const markersOf = (lines: string[], code: boolean[]): number[] =>
  lines.flatMap((line, i) => !code[i] && timelineSentinelKind(line.trim()) === 'marker' ? [i] : []);

function storedOutline({ compiled_truth, timeline }: StoredText): Outline {
  const above = compiled_truth.split('\n'), code = codeLines(compiled_truth, above);
  if (!timeline.trim()) return outlineOf(above, code, []);
  const below = timeline.split('\n'), inBelow = codeLines(timeline, below), from = above.length;
  const page = outlineOf([...above, '<!-- timeline -->', ...below], [...code, false, ...inBelow], [from, ...markersOf(below, inBelow).map(i => from + 1 + i)]);
  // Where nothing stands below a heading, the heading is what the page says: `## 2026-04-01 — Signed the lease`.
  for (const section of page.sections) if (section.below && section.named && section.bare && !IS_TIMELINE_NAME.test(section.name)) {
    const heading = page.lines.slice(section.from + Number(page.marks.includes(section.from))).find(line => line.trim());
    const said = saidOf(heading!, false, undefined);
    if (!said) continue;
    section.said.push(said); page.said.push(said);
    section.bare = false;
  }
  return page;
}

function sentOutline(body: string): Outline {
  const lines = body.split('\n'), code = codeLines(body, lines), markers = markersOf(lines, code), split = markers.length ? -1 : findTimelineSplitIndex(lines);
  return outlineOf(lines, code, split === -1 ? markers : [split]);
}

const isKept = (section: Section): boolean => section.said.length > 0 && (section.below || section.name === TIMELINE || section.entries);

/** It's an entry itself: `## 2026-04-01 — Signed the lease`. */
const isDay = (section: Section): boolean => FULL_DAY.test(section.name.replace(/^#+ /, ''));
/** Nothing in it has a day, so it can't stand for a section that has. */
const isText = (section: Section): boolean => !section.dated && !section.bare;
/** The same for a section of the old page. A list of years above the mark is no list of entries. */
const wasText = (section: Section): boolean => isText(section) || (section.dated && !section.stored && !section.below && !IS_TIMELINE_NAME.test(section.name));

/**
 * Does the new text bring a Timeline of its own, so that it counts as it is? With a mark it does. A mark that could stand
 * in an example does only if the old one could too, or if everything that stood below the old one is there. A `---` counts
 * only above the heading the old one has, with entries if that had some, and never if entries stand above the old mark. If
 * the same heading stands above the old mark too, it needs a line of the one below, and if the old one has a mark further
 * down it never counts: then the `---` is a rule in the page's text.
 */
function bringsItsOwn(was: Outline, now: Outline): boolean {
  const [mark] = now.marks, [stood] = was.marks;
  if (mark === undefined) return false;
  const old = was.sections.find(section => section.from === stood), mine = now.sections.find(section => section.from === mark);
  const has = new Set(mine?.said.map(line => line.key)), isHis = ({ said }: Section) => said.length ? said.some(line => has.has(line.key)) : !has.size;
  if (timelineSentinelKind(now.lines[mark]!.trim()) === 'dash') {
    if (was.marks.length !== 1 || !old?.named || old.name !== mine?.name || was.sections.some(section => isKept(section) && (isDay(section) || !wasText(section)) && (!section.below || isText(mine)))) return false;
    const above = was.sections.filter(({ below, name }) => !below && name === mine.name);
    if (above.some(isHis) || (above.length && has.size && !isHis(old))) return false;
  }
  const held = now.held[mark];
  if (!held) return true;
  const below = (outline: Outline) => outline.sections.filter(section => section.below).flatMap(section => section.said);
  const stays = countOf(below(now).map(line => line.text)), known = countOf(below(was).map(line => line.text));
  if (known.size && [...known].every(([text, count]) => (stays.get(text) ?? 0) >= count)) return true;
  if (stood === undefined || was.held[stood] !== held) return false;
  const keys = new Set(below(was).map(line => line.key));
  return held === 'open' || below(now).some(line => keys.has(line.key));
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
  for (const old of was) for (const { key } of old.said) owners.set(key, (owners.get(key) ?? new Set()).add(old));
  for (const section of now) {
    const keys = new Set(section.said.map(line => line.key)), of = new Set([...keys].flatMap(key => [...owners.get(key) ?? []]));
    if (!of.size && !section.doubtful) fresh.push(section);
    for (const old of of) {
      if (section.doubtful && !old.doubtful) continue;
      shared.add(old);
      if ((wasText(old) || !isText(section)) && (of.size === 1 || old.said.every(line => keys.has(line.key)))) back.add(old);
    }
  }
  const gone = was.filter(old => old.said.length && !shared.has(old)), silent = (all: Section[]) => all.filter(section => !section.said.length).length;
  const places = fresh.length - silent(fresh) + Math.max(0, silent(fresh) - silent(was));
  const text = fresh.filter(isText).length, entries = gone.filter(old => !wasText(old)).length;
  for (const old of gone) {
    // Nothing says that other text above every heading is an edit of it.
    if (!old.name) continue;
    if (places >= gone.length && (wasText(old) || places - text >= entries)) back.add(old);
    // Text above the mark is the page's own: new words under its heading are an edit of it.
    else if (wasText(old) && !old.below && now.some(section => !section.doubtful)) back.add(old);
  }
  return back;
}

/**
 * `left`: the sections of the page's Timeline that the new text leaves out, each as it stood. `had`: the page has a
 * Timeline with something in it. `own`: the new text brings its own, maybe an empty one, so nothing counts as left out.
 * `named`: it has a mark or a heading of a Timeline; one that could stand in an example counts only if the page had a
 * Timeline. `hidden`: other readers don't see all of `left`.
 */
export interface LeftOut { left: string[]; had: boolean; own: boolean; named: boolean; hidden: boolean }

/** What a section says, with GBrain's tables taken out of it. */
const textOf = ({ lines, table, marks }: Outline, { from, to, joined }: Section): string =>
  [[marks.includes(from) ? from + 1 : from, to], ...(joined ? [[joined.from + 1, joined.to]] : [])]
    .map(([start, end]) => lines.slice(start, end).filter((_, i) => !table[start! + i]).join('\n').replace(/^(?:[^\S\n]*\n)+/, '').trimEnd()).join('\n\n');

/** `body`: the new text below the fields. */
export function leftOut(page: StoredText, body: string): LeftOut {
  const was = storedOutline(page), now = sentOutline(body), [mark] = now.marks;
  const rest = was.sections.find(section => section.from === was.marks[0] && !section.named);
  // Entries that GBrain wrote under the text's own `## Timeline`, and the ones below the mark, are one Timeline once it came with one of those.
  const written = rest && was.sections.find(section => section.name === TIMELINE && section.written && !section.below);
  if (written) {
    const sent = new Set(now.sections.filter(section => section.name === TIMELINE).flatMap(section => section.said.map(line => line.key)));
    for (const { key } of written.said) sent.delete(key);
    if (!rest.said.length || rest.said.some(line => sent.has(line.key))) {
      written.said.push(...rest.said);
      written.joined = rest;
      was.sections.splice(was.sections.indexOf(rest), 1);
    }
  }
  const kept = was.sections.filter(isKept), had = kept.some(section => section.below || IS_TIMELINE_NAME.test(section.name));
  const isMark = mark !== undefined && (now.held[mark] === undefined || (now.held[mark] === 'open' && timelineSentinelKind(now.lines[mark]!.trim()) === 'marker'));
  const isHeaded = now.sections.some(section => IS_TIMELINE_NAME.test(section.name) && (had || (section.from !== mark && !section.doubtful)));
  const said = { had, named: isMark || isHeaded };
  if (!kept.length || bringsItsOwn(was, now) || empties(was, now)) return { ...said, left: [], own: kept.length > 0, hidden: false };
  // An entry that came only inside a code block is an example. Code may come back as text.
  const textIn = (said: Said[], inCode: boolean) => countOf(said.filter(line => inCode || !line.code).map(line => line.text));
  const before = [textIn(was.said, false), textIn(was.said, true)], after = [textIn(now.said, false), textIn(now.said, true)], back = new Set<Section>();
  const byName = (outline: Outline) => Map.groupBy(outline.sections, section => section.name), old = byName(was), sent = byName(now);
  for (const name of new Set(kept.map(section => section.name))) for (const section of cameBack(old.get(name)!, sent.get(name) ?? [])) back.add(section);
  // An entry above every heading may have moved into the Timeline, where it stood too.
  const isHere = (section: Section) => ({ text, code }: Said) => (after[+code]!.get(text) ?? 0) >= (section.name ? before[+code]!.get(text)! : 1);
  // Below the mark, a section with a name of its own is no Timeline by that name: it came back if its entries did.
  const isBack = (section: Section) => back.has(section) && (!section.below || IS_TIMELINE_NAME.test(section.name) || section.said.filter(line => line.dated).every(isHere(section)));
  const isSent = (section: Section) => isBack(section) || section.said.every(isHere(section));
  const left = kept.filter(section => !isSent(section));
  const isHidden = ({ from, to, joined }: Section): boolean => was.hidden.slice(from, to).includes(true) || (joined !== undefined && isHidden(joined));
  return { ...said, left: left.map(section => textOf(was, section)), own: false, hidden: left.some(isHidden) };
}
