/**
 * creds/onepassword-server: the same few calls to a 1Password Connect server, which the owner runs himself. It answers from
 * its own copy of the vault, so 1Password's daily limit doesn't count here.
 *
 * Connect has no way to archive an item: its DELETE is for good. So this client has no `archive`, and never deletes.
 */
import { CredentialError } from './errors.ts';
import { WriteRefused, type OnePasswordClient, type OnePasswordField } from './onepassword-client.ts';

const CALL_MS = 30_000, AT_ONCE = 8;
interface Field { id: string; type?: string; value?: string; [more: string]: unknown }
interface Item { id: string; title?: string; category: string; tags?: string[]; updatedAt: string; state?: string; fields?: Field[]; files?: unknown[]; [more: string]: unknown }

/** The names 1Password's library has for the two kinds that can come in. Every other one stays as it is, and is skipped. */
const CATEGORY: Readonly<Record<string, string>> = { API_CREDENTIAL: 'ApiCredentials', PASSWORD: 'Password' };
/** Connect takes back the whole item. These kinds of fields come through that as they were; for others, and for files, nobody says so. */
const COMES_BACK = new Set(['STRING', 'CONCEALED', 'URL', 'EMAIL', 'DATE', 'MONTH_YEAR', 'MENU', 'PHONE']);
/** 1Password's library gives whole seconds. With the same here, an item is the same version either way. */
const seconds = (at: string): string => {
  const ms = Date.parse(at);
  if (Number.isNaN(ms)) throw new Error('an item without a time');
  return new Date(Math.floor(ms / 1000) * 1000).toISOString();
};

/** The address without a slash at its end, or null: it isn't one, or has a name and password in it. */
export function serverAddress(text: string): string | null {
  let url: URL;
  try { url = new URL(text.trim()); } catch { return null; } // silent-read-ok: the caller says it
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash) return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, '').replace(/\/v1$/, '')}`;
}

/** Both variables that 1Password's own programs read, or null. An address that isn't one gives an empty `server`, and every call then says so. */
export function serverInEnv(env: Record<string, string | undefined>): { server: string; token: string } | null {
  const host = env.OP_CONNECT_HOST?.trim(), token = env.OP_CONNECT_TOKEN?.trim();
  if (!host || !token) return null;
  return { server: serverAddress(host) ?? '', token };
}

export function connectServer(server: string, token: string): OnePasswordClient {
  if (server === '') throw new CredentialError('creds_input_invalid', ' (OP_CONNECT_HOST isn\'t an address such as http://localhost:8080)');
  const at = ` (GBrain asks the 1Password Connect server at ${server})`;
  const down = (why: string): CredentialError => new CredentialError('onepassword_unreachable', ` (the Connect server at ${server} ${why}; GBrain doesn't go around it)`);
  /** Null: there is no such thing. What the server says stays here; only its status and a few known words count. */
  const call = async <T>(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<T | null> => {
    let res: Response, text: string;
    try {
      res = await fetch(`${server}/v1/${path}`, { method, redirect: 'error', signal: AbortSignal.timeout(CALL_MS), headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      text = await res.text();
    } catch { throw down('doesn\'t answer'); }
    if (res.ok) { try { return JSON.parse(text) as T; } catch { throw down('gave an answer that isn\'t Connect\'s'); } }
    if (res.status === 401) throw new CredentialError('onepassword_token_invalid', at);
    if (res.status === 429) throw new CredentialError('onepassword_rate_limited', at);
    if (method !== 'GET') {
      if (res.status === 403) throw new WriteRefused('read_only');
      if (res.status === 409 || (res.status === 400 && /\b409\b|conflict/i.test(text))) throw new WriteRefused('changed_meanwhile');
      if (res.status === 400) throw new WriteRefused('cannot_edit');
    }
    if (res.status === 403) throw new CredentialError('onepassword_vault_missing', at);
    if (res.status === 404 && /json/i.test(res.headers.get('content-type') ?? '')) return null;
    throw down(`answered with status ${res.status}`);
  };
  const list = <T>(answer: T[] | null): T[] => { if (!Array.isArray(answer)) throw down('gave an answer that isn\'t Connect\'s'); return answer; };
  const inVault = (vaultId: string): string => `vaults/${encodeURIComponent(vaultId)}/items`;
  const one = (vaultId: string, id: string) => call<Item>('GET', `${inVault(vaultId)}/${encodeURIComponent(id)}`);
  const isIn = (item: Item): boolean => item.state !== 'ARCHIVED' && item.state !== 'DELETED';
  /** Without the time of the new version nobody knows whether it got there. */
  const written = (item: Item | null): { id: string; updated_at: string } => {
    if (!item?.id || !item.updatedAt) throw down('didn\'t confirm the change');
    return { id: item.id, updated_at: seconds(item.updatedAt) };
  };
  return {
    vaults: async () => list(await call<Array<{ id: string; name?: string; items?: number }>>('GET', 'vaults')).map(({ id, name = '', items = 0 }) => ({ id, name, items })),
    items: async vaultId => {
      const found = await call<Item[]>('GET', inVault(vaultId));
      if (found === null) throw new CredentialError('onepassword_vault_missing', at);
      return list(found).filter(isIn).map(({ id, title = '', category, tags, updatedAt }) => ({ id, title, category: CATEGORY[category] ?? category, tags: [...tags ?? []], updated_at: seconds(updatedAt) }));
    },
    fields: async (vaultId, ids) => {
      const got = new Map<string, { updated_at: string; fields: OnePasswordField[] }>();
      for (let from = 0; from < ids.length; from += AT_ONCE) {
        for (const item of await Promise.all(ids.slice(from, from + AT_ONCE).map(id => one(vaultId, id)))) {
          if (item && isIn(item)) got.set(item.id, { updated_at: seconds(item.updatedAt), fields: (item.fields ?? []).map(({ id, value }) => ({ id, value: String(value ?? '') })) });
        }
      }
      return got;
    },
    create: async (vaultId, { title, tags, key }) => written(await call<Item>('POST', inVault(vaultId), { vault: { id: vaultId }, category: 'API_CREDENTIAL', title, tags, fields: [{ id: 'credential', label: 'credential', type: 'CONCEALED', value: key }] })),
    change: async (vaultId, { id, updated_at }, field, value) => {
      const now = await one(vaultId, id);
      if (!now || !isIn(now) || seconds(now.updatedAt) !== updated_at) return null;
      if (!now.fields?.some(f => f.id === field) || now.files?.length || !now.fields.every(f => COMES_BACK.has(f.type ?? 'STRING'))) throw new WriteRefused('cannot_edit');
      // With the version it was read in, so that 1Password can refuse it when the item has another one by now.
      const put = await call<Item>('PUT', `${inVault(vaultId)}/${encodeURIComponent(id)}`, { ...now, fields: now.fields.map(f => f.id === field ? { ...f, value } : f) });
      return put === null ? null : written(put);
    },
  };
}
