/**
 * #13177: the numbers of a text, read the way they are written: English (`1,250.5`, `2.5 million`, `8 percent`) and the
 * other ways people write them (`1.250,5`, `1 250,5`, `2,5 Millionen`, `8,5 %`, `3億5000万`). Pure.
 *
 * `1.250` and `1,250` are 1.25 or 1250, by language. An English text has the English reading. Another text has the one its
 * other numbers show (`8,5`), and without one it has both: readings() then returns two values and nobody may pick one.
 */

export interface WrittenNumber {
  /** As it stands in the text, scale word included. */
  text: string;
  unit: '' | 'currency' | 'percent';
  /** The values in an English text, and in one that writes a decimal comma. */
  english: number[];
  comma: number[];
}

/** What a text shows about how it writes numbers. */
export interface NumberStyle {
  /** The text is in another language than English. */
  foreign: boolean;
  english: boolean;
  /** One of its numbers can only have a decimal comma, or dots between thousands. */
  comma: boolean;
}

const ISO_DATE = /\b\d{4}-\d{2}-\d{2}\b/g;
const list = (words: string) => words.split(' ');
const scaled = (value: number, words: string): Array<[string, number]> => list(words).map(word => [word.replaceAll('_', ' '), value]);

const ENGLISH_SCALE = new Map([...scaled(1e3, 'k thousand'), ...scaled(1e5, 'lakh lakhs'), ...scaled(1e6, 'm million'), ...scaled(1e7, 'crore crores'),
  ...scaled(1e9, 'b bn billion'), ...scaled(1e12, 'trillion')]);
const OTHER_SCALE = new Map([
  ...scaled(1e3, 'tausend tsd mil mille mila duizend tusen tuhat tuhatta ezer tisíc tisíce tysiąc tysiące tysięcy tys тысяча тысячи тысяч тыс тисяча тисячі тисяч тис χιλιάδες'),
  ...scaled(1e6, 'mio mln mn millions millionen millón millones milhão milhões milione milioni miljoen miljoner millioner miljoona miljoonaa millió milion miliony milionu milionů '
    + 'milionów miliona milioane milyon juta triệu миллион миллиона миллионов млн мільйон мільйона мільйони мільйонів εκατομμύριο εκατομμύρια'),
  ...scaled(1e9, 'mrd mld milliard milliards milliarde milliarden milliarder milliárd miliardo miliardi miljard miljarder miljardi miljardia miliard miliarda miliardy miliardů miliardów miliarde '
    + 'milyar miliar tỷ bilhão bilhões mil_millones mil_milhões миллиард миллиарда миллиардов млрд мільярд мільярда мільярди мільярдів δισεκατομμύριο δισεκατομμύρια'),
  ...scaled(1e12, 'billionen billón billones bilione bilioni biljoen biljoner biljoona biljoonaa bilion biliony bilionu bilionů bilionów trilhão trilhões триллион триллиона триллионов трлн трильйон трильйонів'),
]);
/** `billion` is 1e9 in English and 1e12 in German or French, where English use also turns up. */
const TWO_SCALES: Record<string, number[]> = { billion: [1e9, 1e12], trillion: [1e12, 1e18] };
const ENGLISH_PERCENT = ['%', 'percent', 'per cent'];
const OTHER_PERCENT = [...list('prozent procent procenta procentů procentów prosent prosenttia százalék процент процента процентов відсоток відсотка відсотків'),
  'pour cent', 'por ciento', 'por cento', 'per cento', 'τοις εκατό'];

/** Units written after a number in Chinese, Japanese and Korean; a number holds several (`3億5000万`). */
const EAST: Record<string, number> = { 百: 1e2, 백: 1e2, 千: 1e3, 천: 1e3, 万: 1e4, 萬: 1e4, 만: 1e4, 億: 1e8, 亿: 1e8, 억: 1e8, 兆: 1e12, 조: 1e12 };
const EAST_UNITS = `[${Object.keys(EAST).join('')}]+`;

