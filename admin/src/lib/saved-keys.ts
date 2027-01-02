/** Names the server keeps for sign-ins of their own, so nothing typed on the Credentials page can take one. */
const TAKEN = new Set(['google', 'chatgpt', 'claude', 'perplexity', 'fireflies', 'slack', 'imessage']);

/**
 * True for a key saved with `gbrain creds set` under one of those names. The server reads its id as the sign-in's, so
 * replacing or removing it from this page would hit the sign-in instead.
 */
export const sharesSignInName = (id: string): boolean => TAKEN.has(id.split(':')[0]!);

const slugOf = (typed: string): string => typed.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9_]+/g, '-').replace(/^-+/, '').slice(0, 36).replace(/-+$/, '');

/** A free id for something new. Any name will do, and a second one with the same name gets a number. */
export function newId(name: string, login: boolean, used: ReadonlySet<string>): string {
  const slug = slugOf(name);
  const base = login ? `login-${slug || 'website'}` : !slug ? 'key' : /^[a-z]/.test(slug) && !TAKEN.has(slug) && !slug.startsWith('login-') ? slug : `key-${slug}`;
  for (let number = 1; ; number++) {
    const id = `${base}${number > 1 ? `-${number}` : ''}:default`;
    if (!used.has(id)) return id;
  }
}

/** A free name for a private key file, in the letters the encrypted store allows. */
export function fileId(name: string, used: ReadonlySet<string>): string {
  const base = name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 58).replace(/[^a-z0-9]+$/, '') || 'file';
  for (let number = 1; ; number++) {
    const id = number > 1 ? `${base}-${number}` : base === 'saved-keys' ? 'saved-keys-file' : base; // that name is GBrain's own
    if (!used.has(id)) return id;
  }
}

/** The name the owner gave it. Older entries have none, so they show the provider's name or their id. */
export function savedName(row: { credential_id: string; title: string | null }, displayName?: string): string {
  if (row.title) return row.title;
  const [provider = row.credential_id, account = 'default'] = row.credential_id.split(':');
  return `${displayName ?? provider}${account === 'default' ? '' : ` (${account})`}`;
}

export const isLogin = (row: { credential_id: string; saved_as: string | null }): boolean => row.saved_as === 'login' || (!row.saved_as && row.credential_id.startsWith('login-'));

/** Where a click on a saved website goes, or null for text that isn't a web address. Only http and https are opened. */
export function websiteLink(saved: string): string | null {
  const text = saved.trim();
  if (/\s/.test(text)) return null;
  try {
    const url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
    return url.hostname.includes('.') || url.hostname === 'localhost' ? url.href : null;
  } catch { return null; }
}

/** "github.com" for "https://www.github.com/login", which is the name a login gets when the owner gives it none. */
export function websiteName(saved: string): string {
  const link = websiteLink(saved);
  return link ? new URL(link).hostname.replace(/^www\./, '') : saved.trim();
}

/** The name in a link such as `#credentials?add=exa`, which an agent can send to the owner; null when the link asks for nothing. Older links say `#keys`. */
export function addLinkName(hash: string): string | null {
  const [page, query] = hash.replace(/^#/, '').split('?');
  const name = page === 'credentials' || page === 'keys' ? new URLSearchParams(query ?? '').get('add') : null;
  return name === null ? null : name.slice(0, 48);
}
