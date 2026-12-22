import {
  findChild,
  findChildren,
  getAttr,
  type XmlElement,
} from './guards/xml-safe.ts';

type SectionKind = 'number' | 'literal' | 'percent' | 'duration' | 'moment';

interface FormatSection {
  readonly kind: SectionKind;
  readonly condition?: { readonly op: string; readonly operand: number };
  /** The section shows a calendar part (year, month or day). */
  readonly calendar: boolean;
  /** The section shows a time of day. */
  readonly clock: boolean;
  /** The section shows hours, so `14:30` cannot be read as minutes and seconds. */
  readonly hours: boolean;
  /** The section shows fractions of a second. */
  readonly fraction: boolean;
}

/** The sections of one cell number format that apply to numbers: positive, negative, zero. */
export type XlsxNumberFormat = readonly FormatSection[];

const MS_PER_DAY = 86_400_000;
const MAX_FORMAT_CODE_LENGTH = 1_024;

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

function classifySection(
  bare: string,
  elapsed: boolean,
  condition: FormatSection['condition'],
): FormatSection {
  const section = (kind: SectionKind, parts: Partial<FormatSection> = {}): FormatSection => ({
    kind,
    calendar: false,
    clock: false,
    hours: false,
    fraction: false,
    ...(condition ? { condition } : {}),
    ...parts,
  });

  const code = bare.replace(/AM\/PM|A\/P/gi, '').toLowerCase();
  // `0.0 h` or an unknown word is not a date format: digits belong to one only as a fraction of a second.
  const isDateCode =
    /[ymdhs]/.test(code) &&
    !/[^ymdhsegbatz\W\d_]/.test(code) &&
    !/[#?]|(?<!s[.,]0*)0/.test(code);
  if (isDateCode) {
    const tokens = code.match(/y+|m+|d+|h+|s+|e+|g+|b+/g) ?? [];
    const isMinutes = (i: number): boolean =>
      tokens[i - 1]?.startsWith('h') === true || tokens[i + 1]?.startsWith('s') === true;
    const hours = tokens.some((t) => t.startsWith('h'));
    const fraction = /s[.,]0/.test(code);
    if (elapsed) return section('duration', { hours, fraction });
    return section('moment', {
      calendar: tokens.some((t, i) => /^[ydegb]/.test(t) || (t.startsWith('m') && !isMinutes(i))),
      clock: tokens.some((t) => /^[hs]/.test(t)),
      hours,
      fraction,
    });
  }
  if (code.includes('%')) return section('percent');
  return section(/[0#?]|general/.test(code) ? 'number' : 'literal');
}

/** Parses a number format code, ignoring quoted text, escapes, padding, colours and locales. */
export function parseXlsxFormatCode(formatCode: string): XlsxNumberFormat {
  if (formatCode.length > MAX_FORMAT_CODE_LENGTH) return [];
  const sections: FormatSection[] = [];
  let bare = '';
  let elapsed = false;
  let condition: FormatSection['condition'];
  const flush = (): void => {
    // `yyyy-mm-dd;@`: the section with `@` is for text, wherever it stands.
    if (!bare.includes('@')) sections.push(classifySection(bare, elapsed, condition));
    bare = '';
    elapsed = false;
    condition = undefined;
  };
  for (const token of formatCode.match(FORMAT_TOKEN_RE) ?? []) {
    if (token === ';') {
      flush();
    } else if (token.startsWith('[')) {
      const inner = token.slice(1).replace(/\]$/, '').trim();
      const compare = /^(<=|>=|<>|<|>|=)\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)$/i.exec(inner);
      if (/^(?:h+|m+|s+)$/i.test(inner)) {
        elapsed = true;
        bare += inner;
      } else if (compare) {
        condition = { op: compare[1]!, operand: Number(compare[2]) };
      } else if (/^[<>=]/.test(inner)) {
        // Which values the sections are for is unknown, so no value can be read by them.
        return [];
      }
    } else if (!/^["\\_*]/.test(token)) {
      bare += token;
    }
  }
  flush();
  return sections;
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
      const format = code === undefined ? [] : parseXlsxFormatCode(code);
      parsed.set(id, format.some((s) => s.kind !== 'number' && s.kind !== 'literal') ? format : undefined);
    }
    return parsed.get(id);
  });
}

function conditionHolds(value: number, condition: NonNullable<FormatSection['condition']>): boolean {
  const { op, operand } = condition;
  if (op === '<') return value < operand;
  if (op === '<=') return value <= operand;
  if (op === '>') return value > operand;
  if (op === '>=') return value >= operand;
  return op === '=' ? value === operand : value !== operand;
}

function sectionForValue(format: XlsxNumberFormat, value: number): FormatSection | undefined {
  const picked = format.some((s) => s.condition)
    ? (format.find((s) => s.condition && conditionHolds(value, s.condition)) ??
      format.find((s) => !s.condition))
    : format[value < 0 && format.length > 1 ? 1 : value === 0 && format.length > 2 ? 2 : 0];
  // `0%;"n/a"` hides a negative rather than changing its unit, so read it like the first section. A section
  // with a condition does not apply to the values its condition leaves out.
  return picked?.kind === 'literal' && !format[0]!.condition ? format[0] : picked;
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
  if (!section) return stored;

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
    return section.clock || clockMs > 0 ? renderClock(clockMs, section.clock && !section.hours) : stored;
  }
  const date = renderCalendarDate(day, date1904);
  if (date === undefined) return stored;
  return section.clock || clockMs > 0
    ? `${date} ${renderClock(clockMs, section.clock && !section.hours)}`
    : date;
}