const PLAIN = '\\d[\\d,]*(?:\\.\\d+)?';
const EAST_PART = `${PLAIN}\\s?${EAST_UNITS}`;
/** 1 250 000 and, where `space` allows it, 1 250. */
const grouped = (space: string) => `\\d{1,3}(?:(?:[\\u00a0\\u202f\\u2009'’]\\d{3})+|(?: \\d{3})${space})(?!\\d)(?:[.,]\\d+)?`;
const DOTTED = '\\d{1,3}(?:(?:\\.\\d{3}){2,}(?:,\\d+)?|(?:\\.\\d{3})+,\\d+)(?![.,]?\\d)';
const PERCENT = `%|(?:${[...ENGLISH_PERCENT.slice(1), ...OTHER_PERCENT].sort((a, b) => b.length - a.length).join('|')})(?![\\p{L}\\p{N}_])`;
const SUFFIX = [...ENGLISH_PERCENT.slice(1), ...OTHER_PERCENT, ...ENGLISH_SCALE.keys(), ...OTHER_SCALE.keys()].sort((a, b) => b.length - a.length).join('|');
/** The minus of `-8%` and `-$2.1M`, but not the hyphen of `10-12`, `B-8`, `10%-12%` or `3億円-5億円`. */
const MINUS = `(?<![\\p{sc=Latin}\\p{sc=Cyrillic}\\p{sc=Greek}\\p{N}_%$€£]|\\p{N}\\s?[\\p{sc=Han}\\p{sc=Hangul}\\p{sc=Katakana}]{1,3})(-)(?=(?:[$€£%]|百分之)?\\d)`;
/** The minus of `$-2.1M`, where the symbol belongs to the number after it; in `10 €-12 €` it doesn't. */
const MINUS_AFTER_SYMBOL = `(?<=(?<!\\d)[$€£])(-)(?!\\d(?:(?:[\\d,.]|[ \\u00a0\\u202f](?=\\d{3}(?!\\d)))*\\d)?\\s?(?:${SUFFIX})?\\s?[$€£])`;
// nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- space is a literal at both calls below
const pattern = (space: string) => new RegExp(`(?:${MINUS})?([$€£%]|百分之)?\\s?(?:${MINUS_AFTER_SYMBOL})?(?<![\\p{sc=Latin}\\p{sc=Cyrillic}\\p{sc=Greek}\\p{N}_])`
  + `(?:(${EAST_PART}(?:\\s?${EAST_PART})*(?:\\d{1,4}(?![\\d.,]))?)(?:\\s?(${PERCENT}))?|(${grouped(space)}|${DOTTED}|${PLAIN})\\s?(%|(?:${SUFFIX})(?![\\p{L}\\p{N}_]))?)`, 'giu');
const NUMBER = pattern('{2,}');
const NUMBER_SPACED = pattern('+');

/** Digits of any script as 0-9, with the full-width and Arabic signs around them. */
function asciiDigits(text: string): string {
  return text.normalize('NFC')
    .replace(/[^\d\P{Nd}]/gu, digit => { let zero = digit.codePointAt(0)!; const at = zero; while (at - zero < 9 && /\p{Nd}/u.test(String.fromCodePoint(zero - 1))) zero--; return String(at - zero); })
    .replace(/[％٪]/g, '%').replace(/(?<![\p{sc=Latin}\p{sc=Cyrillic}\p{sc=Greek}])[−－](?=[$€£%]?\d|百分之)/gu, '-').replace(/(?<=\d)[．٫](?=\d)/g, '.').replace(/(?<=\d)[，٬](?=\d)/g, ',');
}

