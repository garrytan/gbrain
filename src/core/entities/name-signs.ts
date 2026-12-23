/**
 * GST-7207: the `+` and `#` that end a word of a name (`C++`, `C#`), which every slug drops. A `+` inside a word (`R+D`) reads as `&` and is no sign. Pure text, no imports.
 *
 * In a key they are written `--plus` and `--sharp` (`c--plus--plus`, `c--sharp-example`). The slug of a name never holds
 * two hyphens in a row, so such a key is no other name's: "C Plus Plus" is `c-plus-plus`, and `keyToName` reads the signs back.
 * A reference with a folder is a page's address, as put_page reads it, so nothing here is written or read in one.
 */
const SIGNS = /(?<=[\p{L}\p{N}])(\++(?![+\p{L}\p{N}])|#(?![\p{L}\p{N}]))/gu;
const SIGNED_WORD = /[\p{L}\p{N}]+(?:\++(?![+\p{L}\p{N}])|#(?![\p{L}\p{N}]))/gu;
const WRITTEN_SIGN = /--(plus|sharp)(?=[-./]|$)/g;

/** A name with the signs of a key as characters again: `c--plus--plus-example` -> `c++-example`. Any other name is unchanged. */
export const keyToName = (name: string): string => name.includes('/') ? name : name.replace(WRITTEN_SIGN, (_, sign: string) => sign === 'plus' ? '+' : '#');

/** A key as it was before the signs were written: `c--plus--plus-example` -> `c-example`. */
export const withoutSigns = (key: string): string => key.replace(WRITTEN_SIGN, '');

/** An email address keeps the key it has always had. */
const signed = (name: string): string => name.includes('@') ? '' : keyToName(name.normalize('NFKC'));

/** The words of a name that end in `+` or `#`, lowercased. */
export const signedWords = (name: string): string[] => signed(name).toLowerCase().match(SIGNED_WORD) ?? [];

/** Whether a name carries a sign its slug would drop. */
export const isSignedName = (name: string): boolean => signedWords(name).length > 0;

/** The slug of a name with its signs kept, `slug` making the slug of the text between them. */
export function slugWithSigns(text: string, slug: (part: string) => string): string {
  const parts = signed(text).split(SIGNS);
  return parts.reduce((key, part, i) => {
    if (i % 2) return key + [...part].map(sign => sign === '+' ? '--plus' : '--sharp').join('');
    const next = slug(part);
    return key + (key && next ? '-' : '') + next;
  }, '');
}

/** The words of a name, `words` reading the text between its signs and each sign staying on its word: `C++`, `C#`, `C`, "C Plus" and "Cplusplus" all differ. */
export const wordsWithSigns = (name: string, words: (text: string) => string[]): string[] =>
  signed(name).toLowerCase().split(SIGNS).reduce<string[]>((all, part, i) => i % 2 ? [...all.slice(0, -1), (all.at(-1) ?? '') + part] : [...all, ...words(part)], []);
