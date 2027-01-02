/**
 * GST-2468: a label-only maintenance page write (`managed_maintenance_page` with `label_edit`) changes the page's
 * privacy labels and nothing else, so its canonical file keeps its own bytes: only the label lines are removed, replaced
 * or appended to the frontmatter block (page-prepare.ts labelEditFile). The edit names `set` (a key and its plain
 * scalar value, or for `readable_by` its readers as a one-line flow list, GST-2476) and `remove` (keys), both among
 * LABEL_KEYS and READERS_KEY. The editor reads no YAML: a label line it cannot edit as one line (a block scalar or other
 * multi-line value, a duplicate key, a value that needs quoting, no frontmatter block) returns null, and the write refuses
 * instead of re-rendering the file. One multi-line form is edited (GBRA-582 item 9): a block list of plain items, the way
 * put_page renders `readable_by`, is replaced together with its item lines.
 */
import { opError } from '../ops/contract.ts';
import { ACCESS_ID_RE, hasReaders } from '../access/principals.ts';
import { loadBoundedYaml } from '../data-frontmatter.ts';
import { noncanonicalPrivateRequest } from './visibility-request.ts';
import { HOUSEHOLD_TYPE } from '../household/record.ts';

/** The frontmatter keys a label edit may touch: visibility and the privacy aliases (search/private-visibility.ts PRIVACY_ALIASES). */
export const LABEL_KEYS: readonly string[] = ['visibility', 'access', 'confidentiality'];
const PLAIN_VALUE = /^[A-Za-z][A-Za-z0-9_-]*$/;
/** A value a label edit can write as one unquoted line. */
export const isPlainLabelValue = (value: unknown): value is string => typeof value === 'string' && PLAIN_VALUE.test(value);

/** GST-2476: the readers key, written as `readable_by: [alice-example, group:team-a]` (repair/readers.ts). */
export const READERS_KEY = 'readable_by';
/** Every key a label edit may touch. */
export const EDIT_KEYS: readonly string[] = [...LABEL_KEYS, READERS_KEY];
const READER = new RegExp(`^(?:group:|member:)?${ACCESS_ID_RE.source.slice(1, -1)}$`);
/** Readers a label edit can write as one flow-list line: 1-256 member ids or group:<id>, each in its canonical spelling. */
export const isPlainReaders = (value: unknown): value is string[] => Array.isArray(value) && value.length >= 1 && value.length <= 256
  && value.every(entry => typeof entry === 'string' && READER.test(entry));
const plainValue = (key: string, value: unknown) => key === READERS_KEY ? isPlainReaders(value) : isPlainLabelValue(value);

export interface LabelEdit { set: Record<string, string | string[]>; remove: string[] }

/** The intent's label_edit, validated, or undefined when the intent carries none. */
export function readLabelEdit(value: unknown): LabelEdit | undefined {
  if (value === undefined || value === null) return undefined;
  const edit = value as { set?: unknown; remove?: unknown };
  const set = edit.set ?? {}, remove = edit.remove ?? [];
  const valid = typeof set === 'object' && set !== null && !Array.isArray(set) && Array.isArray(remove)
    && Object.entries(set).every(([key, v]) => EDIT_KEYS.includes(key) && plainValue(key, v))
    && remove.every(key => typeof key === 'string' && EDIT_KEYS.includes(key) && !Object.hasOwn(set, key));
  if (!valid) throw opError('invalid_params', 'The label edit names a key or value a label edit cannot write.',
    `A label edit sets or removes only ${EDIT_KEYS.join(', ')}, each value a plain word (${READERS_KEY}: a list of member ids and group: ids). This is a gbrain planning defect: report it with the gbrain version; nothing was written.`);
  return { set: Object.fromEntries(Object.entries(set as LabelEdit['set']).map(([key, v]) => [key, Array.isArray(v) ? [...v] : v])), remove: [...new Set(remove as string[])] };
}

/** frontmatter with the edit applied (key order kept, a new key last). */
export function labelEditedFrontmatter(frontmatter: Record<string, unknown>, edit: LabelEdit): Record<string, unknown> {
  return Object.assign(Object.fromEntries(Object.entries(frontmatter).filter(([key]) => !edit.remove.includes(key))), edit.set);
}

