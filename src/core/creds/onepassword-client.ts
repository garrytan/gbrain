/**
 * creds/onepassword-client: the few calls the 1Password sync needs, and what each failure means.
 *
 * 1Password's own library is loaded only when a call is made: it takes about 100 MB of memory, so only short-lived
 * commands import it. What it says when it fails never leaves this module unchecked; callers get one of a few codes.
 */
import fs from 'node:fs';
import wasmPath from '@1password/sdk-core/nodejs/core_bg.wasm' with { type: 'file' };
import { VERSION } from '../../version.ts';
import { CredentialError } from './errors.ts';
import { redactCredentialText } from './redact.ts';

export interface OnePasswordVault { id: string; name: string; items: number }
/** What the list shows about an item. No secret is read for it. */
export interface OnePasswordItem { id: string; title: string; category: string; tags: string[]; updated_at: string }
export interface OnePasswordField { id: string; value: string }

export interface OnePasswordClient {
  vaults(): Promise<OnePasswordVault[]>;
  /** The items in use. Archived and deleted ones are not in it. */
  items(vaultId: string): Promise<OnePasswordItem[]>;
  /** The built-in fields of these items, by item id. One that 1Password didn't give is missing from the answer. */
  fields(vaultId: string, itemIds: readonly string[]): Promise<Map<string, { updated_at: string; fields: OnePasswordField[] }>>;
}
export type OnePasswordConnect = (token: string) => Promise<OnePasswordClient>;

/** 1Password takes at most this many items in one request. */
const MOST_AT_ONCE = 50;
const CALL_MS = 30_000;

/** What a failure of the library means. Anything unknown counts as "can't be reached", which changes nothing. */
export function onePasswordFailure(error: unknown, token: string): CredentialError {
  if (error instanceof CredentialError) return error;
  // Signing in puts "authentication error:" before every failure, also when there is no network.
  const raw = (error instanceof Error ? error.message : String(error)).replace(/^authentication error:\s*/i, '');
  const name = error instanceof Error ? error.constructor.name : '';
  if (name === 'RateLimitExceededError' || /rate.?limit|too many requests/i.test(raw)) return new CredentialError('onepassword_rate_limited');
  if (!/certificate|tls|ssl|sending request|unavailable|time.?out/i.test(raw) && /service account token|not authenticated|unauthenticated|unauthorized|authentication|credentials|revoked|deactivated|suspended|expired/i.test(raw)) return new CredentialError('onepassword_token_invalid');
  if (/permission|forbidden|access this resource|vault.*not found|not found.*vault/i.test(raw)) return new CredentialError('onepassword_vault_missing');
  const said = redactCredentialText(raw, [token]).replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 120);
  return new CredentialError('onepassword_unreachable', said ? ` (${said})` : '');
}

type Library = typeof import('@1password/sdk');
let library: Library | null = null;
/** The library reads its WebAssembly from beside its own file, which a compiled gbrain doesn't have, so that one read gets the built-in copy. */
function load(): Library {
  if (library) return library;
  const read = fs.readFileSync;
  fs.readFileSync = ((path: unknown, ...rest: unknown[]) => (read as (...args: unknown[]) => unknown)(typeof path === 'string' && path.endsWith('core_bg.wasm') ? wasmPath : path, ...rest)) as typeof fs.readFileSync;
  try { return library = require('@1password/sdk') as Library; } finally { fs.readFileSync = read; }
}

const iso = (at: Date | string): string => new Date(at).toISOString();
/** An item's fields, and its notes as one more: they are looked through for what must never come in. */
export const fieldsOf = ({ fields, notes }: { fields: readonly OnePasswordField[]; notes: string }): OnePasswordField[] => [...fields.map(({ id, value }) => ({ id, value })), { id: 'notes', value: notes ?? '' }];

export const connectOnePassword: OnePasswordConnect = async token => {
  /** A call that hangs ends as "can't be reached". The library has no way to stop one. */
  const call = async <T>(run: () => Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([run(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('no answer in 30 seconds')), CALL_MS); })]);
    } catch (error) { throw onePasswordFailure(error, token); } finally { clearTimeout(timer); }
  };
  const client = await call(async () => load().createClient({ auth: token, integrationName: 'GBrain', integrationVersion: VERSION }));
  return {
    vaults: () => call(async () => (await client.vaults.list()).map(v => ({ id: v.id, name: v.title, items: v.activeItemCount }))),
    items: vaultId => call(async () => (await client.items.list(vaultId)).filter(i => i.state === 'active').map(i => ({ id: i.id, title: i.title, category: i.category, tags: [...i.tags], updated_at: iso(i.updatedAt) }))),
    fields: async (vaultId, itemIds) => {
      const got = new Map<string, { updated_at: string; fields: OnePasswordField[] }>();
      for (let from = 0; from < itemIds.length; from += MOST_AT_ONCE) {
        const answer = await call(() => client.items.getAll(vaultId, itemIds.slice(from, from + MOST_AT_ONCE)));
        for (const { content } of answer.individualResponses) {
          if (content) got.set(content.id, { updated_at: iso(content.updatedAt), fields: fieldsOf(content) });
        }
      }
      return got;
    },
  };
};
