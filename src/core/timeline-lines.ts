/**
 * Where a page's Timeline begins: the one reader of that rule on PGLite and Postgres (`halves` in rust-next's gbrain-pages is its twin, and both
 * run test/fixtures/timeline-lines/pages.json). It reads a body line by line, so the whole-text readers, the streamed page scan and the
 * renderers of large pages all ask the same code.
 *
 * The rule. The first of these lines is the page's mark, and everything below it is the Timeline:
 *   1. `<!-- timeline -->`, what serializeMarkdown writes, or `<!--timeline-->`
 *   2. `--- timeline ---`
 *   3. `---` with text above it, when the next line with text is exactly `## Timeline` or `## History` (older pages)
 * A mark quoted in a closed fenced code block is an example. When the page's fences don't pair up, no block is trusted and the first mark counts,
 * wherever it stands.
 *
 * Without a mark (#2225), the first `## Timeline …` or `## History …` heading with text above it begins the Timeline if nothing but dated bullets
 * and their continuation lines stand below it, up to the next H2. Only that section is the Timeline, heading included. A heading in a code block
 * is an example once the block is closed (#11927); below a block that never closes, and below a line in it that could have opened another one, the
 * heading counts, because a missing fence line must not hide a Timeline.
 *
 * Depends only on fence-scan.ts, so that fence writers can use it.
 */
import { fenceLine, stepFence, type FenceLine, type FenceWalk } from './fence-scan.ts';

/** A trimmed line that can begin the Timeline: a marker, or a `---` ('dash') that counts only after content and before isTimelineHeadingAfterDash. */
export function timelineSentinelKind(trimmed: string): 'marker' | 'dash' | null {
  if (trimmed === '<!-- timeline -->' || trimmed === '<!--timeline-->' || /^---\s+timeline\s+---$/i.test(trimmed)) return 'marker';
  return trimmed === '---' ? 'dash' : null;
}

export function isTimelineHeadingAfterDash(trimmed: string): boolean {
  return /^##\s+(timeline|history)\s*$/i.test(trimmed);
}

export function isBareTimelineHeading(raw: string): boolean {
  return /^##\s+(timeline|history)\b/i.test(raw.trim());
}

/** A bullet whose text starts with a 4-digit year (optionally bolded), e.g. `- 2024-05-01: Series A closed`, `- 2020: Founded`. */
const DATED_BULLET_RE = /^\s*[-*+]\s+\**\d{4}\b/;

