/** What the X collector knows of a post and a person. X spells its fields in two ways; `client.ts` reads both into these. */

export type XStream = 'posts' | 'mentions';
export const X_STREAMS: readonly XStream[] = ['posts', 'mentions'];

export type XReference = 'replied_to' | 'quoted' | 'reposted';

/** The public numbers of a post. One X left out is not in it. */
export interface XNumbers { replies?: number; reposts?: number; quotes?: number; likes?: number; bookmarks?: number; views?: number }

export interface XPost {
  id: string;
  /** Epoch ms. */
  at: number;
  author: string;
  /** In full, also for a long post, with X's short links still in it. */
  text: string;
  refs: Array<{ type: XReference; id: string }>;
  /** Every version of it, the oldest first. An edit makes a new ID. */
  versions: string[];
  links: Array<{ short: string; url: string; title?: string }>;
  media: Array<'photo' | 'video' | 'gif' | 'attachment'>;
  article?: { title: string; text?: string };
  numbers: XNumbers;
}

export interface XUser {
  name: string;
  /** Without the @. */
  handle: string;
}

export interface XAccount extends XUser { id: string; protected: boolean }

export const xPostUrl = (handle: string, id: string) => `https://x.com/${handle}/status/${id}`;
