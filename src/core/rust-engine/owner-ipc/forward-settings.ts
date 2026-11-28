/**
 * The settings a registry write sent to a Rust brain's owner (whole-op.ts `forwardOwnerOperation`) must share with the
 * owner, because the owner runs the handler with its own: where stored files live (a purge deletes there), which
 * embedding and model provider and endpoint receive the text, and which schema pack checks the write. The caller sends
 * a SHA-256 of each setting, never a value or a key; the owner computes the same from its own settings and runs the
 * write only when every one is equal (owner-ops.ts). Any difference refuses the write before its handler runs, naming
 * each setting that differs, so a second process with other settings gets a refusal instead of a write to the wrong place.
 *
 * - storage: backend, bucket, prefix, region, endpoint and project URL; a local directory resolved against the CALLER's
 *   working directory on both sides, so a relative path means what it means in the caller's process.
 * - embedding: off or on, model (provider:model), dimensions, and the multimodal and image OCR models.
 * - ai: the expansion, chat, reranker and fallback models, provider base URLs, provider endpoint variables (`*_BASE_URL`,
 *   `*_ENDPOINT` and the like), the names (only) of provider keys that are set, and `GBRAIN_*MODEL` variables. They come
 *   from the process's live AI gateway, else from the config.
 * - schema_pack: the identity and manifest hash of the pack the write resolves (or the code it fails with).
 */
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import type { BrainEngine } from '../../engine.ts';
import type { GBrainConfig } from '../../config.ts';
import type { AIGatewayConfig } from '../../ai/types.ts';

/** Setting name to the SHA-256 (hex) of its canonical JSON value. */
export type ForwardedSettings = Record<string, string>;

/** The directory LocalStorage uses when a local storage config names none (storage.ts createStorage). */
const LOCAL_STORAGE_DEFAULT = '/tmp/gbrain-storage';
const STORAGE_FIELDS = ['backend', 'bucket', 'prefix', 'region', 'endpoint', 'projectUrl'] as const;
/** Environment variables that steer a provider to an endpoint; their values are compared (as hashes). */
const ENDPOINT_ENV = /(_BASE_URL|_ENDPOINT|_DEPLOYMENT|_USE_ENTRA|_API_VERSION)$/;
/** Provider key variables: only whether each is set is compared, never its value. */
const KEY_ENV = /_API_KEY$/;
const MODEL_ENV = /^GBRAIN_\w*MODEL\w*$/;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => [key, canonical(entry)]));
  }
  return value ?? null;
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');

/** The local storage directory of `config`, resolved against `cwd`; undefined when its storage is not local. */
export function localStorageDir(config: GBrainConfig | undefined, cwd: string): string | undefined {
  const storage = (config as { storage?: { backend?: unknown; localPath?: unknown } } | undefined)?.storage;
  if (!storage || typeof storage !== 'object' || storage.backend !== 'local') return undefined;
  return resolve(cwd, typeof storage.localPath === 'string' && storage.localPath ? storage.localPath : LOCAL_STORAGE_DEFAULT);
}

function storageValues(config: GBrainConfig | undefined, cwd: string): Record<string, unknown> {
  const storage = (config as { storage?: unknown } | undefined)?.storage;
  const record = storage && typeof storage === 'object' ? storage as Record<string, unknown> : {};
  const out: Record<string, unknown> = {};
  for (const field of STORAGE_FIELDS) out[`storage.${field}`] = record[field];
  out['storage.localPath'] = localStorageDir(config, cwd);
  return out;
}

/** The process's live gateway config (the one its embed and chat calls use), else the one `config` builds. */
async function gatewayConfig(engine: BrainEngine, config: GBrainConfig | undefined): Promise<AIGatewayConfig> {
  const [{ withEngineScope }, gateway, { buildGatewayConfig }] = await Promise.all([
    import('../../engine-scope.ts'), import('../../ai/gateway.ts'), import('../../ai/build-gateway-config.ts')]);
  try {
    return withEngineScope(engine, () => gateway.requireConfig());
  } catch {
    return buildGatewayConfig(config ?? ({} as GBrainConfig));
  }
}

function aiValues(config: GBrainConfig | undefined, gw: AIGatewayConfig): Record<string, unknown> {
  const env = gw.env ?? {};
  const set = (pattern: RegExp) => Object.keys(env).filter(name => pattern.test(name) && !!env[name]?.trim()).sort();
  return {
    'embedding.disabled': config?.embedding_disabled === true,
    'embedding.model': gw.embedding_model,
    'embedding.dimensions': gw.embedding_dimensions,
    'embedding.multimodal': config?.embedding_multimodal,
    'embedding.multimodal_model': gw.embedding_multimodal_model,
    'embedding.image_ocr': config?.embedding_image_ocr,
    'embedding.image_ocr_model': gw.embedding_image_ocr_model,
    'ai.expansion_model': gw.expansion_model,
    'ai.chat_model': gw.chat_model,
    'ai.reranker_model': gw.reranker_model,
    'ai.chat_fallback_chain': gw.chat_fallback_chain,
    'ai.chat_fallback_on_refusal': gw.chat_fallback_on_refusal,
    'ai.provider_base_urls': gw.base_urls,
    'ai.provider_endpoints': Object.fromEntries(set(ENDPOINT_ENV).map(name => [name, env[name]])),
    'ai.provider_keys_set': set(KEY_ENV),
    'ai.model_variables': Object.fromEntries(set(MODEL_ENV).map(name => [name, env[name]])),
  };
}

async function schemaPackValue(engine: BrainEngine, sourceId: string | undefined, perCall: unknown): Promise<unknown> {
  try {
    const { loadActivePackForEngine, approvedSchemaIdentity } = await import('../../schema-pack/engine-resolution.ts');
    const pack = await loadActivePackForEngine(engine, { remote: false, ...(sourceId ? { sourceId } : {}),
      ...(typeof perCall === 'string' ? { perCall } : {}) });
    const { identity, resolvedManifestHash } = approvedSchemaIdentity(pack);
    return { identity, resolvedManifestHash };
  } catch (error) {
    return { unresolved: (error as { code?: unknown }).code ?? (error as Error).name ?? 'error' };
  }
}

/**
 * The settings of a forwarded write as this process would run it: `config` is the config its handler sees, `cwd` the
 * caller's working directory, `sourceId` and `schemaPack` the write's source and per-call schema pack.
 */
export async function forwardedSettings(engine: BrainEngine, config: GBrainConfig | undefined,
  input: { cwd: string; sourceId?: string; schemaPack?: unknown }): Promise<ForwardedSettings> {
  const values: Record<string, unknown> = {
    ...storageValues(config, input.cwd),
    ...aiValues(config, await gatewayConfig(engine, config)),
    schema_pack: await schemaPackValue(engine, input.sourceId, input.schemaPack),
  };
  return Object.fromEntries(Object.entries(values).map(([name, value]) => [name, digest(value)]));
}

/** The settings that differ between the caller's (as sent) and the owner's; ['settings'] when the caller sent none. */
export function settingsMismatch(caller: unknown, owner: ForwardedSettings): string[] {
  if (!caller || typeof caller !== 'object' || Array.isArray(caller)) return ['settings'];
  const sent = caller as Record<string, unknown>;
  const names = new Set([...Object.keys(owner), ...Object.keys(sent)]);
  return [...names].filter(name => sent[name] !== owner[name]).sort();
}
