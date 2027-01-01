/**
 * creds/key-check: asks a provider whether it accepts a key, with a call that costs nothing.
 *
 * Only "refused" means that the key is wrong. A provider that can't be reached, is busy, or answers something else says
 * nothing about the key. No answer repeats it.
 */
import { checkProviderKey } from '../ai/provider-key-check.ts';
import { loadConfig } from '../config.ts';

export type KeyCheck = 'accepted' | 'refused' | 'unreachable' | 'unclear' | 'not_tried';
type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const TIMEOUT_MS = 10_000;
/** `accepted`: the status that only a working key gets. Exa looks at the key first, so an empty question is free and tells. */
const FREE: Readonly<Record<string, { ask: (key: string) => [string, RequestInit]; accepted: number }>> = {
  voyage: { ask: key => ['https://api.voyageai.com/v1/files', { headers: { authorization: `Bearer ${key}` } }], accepted: 200 },
  github: { ask: key => ['https://api.github.com/rate_limit', { headers: { authorization: `Bearer ${key}`, 'user-agent': 'gbrain' } }], accepted: 200 },
  exa: { ask: key => ['https://api.exa.ai/search', { method: 'POST', headers: { 'x-api-key': key, 'content-type': 'application/json' }, body: '{}' }], accepted: 400 },
};

export async function checkKey(provider: string, key: string, fetchImpl: Fetch = fetch): Promise<KeyCheck> {
  if (provider === 'openai' || provider === 'anthropic' || provider === 'gemini') {
    const answer = await checkProviderKey(provider, key, fetchImpl);
    return answer.ok ? 'accepted' : answer.why === 'busy' ? 'unreachable' : answer.why;
  }
  const free = Object.hasOwn(FREE, provider) ? FREE[provider] : undefined;
  if (!free) return 'not_tried';
  // A key for an address of the owner's own isn't Voyage's, and that address may not have the free call.
  if (provider === 'voyage') try { if (loadConfig()?.provider_base_urls?.voyage) return 'not_tried'; } catch { return 'not_tried'; } // silent-read-ok: with a damaged config.json the address isn't known
  const [url, init] = free.ask(key);
  let status: number;
  try { status = (await fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) })).status; } catch { return 'unreachable'; }
  if (status === 401) return 'refused';
  if (status === free.accepted) return 'accepted';
  return status === 429 || status >= 500 ? 'unreachable' : 'unclear';
}