/** One written number: its English value, its value with a decimal comma, and whether only the second is possible. */
function plainValue(written: string): { english: number; comma: number; sure: boolean } {
  const text = written.replace(/,+$/, '').replace(/(?<=\d)[\s'’](?=\d)/g, '\u00a0');
  const decimalComma = () => Number(text.replace(/[.\u00a0]/g, '').replace(',', '.'));
  const only = (value: number, sure = false) => ({ english: value, comma: value, sure });
  if (text.includes('\u00a0')) return only(Number(text.replace(/\u00a0/g, '').replace(',', '.')), text.includes(','));
  if (/^\d{1,3}(?:\.\d{3})+,\d+$|^\d{1,3}(?:\.\d{3}){2,}$/.test(text)) return only(decimalComma(), true);
  if (/^[1-9]\d{0,2}\.\d{3}$/.test(text)) return { english: Number(text), comma: decimalComma(), sure: false };
  if (/^[1-9]\d{0,2},\d{3}$/.test(text)) return { english: Number(text.replace(',', '')), comma: decimalComma(), sure: false };
  if (/^\d+,\d+$/.test(text)) return only(decimalComma(), true);
  return only(Number(text.replace(/,/g, '')));
}

function eastValue(written: string): number {
  let sum = 0;
  for (const [, digits, units] of written.matchAll(new RegExp(`(${PLAIN})\\s?(${EAST_UNITS})?`, 'gu'))) {
    sum += Number(digits!.replace(/,/g, '')) * [...units ?? ''].reduce((product, unit) => product * EAST[unit]!, 1);
  }
  return sum;
}

const isoFree = (text: string) => asciiDigits(text).replace(ISO_DATE, ' ');

/** The numbers of a text, dates in ISO form aside. `spaced`: a space between digits separates thousands (`1 250`). */
export function writtenNumbers(text: string, spaced: boolean): WrittenNumber[] {
  const out: WrittenNumber[] = [];
  for (const [whole, minus, before, minusAfter, east, eastPercent, plain, after] of isoFree(text).matchAll(spaced ? NUMBER_SPACED : NUMBER)) {
    const suffix = after?.toLowerCase();
    const percent = !!eastPercent || !!suffix && (ENGLISH_PERCENT.includes(suffix) || OTHER_PERCENT.includes(suffix));
    const unit = before && /[$€£]/.test(before) ? 'currency' : percent || before ? 'percent' : '';
    const sign = minus || minusAfter ? -1 : 1, value = east ? { english: eastValue(east), comma: eastValue(east) } : plainValue(plain!);
    if (!Number.isFinite(value.english) || !Number.isFinite(value.comma)) continue;
    const scale = suffix && !percent ? suffix : '';
    out.push({ text: whole.trim(), unit, english: [sign * value.english * (ENGLISH_SCALE.get(scale) ?? (scale === 'mil' ? 1 : OTHER_SCALE.get(scale)) ?? 1)],
      comma: (TWO_SCALES[scale] ?? [ENGLISH_SCALE.get(scale) ?? OTHER_SCALE.get(scale) ?? 1]).map(times => sign * value.comma * times) });
  }
  return out;
}

/** The text without its numbers and dates, for a comparison of the words around them. */
export const withoutNumbers = (text: string, spaced: boolean) => isoFree(text).replace(spaced ? NUMBER_SPACED : NUMBER, ' ');

/** One of these makes a text foreign. */
const FOREIGN = new Set(list('um und wir haben nicht für sind ist unsere unser nous avons notre nos tenemos hemos nuestra nuestro nuestros más abbiamo sono nostri nostra wij hebben zijn niet onze '
  + 'och har vi inte och vår våra oraz mamy jest nasz się não temos nossa nossos są jsme máme olemme meillä'));
/** These are also English words or parts of names, so it takes two of them in small letters, with no English word around. */
const FOREIGN_IN_NAMES = new Set(list('der die das den dem des ein eine auf mit von zu im bei le la les du de dans pour avec sur sont une un et en el los las del con por para una es al il lo gli di da che dei della '
  + 'het een van voor op met av på til med ett e o os as do dos em com uma são'));
/** `Oscar de la Renta` holds one of them, not two. */
const NAME_PARTICLES = new Set(list('de la van der den von del du di da le el'));
const ENGLISH = new Set(list('the and for with that this from have our are were will been about into than then they their you your each every over under more less most least now but which who what when where how we is of it to by at'));

/** Function words of other languages, which say nothing about the subject of a sentence. */
export const isForeignFunctionWord = (word: string) => FOREIGN.has(word) || FOREIGN_IN_NAMES.has(word) || word === 'est';

function smallWords(text: string): number {
  const found = [...new Set(text.match(/\p{L}+/gu) ?? [])].filter(word => FOREIGN_IN_NAMES.has(word));
  const particles = found.filter(word => NAME_PARTICLES.has(word)).length;
  return found.length - Math.max(0, particles - 1);
}

export function numberStyle(text: string): NumberStyle {
  const lower = asciiDigits(text).toLowerCase();
  const words = lower.match(/\p{L}+/gu) ?? [];
  const english = words.some(word => ENGLISH.has(word));
  let comma = false, foreignUnit = false;
  for (const [, , , , , , plain, suffix] of lower.replace(ISO_DATE, ' ').matchAll(NUMBER)) {
    if (plain && plainValue(plain).sure) comma = true;
    if (suffix && suffix !== 'mil' && suffix !== 'mn' && (OTHER_SCALE.has(suffix) || OTHER_PERCENT.includes(suffix))) foreignUnit = true;
  }
  const foreign = foreignUnit || words.some(word => FOREIGN.has(word)) || /[^\P{L}\p{sc=Latin}]{2}/u.test(lower)
    || (!english && smallWords(text) + (/[^\P{L}a-z]/u.test(lower) ? 1 : 0) >= 2);
  return { foreign, english, comma };
}

/** Whether `own` is read as another language than English: by its own words, else by the text it is compared with. */
export const readsForeign = (own: NumberStyle, other: NumberStyle) => own.foreign || own.comma || (!own.english && (other.foreign || other.comma));

/** The values a number can have in a text of style `own` that is compared with one of style `other`; two when nothing tells. */
export function readings(n: WrittenNumber, own: NumberStyle, other: NumberStyle): number[] {
  if (!readsForeign(own, other)) return n.english;
  return own.comma || other.comma ? n.comma : [...new Set([...n.english, ...n.comma])];
}
