/**
 * hermes-hook-block.ts — edits gbrain's marked block in Hermes's config.yaml
 * without touching what the user keeps there.
 *
 * YAML allows one top-level `hooks:` key and gbrain's block carries it, so a
 * hook of the user's own (a `pre_tool_call` guard, say) has to go inside the
 * block or right under its end marker. The block is therefore edited line by
 * line and never rebuilt. gbrain owns the entries under its event whose command
 * is one gbrain writes; every other line is the user's. A note the user put on a
 * line of gbrain's entry stays as a comment when the entry goes.
 *
 * Every edit is checked before it is returned: read as YAML, the file must hold
 * the same as before except for gbrain's own entries. When it does not, or when
 * the file cannot be read, the answer is null and the caller changes nothing.
 */
import { isDeepStrictEqual } from 'node:util';
import { dump } from 'js-yaml';
import { loadBoundedYaml } from '../data-frontmatter.ts';
import { probeBlock, removeBlock, type BlockMarkers } from '../managed-block.ts';

export interface HookBlock<L extends string> {
  markers: BlockMarkers;
  event: string;
  /** In the order the block lists them, with each entry's timeout. */
  lanes: Record<L, { timeout: number }>;
  /** The lane whose command this is, byte for byte; null for anything gbrain did not write. */
  laneOf: (command: unknown) => L | null;
}

type Mapping = Record<string, unknown>;
interface OwnEntry<L> { at: number; to: number; command: string; lane: L }

const isMapping = (v: unknown): v is Mapping => typeof v === 'object' && v !== null && !Array.isArray(v);
const isBlank = (line: string) => line.trim() === '';
const isComment = (line: string) => /^\s*#/.test(line);
const indentOf = (line: string) => /^ */.exec(line)![0].length;

/** config.yaml as a mapping ({} when empty); null when it does not parse or is something else. */
export function readHermesConfig(text: string): Mapping | null {
  try {
    const doc = loadBoundedYaml(text) ?? {};
    return isMapping(doc) ? doc : null;
    // silent-read-ok: null says the file is not YAML gbrain can read, and every caller then leaves it as it is
  } catch {
    return null;
  }
}

/** The commands under the event, in file order. */
function commandsIn(doc: Mapping | null, event: string): unknown[] {
  const list = isMapping(doc?.hooks) ? doc.hooks[event] : undefined;
  return Array.isArray(list) ? list.map((e) => (isMapping(e) ? e.command : undefined)) : [];
}

/** gbrain's commands under the event; read from the block's lines when the file is not YAML gbrain can read. */
export function ownEntries<L extends string>(b: HookBlock<L>, text: string): Array<{ lane: L; command: string }> {
  const doc = readHermesConfig(text);
  if (doc === null) return probeBlock(b.markers, text).state === 'present' ? new BlockLines(b, text).own(Object.keys(b.lanes) as L[]) : [];
  return commandsIn(doc, b.event).flatMap((command) => {
    const lane = b.laneOf(command);
    return lane ? [{ lane, command: command as string }] : [];
  });
}

/** Each lane's first command under the event. */
export function ownCommands<L extends string>(b: HookBlock<L>, text: string): Partial<Record<L, string>> {
  const out: Partial<Record<L, string>> = {};
  for (const { lane, command } of ownEntries(b, text)) out[lane] ??= command;
  return out;
}

/** The config without the entries of these lanes; an event or a hooks: key that only held them is gone too. */
function without<L extends string>(b: HookBlock<L>, doc: Mapping, lanes: readonly L[]): Mapping {
  if (!('hooks' in doc)) return doc;
  const { hooks, ...rest } = doc;
  if (hooks === null) return rest;
  if (!isMapping(hooks)) return doc;
  const { [b.event]: list, ...events } = hooks;
  const kept = Array.isArray(list) ? list.filter((e) => { const lane = b.laneOf(isMapping(e) ? e.command : null); return !lane || !lanes.includes(lane); }) : list ?? [];
  const next = Array.isArray(kept) && kept.length === 0 ? events : { ...events, [b.event]: kept };
  return Object.keys(next).length ? { ...rest, hooks: next } : rest;
}

