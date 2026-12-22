/**
 * Masks booking confirmation codes in a page `gbrain publish` prepares for an outside reader (#13389).
 *
 * It reads each line the way a reader of the copy sees it: without tags, emphasis and invisible characters, with entities
 * decoded, and with links set aside. Then two steps. The first replaces the codes it is certain about, and only the code, so "on file" appears exactly where a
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
  + 'passenger passengers traveler travelers traveller travellers guest guests seat seats gate gates terminal departure departures arrival arrivals checkin checkout total price class '
  + 'economy business first duration baggage operated itinerary '
  + 'conf confirmation soon maybe okay good great fine sure yeah nope nice wait late lost safe call text chat verbal todo fyi asap warning paid open held full hold void unpaid room rooms with from only please name names date dates time times notes note address city');

/** Everyday small words. In capitals they may be half of a code: "QXK CAN". */
const EVERYDAY = words('this that they them then than will have been were what need also just some very come came gone says said told take took make made give gave find know like look want work well over into more most much many must next last long each both when does goes lets with your hers him her who why how can may not but all any few too yet now see got get has had did let ask via per its');

const DESIGNATOR = /(?:[\s_-]*|[./])(?:numbers?|nos?|nr|num|codes?|ids?|refs?|references?)(?![A-Za-z0-9])\.?/iy;
const LABEL = /(?<![A-Za-z0-9])(?:re|e|booking|reservation|flight|hotel)?confirmation(?:s?(?![A-Za-z0-9])|(?=(?:(?:number|code|no|id|ref|reference)s?|nr|num)(?![A-Za-z0-9])))|(?<![A-Za-z0-9./])conf(?:(?![A-Za-z0-9])\.?|(?=(?:(?:number|code|no|id|ref|reference)s?|nr|num)(?![A-Za-z0-9])))/gi;
/** "conf/nginx.conf" and "conf.py" are files. "Conf.123456", "Conf/QXKRTN", "Conf.QX7 RT2" and "Conf/ID" are not. */
const FILE_PATH = /^[./]*(?=[./])[./](?!(?=[A-Za-z-]*\d|[A-Z-]+(?![A-Za-z0-9]))[A-Za-z0-9_-]{4,}(?!\.[A-Za-z]|\/[a-z]|[\w-])|[A-Z0-9]{2,4}[ .–-][A-Z0-9]{2,4}(?![A-Za-z0-9])|\d{1,3}(?:,\d{3})+(?!\d)|(?:[Nn](?:os?|r|um)|NO|N[Rr]|[Nn]umbers?|[Cc]odes?|I[Dd]s?|ids?|[Rr]ef(?:erence)?s?|REF|CODE)(?![A-Za-z0-9/_-]|\.[A-Za-z]))[A-Za-z0-9]/;
/** "Conf", "Conf.No", "Confirmation", but not "config" or "conference". */
const SPOKEN = /(?<![A-Za-z])conf(?:irmation|(?![a-z]))/i;
/** "QX7RT2": six capitals and digits. "UA1234" is as likely a flight and "SHA256" a word, so those need a label nearby. */
const RECORD_LOCATOR = /(?<![A-Za-z0-9][-–_.\/]?)(?=[A-Z]*\d)(?=\d*[A-Z])(?![A-Z]{2}\d{4}|SHA\d|CRC\d)[A-Z0-9]{6}(?![A-Za-z0-9]|[-–_.\/][A-Za-z0-9])/g;
/** "Confirmation bias", "confirmation prompts": nothing was booked. */
const NOT_BOOKED = /^[ -](?:bias|dialog(?:ue)?s?|prompts?|buttons?)\b/i;
/** "conf123456", "ConfirmationQX7RT2": the code runs on from the label. */
const ATTACHED = /(?<![A-Za-z0-9./#-])(conf(?:irmation(?:number|code|nr|num|no|id|reference|ref)?)?)([A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)/gi;
/** How "conference2027", "config12345" and "CONFLICT" go on: a word, not a code. */
/** The same in capitals: "CONFIG12345", but not "CONFUSA123". */
const WORD_ENDING_CAPITALS = /^(?:ERENCES?|IGS?|IRM(?:S|ED|ING|ATION)?|LICTS?|USED?|ESS|INED?|IDENTIAL)(?![A-Z])/;
const WORD_ENDING = /^(?:eren|ig|(?:irm|id|lu|li|us|or|er|es|ed)[a-z]|[aeiloru][A-Za-z]*$)/i;
const TOKEN = /[A-Za-z0-9]+(?:[-–_.][A-Za-z0-9]+)*/g;
const SPACED_CODE = /[A-Z0-9]{2,}(?:[ \u00a0][A-Z0-9]{2,})+(?![A-Za-z0-9-])/y;

/** Everything a reader does not see as it is written: links, tags, addresses, entities, escapes, emphasis, invisible characters. */
const MARKUP = new RegExp([
  '(?<target>\\]\\((?:<[^<>\\n]*>|[^()\\s]*)(?:\\s+"[^"]*")?\\))', '(?<url>(?<![A-Za-z0-9])<?(?:https?:\\/\\/|www\\.)[^\\s<>"\')\\]]+)', '(?<tag><\\/?[A-Za-z][\\w:-]*(?:\\s[^<>]*|\\/)?>)', '(?<mail>(?<![\\w.+-])[\\w.+-]+@[\\w-]+\\.[\\w.-]+)',
  '(?<entity>&(?:#\\d{1,7}|#x[0-9a-f]{1,6}|[a-z]{2,8});)', '(?<escape>\\\\[!-\\/:-@\\[-`{-~])',
  '(?<nothing>[*`\u00ad\u200b-\u200d\u2060\ufeff]|~~|(?<![A-Za-z0-9_])_+(?=[A-Za-z0-9*`])|(?<=[A-Za-z0-9*`:.)])_+(?![A-Za-z0-9_]))',
  '(?<hyphen>[\u2010-\u2012\u2212])', '(?<wide>[\uff01-\uff5e])',
].join('|'), 'gi');
/** "<QX7RT2>" is a code in brackets, "<strong>" and "<h2>" are tags. */
const NOT_A_TAG = /^<\/?(?!h[1-6]\b)(?:[A-Za-z]*\d|[A-Z]{4,}\b)/;
/** Tags that leave the words around them in one piece. */
const INLINE_TAG = /^<\/?(?:a|abbr|b|big|cite|code|del|em|font|i|ins|kbd|label|mark|q|s|samp|small|span|strong|sub|sup|tt|u|var|wbr)\b/i;
const NAMED_ENTITY: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", hyphen: '-', shy: '', ndash: '–', mdash: '—', colon: ':', num: '#' };
/** "[manage][1]", "[manage]" and "[^1]", and the line further down that says what they stand for. */
const NOTE = /\[([^\]\n]+)\]/g;
const NOTE_TEXT = /^[\s>]*\[([^\]\n]+)\]:/;
const LINK_PARAMETER = /[?&;](?:pnr|conf\w*|locator|record\w*|booking\w*|reservation\w*)=[A-Za-z0-9-]{4,}/i;

