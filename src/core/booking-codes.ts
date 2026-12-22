/**
 * Masks booking confirmation codes in a page `gbrain publish` prepares for an outside reader (#13389).
 *
 * Two steps. The first replaces the codes it is certain about, and only the code, so "on file" appears exactly where a
 * code stood. The second reads what is still visible around the label and reports every line where something could be a
 * code and is not plainly something else (a date, a price, a room), so what the first step cannot place is never shared
 * silently; the caller decides.
 *
 * Both read the labels "confirmation" and "conf". Still published as written: a code under any other label ("PNR",
 * "reference", "confirmed"), one of up to three characters, one that also reads as a year, a date, a price or "3 nights",
 * one written like a word or a name, one in an image or a comma-separated table, and one far from its label.
 */

export const MASKED_CODE = 'on file';

/** One uncertain line: its text in the page and the part before the possible code with every other code masked, which is safe to print. */
export interface UncertainLine { line: string; before: string }
export interface MaskedBookingCodes { text: string; uncertain: UncertainLine[] }

const words = (list: string) => new Set(list.split(/\s+/));

/** Words that may stand between a label and its code without ending the search for it. */
const FILLERS = words('number numbers no nos nr num code codes id ids ref refs reference references is was are the my your our this for of a booking '
  + 'reservation details hotel flight airline train rental car order ticket trip received sent emailed here below above and or new old br nbsp');
/** Ordinary words after "Confirmation:" that are not codes, in capitals or not. */
const ORDINARY = words('pending waiting awaiting awaited needed required requested request received confirmed unconfirmed booked arrived arrives arriving '
  + 'expected complete completed missing unknown later still should would could please there their these those today tomorrow tonight cancelled canceled '
  + 'declined failed passed printed saved attached enclosed email emailed letter message phone page document hotel flight flights airline airport train rental '
  + 'number numbers codes reference before after until about above below under within without between which where while never always checked check shared given '
  + 'follows signed issued refunded refund changed updated update everything nothing something someone hearing process screen dialog dialogue prompt button step '
  + 'required bias none done sent yes booking bookings reservation reservations details status important notice order ticket tickets january february march april '
  + 'june july august september october november december monday tuesday wednesday thursday friday saturday sunday alphanumeric '
  + 'paid open held full hold void unpaid room rooms with from only please name names date dates time times notes note address city');

const DESIGNATOR = /[\s_-]*(?:numbers?|nos?|nr|num|codes?|ids?|refs?|references?)(?![A-Za-z0-9])\.?/iy;
const LABEL = /(?<![A-Za-z0-9])(?:re|e|booking|reservation|flight|hotel)?confirmation(?:s?(?![A-Za-z0-9])|(?=(?:number|code|no|id|ref)\b))|(?<![A-Za-z0-9./])conf(?![A-Za-z0-9]|\/(?![A-Za-z]*\d[A-Za-z0-9]*(?![./A-Za-z0-9]))|\.[A-Za-z0-9/])\.?/gi;
/** "conf123456", "ConfirmationQX7RT2": the code runs on from the label. */
const ATTACHED = /(?<![A-Za-z0-9./#-])(conf(?:irmation(?:number|code|no|id|ref)?)?)([A-Za-z0-9]{5,}(?:-[A-Za-z0-9]+)*)/gi;
/** How "conference2027", "config12345" and "CONFLICT" go on: a word, not a code. */
const WORD_ENDING = /^(?:eren|ig|(?:irm|id|lu|li|us|or|er|es|ed)[a-z]|[aeiloru][A-Za-z]*$)/i;
const TOKEN = /[A-Za-z0-9]+(?:\\?[-–_.][A-Za-z0-9]+)*/g;
const SPACED_CODE = /[A-Z0-9]{2,}(?:[ \u00a0][A-Z0-9]{2,})+(?![A-Za-z0-9-])/y;

const ADDRESS = /\b(?:https?:\/\/|www\.)[^\s<>"')\]]+|<\/?[A-Za-z][^<>]*>|(?<![\w.+-])[\w.+-]+@[\w-]+\.[\w.-]+|&(?:#\w+|[a-z]{2,8});/gi;
/** "<QX7RT2>" is a code in brackets, "<strong>" and "<h2>" are tags. */
const NOT_A_TAG = /^<\/?(?!h[1-6]\b)(?:[A-Za-z]*\d|[A-Z]{5,}\b)/;
/** "[manage][1]" and "[^1]", and the line further down that says what they stand for. */
const NOTE = /\]\[([^\]\n]+)\]|\[(\^[^\]\n]+)\]/g;
const NOTE_TEXT = /^[\s>]*\[([^\]\n]+)\]:/;
const LINK_PARAMETER = /[?&;](?:pnr|conf\w*|locator|record\w*|booking\w*|reservation\w*)=[A-Za-z0-9-]{4,}/i;

