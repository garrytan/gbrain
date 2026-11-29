/**
 * The settings a registry write sent to a Rust brain's owner (whole-op.ts `forwardOwnerOperation`) must share with the
 * owner, because the owner runs the handler with its own. Each write compares only the settings its own handler and
 * preparation read (`settingsFor`); a setting the write never reads is never compared, so an unrelated difference
 * between the two processes (another provider key in the environment, a model the write never calls) never refuses it.
 * The caller sends a SHA-256 of each setting, never a value or a key; the owner computes the same from its own settings
 * and runs the write only when every one is equal (owner-ops.ts). Any difference refuses the write before its handler
 * runs, naming each setting that differs, so a second process with other settings gets a refusal instead of a write
 * that lands somewhere it did not configure.
 *
 * - schema_pack, content_checks, env.GBRAIN_MAX_CHUNK_TOKENS and content_classifier: every write but the skill writes
 *   rewrites page markdown through page preparation (persistence/page-prepare.ts, page-append.ts), which applies the
 *   schema pack of the TARGET source (the write's `source_id`, else the caller's source; never a per-call pack, which
 *   preparation does not read), the content checks (import-screen.ts `loadImportSanityConfig`: content_sanity,
 *   operator junk patterns, GBRAIN_NO_SANITY, the write gate), the chunk size the environment sets and the content
 *   classifier (GBRAIN_GUARDRAILS_MODULE and the providers registered). They are read as that preparation reads them:
 *   the process's config file and environment over the brain's DB config plane. The chunk size compared is the raw
 *   variable, not the effective cap, which also depends on the model and on caps the process learned. The page's
 *   embedding is a job the owner's queue runs with the owner's settings, as any queued job does.
 * - storage.*: a delete_page with `purge: true` only, which deletes stored files (persistence/page-purge.ts
 *   `finishPagePurge`): the backend, bucket, prefix, region, endpoint and project URL, and a local directory as an
 *   absolute path. A soft delete removes no stored file, so its storage is not compared.
 * - embedding.*: remember only, the one forwarded write that calls a provider while its caller waits
 *   (facts/single-prepare.ts `prepareFactEmbedding`): whether it sends the fact text at all, and when it does, the
 *   embedding model, dimensions and the provider's endpoint. Provider chat options are not compared: the embedding
 *   call builds its options from the dimensions (gateway.ts dimsProviderOptions), and only chat calls read them.
 */
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import type { BrainEngine } from '../../engine.ts';
import type { GBrainConfig } from '../../config.ts';
import type { AIGatewayConfig } from '../../ai/types.ts';

/** Setting name to the SHA-256 (hex) of its canonical JSON value. */
export type ForwardedSettings = Record<string, string>;

/** The write a settings set is computed for: its name and parameters, the caller's source and working directory. */
export interface ForwardedWrite { name: string; params: Record<string, unknown>; sourceId?: string; cwd: string }

/** The directory LocalStorage uses when a local storage config names none (storage.ts createStorage). */
const LOCAL_STORAGE_DEFAULT = '/tmp/gbrain-storage';
const STORAGE_FIELDS = ['backend', 'bucket', 'prefix', 'region', 'endpoint', 'projectUrl'] as const;
/** Forwarded writes that never go through page preparation (shared-skills/publication.ts prepares them). */
const SKILL_WRITES: ReadonlySet<string> = new Set(['put_skill', 'delete_skill', 'import_skill_proposal']);
/** An environment variable that holds a credential: never read here, not even as a hash. */
const SECRET_ENV = /(KEY|TOKEN|SECRET|PASSWORD)$/;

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