/** Whether config.yaml holds hooks besides gbrain's own. */
export function hasUserHooks<L extends string>(b: HookBlock<L>, text: string): boolean {
  const doc = readHermesConfig(text);
  return doc !== null && 'hooks' in without(b, doc, Object.keys(b.lanes) as L[]);
}

function changesOnly<L extends string>(b: HookBlock<L>, text: string, next: string, lanes: readonly L[]): boolean {
  const [before, after] = [readHermesConfig(text), readHermesConfig(next)];
  return before !== null && after !== null && isDeepStrictEqual(without(b, before, lanes), without(b, after, lanes));
}

/** An entry's first line as gbrain writes it, with whatever note the user put behind it. */
const ENTRY_LINE = /^( *)- command: ("(?:[^"\\]|\\.)*")\s*(#.*)?$/;

/** The block of a text, as lines to edit in place. */
class BlockLines<L extends string> {
  readonly lines: string[];
  readonly begin: number;
  end: number;
  private readonly cr: string;

  constructor(private readonly b: HookBlock<L>, text: string) {
    this.lines = text.split('\n');
    const at = (marker: string) => this.lines.findIndex((l) => l.replace(/^\uFEFF/, '').replace(/\r$/, '') === marker);
    this.begin = at(b.markers.begin);
    this.end = at(b.markers.end);
    this.cr = this.lines[this.begin]!.endsWith('\r') ? '\r' : '';
  }

  text(): string { return this.lines.join('\n'); }
  interior(): string[] { return this.lines.slice(this.begin + 1, this.end); }
  insert(at: number, added: string[]): void { this.lines.splice(at, 0, ...added.map((l) => l + this.cr)); this.end += added.length; }
  delete(at: number, to: number): void { this.lines.splice(at, to - at); this.end -= to - at; }

  /** The first such line in the block, or -1. */
  find(is: (line: string) => boolean): number {
    const i = this.interior().findIndex(is);
    return i < 0 ? -1 : this.begin + 1 + i;
  }

  /**
   * Takes an entry out. What gbrain did not write there stays as a comment: a note behind the command, a setting the
   * user added, a changed or annotated timeout line.
   */
  drop(entry: OwnEntry<L>): void {
    const written = `timeout: ${this.b.lanes[entry.lane].timeout}`;
    const kept = this.lines.slice(entry.at, entry.to).flatMap((line, i) => {
      const note = i === 0 ? ENTRY_LINE.exec(line)![3] : line.trim() === written ? undefined : `# ${line.trim()}`;
      return note ? [`${' '.repeat(indentOf(this.lines[entry.at]!))}${note.trimEnd()}${this.cr}`] : [];
    });
    this.lines.splice(entry.at, entry.to - entry.at, ...kept);
    this.end -= entry.to - entry.at - kept.length;
  }

  /** gbrain's entries: the command line and the deeper lines right after it, up to a comment or a blank line. */
  own(lanes: readonly L[]): Array<OwnEntry<L>> {
    const out: Array<OwnEntry<L>> = [];
    for (let at = this.begin + 1; at < this.end; at++) {
      const m = ENTRY_LINE.exec(this.lines[at]!);
      if (!m) continue;
      let command: unknown;
      try { command = JSON.parse(m[2]!); } catch { continue; }
      const lane = this.b.laneOf(command);
      if (!lane || !lanes.includes(lane)) continue;
      let to = at + 1;
      while (to < this.end && !isBlank(this.lines[to]!) && !isComment(this.lines[to]!) && indentOf(this.lines[to]!) > m[1]!.length) to++;
      out.push({ at, to, command: command as string, lane });
    }
    return out;
  }
}

const isEventLine = (event: string) => (line: string) => /^\s/.test(line) && line.trim() === `${event}:`;
const isHooksLine = (line: string) => line.trimEnd() === 'hooks:';

/** The next line after `at` that is neither blank nor a comment. */
function nextCodeLine(block: BlockLines<string>, at: number): string | undefined {
  return block.lines.slice(at + 1).find((l) => !isBlank(l) && !isComment(l));
}

