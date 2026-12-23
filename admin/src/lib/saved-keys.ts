/** Names the server keeps for sign-ins of their own, so a key typed on the Keys page can't take one. */
const TAKEN = new Set(['google', 'chatgpt', 'claude', 'fireflies', 'slack', 'imessage']);

/**
 * True for a key saved with `gbrain creds set` under one of those names. The server reads its id as the sign-in's, so
 * replacing or removing it from this page would hit the sign-in instead.
 */
export const sharesSignInName = (id: string): boolean => TAKEN.has(id.split(':')[0]!);

/** The id a typed name is saved under, or null when the name can't be used. */
export function savedKeyId(typed: string): string | null {
  const slug = typed.trim().toLowerCase().replace(/\s+/g, '-');
  return /^[a-z][a-z0-9_-]{0,47}$/.test(slug) && !TAKEN.has(slug) ? `${slug}:default` : null;
}

/** "OpenAI" or "router"; the account is added only when there is more than the usual one. */
export function savedKeyName(id: string, displayName?: string): string {
  const [provider = id, account = 'default'] = id.split(':');
  return `${displayName ?? provider}${account === 'default' ? '' : ` (${account})`}`;
}

/** The name in a link such as `#keys?add=exa`, which an agent can send to the owner; null when the link asks for nothing. */
export function keyLinkName(hash: string): string | null {
  const [page, query] = hash.replace(/^#/, '').split('?');
  const name = page === 'keys' ? new URLSearchParams(query ?? '').get('add') : null;
  return name === null ? null : name.slice(0, 48);
}