/** The storage a purge deletes from, read as finishPagePurge reads it: an embedded engine's own settings, else the config's. */
async function storageValues(engine: BrainEngine, config: GBrainConfig | undefined, cwd: string): Promise<Record<string, unknown>> {
  const { embeddedSettingsRecord, isEmbeddedEngine } = await import('../../embedded-engine.ts');
  const embedded = isEmbeddedEngine(engine);
  const storage = embedded ? embeddedSettingsRecord(engine)?.storage : (config as { storage?: unknown } | undefined)?.storage;
  const record = storage && typeof storage === 'object' ? storage as Record<string, unknown> : {};
  const out: Record<string, unknown> = {};
  for (const field of STORAGE_FIELDS) out[`storage.${field}`] = record[field];
  // An embedded engine's relative directory is opened against this process's own directory, as createStorage does.
  out['storage.localPath'] = localStorageDir({ storage: record } as unknown as GBrainConfig, embedded ? process.cwd() : cwd);
  return out;
}

/**
 * The pack page preparation applies to the target source (or the code it fails with). It loads the pack with no
 * per-call choice (page-prepare.ts, page-append.ts), so a `schema_pack` parameter of the write is not read here either.
 */
async function schemaPackValue(engine: BrainEngine, sourceId: string): Promise<unknown> {
  try {
    const { loadActivePackForEngine, approvedSchemaIdentity } = await import('../../schema-pack/engine-resolution.ts');
    const pack = await loadActivePackForEngine(engine, { remote: false, sourceId });
    const { identity, resolvedManifestHash } = approvedSchemaIdentity(pack);
    return { identity, resolvedManifestHash };
  } catch (error) {
    return { unresolved: (error as { code?: unknown }).code ?? (error as Error).name ?? 'error' };
  }
}

/** The content checks page preparation applies, as it loads them. */
async function contentChecksValue(engine: BrainEngine): Promise<unknown> {
  try {
    const { loadImportSanityConfig } = await import('../../import-screen.ts');
    return await loadImportSanityConfig(engine);
  } catch (error) {
    return { unresolved: (error as { code?: unknown }).code ?? (error as Error).name ?? 'error' };
  }
}

/** The content classifier import-file.ts runs on the page (guardrails.ts): the module the env names and the providers registered. */
async function contentClassifierValue(): Promise<unknown> {
  const { guardrailProviderIds } = await import('../../guardrails.ts');
  return { module: process.env.GBRAIN_GUARDRAILS_MODULE?.trim() || null, providers: guardrailProviderIds() };
}

/** The source a page write targets, as pageMutationSource resolves it: its `source_id`, else the caller's. */
async function targetSource(write: ForwardedWrite): Promise<string> {
  const { parseSourceIdParam } = await import('../../ops/context.ts');
  let named: string | undefined;
  try { named = parseSourceIdParam(write.params.source_id, write.name); } catch { named = undefined; }
  return named ?? write.sourceId ?? 'default';
}

/** The endpoint the embedding provider of `gw` posts to, from its non-secret settings only. */
async function embeddingEndpoint(gw: AIGatewayConfig): Promise<unknown> {
  const [{ resolveRecipe }, { resolveNativeBaseUrl }] = await Promise.all([import('../../ai/model-resolver.ts'), import('../../ai/gateway.ts')]);
  try {
    const { recipe } = resolveRecipe(gw.embedding_model ?? '');
    const env = gw.env ?? {};
    const named = [...(recipe.auth_env?.required ?? []), ...(recipe.auth_env?.optional ?? [])].filter(name => !SECRET_ENV.test(name));
    let compat: unknown = null;
    if (recipe.resolveOpenAICompatConfig) {
      try { compat = recipe.resolveOpenAICompatConfig(env).baseURL; } catch (error) { compat = { unresolved: (error as Error).name }; }
    }
    return {
      provider: recipe.id,
      base_url: gw.base_urls?.[recipe.id] ?? recipe.base_url_default ?? null,
      native_base_url: recipe.id === 'openai' || recipe.id === 'anthropic' || recipe.id === 'google' ? resolveNativeBaseUrl(recipe.id, gw) ?? null : null,
      compat_base_url: compat,
      env: Object.fromEntries(named.map(name => [name, env[name]?.trim() || null])),
    };
  } catch (error) {
    return { unresolved: (error as Error).name };
  }
}

