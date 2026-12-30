import { valueOf } from '../exact-json.ts';

/**
 * JSON text without a number that JavaScript would round: such a one, like the id of a message, becomes text with the digits it has. That's also what a
 * page's file says of it, because gbrain and the Rust engine read a whole number that long as text. Any other number stays one, as JavaScript writes it.
 */
export function exactNumbers(json: string): string {
  return json.replace(/"[^"\\]*(?:\\.[^"\\]*)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, token => {
    if (token.startsWith('"')) return token;
    const read = Number(token), said = String(read);
    const isLong = Number.isInteger(read) && !Number.isSafeInteger(read) && /^-?\d+$/.test(said);
    return isLong || valueOf(token) !== valueOf(said) ? `"${token}"` : said;
  });
}