const KEY_LINES: Record<string, RegExp> = {
  visibility: /^visibility[ \t]*:(?:[ \t]|\r?\n|$)/, access: /^access[ \t]*:(?:[ \t]|\r?\n|$)/, confidentiality: /^confidentiality[ \t]*:(?:[ \t]|\r?\n|$)/,
  readable_by: /^readable_by[ \t]*:(?:[ \t]|\r?\n|$)/,
};
/**
 * GST-2519: `text`, a file under a declared storage.db_only path about to be imported over its page, with each privacy
 * label the stored page holds and the file does not state, so an import there never widens who reads the page; a label
 * the file states (narrower or wider) is the owner's and applies. Null when there is nothing to keep.
 */
export function withStoredLabels(text: string, stored: Record<string, unknown> | null | undefined, incoming: Record<string, unknown>): string | null {
  const kept = storedLabelsToKeep(stored, incoming);
  const blankVisibility = isBlankVisibility(incoming);
  if (!kept.length && !(stored && blankVisibility)) return null;
  const lines = kept.map(key => `${key}: ${JSON.stringify(stored![key])}\n`).join('');
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  const body = text.slice(bom.length);
  const lead = /^(?:[ \t\r]*\n)*/.exec(body)![0];
  const open = /^---[ \t]*\r?\n/.exec(body.slice(lead.length));
  const close = open ? /^---[ \t]*(?:\r?\n|$)/m.exec(body.slice(lead.length + open[0].length)) : null;
  let mapping = false;
  if (open && close) {
    try {
      const block = loadBoundedYaml(body.slice(lead.length + open[0].length, lead.length + open[0].length + close.index));
      mapping = block == null || (typeof block === 'object' && !Array.isArray(block));
    } catch { mapping = false; }
  }
  if (!open || !close || !mapping) return `${bom}---\n${lines}---\n${body}`;
  const from = lead.length + open[0].length, at = from + close.index;
  const gone = blankVisibility ? [...kept, 'visibility'] : kept;
  const blank = (line: string) => gone.includes(BLANK_LABEL_LINE.exec(line)?.[1] ?? '');
  const block = body.slice(from, at).split('\n').filter((line, i, all) => !(i < all.length - 1 && blank(line))).join('\n');
  return bom + body.slice(0, from) + block + lines + body.slice(at);
}

const BLANK_LABEL_LINE = /^(visibility|access|confidentiality|readable_by)[ \t]*:[ \t]*(?:~|null|Null|NULL|'[ \t]*'|"[ \t]*")?[ \t]*\r?$/;

/** A label that states nothing: absent, null or blank. */
const blankLabel = (value: unknown) => value == null || (typeof value === 'string' && value.trim() === '');

/** Text without a word in `visibility` states nothing, yet with it there `access` and `confidentiality` do not count, so it never stays on a page that is replaced. */
export const isBlankVisibility = (frontmatter: Record<string, unknown>) => typeof frontmatter.visibility === 'string' && blankLabel(frontmatter.visibility);

/** GST-2519: the privacy labels the stored page holds that the incoming frontmatter does not state (absent, null or blank). */
export function storedLabelsToKeep(stored: Record<string, unknown> | null | undefined, incoming: Record<string, unknown>): string[] {
  return EDIT_KEYS.filter(key => stored?.[key] != null && blankLabel(incoming[key]));
}

/**
 * A text that replaces a page whole keeps what the page says about who reads it: each such key the text leaves out is
 * put into its frontmatter, and only a value the text states changes one. Without `readers`, a missing `readable_by` is
 * left to the caller, which refuses it. Answers the keys that were kept.
 */
export function keepLeftOutLabels({ type, frontmatter }: { type: string; frontmatter: Record<string, unknown> }, stored: Record<string, unknown> | null | undefined, readers = true): string[] {
  if (!stored) return [];
  const asksPrivate = stored.visibility === 'private' || noncanonicalPrivateRequest('', stored);
  // `visibility` decides over the other labels, so one that opens the page never comes back over one the text states.
  const opens = !asksPrivate && LABEL_KEYS.some(key => key !== 'visibility' && !blankLabel(frontmatter[key]));
  const kept = storedLabelsToKeep(stored, frontmatter).filter(key => key !== READERS_KEY && !(opens && key === 'visibility'));
  if (asksPrivate && !kept.includes('visibility') && blankLabel(frontmatter.visibility)) kept.unshift('visibility');
  // Its key alone closes the page, also without a value.
  if ('pinned_question' in stored && frontmatter.pinned_question == null) kept.push('pinned_question');
  // Who reads a household record follows from its subjects (household/placement.ts).
  if (readers && hasReaders(stored) && !hasReaders(frontmatter) && type !== HOUSEHOLD_TYPE) kept.push(READERS_KEY);
  for (const key of kept) frontmatter[key] = key === 'visibility' && asksPrivate ? 'private' : stored[key];
  if (isBlankVisibility(frontmatter)) delete frontmatter.visibility;
  return kept;
}