const MONTH = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const DAY = '(?:0?[1-9]|[12]\\d|3[01])';
const YEAR = '(?:19|20)\\d{2}';
const TIME = '(?:[01]?\\d|2[0-3])[:.][0-5]\\d(?::[0-5]\\d)?(?: ?[ap]\\.?m\\b)?';
const UNIT = '(?:min(?:ute)?s?|h(?:ou)?rs?|sec(?:ond)?s?|days?|nights?|w(?:ee)?ks?|months?|y(?:ea)?rs?|persons?|people|guests?|adults?|child(?:ren)?|pax|stars?|ways?|beds?|rooms?|stops?|pages?|parts?|steps?|digits?|char(?:acter)?s?)';
/** Any of `patterns`, standing on its own. */
const standing = (patterns: string[]) => `(?<![A-Za-z0-9][-–_.]?)(?:${patterns.join('|')})(?![-–_.]?[A-Za-z0-9]|,\\d)`;
/** Numbers that are plainly not a booking code, wherever they stand. */
const PLAIN = [new RegExp(standing([
  `${YEAR}[-–./](?:0?[1-9]|1[0-2])(?:[-–./]${DAY}(?:[T ]${TIME}Z?)?)?`, `${DAY}([-–./])${DAY}\\1${YEAR}`, `${DAY}/${DAY}`, YEAR, TIME, '\\d{1,2} ?[ap]\\.?m\\b',
  `${DAY}(?:st|nd|rd|th)?[-–. /]${MONTH}(?:[-–., /]{1,2}${YEAR})?`, `${MONTH}[-–. /]${DAY}(?:st|nd|rd|th)?(?:[-–., /]{1,2}${YEAR})?`,
  `[$€£¥] ?\\d[\\d,.]{0,15}`, '(?:total|price|fare|cost|amount)[ :]{1,2}\\d{1,4}', `\\d{1,3} ${UNIT}`, `(?:phone|tel|fax|mobile)\\.?:? ?\\+?[\\d(][\\d ().-]{5,20}\\d`,
  `\\+\\d{1,3}[ .(-][\\d ().-]{5,18}\\d`, `\\+\\d{10,15}`, `(?:seat|room|suite|gate|terminal|table|floor|unit|page)s?[ :#]{1,2}[a-z]?\\d{1,4}[a-z]?`,
]), 'gi'), /\d[\d,.]{0,15} ?%/g,
/** "24-hour", "120mins", "2nd-floor". Capitals are not read this way: "12ST-ABCD" could be a code. */
new RegExp(standing([`(?:\\d{1,3}-?${UNIT}|\\d{0,2}(?:1st|2nd|3rd|[04-9]th|1[1-3]th))(?:-[a-z]+)*`]), 'g')];
/** What is plain in running text, but could be a code where a code is expected: "15MAY24", "12-24-88", "QXK_RTM", "flight UA1234". */
const AMBIGUOUS = [new RegExp(standing([
  `${DAY}([-–./])${DAY}\\1\\d{2}`, `${DAY}(?:st|nd|rd|th)?${MONTH}(?:[-–., /]{1,2}${YEAR}|[-–/']?\\d{2})?`, `${MONTH}${DAY}(?:[-–., /]{1,2}${YEAR})?`,
  `(?:usd|eur|gbp) \\d[\\d,.]{0,15}`, `\\d[\\d,.]{0,15} (?:usd|eur|gbp)`, `\\d{1,3}(?:,\\d{3})+(?= (?!for|and|the|was|has)[a-z]{3})`, `v\\d+(?:\\.\\d+)+`,
  `(?:flight|train) [a-z]{0,2} ?\\d{1,4}`, `zip[ :]{1,2}\\d{5}`, `(?:on|via) [a-z]{2} ?\\d{1,4}`,
]), 'gi'), new RegExp(standing([
  `(?<=, )[A-Z]{2} \\d{5}(?:-\\d{4})?`, `(?<=^[\\s>*+-]{0,9})[A-Z]{2} ?\\d{1,4} [A-Z]{3} ?(?:[-–→/]|to) ?[A-Z]{3}`,
  // A name in code: "GBRAIN_DEBUG", "week1_already_dismissed".
  `(?![A-Z_]{0,40}CONF)[A-Z]{2,}(?:_[A-Z]+)+`, `(?=[a-z0-9_]{0,40}[a-z]{4})(?![a-z0-9_]{0,40}conf)[a-z0-9]+(?:_[a-z0-9]+)+`,
]), 'g')];
/** How many words from its label a code is still looked for on the same line. */
const NEARBY = 20;