/** A line after a bare timeline heading: the next H2 ends the section, 'other' disqualifies the heading. */
export function bareTimelineSectionLine(raw: string, datedBullets: number): 'end' | 'blank' | 'bullet' | 'wrap' | 'other' {
  const trimmed = raw.trim();
  if (/^##\s+\S/.test(trimmed)) return 'end';
  if (trimmed.length === 0) return 'blank';
  if (DATED_BULLET_RE.test(raw)) return 'bullet';
  if (datedBullets > 0 && /^\s{2,}\S/.test(raw)) return 'wrap';
  return 'other';
}

export interface TimelineMark<T> { from: number; at: T }
/** A bare section: `to` is the line of the next H2, or null while it goes on. */
export interface TimelineSection<T> { from: number; to: number | null; at: T; bullets: number; isInBlock: boolean }

/** Give each line to `line`, then its fence to `end`. `at` is called for a line that may begin the Timeline; its value comes back with the answer. */
export class TimelineFinder<T> {
  private index = -1;
  private hasText = false;

  private readonly walk: FenceWalk = { opener: null, mispaired: false };
  private first: TimelineMark<T> | null = null;
  private quoted: TimelineMark<T> | null = null;
  private outside: TimelineMark<T> | null = null;
  private rule: { mark: TimelineMark<T>; walk: FenceWalk } | null = null;

  private readonly block: FenceWalk = { opener: null, mispaired: false };
  private open: TimelineSection<T> | null = null;
  private inBlock: TimelineSection<T> | null = null;
  private section: TimelineSection<T> | null = null;

  /** No later line can change the answer. */
  get isDecided(): boolean { return this.first !== null; }

  line(text: string, at: () => T): void {
    this.index++;
    if (this.first) return;
    const trimmed = text.trim();
    if (trimmed.length > 0) this.stepMark(trimmed, at);
    if (!this.first && !this.section) this.stepSection(text, at);
    if (trimmed.length > 0) this.hasText = true;
  }

  end(fence: FenceLine | null): void {
    if (this.first || !fence) return;
    stepFence(this.walk, fence);
    const block = this.block, wasOpen = block.opener !== null;
    stepFence(block, { ...fence, deep: false });
    if (!wasOpen || block.opener) return;
    block.mispaired = false;
    this.inBlock = null;
    if (this.open?.isInBlock) this.open = null;
  }

  /** The marks and sections that can still be the answer, for a caller that collects what stands in each. */
  live(): { marks: TimelineMark<T>[]; sections: TimelineSection<T>[] } {
    const marks = this.first ? [this.first] : [this.quoted, this.outside];
    const sections = this.first ? [] : [this.inBlock, this.section, this.open];
    return { marks: marks.filter(m => m !== null), sections: sections.filter(s => s !== null) };
  }

  /** The answer once every line was given. */
  found(): { mark: TimelineMark<T> } | { section: TimelineSection<T> } | null {
    const mark = this.first ?? (this.walk.opener || this.walk.mispaired ? this.quoted : this.outside);
    if (mark) return { mark };
    if (this.open && this.open.bullets > 0) this.keep(this.open);
    const section = this.inBlock ?? this.section;
    return section && { section };
  }

  private stepMark(trimmed: string, at: () => T): void {
    const rule = this.rule;
    this.rule = null;
    if (rule && isTimelineHeadingAfterDash(trimmed)) this.addMark(rule.mark, rule.walk);
    if (this.first) return;
    const kind = timelineSentinelKind(trimmed);
    if (kind === null || (kind === 'dash' && !this.hasText)) return;
    const mark = { from: this.index, at: at() };
    if (kind === 'marker') this.addMark(mark, this.walk);
    else this.rule = { mark, walk: { ...this.walk } };
  }

  /** A mark outside every block is the answer unless one quoted in a block stands above it: that one wins if the fences don't pair up. */
  private addMark(mark: TimelineMark<T>, walk: FenceWalk): void {
    if (walk.opener) this.quoted ??= mark;
    else if (!this.quoted || walk.mispaired) this.first = this.quoted ?? mark;
    else this.outside ??= mark;
  }

  private stepSection(text: string, at: () => T): void {
    if (this.open) {
      const step = bareTimelineSectionLine(text, this.open.bullets);
      if (step === 'bullet') this.open.bullets++;
      if (step !== 'end' && step !== 'other') return;
      if (step === 'end' && this.open.bullets > 0) this.keep({ ...this.open, to: this.index });
      this.open = null;
      if (this.section) return;
    }
    const isInBlock = this.block.opener !== null && !this.block.mispaired;
    if (!this.hasText || (isInBlock && this.inBlock) || !isBareTimelineHeading(text)) return;
    this.open = { from: this.index, to: null, at: at(), bullets: 0, isInBlock };
  }

  private keep(section: TimelineSection<T>): void {
    if (section.isInBlock) this.inBlock ??= section;
    else this.section ??= section;
  }
}

const noValue = () => null;

/** Where the Timeline of a body begins and ends, in lines: below its mark, or its bare section from the heading on. */
export function findTimeline(lines: readonly string[]): { from: number; to: number; isMark: boolean } | null {
  const finder = new TimelineFinder<null>();
  for (const line of lines) {
    finder.line(line, noValue);
    if (finder.isDecided) break;
    finder.end(fenceLine(line));
  }
  const found = finder.found();
  if (!found) return null;
  if ('mark' in found) return { from: found.mark.from, to: lines.length, isMark: true };
  return { from: found.section.from, to: found.section.to ?? lines.length, isMark: false };
}

/** Index of the body line that marks the Timeline, or -1. Body lines only: the `---` lines of frontmatter would count as rule 3. */
export function findTimelineSplitIndex(lines: readonly string[]): number {
  const found = findTimeline(lines);
  return found?.isMark ? found.from : -1;
}

/** findTimelineSplitIndex for a whole file's lines: the frontmatter block is skipped. */
export function findTimelineMarkInFile(lines: readonly string[]): number {
  const close = lines[0]?.trim() === '---' ? lines.findIndex((line, i) => i > 0 && line.trim() === '---') : -1;
  const at = findTimelineSplitIndex(lines.slice(close + 1));
  return at === -1 ? -1 : close + 1 + at;
}

/** #7738: a timeline-less body whose own dated '## Timeline …' section would be split off as bare; it ends with an empty sentinel. */
export function needsEmptyTimelineSentinel(body: string): boolean {
  const found = findTimeline(body.split('\n'));
  return found !== null && !found.isMark;
}