const listEntry = (entry: string) => (loadBoundedYaml(`[${entry}]`) as unknown[])[0] === entry ? entry : `'${entry}'`;
const valueText = (value: string | string[]) => Array.isArray(value) ? `[${value.map(listEntry).join(', ')}]` : value;
const keyLine = (key: string) => KEY_LINES[key] ?? /(?!)/;
/** One plain scalar item of a block list (`  - alice-example`): a label written that way is edited as its key line plus these. */
const BLOCK_ITEM = /^[ \t]+-[ \t]+[^\s|>&*!#\[{][^\n]*?\r?\n?$/;

/**
 * text with the edit applied to its frontmatter lines, and the file's head through the closing --- line, or null when
 * a label line cannot be edited as one line. Every other byte is kept: key order, other keys, comments, line endings, the body.
 */
export function spliceLabelLines(text: string, edit: LabelEdit): { text: string; head: string } | null {
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  const lines = text.slice(bom.length).split(/(?<=\n)/);
  if (!/^---[ \t]*\r?\n$/.test(lines[0] ?? '')) return null;
  const close = lines.findIndex((line, index) => index > 0 && /^---[ \t]*(?:\r?\n)?$/.test(line));
  if (close < 0) return null;
  const block = lines.slice(1, close);
  const items = new Set<number>();
  for (const key of [...edit.remove, ...Object.keys(edit.set)]) {
    const at = block.flatMap((line, index) => keyLine(key).test(line) ? [index] : []);
    if (at.length > 1) return null;
    if (!at.length) continue;
    const value = block[at[0]!]!.slice(block[at[0]!]!.indexOf(':') + 1).trim();
    let next = at[0]! + 1;
    if (!value) while (BLOCK_ITEM.test(block[next] ?? '')) items.add(next++);
    if ((!value && next === at[0]! + 1 && (key !== 'visibility' || /^[ \t]*-(?:[ \t]|\r?\n|$)/.test(block[next] ?? ''))) || /^[|>&*!]/.test(value) || /^[ \t]+\S/.test(block[next] ?? '')) return null;
  }
  const kept = block.filter((line, index) => !items.has(index) && !edit.remove.some(key => keyLine(key).test(line)));
  const eol = lines[0]!.endsWith('\r\n') ? '\r\n' : '\n';
  for (const [key, value] of Object.entries(edit.set)) {
    const at = kept.findIndex(line => keyLine(key).test(line));
    if (at >= 0) kept[at] = `${key}: ${valueText(value)}${kept[at]!.endsWith('\r\n') ? '\r\n' : '\n'}`;
    else kept.push(`${key}: ${valueText(value)}${eol}`);
  }
  const head = bom + lines[0] + kept.join('') + lines[close];
  return { text: head + lines.slice(close + 1).join(''), head };
}

/**
 * GST-2603: a label write's refusal when the page's file holds the page but cannot take `edit` line by line (`keys`: what
 * still differs, empty when the label line itself cannot be edited). Repairs count `label_edit_refused` as the page declining
 * the write, never toward the run's systemic-failure stop (repair/core.ts), whether the preview's check, the apply's check or
 * the managed publish (labelEditFile) refuses.
 */
export function labelEditRefused(page: { source_id: string; slug: string }, keys: string[], edit: LabelEdit): ReturnType<typeof opError> {
  const ref = `${page.source_id}:${page.slug}`;
  const labels = [...Object.keys(edit.set), ...edit.remove].join(', ') || 'the label';
  return keys.length
    ? opError('label_edit_refused', `${ref} was not written: with only its label lines edited, its file still differs from the page in ${keys.join(', ')}.`,
      `In the page's file, make ${keys.join(', ')} match the page (gbrain get --source ${page.source_id} -- ${page.slug} prints it), commit it, run gbrain sync --source ${page.source_id}, then preview the repair again.`,
      { reason: 'file_differs', detail: keys.join(',') })
    : opError('label_edit_refused', `${ref} was not written: its file's ${labels} line cannot be edited as one line.`,
      `In the page's file, write ${labels} as one plain line in the frontmatter block (no block or multi-line value, no duplicate key; add a frontmatter block if the file has none), commit it, run gbrain sync --source ${page.source_id}, then preview the repair again.`,
      { reason: 'label_line', detail: labels });
}
