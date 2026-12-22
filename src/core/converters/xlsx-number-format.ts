import {
  findChild,
  findChildren,
  getAttr,
  type XmlElement,
} from './guards/xml-safe.ts';

interface FormatSection {
  readonly kind: 'number' | 'literal' | 'percent' | 'duration' | 'moment';
  /** The section shows a calendar part (year, month or day). */
  readonly calendar?: boolean;
  /** The section shows a time of day. */
  readonly clock?: boolean;
  /** The section shows hours, so `14:30` cannot be read as minutes and seconds. */
  readonly hours?: boolean;
  /** The section shows fractions of a second. */
  readonly fraction?: boolean;
}

/** The sections of one cell number format that apply to numbers: positive, negative, zero. */
export type XlsxNumberFormat = readonly FormatSection[];

const MS_PER_DAY = 86_400_000;
/** Excel allows 255 characters. */
const MAX_FORMAT_CODE_LENGTH = 255;

/**
 * Built-in format ids that carry no `<numFmt>` element (ECMA-376 18.8.30), including the
 * East Asian (27-36, 50-58) and Thai (67-81) reservations. Every other built-in id is a plain number.
 */
const BUILT_IN_FORMAT_CODES: ReadonlyMap<number, string> = new Map([
  [9, '0%'],
  [10, '0.00%'],
  [14, 'm/d/yyyy'],
  [15, 'd-mmm-yy'],
  [16, 'd-mmm'],
  [17, 'mmm-yy'],
  [18, 'h:mm AM/PM'],
  [19, 'h:mm:ss AM/PM'],
  [20, 'h:mm'],
  [21, 'h:mm:ss'],
  [22, 'm/d/yyyy h:mm'],
  ...[27, 28, 29, 30, 31, 34, 35, 36].map((id): [number, string] => [id, 'yyyy/m/d']),
  [32, 'h:mm'],
  [33, 'h:mm:ss'],
  [45, 'mm:ss'],
  [46, '[h]:mm:ss'],
  [47, 'mm:ss.0'],
  ...[50, 51, 52, 53, 54, 55, 56, 57, 58].map((id): [number, string] => [id, 'yyyy/m/d']),
  [67, '0%'],
  [68, '0.00%'],
  ...[71, 72, 73, 74, 81].map((id): [number, string] => [id, 'd/m/yyyy']),
  [75, 'h:mm'],
  [76, 'h:mm:ss'],
  [77, 'd/m/yyyy h:mm'],
  [78, 'mm:ss'],
  [79, '[h]:mm:ss'],
  [80, 'mm:ss.0'],
]);

const FORMAT_TOKEN_RE = /"[^"]*"?|\\[\s\S]?|[_*][\s\S]?|\[[^\]]*\]?|;|[^"\\_*[;]+/g;
const DIGITS = '[#?0]+(?:,[#?0]+)*(?:\\.[#?0]*)?';
const PERCENT_RE = new RegExp(`^[-+()\\s]*(?:${DIGITS}\\s*%|%\\s*${DIGITS})[-+()\\s]*$`);