/** The text between two words says that the second is the value of the first. */
const VALUE_GAP = /(?:[:#=|–—]|\s-)[\s`*_"'([\\]*$/;
/** "is QX7RT2", "The code is QX7RT2", on a line under the label. */
const VALUE_LINE = /^[^A-Za-z0-9]*(?:it |this |(?:the |my |our |your )?(?:code |number ))?(?:is|was|are)[^A-Za-z0-9]+$/i;
const LIST_GAP = /^[\s`*_"'()[\]]*[,/&+|;]?[\s`*_"'()[\]]*$/;
/** What may stand inside one code. A comma only without a space: "7,482,113" but not "QX7RT2, AB12". */
const INSIDE_CODE = /^(?:[^\S\n]{0,40}[^\sA-Za-z0-9()\]|,;]{0,2}[^\S\n]{0,40}|,)$/;
const LIST_ITEM = /^[\s>]*(?:[-*+]|\d+[.)])\s/;
/** What opens a code block, and what may close it. "```QX7RT2```" on one line is neither. */
const FENCE = /^[\s>]*(?:[-*+]\s+|\d+[.)]\s+)?(?:(`{3,})(?!.*`)|(~{3,}))(.*)$/;
/** "Marriott", "OpenTable": a name. "QxRtPl" is not written like one. */
const NAME = /^(?:[A-Z][a-z]{2,})+$/;

