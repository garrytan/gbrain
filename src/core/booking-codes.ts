/**
 * Masks booking confirmation codes in a page `gbrain publish` prepares for an outside reader (#13389).
 *
 * Only a code is ever replaced, never its label, so "on file" appears exactly where a code stood. A line that looks like
 * a booking confirmation but whose code cannot be told apart for certain is returned in `uncertain`; the caller decides.
 * It reads the labels "confirmation" and "conf". A code under any other label ("PNR", "reference") is not its business.
 */

export const MASKED_CODE = 'on file';

/** One uncertain line: its text in the page and the part before the possible code with every other code masked, which is safe to print. */
export interface UncertainLine { line: string; before: string }
export interface MaskedBookingCodes { text: string; uncertain: UncertainLine[] }

const words = (list: string) => new Set(list.split(/\s+/));

/** Words that may stand between a label and its code without ending the search for it. */
const FILLERS = words('number numbers no nos nr num code codes id ids ref refs reference references is was are the my your our this for of a booking '
  + 'reservation hotel flight airline train rental car order ticket trip received sent emailed here below above and or new old br nbsp');
/** Ordinary words after "Confirmation:" that are not codes, in capitals or not. */
const ORDINARY = words('pending waiting awaiting awaited needed required requested request received confirmed unconfirmed booked arrived arrives arriving '
  + 'expected complete completed missing unknown later still should would could please there their these those today tomorrow tonight cancelled canceled '
  + 'declined failed passed printed saved attached enclosed email emailed letter message phone page document hotel flight flights airline airport train rental '
  + 'number numbers codes reference before after until about above below under within without between which where while never always checked check shared given '
  + 'follows signed issued refunded refund changed updated update everything nothing something someone hearing process screen dialog dialogue prompt button step '
  + 'required bias none done sent yes booking bookings reservation reservations details status important notice order ticket tickets january february march april '
  + 'june july august september october november december monday tuesday wednesday thursday friday saturday sunday alphanumeric');

