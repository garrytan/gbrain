/** How a page names the chat of a provider: by the provider's id of it. */
const ID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** In a page's name or header any id counts. */
export const CHAT_ID = `(${ID})`;
/** In a text only a link to a chat or a labelled id counts: other ids there name other things. */
export const CHAT_ID_IN_TEXT = `(?:/c/|/chat/|(?:conversation|chat)[ _-]?(?:id|uuid)[^0-9a-z]{1,8})(${ID})`;

export const chatIdsIn = (text: string): string[] => [...new Set([...text.matchAll(new RegExp(CHAT_ID, 'gi'))].map(m => m[1]!.toLowerCase()))];
/** A page's place among the parts of one that some program split: `chat`, `chat-p2`, `chat-part-2`. `chat-2` can be another chat. */
export function partOf(slug: string): { base: string; number: number } {
  const m = /^(.*[^-_/])[-_]p(?:art)?[-_]?(\d{1,3})$/.exec(slug);
  return m ? { base: m[1]!, number: Number(m[2]) } : { base: slug, number: 0 };
}
/** What programs call part `number` of the page `base`. */
export const partNames = (base: string, number: number): string[] => [String(number), ...(number < 10 ? [`0${number}`] : [])]
  .flatMap(n => ['-', '_'].flatMap(sep => ['p', 'p-', 'p_', 'part', 'part-', 'part_'].map(word => `${base}${sep}${word}${n}`)));

/** The provider's id of a chat, without what a program put around it. */
export const uuidOf = (id: string): string | null => chatIdsIn(id)[0] ?? null;