function insertEntry<L extends string>(b: HookBlock<L>, block: BlockLines<L>, lane: L, command: string): boolean {
  const lines = block as unknown as BlockLines<string>;
  if (block.interior().every((l) => isBlank(l) || isComment(l))) {
    block.insert(block.end, ['hooks:', `  ${b.event}:`]);
  } else if (block.find(isEventLine(b.event)) < 0) {
    const hooks = block.find(isHooksLine);
    if (hooks < 0) return false;
    const first = nextCodeLine(lines, hooks);
    block.insert(hooks + 1, [' '.repeat((first && indentOf(first)) || 2) + `${b.event}:`]);
  }
  const event = block.find(isEventLine(b.event));
  const own = indentOf(block.lines[event]!);
  const item = nextCodeLine(lines, event);
  const dash = item && /^ *- /.test(item) && indentOf(item) >= own ? indentOf(item) : own + 2;
  const order = Object.keys(b.lanes) as L[];
  const before = block.own(order.slice(0, order.indexOf(lane))).at(-1);
  block.insert(before ? before.to : event + 1, [`${' '.repeat(dash)}- command: ${JSON.stringify(command)}`, `${' '.repeat(dash + 2)}timeout: ${b.lanes[lane].timeout}`]);
  return true;
}

/** The text with exactly one entry of this lane in the block, holding `command`; null when that cannot be done without changing something of the user's. */
export function setBlockEntry<L extends string>(b: HookBlock<L>, text: string, lane: L, command: string): string | null {
  const only = (t: string) => { const own = ownEntries(b, t).filter((e) => e.lane === lane); return own.length === 1 && own[0]!.command === command; };
  if (only(text)) return text;
  const block = new BlockLines(b, text);
  const [first, ...more] = block.own([lane]);
  for (const e of more.reverse()) block.drop(e);
  if (first) block.lines[first.at] = block.lines[first.at]!.replace(/"(?:[^"\\]|\\.)*"/, () => JSON.stringify(command));
  else if (!insertEntry(b, block, lane, command)) return null;
  const next = block.text().endsWith('\n') ? block.text() : `${block.text()}\n`;
  return only(next) && changesOnly(b, text, next, [lane]) ? next : null;
}

/**
 * The text without the entries of these lanes; null when that cannot be done
 * without changing something of the user's. The markers go with gbrain's last
 * entry. What the user has in the block stays where it is, and `hooks:` with
 * it while a hook of theirs is in the block or under it.
 */
export function removeBlockEntries<L extends string>(b: HookBlock<L>, text: string, lanes: readonly L[]): string | null {
  const block = new BlockLines(b, text);
  for (const e of block.own(lanes).reverse()) block.drop(e);
  const left = ownEntries(b, block.text());
  if (left.some((e) => lanes.includes(e.lane))) return null;
  if (left.length === 0) {
    const doc = readHermesConfig(block.text());
    if (doc === null) return null;
    const empties = isMapping(doc.hooks) && doc.hooks[b.event] === null ? [isEventLine(b.event), ...(Object.keys(doc.hooks).length === 1 ? [isHooksLine] : [])]
      : doc.hooks === null ? [isHooksLine] : [];
    for (const is of empties) {
      const at = block.find(is);
      if (at >= 0) block.delete(at, at + 1);
    }
    if (block.interior().every(isBlank)) {
      const next = removeBlock(b.markers, block.text()).text;
      return changesOnly(b, text, next, lanes) ? next : null;
    }
    const bom = block.lines[block.begin]!.startsWith('\uFEFF') ? '\uFEFF' : '';
    block.lines.splice(block.end, 1);
    block.lines.splice(block.begin, 1);
    block.lines[0] = bom + block.lines[0]!;
  }
  return changesOnly(b, text, block.text(), lanes) ? block.text() : null;
}

const HOOKS_KEY = /^(?:hooks|"hooks"|'hooks')\s*:/;

/** One past the last line of the section whose key is on line `key`: the indented lines after it, up to the next key. */
function sectionEnd(lines: string[], key: number, withNotes: boolean): number {
  let end = key + 1;
  for (let i = end; i < lines.length; i++) {
    if (isComment(lines[i]!) ? withNotes && /^\s/.test(lines[i]!) : /^[ \t]+\S/.test(lines[i]!)) end = i + 1;
    else if (!isBlank(lines[i]!) && !isComment(lines[i]!)) break;
  }
  return end;
}

