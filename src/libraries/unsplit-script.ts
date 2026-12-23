import type { Database } from 'bun:sqlite';

/** Scripts written without spaces, and Korean, which joins particles to words: the index holds a phrase as one word, or cuts words apart. */
const UNSPLIT_SCRIPT_RANGES: ReadonlyArray<readonly [string, string]> = [
  ['\u0e00', '\u0eff'], ['\u1000', '\u109f'], ['\u1100', '\u11ff'], ['\u1780', '\u17ff'], ['\u1950', '\u1aaf'],
  ['\u2e80', '\u9fff'], ['\uac00', '\ud7ff'], ['\uf900', '\ufaff'], ['\uff66', '\uffdc'], ['\u{20000}', '\u{3ffff}'],
];
/** The query builder also cuts a word at a vowel sign, as in Hindi or vowelled Arabic. */
const UNSPLIT_QUESTION_RE = new RegExp(`[${UNSPLIT_SCRIPT_RANGES.map(([from, to]) => `${from}-${to}`).join('')}\\p{M}]`, 'u');
export const hasUnsplitScript = (question: string): boolean => UNSPLIT_QUESTION_RE.test(question.normalize('NFC'));

/** Whether any indexed word starts in a script the index can't split. Reads the sorted word list, not the pages. */
export function indexHasUnsplitScript(db: Database): boolean {
  db.run("CREATE VIRTUAL TABLE temp.indexed_words USING fts5vocab('main', 'documents_fts', 'row')");
  const inRange = db.query('SELECT 1 FROM temp.indexed_words WHERE term >= ? AND term <= ? LIMIT 1');
  return UNSPLIT_SCRIPT_RANGES.some(([from, to]) => inRange.get(from, `${to}\u{10ffff}`) !== null);
}
