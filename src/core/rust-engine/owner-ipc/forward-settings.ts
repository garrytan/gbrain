/**
 * The settings a registry write sent to a Rust brain's owner (whole-op.ts `forwardOwnerOperation`) must share with the
 * owner, because the owner runs the handler with its own. Each write compares only the settings its own handler and
 * preparation read (`forwardedSettings`); a setting the write never reads is never compared, so an unrelated
 * difference between the two processes (another provider key in the environment, a model the write never calls)
 * never refuses it. The caller sends a SHA-256 of each setting, never a value or a key; the owner computes the same
 * from its own settings and runs the write only when every one is equal (owner-ops.ts). Any difference refuses the
 * write before its handler runs, naming each setting that differs, so a second process with other settings gets a
 * refusal instead of a write that lands somewhere it did not configure.
 *
 * - schema_pack, content_checks, chunking.max_chunk_tokens, chunking.max_fences_per_page and content_classifier: every
 *   forwarded write (put_page, add_tag, remove_tag) rewrites page markdown through page preparation
 *   (persistence/page-prepare.ts, page-append.ts), which applies the schema pack of the TARGET source (the write's
 *   `source_id`, else the caller's source; never a per-call pack, which preparation does not read), the content checks
 *   (import-screen.ts `loadImportSanityConfig`: content_sanity, operator junk patterns, GBRAIN_NO_SANITY, the write
 *   gate), the chunk and fence caps and the content classifier. They are read as that preparation reads them: the
 *   process's config file and environment over the brain's DB config plane. The chunk cap is the effective one
 *   (embedding-input-limit.ts `resolveMaxChunkTokens`: the variable when valid, else the model's), and the fence cap
 *   is the one the process loaded (fence-scan.ts MAX_FENCES_PER_PAGE). The classifier is the module
 *   GBRAIN_GUARDRAILS_MODULE names, resolved as guardrails.ts loads it (a `~/` path under this process's HOME), by
 *   its real path and a SHA-256 of its content, and the provider ids registered. The page's embedding is a job the
 *   owner's queue runs with the owner's settings, as any queued job does. No forwarded write calls a provider while
 *   its caller waits, so no provider setting is compared.
 */
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import type { BrainEngine } from '../../engine.ts';

/** Setting name to the SHA-256 (hex) of its canonical JSON value. */
export type ForwardedSettings = Record<string, string>;

/** The write a settings set is computed for: its name and parameters, and the caller's source. */
export interface ForwardedWrite { name: string; params: Record<string, unknown>; sourceId?: string }

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => [key, canonical(entry)]));
  }
  return value ?? null;
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');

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

/**
 * The module GBRAIN_GUARDRAILS_MODULE names, as guardrails.ts `loadGuardrailProvidersFromEnv` resolves it (a `~/` path
 * under this process's HOME): its real path and a SHA-256 of its content, so the same spelling under two HOMEs, or one
 * path whose file changed, is not the same classifier. A spec that loader refuses (a relative path or a package name)
 * is compared as spelled; a file that cannot be read is compared by its error code.
 */
function classifierModule(loaded: unknown): unknown {
  if (loaded) return { loaded }; // what this process runs, fingerprinted when it loaded (guardrails.ts)
  const spec = process.env.GBRAIN_GUARDRAILS_MODULE?.trim();
  if (!spec) return null;
  const homePath = spec.startsWith('~/') || spec.startsWith('~\\');
  if (spec.startsWith('.') || (!homePath && !isAbsolute(spec))) return { refused: spec };
  const path = resolve(homePath ? homedir() + spec.slice(1) : spec);
  try {
    const real = realpathSync(path);
    return { path: real, sha256: createHash('sha256').update(readFileSync(real)).digest('hex') };
  } catch (error) {
    return { path, unreadable: (error as NodeJS.ErrnoException).code ?? 'error' };
  }
}

/** The content classifier import-file.ts runs on the page (guardrails.ts): the module named, resolved, and the providers registered. */
async function contentClassifierValue(): Promise<unknown> {
  const { guardrailProviderIds, loadedGuardrailModule } = await import('../../guardrails.ts');
  return { module: classifierModule(loadedGuardrailModule()), providers: guardrailProviderIds() };
}

/** The chunk and fence caps page preparation applies, as it reads them (the effective chunk cap, the loaded fence cap). */
async function chunkingValues(engine: BrainEngine): Promise<Record<string, unknown>> {
  const [{ withEngineScope }, { resolveMaxChunkTokens }, { MAX_FENCES_PER_PAGE }, { fenceParseTimeoutMs, fenceParseBudgetMs }] = await Promise.all([
    import('../../engine-scope.ts'), import('../../embedding-input-limit.ts'), import('../../fence-scan.ts'), import('../../markdown-chunks.ts')]);
  let chunk: unknown;
  try { chunk = withEngineScope(engine, () => resolveMaxChunkTokens()); } catch (error) { chunk = { unresolved: (error as Error).name }; }
  return { 'chunking.max_chunk_tokens': chunk, 'chunking.max_fences_per_page': MAX_FENCES_PER_PAGE,
    'chunking.fence_parse_timeout_ms': fenceParseTimeoutMs(), 'chunking.fence_parse_budget_ms': fenceParseBudgetMs() };
}

/** The source a page write targets, as pageMutationSource resolves it: its `source_id`, else the caller's. */
async function targetSource(write: ForwardedWrite): Promise<string> {
  const { parseSourceIdParam } = await import('../../ops/context.ts');
  let named: string | undefined;
  try { named = parseSourceIdParam(write.params.source_id, write.name); } catch { named = undefined; }
  return named ?? write.sourceId ?? 'default';
}

/**
 * The settings `write` reads, as this process would run it. Only the settings of the write's own class are computed
 * (see the header).
 */
export async function forwardedSettings(engine: BrainEngine, write: ForwardedWrite): Promise<ForwardedSettings> {
  const values: Record<string, unknown> = {
    schema_pack: await schemaPackValue(engine, await targetSource(write)),
    content_checks: await contentChecksValue(engine),
    ...await chunkingValues(engine),
    content_classifier: await contentClassifierValue(),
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