const MONTH = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const DAY = '(?:0?[1-9]|[12]\\d|3[01])';
const YEAR = '(?:19|20)\\d{2}';
const TIME = '(?:[01]?\\d|2[0-3])[:.][0-5]\\d(?::[0-5]\\d)?(?: ?[ap]\\.?m\\b)?';
const UNIT = '(?:min(?:ute)?s?|h(?:ou)?rs?|sec(?:ond)?s?|days?|nights?|w(?:ee)?ks?|months?|y(?:ea)?rs?|persons?|people|guests?|adults?|child(?:ren)?|pax|stars?|ways?|beds?|rooms?|stops?|pages?|parts?|steps?|digits?|char(?:acter)?s?)';
/** Numbers that are plainly not a booking code, each standing on its own. */
const PLAIN = new RegExp(`(?<![A-Za-z0-9][-–_.]?)(?:${[
  `${YEAR}[-–./](?:0?[1-9]|1[0-2])(?:[-–./]${DAY}(?:[T ]${TIME}Z?)?)?`, `${DAY}([-–./])${DAY}\\1(?:20)?\\d{2}`, `${DAY}/${DAY}`, YEAR, TIME, '\\d{1,2} ?[ap]\\.?m\\b',
  `${DAY}(?:st|nd|rd|th)?[-–. /]?${MONTH}(?:[-–., /]{1,2}${YEAR}|[-–/']?\\d{2})?`, `${MONTH}[-–. /]?${DAY}(?:st|nd|rd|th)?(?:[-–., /]{1,2}${YEAR})?`,
  `[$€£¥] ?\\d[\\d,.]{0,15}`, `(?:usd|eur|gbp) \\d[\\d,.]{0,15}`, `\\d[\\d,.]{0,15} (?:usd|eur|gbp)`, `\\d{1,3}(?:,\\d{3})+(?= (?!for|and|the|was|has)[a-z]{3})`,
  `\\d{1,3} ${UNIT}`, `v\\d+(?:\\.\\d+)+`, `(?:phone|tel|fax|mobile)\\.?:? ?\\+?[\\d(][\\d ().-]{5,20}\\d`, `\\+\\d{1,3}[ .(-][\\d ().-]{5,18}\\d`, `\\+\\d{10,15}`,
  `(?:flight|train) [a-z]{0,2} ?\\d{1,4}`, `(?:seat|room|suite|gate|terminal|table|floor|unit|page)s?[ :#]{1,2}[a-z]?\\d{1,4}[a-z]?`, `zip[ :]{1,2}\\d{5}`, `(?:on|via) [a-z]{2} ?\\d{1,4}`,
].join('|')})(?![-–_.]?[A-Za-z0-9]|,\\d)|\\d[\\d,.]{0,15} ?%`, 'gi');
/** "24-hour", "120mins", "2nd-floor". Capitals are not read this way: "12ST-ABCD" could be a code. */
const PLAIN_WORD = new RegExp(`(?<![A-Za-z0-9][-–_.]?)(?:\\d{1,3}-?${UNIT}|\\d{0,2}(?:1st|2nd|3rd|[04-9]th|1[1-3]th))(?:-[a-z]+)*(?![-–_.]?[A-Za-z0-9])`, 'g');

/** "GBRAIN_DEBUG", "week1_already_dismissed": a name in code. */
const IDENTIFIER = /(?<![A-Za-z0-9][-–_.]?)(?:(?![A-Z_]{0,40}CONF)[A-Z]{2,}(?:_[A-Z]+)+|(?=[a-z0-9_]{0,40}[a-z]{4})(?![a-z0-9_]{0,40}conf)[a-z0-9]+(?:_[a-z0-9]+)+)(?![-–_.]?[A-Za-z0-9])/g;
/** How many words from its label a code is still looked for on the same line. */
const NEARBY = 20;

/** The text between two words says that the second is the value of the first. */
const VALUE_GAP = /(?:[:#=|–—]|\s-)[\s`*_"'([\\]*$/;
const LIST_GAP = /^[\s`*_"'()[\]]*[,/&+|;]?[\s`*_"'()[\]]*$/;
/** What may stand inside one code. A comma only without a space: "7,482,113" but not "QX7RT2, AB12". */
const INSIDE_CODE = /^(?:[^\S\n]{0,40}[^\sA-Za-z0-9()[\]|,;]{0,2}[^\S\n]{0,40}|,)$/;
const EMPHASIS = /[`*_~\\]/g;
/** "Marriott", "OpenTable": a name. "QxRtPl" is not written like one. */
const NAME = /^(?:[A-Z][a-z]{2,})+$/;

const alnum = (token: string) => token.replace(/[^A-Za-z0-9]/g, '');
const isOrdinary = (token: string) => ORDINARY.has(token.toLowerCase()) || FILLERS.has(token.toLowerCase());
const isCapitals = (token: string) => /^[A-Z]+(?:\\?[-–_.][A-Z]+)*$/.test(token) && !isOrdinary(token);
const isYear = (token: string) => /^(?:19|20)\d{2}$/.test(token);
const mixesDigits = (part: string) => /\d/.test(part) && /[A-Za-z]/.test(part);
/** A link's parameter values are read whole ("?id=QX7-RT2"), and so is a path part in capitals. */
const holdsCode = (link: string) => LINK_PARAMETER.test(link)
  || [...link.matchAll(/=([^&#\s"'>]+)|\/([A-Z0-9-]+)(?![^/?#\s"'>])/g)].some(([, value, part]) => { const code = alnum(value ?? part ?? ''); return code.length >= 5 && (/\d/.test(code) || /^[A-Z]+$/.test(code)); })
  || link.split(/[^A-Za-z0-9]+/).some(part => /^\d{6,}$/.test(part) || /^[A-Z]{6,}$/.test(part) || (part.length >= 5 && mixesDigits(part)));
/** `text` with every match replaced by as many copies of `mark`, so offsets stay true. */
const blank = (text: string, pattern: RegExp, mark = '\n') => text.replace(pattern, match => mark.repeat(match.length));

interface Edit { start: number; end: number; text: string }
interface Scan {
  /** `direct`: nothing but filler since the label. `list`: right after a masked code. `far`: other words in between. */
  mode: 'direct' | 'list' | 'far';
  /** A separator or a word such as "number" says that a value follows. */
  explicit: boolean;
  /** The value stands on a line below its label. */
  below: boolean;
  masked: boolean;
}
const NEW_SCAN: Scan = { mode: 'direct', explicit: false, below: false, masked: false };

/**
 * Where the second step looks: `after` a label or `before` it, `below` a label that has no value on its own line, in a
 * `cell` of a confirmation column or a `title` beside it, and `near` it, on the other lines of its paragraph or section.
 */
interface Reach {
  from: number; to: number; place: 'after' | 'before' | 'below' | 'cell' | 'title' | 'near'; explicit?: boolean;
  /** For `near`: the length of the code masked at the label, which a number elsewhere must share to count. */
  size?: number;
  /** For `near`: only a line that holds nothing else counts. */
  whole?: boolean;
}

class Line {
  edits: Edit[] = [];
  reaches: Reach[] = [];
  doubt: number | null = null;
  /** The text without links, tags and plain numbers, at the same offsets. */
  readonly open: string;
  /** Links and tag attributes that hold something like a code. */
  readonly links: { at: number; labelled: boolean }[] = [];
  constructor(readonly text: string) {
    const bare = text.replace(ADDRESS, (match, at: number) => {
      const link = /^<?(?:https?:|www\.)/i.test(match) || (match.startsWith('<') && match.includes('='));
      if (link && holdsCode(match)) this.links.push({ at, labelled: /confirmation|[?&;]conf\w*=/i.test(match) });
      if (NOT_A_TAG.test(match)) return match;
      return (!link && /^[<&]/.test(match) ? ' ' : '\n').repeat(match.length);
    });
    this.open = blank(blank(blank(bare, PLAIN), PLAIN_WORD), IDENTIFIER);
  }
  mask(start: number, end: number, text = MASKED_CODE): void {
    if (!this.edits.some(edit => start < edit.end && end > edit.start)) this.edits.push({ start, end, text });
  }
  /** The line, or its first `to` characters, with the codes masked. A code `to` falls into is masked whole. */
  shown(to = this.text.length): string {
    let out = this.text.slice(0, to);
    for (const edit of [...this.edits].sort((a, b) => b.start - a.start)) if (edit.start < to) out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
    return out;
  }
  /** `text`, this line at the same offsets, with the masked codes blanked. */
  unmasked(text: string): string {
    const parts: string[] = [];
    let at = 0;
    for (const { start, end } of [...this.edits].sort((a, b) => a.start - b.start)) {
      parts.push(text.slice(at, start), '\n'.repeat(end - start));
      at = end;
    }
    return parts.join('') + text.slice(at);
  }
  unsure(at: number): void { if (this.doubt === null || at < this.doubt) this.doubt = at; }
  /** First step: masks the codes a label speaks for between `from` and `to`. */
  scan(from: number, to: number, start: Partial<Scan>): Scan {
    const state: Scan = { ...NEW_SCAN, ...start };
    const segment = this.open.slice(0, to);
    let last = from;
    let distance = 0;
    TOKEN.lastIndex = from;
    for (let item = TOKEN.exec(segment); item && distance++ < NEARBY; item = TOKEN.exec(segment)) {
      const at = item.index;
      const token = item[0];
      const gap = segment.slice(last, at);
      last = at + token.length;
      if (state.mode === 'direct' && /[.!?;]\s/.test(gap)) state.mode = 'far';
      if (state.mode === 'direct' && /[:#=|–—]|\s-\s/.test(gap)) state.explicit = true;
      if (state.mode === 'list' && !LIST_GAP.test(gap)) state.mode = 'far';
      if (state.mode === 'list' && /^(?:and|or)$/i.test(token)) continue;
      SPACED_CODE.lastIndex = at;
      const spaced = (state.mode === 'direct' && state.explicit) || state.mode === 'list' ? SPACED_CODE.exec(segment)?.[0] : undefined;
      const code = spaced && /\d/.test(spaced) && alnum(spaced).length >= 5 && !/\b[AP]M\b/.test(spaced) && !spaced.split(/\s/).some(isOrdinary) ? spaced : token;
      if (code === spaced || this.isCertain(token, at, gap, to, state, distance)) {
        this.mask(at, at + code.length);
        last = TOKEN.lastIndex = at + code.length;
        state.mode = 'list';
        state.masked = true;
        distance = 0;
      } else if (/\d/.test(token) || isCapitals(token)) state.mode = 'far';
      else this.word(token, at, to, state);
    }
    return state;
  }

  private isCertain(token: string, at: number, gap: string, to: number, state: Scan, distance: number): boolean {
    const size = alnum(token).length;
    const alone = !/[A-Za-z0-9]/.test(this.open.slice(at + token.length, to));
    if (/\d/.test(token)) {
      if (state.mode === 'direct') return size >= (state.explicit && (!state.below || alone) ? 4 : 5);
      return size >= 5 && (state.mode === 'list' || (distance <= 5 && /[:#=]\s+[`*_"'([\\]*$/.test(gap)));
    }
    if (!isCapitals(token) || size < 5) return false;
    return state.mode === 'list' || (state.mode === 'direct' && (state.below ? alone : state.explicit || !/\bCONF/.test(this.text)));
  }

  private word(token: string, at: number, to: number, state: Scan): void {
    if (state.mode !== 'direct') { state.mode = 'far'; return; }
    if (FILLERS.has(token.toLowerCase())) {
      if (/^(?:is|was|are|numbers?|codes?|references?)$/i.test(token)) state.explicit = true;
      return;
    }
    const alone = !/[A-Za-z0-9]/.test(this.open.slice(at + token.length, to));
    if (alnum(token).length >= 5 && /^[A-Za-z]+$/.test(token) && !NAME.test(token) && !isOrdinary(token) && (state.below ? alone : state.explicit)) this.unsure(at);
    if (ORDINARY.has(token.toLowerCase()) && /^\s*:/.test(this.text.slice(at + token.length))) return;
    state.mode = 'far';
  }

  /** Second step: reports what is still visible within reach of a label, could be a code and is not plainly something else. */
  check(): void {
    const visible = this.unmasked(this.open);
    for (const reach of this.reaches) this.checkReach(reach, visible.slice(0, reach.to));
  }

  private checkReach({ from, to, place, explicit = false, size = 0, whole = false }: Reach, visible: string): void {
    const labelInCapitals = /\bCONF/.test(this.text);
    const parts = [...visible.slice(from).matchAll(/[A-Za-z0-9]+/g)].map(part => ({ word: part[0], start: from + part.index, end: from + part.index + part[0].length }));
    /** Words between the label, or the last code masked after it, and `at`. A cell is read whole. */
    const wordsTo = (at: number) => place === 'cell' || place === 'title' ? 0
      : place === 'before' ? parts.filter(part => part.start > at).length
        : parts.filter(part => part.start < at && !this.edits.some(edit => edit.start < at && edit.start > part.start)).length;
    if (place !== 'title' && (place !== 'near' || explicit)) for (const { at } of this.links) if (at >= from && at < to && wordsTo(at) < NEARBY) this.unsure(at);
    const joined = (i: number) => parts[i + 1] !== undefined && INSIDE_CODE.test(visible.slice(parts[i]!.end, parts[i + 1]!.start).replace(EMPHASIS, ''));
    // "abc 123" right after "Confirmation:" is read as one code, "see 12 people" further on is not.
    const codeLike = (i: number) => /\d/.test(parts[i]!.word) || isCapitals(parts[i]!.word)
      || (i === 0 && explicit && parts[i]!.word.length <= 4 && !isOrdinary(parts[i]!.word) && joined(i) && /\d/.test(parts[i + 1]!.word));
    for (let i = 0; i < parts.length; i++) {
      if (!codeLike(i)) continue;
      const first = i;
      while (joined(i) && codeLike(i + 1)) i++;
      const run = parts.slice(first, i + 1).map(part => part.word).join('');
      const { start } = parts[first]!;
      const masked = this.edits.filter(edit => edit.end <= start && edit.end >= from);
      const gap = this.text.slice(Math.max(from, parts[first - 1]?.end ?? 0, ...masked.map(edit => edit.end)), start);
      const follows = visible.slice(parts[i]!.end);
      const alone = parts.length === i - first + 1 && masked.length === 0;
      const value = VALUE_GAP.test(gap) || parts.slice(first, i).some((part, n) => /[:#=]\s/.test(visible.slice(part.end, parts[first + n + 1]!.start))) || (masked.length > 0 && LIST_GAP.test(gap)) || /\b(?:is|was|are)[^A-Za-z0-9]+$/i.test(this.text.slice(from, start));
      const leads = first === 0 && masked.length === 0;
      const named = /^[`*_"')\]]*\s+(?:is|was)\b/.test(follows) || (!this.edits.some(edit => edit.start >= to) && /^[^A-Za-z0-9]*[-–—:,(=|/→][^A-Za-z0-9]*$/.test(follows));
      const flight = /^[A-Z]{2}\d{1,4}$/.test(run);
      const long = run.length >= 5;
      const short = run.length === 4 && !isYear(run);
      const found = /\d/.test(run) ? {
        after: long || (short && (value || leads)), cell: long || short, below: long ? explicit || mixesDigits(run) : short && value, title: long,
        before: (long && (named || !flight || this.edits.length === 0)) || (short && named),
        near: long ? (mixesDigits(run) ? alone || (!whole && (value || (leads && !flight))) : !whole && (explicit || run.length === size) && (alone || value || leads)) : explicit && short && value,
      } : {
        after: long ? !labelInCapitals || explicit || value || masked.length > 0 || leads : short && value, cell: long || (short && value), below: long && (alone || (explicit && (value || leads))), title: long && !labelInCapitals,
        before: long && named, near: long && (alone || (!whole && (value || (explicit && leads)))),
      };
      if (found[place] && wordsTo(start) < NEARBY) this.unsure(start);
    }
  }
}

/** The letters and digits of `text`, in small letters, and where each stood. What cannot stand inside a code becomes a line break. */
function squeeze(text: string): { text: string; at: number[] } {
  const at: number[] = [];
  let squeezed = '';
  for (const { 0: part, index } of text.matchAll(/[A-Za-z0-9]+|[^A-Za-z0-9\s\\_.–-]+/g)) {
    const word = /^[A-Za-z0-9]/.test(part);
    squeezed += word ? part.replace(/[A-Z]+/g, capitals => capitals.toLowerCase()) : '\n';
    for (let i = 0; i < (word ? part.length : 1); i++) at.push(index + i);
  }
  return { text: squeezed, at };
}

/** A code masked in one place must not stay readable in another, however it is spaced there. Capitals matter only in a code of letters. */
function checkRepeats(lines: Line[]): void {
  const codes = new Set(lines.flatMap(line => line.edits.map(edit => alnum(line.text.slice(edit.start, edit.end)))).filter(code => code.length >= 4 && !isYear(code)));
  if (!codes.size) return;
  const visible = lines.map(line => line.unmasked(line.text));
  const squeezed = visible.map(squeeze);
  const page = squeezed.map(line => line.text).join('\n');
  for (const code of codes) {
    const needle = code.toLowerCase();
    if (!page.includes(needle)) continue;
    squeezed.forEach((line, i) => {
      for (let n = line.text.indexOf(needle); n >= 0; n = line.text.indexOf(needle, n + 1)) {
        const [start, end] = [line.at[n]!, line.at[n + needle.length - 1]! + 1];
        const text = visible[i]!;
        if (/[A-Za-z0-9]/.test((text[start - 1] ?? '') + (text[end] ?? '')) || (!/\d/.test(code) && alnum(text.slice(start, end)) !== code)) continue;
        lines[i]!.unsure(start);
        break;
      }
    });
  }
}

/** The rule under a table's head, in a quote or not. */
const isTableRule = (line: string | undefined) => line !== undefined && line.includes('|') && line.includes('-') && /^[\s|:>-]+$/.test(line);

interface Cell { start: number; end: number }
/** The cells of a table row as offsets, without its outer pipes. */
function cells(row: string): Cell[] {
  const pipes = [...row.matchAll(/(?<!\\)\|/g)].map(match => match.index);
  const edges = [...(/^[\s>]*\|/.test(row) ? [] : [-1]), ...pipes, ...(row.trimEnd().endsWith('|') ? [] : [row.length])];
  return edges.slice(1).map((end, i) => ({ start: edges[i]! + 1, end }));
}

export function maskBookingCodes(text: string): MaskedBookingCodes {
  if (!/conf/i.test(text)) return { text, uncertain: [] };
  const lines = text.split('\n').map(line => new Line(line));
  let carried: { state: Scan; skipBlank: boolean } | null = null;
  /** The paragraph under a label, or the whole section when the label is its heading. */
  let near = null as { size: number; section: boolean; explicit: boolean } | null;
  /** The confirmation columns of the table being read. */
  let columns: number[] | null = null;

  const notes = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const end = line.text.length;
    const labels = [...line.open.matchAll(LABEL)].map(match => {
      DESIGNATOR.lastIndex = match.index + match[0].length;
      const designator = DESIGNATOR.exec(line.open)?.[0] ?? '';
      return { start: match.index, end: match.index + match[0].length + designator.length, designator };
    }).filter((label, n, all) => n === 0 || label.start >= all[n - 1]!.end);
    if (labels.length) for (const [, link, footnote] of line.text.matchAll(NOTE)) notes.add((link ?? footnote)!.toLowerCase());
    for (const link of line.links) if (link.labelled) line.unsure(link.at);

    const heads = labels.length > 0 && line.text.includes('|') && isTableRule(lines[i + 1]?.text);
    if (columns && !heads && !line.text.includes('|')) columns = null;
    const row: Cell[] | null = heads || columns ? cells(line.text) : null;
    const cellOf = (at: number): Cell | undefined => row?.find(cell => at >= cell.start && at < cell.end);
    if (row && heads) {
      columns = row.flatMap((cell, n) => labels.some(label => cellOf(label.start) === cell) ? [n] : []);
      row.forEach((cell, n) => { if (!columns!.includes(n)) line.reaches.push({ from: cell.start, to: cell.end, place: 'title' }); });
    } else if (row) {
      for (const n of columns!) if (row[n]) {
        line.scan(row[n].start, row[n].end, { explicit: true });
        line.reaches.push({ from: row[n].start, to: row[n].end, place: 'cell', explicit: true });
      }
    }
    if (row) carried = null;

    if (near && !labels.length) {
      if (line.text.trim() ? near.section && /^\s*#/.test(line.text) : !near.section) near = null;
      else line.reaches.push({ from: 0, to: end, place: 'near', size: near.size, explicit: near.explicit });
    }
    if (carried) {
      if (!line.text.trim()) {
        if (!carried.skipBlank) carried = null;
        continue;
      }
      const to = labels[0]?.start ?? end;
      const state: Scan = line.scan(0, to, carried.state);
      line.reaches.push({ from: 0, to, place: 'below', explicit: carried.state.explicit });
      carried = !labels.length && (state.masked || state.mode === 'direct') ? { state: { ...state, mode: 'direct', masked: false }, skipBlank: state.mode === 'direct' && carried.skipBlank } : null;
    }

    labels.forEach((label, n) => {
      const cell = cellOf(label.start);
      const next = labels[n + 1]?.start ?? end;
      // In a table row a label speaks for its own cell, or for the rest of the row when it stands alone in it.
      const to = cell && (heads || /[A-Za-z0-9]/.test(line.text.slice(label.end, cell.end))) ? Math.min(next, cell.end) : next;
      const state = line.scan(label.end, to, { explicit: label.designator !== '' });
      line.reaches.push({ from: label.end, to, place: 'after', explicit: state.explicit });
      if (n === 0 || cell) {
        const sentence = [...line.open.slice(0, label.start).matchAll(/[.!?;]\s/g)].at(-1)?.index ?? 0;
        line.reaches.push({ from: Math.max(sentence, cell?.start ?? 0, labels[n - 1]?.end ?? 0), to: label.start, place: 'before' });
      }
      if (row || n < labels.length - 1) return;
      const bare = ![...(line.open.slice(0, labels[0]!.start) + ' ' + line.open.slice(label.end)).matchAll(/[A-Za-z0-9]+/g)].some(([word]) => !FILLERS.has(word.toLowerCase()));
      const separator = /[:#=–—-][^A-Za-z0-9]*$/.test(line.text);
      if (state.mode === 'direct' || (separator && !state.masked)) carried = { state: { ...state, mode: 'direct', below: true, explicit: state.explicit || separator || bare }, skipBlank: bare || separator };
      const last = line.edits.at(-1);
      near = { size: last ? alnum(line.text.slice(last.start, last.end)).length : 0, section: bare && /^\s*#/.test(line.text), explicit: !state.masked && (separator || bare) };
      if (bare && !state.masked && i > 0) lines[i - 1]!.reaches.push({ from: 0, to: lines[i - 1]!.text.length, place: 'near', whole: true });
    });

    for (const match of line.open.matchAll(ATTACHED)) {
      const [, label, code] = match as unknown as [string, string, string];
      const start = match.index + label.length;
      const capitals = label === label.toUpperCase();
      if (/^conf$/i.test(label) && WORD_ENDING.test(code) && (capitals || !/^[A-Z]/.test(code))) continue;
      if (!/\d/.test(code)) {
        if (code !== code.toUpperCase()) continue;
        if (capitals) { line.unsure(start); continue; }
      }
      line.mask(start, start + code.length, ` ${MASKED_CODE}`);
      line.reaches.push({ from: start + code.length, to: end, place: 'after', explicit: true });
    }
  }

  for (const line of lines) {
    const note = notes.size ? NOTE_TEXT.exec(line.text) : null;
    if (note && notes.has(note[1]!.toLowerCase())) line.reaches.push({ from: note[0].length, to: line.text.length, place: 'near', explicit: true });
    line.check();
  }
  checkRepeats(lines);
  return { text: lines.map(line => line.shown()).join('\n'), uncertain: lines.filter(line => line.doubt !== null).map(line => ({ line: line.text, before: line.shown(line.doubt!) })) };
}