/**
 * What remember's fact embedding uses, read as prepareFactEmbedding reads it: whether it sends the text (the config the
 * write is prepared with, the brain's own setting, the gateway's availability) and, when it does, where and how.
 */
async function rememberValues(engine: BrainEngine, config: GBrainConfig | undefined): Promise<Record<string, unknown>> {
  const [{ withEngineScope }, gateway, { factEmbeddingDisabled }, { persistenceConsumerConfig }, { buildGatewayConfig }] = await Promise.all([
    import('../../engine-scope.ts'), import('../../ai/gateway.ts'), import('../../embedding-disabled.ts'),
    import('../../persistence/service.ts'), import('../../ai/build-gateway-config.ts')]);
  // The preparation runs with this process's persistence consumer's config when one runs for the engine.
  const disabled = await factEmbeddingDisabled(engine, persistenceConsumerConfig(engine) ?? config);
  const sends = !disabled && withEngineScope(engine, () => gateway.isAvailable('embedding'));
  if (!sends) return { 'embedding.sends': false, 'embedding.model': null, 'embedding.dimensions': null, 'embedding.endpoint': null };
  let gw: AIGatewayConfig;
  try { gw = withEngineScope(engine, () => gateway.requireConfig()); } catch { gw = buildGatewayConfig(config ?? ({} as GBrainConfig)); }
  return {
    'embedding.sends': true,
    'embedding.model': withEngineScope(engine, () => gateway.getEmbeddingModel()),
    'embedding.dimensions': gw.embedding_dimensions,
    'embedding.endpoint': await embeddingEndpoint(gw),
  };
}

/** `config` with the brain's DB config plane merged in (idempotent on a merged config); `config` when the merge fails. */
async function withDbPlane(engine: BrainEngine, config: GBrainConfig | undefined): Promise<GBrainConfig | undefined> {
  if (!config) return config;
  try {
    const { loadConfigWithEngine } = await import('../../config.ts');
    return (await loadConfigWithEngine(engine, config)) ?? config;
  } catch {
    return config;
  }
}

/**
 * The settings `write` reads, as this process would run it: `config` is the config its handler sees. Only the
 * settings of the write's own class are computed (see the header).
 */
export async function forwardedSettings(engine: BrainEngine, config: GBrainConfig | undefined, write: ForwardedWrite): Promise<ForwardedSettings> {
  const values: Record<string, unknown> = {};
  if (!SKILL_WRITES.has(write.name)) {
    values.schema_pack = await schemaPackValue(engine, await targetSource(write));
    values.content_checks = await contentChecksValue(engine);
    values['env.GBRAIN_MAX_CHUNK_TOKENS'] = process.env.GBRAIN_MAX_CHUNK_TOKENS?.trim() || null;
    values.content_classifier = await contentClassifierValue();
  }
  const purge = write.name === 'delete_page' && write.params.purge === true;
  if (purge || write.name === 'remember') {
    // Both sides read the config with the brain's DB plane merged in, as the owner runs the handler (owner-ops.ts
    // effectiveConfig), so a setting stored only in the brain reads the same in both processes.
    const merged = await withDbPlane(engine, config);
    if (purge) Object.assign(values, await storageValues(engine, merged, write.cwd));
    else Object.assign(values, await rememberValues(engine, merged));
  }
  return Object.fromEntries(Object.entries(values).map(([name, value]) => [name, digest(value)]));
}

/** The settings that differ between the caller's (as sent) and the owner's; ['settings'] when the caller sent none. */
export function settingsMismatch(caller: unknown, owner: ForwardedSettings): string[] {
  if (!caller || typeof caller !== 'object' || Array.isArray(caller)) return ['settings'];
  const sent = caller as Record<string, unknown>;
  const names = new Set([...Object.keys(owner), ...Object.keys(sent)]);
  return [...names].filter(name => sent[name] !== owner[name]).sort();
}
