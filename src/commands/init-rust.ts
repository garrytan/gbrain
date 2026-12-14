import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { createEngine } from '../core/engine-factory.ts';
import { gbrainPath, loadConfigFileOnly, saveConfig, type GBrainConfig } from '../core/config.ts';
import { preserveConversionConfig } from '../core/agent-install/init-state.ts';
import { configureGateway } from '../core/ai/gateway.ts';
import { resolveSchemaEmbeddingDim } from '../core/embedding-dim-check.ts';
import { runInitEmbedCheck } from '../core/init-embed-check.ts';
import { recordInitEmbedding } from './init-embedding-plane.ts';
import { initJsonError, setInitJsonResult } from './init-json.ts';
import { deferredEmbeddingHint, firstRunBundle, firstRunJson } from './init-first-run.ts';
import { runModePicker, type SearchModeChoice } from './init-mode-picker.ts';
import { writeCliNotices } from '../core/interop-notices.ts';
import type { SearchMode } from '../core/search/mode.ts';
import type { McpSurface } from '../mcp/surface.ts';
import { convertedLocalConfig, refuseExistingRustStore, refuseRustEmbeddingUpgrade } from './init-existing-engine.ts';
import { INIT_EMBEDDING_HINT, writeNewInstallRerankerDefault, type ResolvedAIOptions } from './init.ts';
import { isNewContentDatabase, setupSharedBrainContent, type SharedContentOptions } from '../core/shared-skills/setup.ts';
import { resolveSourceId } from '../core/source-resolver.ts';
import { ownerConnectionFor } from '../core/rust-engine/owner-ipc/client.ts';

/**
 * Explicit opt-in: the database-only init on the Rust engine, set up as `gbrain init --pglite --db-only` sets up PGLite
 * (config defaults, fresh-install stamps and a db_only content receipt). Managed content requires its own Rust capability.
 * Carried from baac7e4c07 (removed by 36218a1bef) onto this module.
 */