const alnum = (token: string) => token.replace(/[^A-Za-z0-9]/g, '');
const isOrdinary = (token: string) => ORDINARY.has(token.toLowerCase()) || FILLERS.has(token.toLowerCase()) || EVERYDAY.has(token);
const isCapitals = (token: string) => /^[A-Z]+(?:\\?[-–_.][A-Z]+)*$/.test(token) && !isOrdinary(token);
const isYear = (token: string) => /^(?:19|20)\d{2}$/.test(token);
const mixesDigits = (part: string) => /\d/.test(part) && /[A-Za-z]/.test(part);
const FILE_ENDING = /\.(?:html?|pdf|php|aspx?|jsp|jpe?g|png|gif|webp|pkpass|ics|txt|docx?|eml)$/i;
/** The parts of a link or tag, each read whole: "?id=QX7-RT2", "/manage/qx7_rt2.pdf", but not "/top-10-hotels". Its host is no code. */
const holdsCode = (link: string) => LINK_PARAMETER.test(link) || [...link.replace(/(?:https?:)?\/\/[^/?#\s"'>)]*/i, '/').matchAll(/([/?#&;="'<>()[\]]?)([^/?#&;="'<>()[\]]+)/g)].some(([, before, part]) => {
  const trimmed = part!.replace(/[.,;:!\s]+$/, '');
  const written = before === '=' ? trimmed : trimmed.replace(FILE_ENDING, '');
  const code = alnum(written);
  if (isYear(code) || code.length < 4) return false;
  if (/^[A-Z]{4,}$/.test(code)) return true;
  const groups = written.split(/[^A-Za-z0-9]+/);
  return (/\d/.test(code) && (before === '=' || groups.length === 1 || groups.every(group => group.length <= 4))) || groups.some(group => /^(?:\d{5,}|[A-Z]{4,})$/.test(group) || (group.length >= 5 && mixesDigits(group)));
});
/** `text` with every match replaced by line breaks, so offsets stay true. */
const blank = (text: string, patterns: RegExp[]) => patterns.reduce((out, pattern) => out.replace(pattern, match => '\n'.repeat(match.length)), text);
/** The character an entity such as "&#81;" or "&amp;" stands for. */
const readEntity = (entity: string) => {
  const digits = /^&#(x?)([0-9a-f]+);$/i.exec(entity);
  if (/^&(?:verbar|vert);$/i.test(entity)) return '¦';
  if (!digits) return NAMED_ENTITY[entity.slice(1, -1).toLowerCase()] ?? ' ';
  const code = parseInt(digits[2]!, digits[1] ? 16 : 10);
  if (code === 124) return '¦'; // no pipe of the table
  return code > 31 && code < 0x10ffff && !(code >= 0xd800 && code < 0xe000) ? String.fromCodePoint(code) : ' ';
};
/** A link or tag with its entities and escapes read and without what only styles it. */
const readLink = (link: string) => link.replace(/\s(?:style|class|width|height)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
  .replace(/&(?:#\d{1,7}|#x[0-9a-f]{1,6}|[a-z]{2,8});/gi, readEntity).replace(/\\([!-/:-@[-`{-~])/g, '$1')
  .replace(/%([2-7][0-9a-f])/gi, (_, code: string) => String.fromCharCode(parseInt(code, 16)));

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
 * Where the second step looks: `after` a label or `before` it, in a `cell` of a confirmation column or a `title` beside
 * it, and `near` it, on the other lines of its paragraph, list, fence or section.
 */
interface Reach {
  from: number; to: number; place: 'after' | 'before' | 'cell' | 'title' | 'near'; explicit?: boolean;
  /** For `near`: only a line that holds nothing else counts. */
  whole?: boolean;
  /** For `near`: a code was masked beside the label. */
  coded?: boolean;
}

class Line {
  edits: Edit[] = [];
  reaches: Reach[] = [];
  /** Where in `raw` the first possible code starts. */
  doubt: number | null = null;
  /** The line as a reader sees it, a link as a line break, and where each character starts and ends in `raw`. */
  readonly text: string;
  private readonly from: number[] = [];
  private readonly to: number[] = [];
  /** `text` without plain numbers, at the same offsets. `strict` keeps what is plain only in running text. */
  readonly open: string;
  readonly strict: string;
  /** Links and tag attributes, and whether they hold something like a code. */
  readonly links: { at: number; start: number; link: string; code: boolean }[] = [];
  /** Nothing to read: no words and no link. */
  get empty(): boolean { return !this.text.trim() && !this.links.length; }
  constructor(readonly raw: string) {
    let text = '';
    const add = (shown: string, from: number, to: number) => { for (let i = 0; i < shown.length; i++) { text += shown[i]; this.from.push(from); this.to.push(to); } };
    const plain = (from: number, to: number) => { for (let i = from; i < to; i++) add(raw[i]!, i, i + 1); };
    let at = 0;
    for (const match of raw.matchAll(MARKUP)) {
      const { target, url, tag, mail, entity, escape, hyphen, wide } = match.groups!;
      const [written, start] = [match[0], match.index];
      if (tag && NOT_A_TAG.test(tag)) continue;
      plain(at, start);
      at = start + written.length;
      if (target || url || (tag && tag.includes('='))) {
        const link = readLink(written);
        this.links.push({ at: text.length, start, link, code: holdsCode(link) });
      }
      if (url || mail) add('\n', start, at);
      else if (tag) { if (!INLINE_TAG.test(tag)) add(' ', start, at); }
      else if (entity) add(readEntity(entity), start, at);
      else if (escape) add(escape[1] === '|' ? '¦' : escape[1]!, start, at);
      else if (hyphen) add('-', start, at);
      else if (wide) add(wide === '｜' ? '¦' : wide.normalize('NFKC'), start, at);
    }
    plain(at, raw.length);
    this.text = text;
    this.strict = blank(text, PLAIN);
    this.open = blank(this.strict, AMBIGUOUS);
  }
  mask(start: number, end: number, text = MASKED_CODE): void {
    if (this.edits.some(edit => start < edit.end && end > edit.start)) return;
    // Markup that opens or closes inside the code would be cut in half.
    if (/[<*`~]/.test(this.raw.slice(this.from[start], this.to[end - 1]))) this.unsure(start);
    else this.edits.push({ start, end, text });
  }
  /** The line as written, or the part before `to`, with the codes masked. A code `to` falls into is masked whole. */
  shown(to = this.raw.length): string {
    let out = this.raw.slice(0, to);
    for (const edit of [...this.edits].sort((a, b) => b.start - a.start)) if (this.from[edit.start]! < to) out = out.slice(0, this.from[edit.start]) + edit.text + out.slice(this.to[edit.end - 1]);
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
  /** Something at `at` in `text`, or at `start` in `raw`, could be a code. */
  unsure(at: number, start = this.from[at] ?? this.raw.length): void { if (this.doubt === null || start < this.doubt) this.doubt = start; }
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
      // "QX7RT2 JFK" is a code and an airport, "QX7 RT2" is one code.
      const whole = /\d/.test(token) && (token.length >= 5 || (token.length === 4 && /[A-Z]/.test(token) && !/\d/.test(spaced?.slice(token.length) ?? '')));
      const code = spaced && !whole && /\d/.test(spaced) && alnum(spaced).length >= 5 && !/\b[AP]M\b/.test(spaced) && !spaced.split(/\s/).some(isOrdinary) ? spaced : token;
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
    if (token.length >= 4 && /^[A-Za-z]+$/.test(token) && !NAME.test(token) && !isOrdinary(token) && (state.below ? alone : state.explicit)) this.unsure(at);
    if (ORDINARY.has(token.toLowerCase()) && /^\s*:/.test(this.text.slice(at + token.length))) return;
    state.mode = 'far';
  }

  /** Second step: reports what is still visible within reach of a label, could be a code and is not plainly something else. */
  check(): void {
    const visible = this.unmasked(this.strict);
    for (const reach of this.reaches) this.checkReach(reach, visible.slice(0, reach.to));
  }

  private checkReach({ from, to, place, explicit = false, whole = false, coded = false }: Reach, visible: string): void {
    /** "CONFIRMATION FOR ALICE": the whole line is in capitals, so they say nothing. */
    const labelInCapitals = /\bCONF/.test(this.text) && !/[a-z]{3}/.test(this.text);
    const parts = [...visible.slice(from).matchAll(/[A-Za-z0-9]+(?:_[A-Za-z0-9]+)*/g)].map(part => ({ word: part[0], start: from + part.index, end: from + part.index + part[0].length }));
    /** Words between the label, or the last code masked after it, and `at`. A cell is read whole. */
    const near = (at: number) => place === 'cell' || place === 'title' || NEARBY > (place === 'before' ? parts.filter(part => part.start > at)
      : parts.filter(part => part.start < at && !this.edits.some(edit => edit.start < at && edit.start > part.start))).length;
    for (const { at, start, code } of this.links) if (code && at >= from && at <= to && near(at)) this.unsure(at, start);
    const plain = (part: { start: number; end: number }) => !/[A-Za-z0-9]/.test(this.open.slice(part.start, part.end));
    const joined = (i: number) => parts[i + 1] !== undefined && plain(parts[i]!) === plain(parts[i + 1]!) && INSIDE_CODE.test(visible.slice(parts[i]!.end, parts[i + 1]!.start));
    // "abc 123" and "123 abc" right after a label or a separator are read as one code, "see 12 people" further on is not.
    /** Only words such as "number" and "on file" stand before part `n`. */
    const introduces = (n: number) => parts.slice(0, n).every(part => FILLERS.has(part.word.toLowerCase()) || /^(?:on|file)$/i.test(part.word));
    const beside = (i: number, n: number) => {
      const { word } = parts[i]!;
      if (i < n || word.length > 4 || NAME.test(word)) return false;
      const start = parts[i - n]!.start;
      if (parts[i - n + 1] && !/\s/.test(visible.slice(parts[i - n]!.end, parts[i - n + 1]!.start))) return true;
      if (isOrdinary(word) && !/^[A-Z]+$/.test(word)) return false;
      return (place === 'near' ? i === n && (explicit || parts.length === 2) : introduces(i - n)) || VALUE_GAP.test(this.text.slice(from, start)) || (n === 0 && /^\W*(?:is|was)\b|^\s*[-–—]/.test(visible.slice(parts[i + 1]?.end ?? to)));
    };
    /** "QXK" in "QXK NEW": two short groups in capitals, one of them no word. */
    const paired = (i: number, n: number) => [i, n].every(part => /^[A-Z]{2,4}$/.test(parts[part]?.word ?? '')) && joined(Math.min(i, n)) && !(isOrdinary(parts[i]!.word) && isOrdinary(parts[n]!.word));
    const codeLike = (i: number) => paired(i, i + 1) || paired(i, i - 1) || /\d/.test(parts[i]!.word) || isCapitals(parts[i]!.word)
      || (beside(i, 0) && joined(i) && /\d/.test(parts[i + 1]!.word)) || (beside(i, 1) && joined(i - 1) && /\d/.test(parts[i - 1]!.word));
    for (let i = 0; i < parts.length; i++) {
      if (!codeLike(i)) continue;
      const first = i;
      while (joined(i) && codeLike(i + 1)) i++;
      const run = alnum(parts.slice(first, i + 1).map(part => part.word).join(''));
      const { start } = parts[first]!;
      if (run.length < 4 || isYear(run) || !near(start)) {
        // "482913 77": what is left of a code that was masked in part.
        if (/\d/.test(run) && this.edits.some(edit => edit.end < start && /^ +$/.test(this.text.slice(edit.end, start)))) this.unsure(start);
        continue;
      }
      const masked = this.edits.filter(edit => edit.end <= start && edit.end >= from);
      const gap = this.text.slice(Math.max(from, parts[first - 1]?.end ?? 0, ...masked.map(edit => edit.end)), start);
      const follows = visible.slice(parts[i]!.end);
      const digits = /\d/.test(run);
      const alone = parts.length === i - first + 1 && masked.length === 0;
      const leads = masked.length === 0 && (first === 0 || (place === 'after' && introduces(first)));
      const listed = LIST_ITEM.test(this.raw);
      /** The words before it say that a value follows. */
      const value = VALUE_GAP.test(gap) || (masked.length > 0 && LIST_GAP.test(this.text.slice(Math.max(...masked.map(edit => edit.end)), start)))
        || (place === 'near' ? VALUE_LINE : /\b(?:is|was|are)[^A-Za-z0-9]+$/i).test(this.text.slice(from, start))
        || parts.slice(first, i).some((part, n) => /[:#=]\s/.test(visible.slice(part.end, parts[first + n + 1]!.start)));
      const expected = place === 'cell' || value || ((alone || (place === 'after' ? explicit || this.edits.length > 0 : (explicit || coded) && listed)) && parts[first]!.word.includes('_')) || ((explicit || place !== 'near') && (alone || (leads && !this.edits.length && !parts.slice(0, first).some(part => /^(?:of|for)$/i.test(part.word)))));
      if (plain(parts[first]!) && !expected) continue;
      const flight = /^[A-Z]{2}\d{1,4}$/.test(run) && /^\s+(?:(?:from |to )?[A-Z]{3} ?(?:[-–→/>]|to) ?[A-Z]{3}\b|(?:from|to) [A-Z]{3}\b|(?:departs|departing|leaves|leaving|arrives|arriving|lands|landing)\b)/.test(this.text.slice(parts[i]!.end, to));
      const named = /^[*_"')\]]*\s+(?:is|was)\b/.test(follows) || (!this.edits.some(edit => edit.start >= to) && /^[^A-Za-z0-9]*[-–—:,(=|/→][^A-Za-z0-9]*$/.test(follows));
      const stands = value || leads;
      let could: boolean;
      if (place === 'cell') could = true;
      else if (place === 'title') could = digits || !labelInCapitals;
      else if (place === 'before') could = named || (digits && (!flight || !this.edits.length));
      else if (place === 'after') could = digits || value || explicit || !labelInCapitals || masked.length > 0 || (leads && first === 0);
      // On the lines around the label: anything while its code is still missing, and only what stands like a code once it is masked.
      else if (whole) could = alone;
      else if (explicit) could = true;
      else could = !flight && (value || alone || (leads && (listed || (digits && (run.length > 4 || mixesDigits(run))))) || (listed && mixesDigits(run)));
      if (could) this.unsure(start);
    }
  }
}

/** The letters and digits of `text`, in small letters, and where each stood. What parts two codes becomes a line break. */
function squeeze(text: string): { text: string; at: number[] } {
  const at: number[] = [];
  let squeezed = '';
  for (const { 0: part, index } of text.matchAll(/[A-Za-z0-9]|[,;|\n]/g)) {
    squeezed += part.toLowerCase();
    at.push(index);
  }
  return { text: squeezed, at };
}

/** A code masked in one place must not stay readable in another, however it is spaced there. Outside a link, capitals matter in a code of letters. */
function checkRepeats(lines: Line[]): void {
  const codes = new Set(lines.flatMap(line => line.edits.flatMap(edit => {
    const code = line.text.slice(edit.start, edit.end);
    return [code, ...code.split(/\s/).filter(part => part.length >= 4 && /\d/.test(part))].map(alnum);
  })).filter(code => code.length >= 4 && !isYear(code)));
  if (!codes.size) return;
  const seen = lines.flatMap(line => [{ line, text: line.unmasked(line.text), link: null as [number, number] | null }, ...line.links.map(({ link, at, start }) => ({ line, text: link, link: [at, start] as [number, number] }))])
    .map(part => ({ ...part, squeezed: squeeze(part.text) }));
  const page = seen.map(part => part.squeezed.text).join('\n');
  for (const code of codes) {
    const needle = code.toLowerCase();
    if (!page.includes(needle)) continue;
    for (const { line, text, link, squeezed } of seen) {
      for (let n = squeezed.text.indexOf(needle); n >= 0; n = squeezed.text.indexOf(needle, n + 1)) {
        const [start, end] = [squeezed.at[n]!, squeezed.at[n + needle.length - 1]! + 1];
        if (/[A-Za-z0-9]/.test((text[start - 1] ?? '') + (text[end] ?? '')) || (!link && !/\d/.test(code) && alnum(text.slice(start, end)) !== code)) continue;
        if (link) line.unsure(...link); else line.unsure(start);
        break;
      }
    }
  }
}

/** The rule under a table's head, in a quote or not. */
const isTableRule = (line: string | undefined) => line !== undefined && line.includes('|') && line.includes('-') && /^[\s|:>-]+$/.test(line);

/** The level of a Markdown heading, "## A" or "A" above a rule, or 0. */
const headingLevel = (line: string, next: string | undefined) => /^ {0,3}(#{1,6})\s/.exec(line)?.[1]!.length
  ?? (line.trim() && !line.includes('|') && next !== undefined && /^ {0,3}(?:=+|-{2,})\s*$/.test(next) ? (next.includes('=') ? 1 : 2) : 0);

interface Cell { start: number; end: number }
/** The cells of a table row as offsets, without its outer pipes. */
function cells(row: string): Cell[] {
  const pipes = [...row.matchAll(/\|/g)].map(match => match.index);
  const edges = [...(/^[\s>]*\|/.test(row) ? [] : [-1]), ...pipes, ...(row.trimEnd().endsWith('|') ? [] : [row.length])];
  return edges.slice(1).map((end, i) => ({ start: edges[i]! + 1, end }));
}

export function maskBookingCodes(text: string): MaskedBookingCodes {
  const lines = text.split('\n').map(line => new Line(line));
  if (!lines.some(line => /conf/i.test(line.text) || line.links.some(({ link }) => /conf/i.test(link)))) return { text, uncertain: [] };
  let carried: { state: Scan; skipBlank: boolean } | null = null;
  /**
   * The lines a label speaks for: its paragraph, the block below it when it stands alone or ends in a separator, or its
   * whole section when it is a heading (`level`). `missing`: its code has not been masked beside it.
   */
  let near = null as { level: number; missing: boolean; coded: boolean; waiting: boolean; blank: boolean; list: boolean } | null;
  let fenced = '';
  /** The confirmation columns of the table being read. */
  let columns: number[] | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const end = line.text.length;
    const labels = [...line.open.matchAll(LABEL)].map(match => {
      DESIGNATOR.lastIndex = match.index + match[0].length;
      const designator = DESIGNATOR.exec(line.open)?.[0] ?? '';
      if (/^conf/i.test(match[0]) && match[0].length < 6 && FILE_PATH.test(line.open.slice(match.index + 4))) return null;
      return { start: match.index, end: match.index + match[0].length + designator.length, designator };
    }).filter(label => label !== null).filter((label, n, all) => n === 0 || label.start >= all[n - 1]!.end);
    for (const { at, start, link, code } of line.links) if (code && /confirmation|[?&;]conf\w*=/i.test(link)) line.unsure(at, start);

    const heads = labels.length > 0 && line.text.includes('|') && isTableRule(lines[i + 1]?.raw);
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

    const fence = FENCE.exec(line.raw);
    const marks = fence?.[1] ?? fence?.[2] ?? '';
    if (marks && (!fenced || (marks.startsWith(fenced) && !fence![3]!.trim()))) {
      fenced = fenced ? '' : marks;
      if (near) near.waiting = near.blank = false;
      // Behind the marks stands only the name of a language. Anything else may be text a reader sees.
      if (/^\s*[a-z+#-]*\s*$/.test(fence![3]!)) continue;
    }
    const level = fenced ? 0 : headingLevel(line.raw, lines[i + 1]?.raw);
    if (near && !labels.length && line.empty) near.blank = !near.waiting && !fenced;
    else if (near && !labels.length) {
      const over = level ? !near.waiting && (near.level === 0 || level <= near.level) : near.level === 0 && near.blank && !(near.list && (LIST_ITEM.test(line.raw) || /^\s{2,}/.test(line.raw)));
      if (over || (level && near.level && level <= near.level)) near = null;
      else {
        near.waiting = near.blank = false;
        near.list ||= LIST_ITEM.test(line.raw);
        line.reaches.push({ from: 0, to: end, place: 'near', explicit: near.missing, coded: near.coded });
      }
    }
    if (carried) {
      if (line.empty) {
        if (!carried.skipBlank) carried = null;
        continue;
      }
      const to = labels[0]?.start ?? end;
      const state: Scan = line.scan(0, to, carried.state);
      if (labels.length) line.reaches.push({ from: 0, to, place: 'near', explicit: carried.state.explicit });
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
      /** "## Delta Confirmation", but not "## Confirmation bias". */
      const titled = level > 0 && !NOT_BOOKED.test(line.open.slice(label.end));
      if (state.mode === 'direct' || (separator && !state.masked)) carried = { state: { ...state, mode: 'direct', below: true, explicit: state.explicit || separator || bare }, skipBlank: bare || separator || titled };
      const missing = !state.masked && (separator || bare || titled);
      near = { level: bare || missing ? level : 0, missing, coded: state.masked, waiting: missing, blank: false, list: LIST_ITEM.test(line.raw) };
      if (bare && !state.masked && i > 0) lines[i - 1]!.reaches.push({ from: 0, to: lines[i - 1]!.text.length, place: 'near', whole: true });
    });

    for (const match of line.open.matchAll(ATTACHED)) {
      const [, label, code] = match as unknown as [string, string, string];
      const start = match.index + label.length;
      const capitals = label === label.toUpperCase();
      if (alnum(code).length < 4 || isYear(code)) continue;
      if (/^conf$/i.test(label) && (capitals && /\d/.test(code) ? WORD_ENDING_CAPITALS : WORD_ENDING).test(code) && (capitals || !/^[A-Z]/.test(code))) continue;
      if (!/\d/.test(code)) {
        if (code !== code.toUpperCase()) continue;
        if (capitals) { line.unsure(start); continue; }
      }
      line.mask(start, start + code.length, ` ${MASKED_CODE}`);
      line.reaches.push({ from: start + code.length, to: end, place: 'after', explicit: true });
    }
  }

  // "[manage][1]" beside a label or under it: the line that says what it stands for is read as well.
  const name = (note: string) => note.trim().replace(/\s+/g, ' ').toLowerCase();
  const notes = new Set(lines.filter(line => line.reaches.some(reach => reach.place !== 'title')).flatMap(line => [...line.text.matchAll(NOTE)].map(note => name(note[1]!))));
  if (notes.size) lines.forEach((line, i) => {
    const note = NOTE_TEXT.exec(line.text);
    if (!note || !notes.has(name(note[1]!))) return;
    const below = line.links.length || /\S/.test(line.text.slice(note[0].length)) ? null : lines[i + 1];
    (below ?? line).reaches.push({ from: below ? 0 : note[0].length, to: (below ?? line).text.length, place: 'near', explicit: true });
  });
  // The usual shape of an airline's code, anywhere on a page that speaks of a confirmation, however far from the label.
  const spoken = lines.some(line => SPOKEN.test(line.text));
  for (const line of lines) {
    line.check();
    if (spoken) for (const code of line.unmasked(line.open).matchAll(RECORD_LOCATOR)) line.unsure(code.index);
  }
  checkRepeats(lines);
  return { text: lines.map(line => line.shown()).join('\n'), uncertain: lines.filter(line => line.doubt !== null).map(line => ({ line: line.raw, before: line.shown(line.doubt!) })) };
}
