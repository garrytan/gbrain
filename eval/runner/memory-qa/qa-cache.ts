/**
 * Where reader and judge replies are cached. A reply is reused only by a later run whose provider calls go to the
 * same upstream, so a stand-in reply from a keyless fake, a stub or a proxy can never answer a paid run as cached.
 * The shared root is GBRAIN_EVALS_QA_CACHE or ~/.cache/gbrain-evals/qa-cache, split into one folder per upstream:
 * keyless/ for a keyless rehearsal, paid/ for calls that go to the providers' real hosts, and upstream-<hash>/ for any
 * other upstream a base-URL variable names (the hash covers every variable and its value).
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { COMPAT_PROVIDERS, JUDGE_PROVIDERS } from '../providers/openai-compatible.ts';

/** Every variable that redirects a chat call away from its provider's real host. */
export const CHAT_UPSTREAM_ENV: readonly string[] = [...new Set(['OPENAI_BASE_URL', 'ANTHROPIC_BASE_URL',
  ...[...Object.values(COMPAT_PROVIDERS), ...Object.values(JUDGE_PROVIDERS)].map(p => p.base_url_env)])].sort();

/** The upstream folder name: keyless when SHOOTOUT_KEYLESS_UPSTREAM is set, paid when no chat base URL is overridden, else upstream-<hash>. */
export function chatUpstream(env: Record<string, string | undefined>): string {
  if (env.SHOOTOUT_KEYLESS_UPSTREAM) return 'keyless';
  const overridden = CHAT_UPSTREAM_ENV.filter(k => env[k]).map(k => [k, env[k]!.replace(/\/+$/, '')]);
  if (!overridden.length) return 'paid';
  return `upstream-${createHash('sha256').update(JSON.stringify(overridden)).digest('hex').slice(0, 16)}`;
}

/** The shared cache folder for one upstream (`keyless`, `paid` or a chatUpstream name). */
export const qaCacheRoot = (env: Record<string, string | undefined>, upstream: string): string =>
  join(env.GBRAIN_EVALS_QA_CACHE ?? join(homedir(), '.cache', 'gbrain-evals', 'qa-cache'), upstream);

/** The cache folder for a runner that reads its upstream from its environment when it builds its chat client. */
export const runnerQaCacheRoot = (env: Record<string, string | undefined> = process.env): string => qaCacheRoot(env, chatUpstream(env));