export async function initRust(opts: {
  jsonOutput: boolean; customPath: string | null; aiOpts: ResolvedAIOptions;
  apiKey: string | null; schemaPack: string; skipEmbedCheck: boolean;
  /** `--search-mode` / `--surface`, parsed by init.ts: persisted and reported exactly as the PGLite path does. */
  searchMode?: SearchModeChoice; surface?: McpSurface;
  /** The command line named an embedding model or width (an in-place upgrade of an existing store is refused). */
  embeddingRequested?: boolean;
  /** init's parsed content options; --rust always sets up a database-only brain. */
  content?: SharedContentOptions;
  /** Test seam: the engine constructor (default createEngine). */
  engineFactory?: typeof createEngine;
}) {
  const database_path = resolve(opts.customPath ?? gbrainPath('brain.rust'));
  if (existsSync(database_path)) {
    if (opts.embeddingRequested) refuseRustEmbeddingUpgrade(database_path, opts.jsonOutput);
    refuseExistingRustStore(database_path, opts.jsonOutput);
  }
  const ai = opts.aiOpts;
  const pre = !ai.noEmbedding && ai.embedding_model
    ? resolveSchemaEmbeddingDim({ embedding_model: ai.embedding_model, embedding_dimensions: ai.embedding_dimensions }) : null;
  if (pre && !pre.ok) {
    console.error(`\nRefusing to init: ${pre.error}\n`);
    if (opts.jsonOutput) process.exit(initJsonError({ status: 'error', reason: 'preflight_failed', error: pre.error }, 'config_error', pre.error, INIT_EMBEDDING_HINT));
    process.exit(1);
  }
  if (ai.noEmbedding) console.log(deferredEmbeddingHint({ engine: 'rust', database_path, embedding_disabled: true }));
  const identity = pre?.ok ? { embedding_model: pre.model, embedding_dimensions: pre.dim } : {};
  configureGateway({ ...identity, expansion_model: ai.expansion_model, chat_model: ai.chat_model, env: { ...process.env } });
  const embedding_check = await runInitEmbedCheck({ resolvedModel: identity.embedding_model, resolvedDim: identity.embedding_dimensions,
    expansionModel: ai.expansion_model, chatModel: ai.chat_model, noEmbedding: ai.noEmbedding,
    skipFlag: opts.skipEmbedCheck, apiKey: opts.apiKey ?? undefined });
  // Forced conversion: the new store's own identity replaces the old one; every independent setting of the existing file stays.
  const existingFile = loadConfigFileOnly();
  const config: GBrainConfig = convertedLocalConfig(existingFile, { engine: 'rust', database_path, ...identity,
    ...(ai.noEmbedding ? { embedding_disabled: true } : {}),
    ...(ai.expansion_model ? { expansion_model: ai.expansion_model } : {}),
    ...(ai.chat_model ? { chat_model: ai.chat_model } : {}),
    ...(opts.apiKey ? { openai_api_key: opts.apiKey } : {}), schema_pack: opts.schemaPack });
  if (!identity.embedding_model) { delete config.embedding_model; delete config.embedding_dimensions; }
  if (!ai.noEmbedding) delete config.embedding_disabled;
  const engine = await (opts.engineFactory ?? createEngine)(config);
  try {
    await engine.connect(config);
    // The existence check above ran before the awaits: another init may have created the store since. This open did not
    // create it, so refuse before anything is written, as the check refuses a store it finds (part8-240). An engine that
    // reached the store through another process's owner socket did not create it either, even while that owner's own
    // freshness read still answers true (its init has not reached initSchema yet), so it refuses the same way.
    const throughOwner = ownerConnectionFor(engine) !== undefined;
    const freshContentDatabase = !throughOwner && await isNewContentDatabase(engine);
    if (!freshContentDatabase) refuseExistingRustStore(database_path, opts.jsonOutput);
    await engine.initSchema();
    await writeNewInstallRerankerDefault(engine, identity.embedding_model);
    if (identity.embedding_model && identity.embedding_dimensions) await recordInitEmbedding(engine, identity.embedding_model, identity.embedding_dimensions);
    // The new-install defaults the PGLite and Postgres paths write (existing config wins on re-init).
    config.mcp = { ...(freshContentDatabase && !existingFile?.engine ? { publish_skills: true } : {}), ...(config.mcp ?? {}) };
    config.self_upgrade = { mode: 'notify', mode_prompted: true, ...(freshContentDatabase && !existingFile?.engine ? { channel: 'stable' as const } : {}), ...(config.self_upgrade ?? {}) };
    config.protocol_installed_at = config.protocol_installed_at ?? new Date().toISOString();
    preserveConversionConfig(false);
    saveConfig(config);
    if (freshContentDatabase) (await import('./migrations/fresh-install.ts')).recordFreshInstallMigrations();
    if (freshContentDatabase) { const n = await import('../core/behavior-change-notice.ts'); n.stampFreshBrainBaseline(n.behaviorBrainKey(config)); }
    const content = await setupSharedBrainContent({ engine, config, sourceId: await resolveSourceId(engine, undefined), remote: false, dryRun: false, logger: { info: console.error, warn: console.error, error: console.error } },
      { ...opts.content, root: undefined, git: 'none', dbOnly: true, fresh: freshContentDatabase });
    if (!opts.jsonOutput) console.error(`[init] Content: ${content.root ?? content.repository_kind} (${content.repository_kind}; ${content.status}). ${content.pending_actions.join(' ')}`);
    // Same first-run tail as the PGLite path: the search-mode choice (persisted after the config exists), then one success stream.
    let searchMode: { mode: SearchMode; reason: string } | undefined;
    await runModePicker(engine, { jsonOutput: opts.jsonOutput, ...opts.searchMode, onDecision: d => { searchMode = d; } });
    const pages = (await engine.getStats()).page_count;
    if (opts.jsonOutput) setInitJsonResult({ status: 'success', engine: 'rust', path: database_path, pages, embedding_check, content, ...firstRunJson(await firstRunBundle(engine, searchMode, opts.surface)) });
    else {
      console.log(`Rust brain ready at ${database_path}. Managed storage is not enabled.`);
      writeCliNotices(await firstRunBundle(engine, searchMode, opts.surface));
      (await import('./init-first-value.ts')).deferQuickstart({ emptyBrain: pages === 0, keyless: config.embedding_disabled === true, surface: opts.surface });
    }
  } finally {
    try { await engine.disconnect(); } catch { /* best-effort: never hide the init outcome */ }
  }
}
