/** How a page names the chat of a provider: by the provider's id of it. */
const ID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** Perplexity's links end in the same id, written as itself or in 22 characters behind some words: `/search/what-is-this-AbC…`. */
const PERPLEXITY_LINK = 'perplexity\\.ai/search/([^\\s/?#"<>()\\]|]+)';
/** In a page's name or header any id counts. Read what it finds with `foundChatId`. */
export const CHAT_ID = `(${ID})|${PERPLEXITY_LINK}`;
/** In a text only a link to a chat or a labelled id counts: other ids there name other things. */
export const CHAT_ID_IN_TEXT = `(?:/c/|/chat/|(?:conversation|chat)[ _-]?(?:id|uuid)[^0-9a-z]{1,8})(${ID})|${PERPLEXITY_LINK}`;

const UUID = new RegExp(ID, 'i');
/** 16 bytes in base64, with `.` and `_` for the last two signs. Its last character holds two bits, so it is one of four. */
const SHORT_ID = /(?:^|-)([A-Za-z0-9._]{21}[AQgw])$/;
/** The id in the last part of a link, or null when that part names no chat. */
export function foundChatId(part: string): string | null {
  const uuid = UUID.exec(part)?.[0];
  if (uuid) return uuid.toLowerCase();
  const short = SHORT_ID.exec(part.replace(/[^A-Za-z0-9]+$/, ''))?.[1];
  if (!short) return null;
  const id = Buffer.from(short.replace(/\./g, '+').replace(/_/g, '/'), 'base64').toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
  return /^.{14}[1-8].{4}[89ab]/.test(id) ? id : null;
}

export const chatIdsIn = (text: string): string[] => [...new Set([...text.matchAll(new RegExp(CHAT_ID, 'gi'))].flatMap(m => foundChatId(m[1] ?? m[2]!) ?? []))];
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
/** Every id under which the provider knows the chat. */
export const idsOfChat = (meta: { sessionId: string; otherIds?: readonly string[] }): string[] => [...new Set([uuidOf(meta.sessionId) ?? [], ...meta.otherIds ?? []].flat())];
