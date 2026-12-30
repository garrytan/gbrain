/**
 * Asks a provider whether it accepts a key, before the key is saved to go first (`meta.use_first_at`). It asks for the
 * list of models, which costs nothing; Voyage has no such list, so there it asks for the vector of one word.
 *
 * The question goes where GBrain's own calls go: the address in the environment or config.json, else the provider's own.
 * An address in the brain's settings is never used, because other people may be able to change those. A redirect is not
 * followed. Only a clear yes counts, and no answer repeats the key.
 */
import { loadConfig } from '../config.ts';
import { foldNativeBaseUrlsFromFilePlane } from './build-gateway-config.ts';
import { NATIVE_BASE_URL } from './engine-gateway.ts';
import { resolveNativeBaseUrl } from './gateway.ts';
import { getRecipe } from './recipes/index.ts';
import { SAVED_KEY_PROVIDERS } from './saved-provider-keys.ts';

export type ProviderKeyCheck = { ok: true } | { ok: false; why: 'refused' | 'busy' | 'unreachable' | 'unclear'; detail: string; retryAfter?: number };

const TIMEOUT_MS = 10_000;

const ASK: Record<string, (key: string) => { path: string; init: RequestInit }> = {
  openai: key => ({ path: '/models', init: { headers: { authorization: `Bearer ${key}` } } }),
  anthropic: key => ({ path: '/models', init: { headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' } } }),
  gemini: key => ({ path: '/models', init: { headers: { 'x-goog-api-key': key } } }),
  voyage: key => ({ path: '/embeddings', init: {
    method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'voyage-4-lite', input: ['ok'] }),
  } }),
};

function addressOf(provider: string): string {
  const cfg = loadConfig(); // throws on a damaged file: the address in it is then unknown
  if (provider === 'voyage') return cfg?.provider_base_urls?.voyage ?? getRecipe('voyage')!.base_url_default!;
  const native = provider === 'gemini' ? 'google' : provider as 'openai' | 'anthropic';
  return resolveNativeBaseUrl(native, { env: foldNativeBaseUrlsFromFilePlane(cfg, process.env) }) ?? NATIVE_BASE_URL[`native-${native}`]!.url;
}

export async function checkProviderKey(provider: string, key: string, fetchImpl: (url: string, init: RequestInit) => Promise<Response>): Promise<ProviderKeyCheck> {
  const ask = ASK[provider];
  const name = SAVED_KEY_PROVIDERS.find(p => p.provider === provider)?.name ?? provider;
  const unclear = (why: string): ProviderKeyCheck => ({ ok: false, why: 'unclear', detail: `${name} didn't confirm this key: ${why}` });
  if (!ask) return unclear('GBrain has no check for it.');
  let address: string;
  try { address = addressOf(provider).replace(/\/+$/, ''); } catch { return unclear('config.json on this computer can\'t be read, and the address for the check may be in it.'); }
  const { path, init } = ask(key);
  let status: number, retryAfter: number, text: string;
  try {
    const res = await fetchImpl(`${address}${path}`, { ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
    status = res.status;
    retryAfter = Number(res.headers.get('retry-after'));
    text = await res.text();
  } catch { return { ok: false, why: 'unreachable', detail: `${name} couldn't be reached to check this key.` }; }
  if (status === 401 || (status === 400 && text.includes('API_KEY_INVALID'))) return { ok: false, why: 'refused', detail: `${name} didn't accept this key.` };
  if (status === 429) return { ok: false, why: 'busy', detail: `${name} is busy and didn't check this key.`, retryAfter: retryAfter > 0 ? Math.min(retryAfter, 3600) : 30 };
  if (status >= 500) return { ok: false, why: 'unreachable', detail: `${name} couldn't check this key right now (HTTP ${status}).` };
  if (status !== 200) return unclear(`it answered HTTP ${status}. The key may be limited to some uses.`);
  let answer: { data?: unknown; models?: unknown } | undefined;
  try { answer = JSON.parse(text); } catch { /* silent-read-ok: a page instead of an answer is no yes */ }
  return Array.isArray(answer?.data) || Array.isArray(answer?.models) ? { ok: true } : unclear('its answer wasn\'t a list.');
}
