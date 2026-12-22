/**
 * What counts as part of a word when a question's words are matched to saved facts (#13236).
 *
 * Indic scripts write vowels, viramas and nasal signs as combining marks (\p{M}) and join some letters with a zero-width
 * joiner. Letters and digits alone cut दुकान ("shop") into single letters, while Postgres' parser indexes it whole. Only
 * these scripts: Arabic and Latin marks are optional spelling, Thai puts no space between words, and emoji selectors are
 * marks too, so keeping those would lose matches found today.
 */
const INDIC = String.raw`[\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Gujarati}\p{Script=Oriya}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Sinhala}]`;
const INDIC_JOIN = String.raw`(?:(?=${INDIC})\p{M}|(?<=${INDIC})[\u200C\u200D])`;

/** The words of a question or a fact, two characters and up. */
export const FACT_WORD_RE = new RegExp(String.raw`[\p{L}\p{N}](?:[\p{L}\p{N}'-]|${INDIC_JOIN})+`, 'gu');

/** What separates the words of a name, over the same letters. */
export const NAME_BREAK_RE = new RegExp(String.raw`(?:(?!${INDIC_JOIN})[^\p{L}\p{N}])+`, 'gu');