/** What a section without quoted text, escapes and brackets shows; undefined when it is no shape known here. */
function classifySection(bare: string, elapsed: boolean): FormatSection | undefined {
  const code = bare.replace(/AM\/PM|A\/P/gi, '').toLowerCase();
  // Digits belong to a date code only as a fraction of a second.
  const letters = code.replace(/s[.,]0+/g, 's');
  if (/[ymdhs]/.test(letters) && !/[^ymdhsegbatz\W\d_]|[#?0%]/.test(letters)) {
    const tokens = letters.match(/y+|m+|d+|h+|s+|e+|g+|b+/g) ?? [];
    const isMinutes = (i: number): boolean =>
      tokens[i - 1]?.startsWith('h') === true || tokens[i + 1]?.startsWith('s') === true;
    const hours = tokens.some((t) => t.startsWith('h'));
    const fraction = letters !== code;
    if (elapsed) return { kind: 'duration', hours, fraction };
    return {
      kind: 'moment',
      calendar: tokens.some((t, i) => /^[ydegb]/.test(t) || (t.startsWith('m') && !isMinutes(i))),
      clock: tokens.some((t) => /^[hs]/.test(t)),
      hours,
      fraction,
    };
  }
  if (elapsed) return undefined;
  if (PERCENT_RE.test(code)) return { kind: 'percent' };
  if (code.includes('%')) return undefined;
  return { kind: /[0#?]|general/.test(code) ? 'number' : 'literal' };
}

/**
 * Parses a number format code, ignoring quoted text, escapes, padding, colours and locales. Returns
 * undefined, which leaves every number as stored, unless each section is a shape known here: a wrong
 * reading would change the number. A format with a condition (`[>100]`) is never read.
 */
export function parseXlsxFormatCode(formatCode: string): XlsxNumberFormat | undefined {
  if (formatCode.length > MAX_FORMAT_CODE_LENGTH) return undefined;
  const sections: Array<{ bare: string; elapsed: boolean }> = [{ bare: '', elapsed: false }];
  for (const token of formatCode.match(FORMAT_TOKEN_RE) ?? []) {
    const section = sections[sections.length - 1]!;
    if (token === ';') {
      sections.push({ bare: '', elapsed: false });
    } else if (token.startsWith('[')) {
      const inner = token.slice(1).replace(/\]$/, '').trim();
      if (/^[<>=]/.test(inner)) return undefined;
      if (/^(?:h+|m+|s+)$/i.test(inner)) {
        section.elapsed = true;
        section.bare += inner;
      }
    } else if (!/^["\\_*]/.test(token)) {
      section.bare += token;
    }
  }
  // `yyyy-mm-dd;@`: the last section can be for text. An `@` anywhere else moves what the others mean.
  if (sections.length > 1 && sections[sections.length - 1]!.bare.includes('@')) sections.pop();
  if (sections.length > 4 || sections.some((s) => s.bare.includes('@'))) return undefined;
  const parsed = sections.map((s) => classifySection(s.bare, s.elapsed));
  return parsed.every((s) => s !== undefined) ? parsed : undefined;
}

/**
 * The number format of each cell style index (the `s` attribute of a cell), from `xl/styles.xml`.
 * `applyNumberFormat="0"` is ignored on purpose: LibreOffice, openpyxl, SheetJS and ExcelJS all format such
 * a cell by its own `numFmtId`.
 */
export function readXlsxCellFormats(stylesRoot: XmlElement): Array<XlsxNumberFormat | undefined> {
  const codes = new Map(BUILT_IN_FORMAT_CODES);
  const numFmts = findChild(stylesRoot, 'numFmts');
  for (const numFmt of numFmts ? findChildren(numFmts, 'numFmt') : []) {
    const id = Number(getAttr(numFmt, 'numFmtId') ?? Number.NaN);
    const code = getAttr(numFmt, 'formatCode');
    if (Number.isInteger(id) && code !== undefined) codes.set(id, code);
  }
  const parsed = new Map<number, XlsxNumberFormat | undefined>();
  const cellXfs = findChild(stylesRoot, 'cellXfs');
  return (cellXfs ? findChildren(cellXfs, 'xf') : []).map((xf) => {
    const id = Number(getAttr(xf, 'numFmtId') ?? 0);
    if (!parsed.has(id)) {
      const code = codes.get(id);
      const format = code === undefined ? undefined : parseXlsxFormatCode(code);
      parsed.set(id, format?.some((s) => s.kind !== 'number' && s.kind !== 'literal') ? format : undefined);
    }
    return parsed.get(id);
  });
}

function sectionForValue(format: XlsxNumberFormat, value: number): FormatSection {
  const picked = format[value < 0 && format.length > 1 ? 1 : value === 0 && format.length > 2 ? 2 : 0]!;
  // `0%;"n/a"` hides a negative rather than changing its unit, so read it like the first section.
  return picked.kind === 'literal' ? format[0]! : picked;
}

function renderClock(totalMs: number, showSeconds: boolean): string {
  const two = (n: number): string => String(n).padStart(2, '0');
  const seconds = Math.floor(totalMs / 1_000) % 60;
  const ms = totalMs % 1_000;
  const head = `${two(Math.floor(totalMs / 3_600_000))}:${two(Math.floor(totalMs / 60_000) % 60)}`;
  if (!showSeconds && seconds === 0 && ms === 0) return head;
  const tail = ms > 0 ? `.${String(ms).padStart(3, '0').replace(/0+$/, '')}` : '';
  return `${head}:${two(seconds)}${tail}`;
}

function renderCalendarDate(day: number, date1904: boolean): string | undefined {
  // The 1900 system counts 29 February 1900, a day that never existed; Excel still shows it.
  if (!date1904 && day === 60) return '1900-02-29';
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, day < 60 ? 31 : 30);
  const date = new Date(epoch + day * MS_PER_DAY);
  return date.getUTCFullYear() <= 9999 ? date.toISOString().slice(0, 10) : undefined;
}

/**
 * Renders a stored number the way its format presents it, in a locale-free form: `2026-03-17`,
 * `2026-03-17 14:30`, `09:00`, `26:15` for a duration and `17.5%`. Returns the stored text unchanged
 * for a plain number, and for a value Excel itself cannot show as a date.
 */
export function renderXlsxNumber(
  stored: string,
  format: XlsxNumberFormat | undefined,
  date1904: boolean,
): string {
  if (!format || stored.trim().length === 0) return stored;
  const value = Number(stored);
  if (!Number.isFinite(value)) return stored;
  const section = sectionForValue(format, value);

  if (section.kind === 'percent') {
    const percent = Number((value * 100).toPrecision(15));
    return Number.isFinite(percent) ? `${percent}%` : stored;
  }
  if (section.kind !== 'duration' && section.kind !== 'moment') return stored;

  const unit = section.fraction ? 1 : 1_000;
  const exactMs = Math.abs(value) * MS_PER_DAY;
  const totalMs = Math.round(exactMs / unit) * unit;
  if (!Number.isSafeInteger(totalMs)) return stored;

  if (section.kind === 'duration') {
    return `${value < 0 && totalMs > 0 ? '-' : ''}${renderClock(totalMs, !section.hours)}`;
  }
  if (value < 0) return stored;

  // Whole milliseconds absorb the noise of a stored fraction; rounding to the second must not reach the next day.
  const roundedDay = Math.floor(Math.round(exactMs) / MS_PER_DAY);
  const clockMs = Math.min(totalMs - roundedDay * MS_PER_DAY, MS_PER_DAY - unit);
  const day = section.calendar || value >= 1 ? roundedDay : 0;
  // Day 0 of the 1900 system is no calendar day, and a time-only format has none in either system.
  if (day === 0 && !(date1904 && section.calendar)) {
    return section.clock || clockMs > 0 ? renderClock(clockMs, !!section.clock && !section.hours) : stored;
  }
  const date = renderCalendarDate(day, date1904);
  if (date === undefined) return stored;
  return section.clock || clockMs > 0
    ? `${date} ${renderClock(clockMs, !!section.clock && !section.hours)}`
    : date;
}