const DESIGNATOR = /[\s_-]*(?:numbers?|nos?|nr|num|codes?|ids?|refs?|references?)(?![A-Za-z0-9])\.?/iy;
const LABEL = /(?<![A-Za-z0-9./])(?:confirmations?(?![A-Za-z0-9]*[a-z])|conf(?![A-Za-z0-9/]|\.\S)\.?)|\bconfirmation(?=(?:Number|Code|No|Id|Ref)\b)/gi;
/** "conf123456": the code runs on from the label. "conference2027" and "config12345" are words. */
const ATTACHED = /(?<![A-Za-z0-9./#-])conf(?!eren|ig|irm|id|lu|li|us|or|er|es|ed)([A-Za-z0-9]{5,}(?:-[A-Za-z0-9]+)*)/gi;
const URL = /\b(?:https?:\/\/|www\.)[^\s<>"')\]]+/gi;
const ITEM = /(?<url>\b(?:https?:\/\/|www\.)[^\s<>"')\]]+)|(?<skip>[\w.+-]+@[\w-]+\.[\w.-]+|&#?\w+;)|(?<tag><\/?[A-Za-z][^<>]*>)|(?<token>[A-Za-z0-9]+(?:\\?[-–_.][A-Za-z0-9]+)*)/g;
const SPACED_CODE = /[A-Z0-9]{2,}(?:[ \u00a0][A-Z0-9]{2,})+(?![A-Za-z0-9-])/y;

const MONTH = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const DAY = '(?:0?[1-9]|[12]\\d|3[01])';
const UNIT = '(?:am|pm|x|k|m|km|mi|h|hrs?|hours?|mins?|minutes?|secs?|seconds?|d|days?|nights?|w|wks?|weeks?|months?|y|yrs?|years?|persons?|people|guests?|adults?|pax|stars?|ways?|beds?|rooms?|stops?|pages?|parts?|steps?|digits?|characters?|chars?)';
const NOT_A_CODE = new RegExp(`^(?:${[
  `(?:19|20)\\d{2}[-–.]\\d{1,2}(?:[-–.]${DAY}(?:T\\d{2})?)?`, `${DAY}[-–.]${DAY}[-–.](?:\\d{2}|\\d{4})`, `${DAY}[-–.]?${MONTH}(?:[-–.]?\\d{2,4})?`,
  `${MONTH}[-–.]?${DAY}`, 'v?\\d+(?:\\.\\d+)+', `\\d{1,3}(?:-?${UNIT}(?:-[a-z]+)*)?`, '\\d{1,2}(?:st|nd|rd|th)(?:-[a-z]+)*', '\\d{1,2}[-–]\\d{1,2}',
].join('|')})$`, 'i');
/** "flight UA1234", "room 1204": a number that has its own name. */
const NAMED_NUMBER = /\b(?:flight|flights|train|seat|room|suite|gate|terminal|table|phone|tel|floor|unit|zip|page|on|via)\s*[:#]?\s*$/i;
const NUMBER_SHAPE = /^[A-Z]{0,2}\d{1,5}[A-Z]?$/;
const FLIGHT_SHAPE = /^[A-Z]{2}\d{1,4}$/;

/** "Marriott", "OpenTable": a name. "QxRtPl" is not written like one. */
const BRAND = /^(?:[A-Z][a-z]{2,})+$/;
/** What follows a code written as "QXRTPL (confirmation number)". */
const IN_BRACKETS = /^conf(?:irmation)?\b[.\s#]*(?:numbers?|codes?|no\.?)?\s*\)/i;

/** The text between two words says that the second is the value of the first. */
const LABELLED = /[:#=]\s*[`*_"'([]*$/;

const alnum = (token: string) => token.replace(/[^A-Za-z0-9]/g, '');
const lettersOnly = (token: string) => !/\d/.test(token);
const isOrdinary = (token: string) => ORDINARY.has(token.toLowerCase()) || FILLERS.has(token.toLowerCase());
const isCapitals = (token: string) => /^[A-Z]+(?:\\?[-–_.][A-Z]+)*$/.test(token) && !isOrdinary(token);
const holdsCode = (text: string) => text.split(/[^A-Za-z0-9]+/).some(part => /^\d{6,}$/.test(part) || /^[A-Z]{6,}$/.test(part) || (part.length >= 5 && /\d/.test(part) && /[A-Za-z]/.test(part)));

function isNamedOrPlainNumber(token: string, before: string, after: string): boolean {
  if (NOT_A_CODE.test(token)) return true;
  if (NUMBER_SHAPE.test(token) && NAMED_NUMBER.test(before)) return true;
  if (/^[\d-]{6,}$/.test(token) && /\b(?:phone|tel)\s*[:#]?\s*$/i.test(before)) return true;
  return /^\d+$/.test(token) && (/[$€£¥]\s*[\d,]*$/.test(before) || /^(?:[,.]\d+)*\s*(?:%|usd\b|eur\b|gbp\b)/i.test(after));
}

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

class Line {
  edits: Edit[] = [];
  doubt: number | null = null;
  constructor(readonly text: string) {}
  mask(start: number, end: number, text = MASKED_CODE): void {
    if (!this.edits.some(edit => start < edit.end && end > edit.start)) this.edits.push({ start, end, text });
  }
  /** The line, or its first `to` characters, with the codes masked. */
  shown(to = this.text.length): string {
    let out = this.text.slice(0, to);
    for (const edit of [...this.edits].sort((a, b) => b.start - a.start)) if (edit.end <= to) out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
    return out;
  }
  unsure(at: number): void { if (this.doubt === null || at < this.doubt) this.doubt = at; }

  /** Reads `from`..`to`, the text a label speaks for, and masks its codes. */
  scan(from: number, to: number, state: Scan): Scan {
    const segment = this.text.slice(0, to);
    ITEM.lastIndex = from;
    let last = from;
    for (let item = ITEM.exec(segment); item; item = ITEM.exec(segment)) {
      const at = item.index;
      const gap = segment.slice(last, at);
      last = at + item[0].length;
      if (state.mode === 'direct' && /[.!?;]\s/.test(gap)) state.mode = 'far';
      if (state.mode === 'direct' && /[:#=|–—]|\s-\s/.test(gap)) state.explicit = true;
      const { url, tag, token } = item.groups!;
      if (url || (tag && tag.includes('='))) {
        if (holdsCode(item[0])) this.unsure(at);
        continue;
      }
      if (!token) continue;
      const before = segment.slice(Math.max(0, at - 24), at);
      const after = segment.slice(last, last + 8);
      if (state.mode === 'direct' && state.explicit) {
        SPACED_CODE.lastIndex = at;
        const spaced = SPACED_CODE.exec(segment)?.[0];
        if (spaced && /\d/.test(spaced) && alnum(spaced).length >= 5 && !/\b[AP]M\b/.test(spaced) && !spaced.split(/\s/).some(isOrdinary) && !NAMED_NUMBER.test(before)) {
          this.mask(at, at + spaced.length);
          last = ITEM.lastIndex = at + spaced.length;
          state.mode = 'list';
          state.masked = true;
          continue;
        }
      }
      if (state.mode === 'list' && !/^[\s`*_"'()[\]]*[,/&+|;]?[\s`*_"'()[\]]*$/.test(gap)) state.mode = 'far';
      if (state.mode === 'list' && /^(?:and|or)$/i.test(token)) continue;
      if (lettersOnly(token)) this.word(token, at, gap, segment.length, state);
      else this.number(token, at, gap, isNamedOrPlainNumber(token, before, after), state);
    }
    return state;
  }

  private word(token: string, at: number, gap: string, to: number, state: Scan): void {
    const size = alnum(token).length;
    const alone = !/[A-Za-z0-9]/.test(this.text.slice(at + token.length, to));
    if (isCapitals(token)) {
      if (state.mode === 'direct' && size >= 4 && (state.below ? alone : state.explicit || (size >= 5 && !/\bCONF/.test(this.text)))) return this.found(token, at, state);
      if (state.mode === 'list' && size >= 5) return this.found(token, at, state);
      if (size >= 5 && !state.below && (state.explicit || state.masked || state.mode === 'direct' || LABELLED.test(gap))) this.unsure(at);
      state.mode = 'far';
      return;
    }
    if (state.mode === 'direct' && FILLERS.has(token.toLowerCase())) {
      if (/^(?:is|was|are|numbers?|codes?|references?)$/i.test(token)) state.explicit = true;
      return;
    }
    if (state.mode === 'direct' && size >= 5 && /^[A-Za-z]+$/.test(token) && !BRAND.test(token) && !isOrdinary(token) && (state.below ? alone : state.explicit)) this.unsure(at);
    if (state.mode === 'direct' && ORDINARY.has(token.toLowerCase()) && /^\s*:/.test(this.text.slice(at + token.length))) return;
    state.mode = 'far';
  }

  private number(token: string, at: number, gap: string, plain: boolean, state: Scan): void {
    if (plain) return;
    const size = alnum(token).length;
    const year = /^(?:19|20)\d{2}$/.test(token);
    if (state.mode === 'direct' && size >= (state.explicit ? 4 : 5) && (!year || !state.below)) return this.found(token, at, state);
    if (size >= 5) {
      if (state.mode === 'list' || (state.mode === 'far' && LABELLED.test(gap))) return this.found(token, at, state);
      if (!state.below || /[A-Za-z]/.test(token)) this.unsure(at);
    }
    state.mode = 'far';
  }

  private found(token: string, at: number, state: Scan): void {
    this.mask(at, at + token.length);
    state.mode = 'list';
    state.masked = true;
  }

  /** A code can stand before its label in the same sentence: "QX7RT2 is my confirmation number". */
  scanBefore(to: number, masked: boolean, from = 0): void {
    const segment = this.text.slice(0, to);
    const sentence = Math.max(from, [...segment.matchAll(/[.!?;]\s/g)].at(-1)?.index ?? 0);
    for (const item of segment.matchAll(ITEM)) {
      const token = item.groups!.token;
      if (!token || item.index < sentence) continue;
      const at = item.index;
      if (this.edits.some(edit => at >= edit.start && at < edit.end)) continue;
      const rest = segment.slice(at + token.length);
      if (lettersOnly(token)) {
        if (isCapitals(token) && alnum(token).length >= 5 && (/^[`*_"')\]]*\s+(?:is|was)\b/.test(rest) || (/^[`*_"')\]]*\s*\($/.test(rest) && IN_BRACKETS.test(this.text.slice(to))))) this.unsure(at);
      } else if (alnum(token).length >= 5 && !(masked && FLIGHT_SHAPE.test(token)) && !isNamedOrPlainNumber(token, segment.slice(Math.max(0, at - 24), at), rest.slice(0, 8))) this.unsure(at);
    }
  }

  /** A column title beside "Confirmation" that reads like a code: the first row of a list of facts written as a table. */
  scanTitle(from: number, to: number): void {
    for (const item of this.text.slice(from, to).matchAll(ITEM)) {
      const token = item.groups!.token;
      if (!token || alnum(token).length < 5) continue;
      if (lettersOnly(token) ? isCapitals(token) && !/\bCONF/.test(this.text) : !isNamedOrPlainNumber(token, this.text.slice(from, from + item.index), '')) this.unsure(from + item.index);
    }
  }
}

const isTableRule = (line: string | undefined) => line !== undefined && line.includes('|') && line.includes('-') && /^[\s|:-]+$/.test(line);

interface Cell { start: number; end: number }
/** The cells of a table row as offsets, without its outer pipes. */
function cells(row: string): Cell[] {
  const pipes = [...row.matchAll(/(?<!\\)\|/g)].map(match => match.index);
  const edges = [...(row.trimStart().startsWith('|') ? [] : [-1]), ...pipes, ...(row.trimEnd().endsWith('|') ? [] : [row.length])];
  return edges.slice(1).map((end, i) => ({ start: edges[i]! + 1, end }));
}

/** Where `code` stands in `text` as a word of its own, or -1. Capitals matter only in a code of letters. */
function positionOf(code: string, text: string): number {
  const fold = (value: string) => /\d/.test(code) ? value.replace(/[A-Z]+/g, capitals => capitals.toLowerCase()) : value;
  const [needle, haystack] = [fold(code), fold(text)];
  for (let at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle, at + 1)) {
    if (!/[A-Za-z0-9]/.test((haystack[at - 1] ?? '') + (haystack[at + needle.length] ?? ''))) return at;
  }
  return -1;
}

export function maskBookingCodes(text: string): MaskedBookingCodes {
  if (!/conf/i.test(text)) return { text, uncertain: [] };
  const lines = text.split('\n').map(line => new Line(line));
  let carried: { state: Scan; skipBlank: boolean } | null = null;
  /** The confirmation columns of the table being read. */
  let columns: number[] | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const urls = [...line.text.matchAll(URL)].map(match => ({ start: match.index, end: match.index + match[0].length }));
    for (const { start, end } of urls) if (/confirmation/i.test(line.text.slice(start, end)) && holdsCode(line.text.slice(start, end))) line.unsure(start);
    const labels = [...line.text.matchAll(LABEL)].map(match => {
      DESIGNATOR.lastIndex = match.index + match[0].length;
      const designator = DESIGNATOR.exec(line.text)?.[0] ?? '';
      return { start: match.index, end: match.index + match[0].length + designator.length, designator };
    }).filter((label, n, all) => !urls.some(url => label.start >= url.start && label.start < url.end) && (n === 0 || label.start >= all[n - 1]!.end));

    const heads = labels.length > 0 && line.text.includes('|') && isTableRule(lines[i + 1]?.text);
    if (columns && !heads && !line.text.includes('|')) columns = null;
    const row: Cell[] | null = heads || columns ? cells(line.text) : null;
    const cellOf = (at: number): Cell | undefined => row?.find(cell => at >= cell.start && at < cell.end);
    if (row && heads) {
      columns = row.flatMap((cell, n) => labels.some(label => cellOf(label.start) === cell) ? [n] : []);
      row.forEach((cell, n) => { if (!columns!.includes(n)) line.scanTitle(cell.start, cell.end); });
    } else if (row) {
      for (const n of columns!) if (row[n]) line.scan(row[n].start, row[n].end, { mode: 'direct', explicit: true, below: false, masked: false });
    }
    if (row) carried = null;

    if (carried) {
      if (!line.text.trim()) {
        if (!carried.skipBlank) carried = null;
        continue;
      }
      const state = line.scan(0, labels[0]?.start ?? line.text.length, carried.state);
      carried = !labels.length && (state.masked || state.mode === 'direct') ? { state: { ...state, mode: 'direct', masked: false }, skipBlank: state.mode === 'direct' && carried.skipBlank } : null;
    }

    if (labels.length) {
      let masked = false;
      let state!: Scan;
      labels.forEach((label, n) => {
        const cell = cellOf(label.start);
        const alone = cell && !heads && !/[A-Za-z0-9]/.test(line.text.slice(label.end, cell.end));
        const to = Math.min(labels[n + 1]?.start ?? line.text.length, cell && !alone ? cell.end : line.text.length);
        state = line.scan(label.end, to, { mode: 'direct', explicit: label.designator !== '', below: false, masked: false });
        masked ||= state.masked;
        if (cell) line.scanBefore(label.start, state.masked, Math.max(cell.start, labels[n - 1]?.end ?? 0));
      });
      if (!row) line.scanBefore(labels[0]!.start, masked);
      if (!row && state.mode === 'direct') {
        const bare = !/[A-Za-z0-9]/.test(line.text.slice(0, labels[0]!.start));
        carried = { state: { ...state, below: true }, skipBlank: bare || /[:#=]\W*$/.test(line.text) };
      }
    }

    for (const match of line.text.matchAll(ATTACHED)) {
      const code = match[1]!;
      const start = match.index + 4;
      if (/\d/.test(code) || (code === code.toUpperCase() && !match[0].startsWith('CONF'))) line.mask(start, start + code.length, ` ${MASKED_CODE}`);
    }
  }

  const codes = lines.flatMap(line => line.edits.map(edit => line.text.slice(edit.start, edit.end))).filter(code => alnum(code).length >= 5);
  const shown = lines.map(line => line.shown());
  // A code masked in one place must not stay readable in another.
  for (const code of new Set(codes)) {
    shown.forEach((text, i) => { if (positionOf(code, text) >= 0) lines[i]!.unsure(positionOf(code, lines[i]!.text)); });
  }
  return { text: shown.join('\n'), uncertain: lines.filter(line => line.doubt !== null).map(line => ({ line: line.text, before: line.shown(line.doubt!) })) };
}
