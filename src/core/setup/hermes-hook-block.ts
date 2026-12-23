/**
 * hermes-hook-block.ts — edits gbrain's marked block in Hermes's config.yaml
 * without touching what the user keeps there.
 *
 * YAML allows one top-level `hooks:` key and gbrain's block carries it, so a
 * hook of the user's own (a `pre_tool_call` guard, say) has to go inside the
 * block or right under its end marker. The block is therefore edited line by
 * line and never rebuilt. gbrain owns the entries under its event whose command
 * is one gbrain writes; every other line is the user's.
 *
 * Every edit is checked before it is returned: read as YAML, the file must hold
 * the same as before except for gbrain's own entries. When it does not, or when
 * the file cannot be read, the answer is null and the caller changes nothing.
 */
import { isDeepStrictEqual } from 'node:util';
import { loadBoundedYaml } from '../data-frontmatter.ts';
import { probeBlock, removeBlock, spliceBlock, type BlockMarkers } from '../managed-block.ts';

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
  } catch { // silent-read-ok: null says the file is not YAML gbrain can read, and every caller then leaves it as it is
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

  /** gbrain's entries: the command line and the deeper lines right after it. A comment or a blank line ends the entry, so neither is ever deleted. */
  own(lanes: readonly L[]): Array<OwnEntry<L>> {
    const out: Array<OwnEntry<L>> = [];
    for (let at = this.begin + 1; at < this.end; at++) {
      const m = /^( *)- command: (".*")\s*$/.exec(this.lines[at]!);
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
  for (const e of more.reverse()) block.delete(e.at, e.to);
  if (first) block.lines[first.at] = block.lines[first.at]!.replace(/".*"/, () => JSON.stringify(command));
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
  for (const e of block.own(lanes).reverse()) block.delete(e.at, e.to);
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

/** One past the last line of the section that starts before `from`: indented lines belong to it, comments and blank lines only when one follows. */
function sectionEnd(lines: string[], from: number): number {
  let end = from;
  for (let i = from; i < lines.length; i++) {
    if (/^[ \t]+\S/.test(lines[i]!)) end = i + 1;
    else if (!isBlank(lines[i]!) && !isComment(lines[i]!)) break;
  }
  return end;
}

/** `now` with its hooks: section (the end of the file when it has none) replaced by the block of `text` and what is under it; null when that would change anything else. */
function withSectionBack<L extends string>(b: HookBlock<L>, text: string, now: string): string | null {
  const block = new BlockLines(b, text);
  const lines = now.split('\n');
  const found = lines.findIndex((l) => /^hooks\s*:/.test(l));
  const hooks = found >= 0 ? found : lines.at(-1) === '' ? lines.length - 1 : lines.length;
  const section = block.lines.slice(block.begin, sectionEnd(block.lines, block.end + 1)).map((l) => l.replace(/^\uFEFF/, ''));
  lines.splice(hooks, found >= 0 ? sectionEnd(lines, hooks + 1) - hooks : 0, ...section);
  const next = lines.join('\n');
  const [before, during, after] = [text, now, next].map(readHermesConfig);
  return before && during && isDeepStrictEqual(after, { ...during, hooks: before.hooks }) ? next : null;
}

export interface SetAside {
  /** The file while Hermes rewrites it. */
  during: string;
  /** The file to write once Hermes has left `now`; null to leave Hermes's version. */
  after: (now: string) => string | null;
}

/**
 * How to take the block out while a Hermes command rewrites config.yaml, and how to put it back unchanged. Null:
 * leave it in, because gbrain's entries cannot be taken out without changing something of the user's. Hooks of the
 * user's own stay in the file meanwhile, so a run that is cut short leaves them in place. If Hermes changed the
 * hooks: section itself, its version stays; if the section is gone, the whole of it comes back.
 */
export function setBlockAside<L extends string>(b: HookBlock<L>, text: string): SetAside | null {
  const aside = removeBlockEntries(b, text, Object.keys(b.lanes) as L[]);
  if (aside === null) return null;
  const whole = removeBlock(b.markers, text).text;
  if (isDeepStrictEqual(readHermesConfig(aside), readHermesConfig(whole))) {
    return { during: whole, after: (now) => (/^hooks\s*:/m.test(now) ? null : spliceBlock(b.markers, now, probeBlock(b.markers, text).interior!)) };
  }
  return {
    during: aside,
    after: (now) => {
      const { hooks } = readHermesConfig(now) ?? {};
      if (now === aside) return text;
      return hooks === undefined || isDeepStrictEqual(hooks, readHermesConfig(aside)?.hooks) ? withSectionBack(b, text, now) : null;
    },
  };
}
