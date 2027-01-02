/** The public numbers behind a post's link: how a page shows them, and the page without them. */
import type { XPost } from './types.ts';

const NUMBERS: ReadonlyArray<[keyof XPost['numbers'], string, string]> = [
  ['replies', 'reply', 'replies'], ['reposts', 'repost', 'reposts'], ['quotes', 'quote', 'quotes'], ['likes', 'like', 'likes'], ['bookmarks', 'bookmark', 'bookmarks'], ['views', 'view', 'views'],
];
export const xNumbersText = (numbers: XPost['numbers']) => NUMBERS.flatMap(([key, one, many]) => {
  const n = numbers[key];
  return n === undefined ? [] : [`${n.toLocaleString('en-US')} ${n === 1 ? one : many}`];
}).join(', ');

const ONE = String.raw`\d[\d,]* (?:${NUMBERS.flatMap(([, one, many]) => [many, one]).join('|')})`;
const BEHIND_A_LINK = new RegExp(String.raw`^(https://x\.com/\w+/status/\d+) · ${ONE}(?:, ${ONE})*(?=(?: _\(edited\)_)?\r?$)`, 'gm');
/** They move every day and say nothing to learn, so they are no reason to read a page again. */
export const withoutXNumbers = (text: string): string => text.includes('https://x.com/') ? text.replace(BEHIND_A_LINK, '$1') : text;