const isEmptyHooks = (hooks: unknown) => hooks === undefined || hooks === null || isMapping(hooks) && Object.keys(hooks).length === 0;

/**
 * `now`, which Hermes wrote from `aside`, with the hooks: section of `text` in place of its own (at the end when it
 * has none). In order: the block and all it holds, only its hooks: section, only the user's own hooks, and last the
 * hooks written out anew, for lines that no longer read the same without something Hermes dropped (a YAML anchor), only
 * when Hermes left no hooks whose notes that would lose. The first that reads as `now` with those hooks and nothing else changed is the answer; null when none does.
 */
function withHooksBack<L extends string>(b: HookBlock<L>, text: string, aside: string, now: string): string | null {
  const bom = now.startsWith('\uFEFF') ? '\uFEFF' : '';
  const body = now.slice(bom.length);
  const during = readHermesConfig(body);
  if (!during) return null;
  const cr = body.includes('\r\n') ? '\r' : '';
  const section = (from: string, wrap: boolean): string[][] => {
    const lines = from.replace(/^\uFEFF/, '').split('\n');
    const key = lines.findIndex((l) => HOOKS_KEY.test(l));
    if (key < 0) return [];
    const end = sectionEnd(lines, key, true);
    if (!wrap) return [lines.slice(key, end)];
    const [begin, stop] = [b.markers.begin, b.markers.end].map((m) => lines.findIndex((l) => l.replace(/\r$/, '') === m)) as [number, number];
    const inner = lines.slice(key, end).filter((_, i) => key + i !== begin && key + i !== stop);
    return [lines.slice(Math.min(begin, key), Math.max(stop + 1, end)), [b.markers.begin, ...inner, b.markers.end]];
  };
  const keys = [...body.split('\n').entries()].filter(([, l]) => HOOKS_KEY.test(l)).map(([i]) => i);
  const anew = () => dump({ hooks: readHermesConfig(text)?.hooks }, { lineWidth: -1, noRefs: true, forceQuotes: true, quotingType: '"' }).trimEnd().split('\n');
  for (const [from, candidates] of [[text, section(text, true)], [aside, section(aside, false)], [text, isEmptyHooks(during.hooks) ? [[b.markers.begin, ...anew(), b.markers.end]] : []]] as const) {
    const expected = { ...during, hooks: readHermesConfig(from)?.hooks };
    for (const candidate of candidates) {
      const added = candidate.map((l) => l.replace(/\r$/, '') + cr);
      for (const key of 'hooks' in during ? keys : [-1]) {
        // An empty config is written as `{}`, which nothing can be appended to; comments beside it stay.
        const lines = Object.keys(during).length ? body.split('\n') : [...body.split('\n').filter((l) => isComment(l)), ''];
        const at = key >= 0 ? key : lines.at(-1) === '' ? lines.length - 1 : lines.length;
        lines.splice(at, key >= 0 ? sectionEnd(lines, key, false) - key : 0, ...added);
        const next = bom + (lines.at(-1) === '' ? lines : [...lines, '']).join('\n');
        if (isDeepStrictEqual(readHermesConfig(next), expected)) return next;
      }
    }
  }
  return null;
}

export interface SetAside {
  /** The file while Hermes rewrites it. */
  during: string;
  /** The file to write once Hermes has left `now`; null to leave Hermes's version. */
  after: (now: string) => string | null;
}

/**
 * How to take gbrain's entries out while a Hermes command rewrites config.yaml, and how to put the block back
 * unchanged. Null: leave them in, because they cannot be taken out without changing something of the user's. All the
 * user has in the block stays in the file meanwhile, so a run that is cut short leaves it in place. If Hermes wrote
 * hooks of its own, its version stays; if the hooks are gone, they come back.
 */
export function setBlockAside<L extends string>(b: HookBlock<L>, text: string): SetAside | null {
  const aside = removeBlockEntries(b, text, Object.keys(b.lanes) as L[]);
  if (aside === null) return null;
  return {
    during: aside,
    after: (now) => {
      if (now === aside) return text;
      const hooks = readHermesConfig(now)?.hooks;
      return isEmptyHooks(hooks) || isDeepStrictEqual(hooks, readHermesConfig(aside)?.hooks) ? withHooksBack(b, text, aside, now) : null;
    },
  };
}
