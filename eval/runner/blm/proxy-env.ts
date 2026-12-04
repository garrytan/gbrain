/**
 * Shared MeteringProxy environment isolation helpers for bitter-lesson-memory.
 *
 * Guarantees that paid runs never expose real provider API keys to in-process
 * loops or gbrain's gateway, and that frontier runs never expose PARTICLE_API_KEY
 * or PARTICLE_BASE_URL (strict single-Particle-window isolation).
 */
import type { MeteringProxy } from '../harness-metering-proxy.ts';

const PROVIDER_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_BASE_URL',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'GOOGLE_GEMINI_BASE_URL',
  'GEMINI_OPENAI_BASE_URL',
  'GOOGLE_GENERATIVE_AI_BASE_URL',
  'VOYAGE_API_KEY',
  'VOYAGE_BASE_URL',
  'PARTICLE_API_KEY',
  'PARTICLE_BASE_URL',
  'GROQ_API_KEY',
  'GROQ_BASE_URL',
  'SHOOTOUT_CELL_TOKEN',
] as const;

/**
 * Builds the complete proxy-scoped environment for a MeteringProxy label,
 * including SHOOTOUT_CELL_TOKEN, VOYAGE_BASE_URL, and GOOGLE_GENERATIVE_AI_BASE_URL
 * required by GbrainAgentSystem.syncGateway and containedProxiedFetch.
 */
export function buildBlmProxyEnv(proxy: MeteringProxy, label: string): Record<string, string> {
  const token = proxy.tokens[label];
  if (!token) {
    throw new Error(`unknown metering proxy label ${JSON.stringify(label)}`);
  }
  const base = proxy.envFor(label);
  const out: Record<string, string> = {
    ...base,
    SHOOTOUT_CELL_TOKEN: token,
  };
  if (base.VOYAGE_API_KEY) {
    out.VOYAGE_BASE_URL = proxy.baseUrls.voyage;
  }
  if (base.GEMINI_API_KEY || base.GOOGLE_GENERATIVE_AI_API_KEY) {
    out.GOOGLE_GENERATIVE_AI_BASE_URL = `${proxy.baseUrls.gemini}/v1beta`;
  }
  return out;
}

/**
 * Runs an async function with process.env provider keys replaced by `scopedEnv`
 * (and every unserved provider key explicitly deleted), restoring the original
 * process.env in finally. Safe only for sequential in-process execution.
 */
export async function withScopedProcessEnv<T>(
  scopedEnv: Record<string, string | undefined>,
  fn: () => Promise<T>,
): Promise<T> {
  const saved = new Map<string, string | undefined>();
  const keys = new Set<string>([...PROVIDER_ENV_KEYS, ...Object.keys(scopedEnv)]);
  for (const k of keys) {
    saved.set(k, process.env[k]);
    const next = scopedEnv[k];
    if (next === undefined) delete process.env[k];
    else process.env[k] = next;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}
