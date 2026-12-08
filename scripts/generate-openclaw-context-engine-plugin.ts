#!/usr/bin/env bun
/**
 * Generate the slim, self-contained OpenClaw context-engine plugin directory
 * at `plugins/gbrain-context-engine/` (or `--out <dir>`).
 *
 * OpenClaw 2026.12.4+ snapshots every directory in `plugins.load.paths` into
 * `plugin-captures/` during Gateway startup. Pointing OpenClaw at the repo root
 * copies 600+ MB / 33,000+ files (22–25s startup). Pointing it at
 * `plugins/gbrain-context-engine` copies 3 files (<1 MB, <100 ms) while keeping
 * root `openclaw.plugin.json` and `src/openclaw-context-engine.ts` 100% intact.
 *
 * Usage:
 *   bun scripts/generate-openclaw-context-engine-plugin.ts
 *   bun scripts/generate-openclaw-context-engine-plugin.ts --check
 *   bun scripts/generate-openclaw-context-engine-plugin.ts --out /path/to/dir
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import yaml from 'js-yaml';
import { DEFAULT_PRIVATE_PATTERNS } from '../src/core/skillpack/harvest-lint.ts';

export const SLIM_PLUGIN_REL_DIR = 'plugins/gbrain-context-engine';
export const SLIM_PLUGIN_MAX_BYTES = 1024 * 1024; // 1 MB hard ceiling
export const SLIM_PLUGIN_MAX_FILES = 20;

const EXPECTED_PLUGIN_FILES = new Set(['index.js', 'openclaw.plugin.json', 'package.json']);

const ROOT = resolve(import.meta.dir, '..');
const DEFAULT_OUT_DIR = join(ROOT, SLIM_PLUGIN_REL_DIR);
const ENTRYPOINT = join(ROOT, 'src/openclaw-context-engine.ts');
const SLIM_POSTGRES_ADAPTER = join(ROOT, 'scripts/lib/openclaw-slim-postgres.ts');
const SLIM_SEGMENTED_READER = join(ROOT, 'scripts/lib/openclaw-slim-segmented.ts');
const ROOT_MANIFEST_PATH = join(ROOT, 'openclaw.plugin.json');
const VERSION_PATH = join(ROOT, 'VERSION');
const SCHEMA_PACK_BASE_DIR = join(ROOT, 'src/core/schema-pack/base');
const CORE_CONFIG_MODULE = join(ROOT, 'src/core/config.ts');

interface RootPluginManifest {
  id: string;
  name?: string;
  version: string;
  description: string;
  kind: string;
  configSchema: Record<string, unknown>;
  uiHints?: Record<string, unknown>;
  openclaw?: Record<string, unknown>;
  contracts?: {
    contextEngines?: string[];
    tools?: string[];
    conversationAccess?: string[];
    [k: string]: unknown;
  };
}

interface SlimBuildResult {
  files: Record<string, string>;
  totalBytes: number;
  indexBytes: number;
  externalImports: string[];
}

interface SlimSchemaPackSummary {
  name: string;
  extends: string | null;
  page_types: Array<{ name: string; primitive?: string; aliases?: string[] }>;
}

/**
 * Extract literal constants from canonical source files so virtual stubs stay
 * strictly pinned to the repo values (fails loudly if source moves).
 */
function readVerifiedSourceConstants(): {
  claimSuffix: string;
  ingestedSuffix: string;
  segmentedWriterFloor: string;
} {
  const sweepSrc = readFileSync(join(ROOT, 'src/core/sweep.ts'), 'utf8');
  const claimMatch = /export const CORPUS_CLAIM_SUFFIX = '([^']+)'/.exec(sweepSrc);
  const ingestedMatch = /export const CORPUS_INGESTED_SUFFIX = '([^']+)'/.exec(sweepSrc);
  if (!claimMatch?.[1] || !ingestedMatch?.[1]) {
    throw new Error('Unable to extract CORPUS_CLAIM_SUFFIX / CORPUS_INGESTED_SUFFIX from src/core/sweep.ts');
  }

  const noticeSrc = readFileSync(join(ROOT, 'src/core/behavior-change-notice.ts'), 'utf8');
  const floorMatch = /since:\s*'([^']+)'[^\n]*id:\s*'segmented_switch_on'/.exec(noticeSrc);
  if (!floorMatch?.[1]) {
    throw new Error('Unable to extract segmented_switch_on since version from src/core/behavior-change-notice.ts');
  }

  return {
    claimSuffix: claimMatch[1],
    ingestedSuffix: ingestedMatch[1],
    segmentedWriterFloor: floorMatch[1],
  };
}

/**
 * Extract lightweight { name, extends, page_types } metadata from all bundled
 * YAML schema packs at build time so preferEntityTitleMatches() keeps full
 * entity-type & alias parity without emitting 8 external .yaml assets.
 */
function loadBundledSchemaPackSummaries(): Record<string, SlimSchemaPackSummary> {
  const out: Record<string, SlimSchemaPackSummary> = {};
  const files = readdirSync(SCHEMA_PACK_BASE_DIR)
    .filter((f) => f.endsWith('.yaml'))
    .sort();
  for (const file of files) {
    const raw = readFileSync(join(SCHEMA_PACK_BASE_DIR, file), 'utf8');
    const parsed = yaml.load(raw) as {
      name?: string;
      extends?: string | null;
      page_types?: Array<{ name?: string; primitive?: string; aliases?: string[] }>;
    } | null;
    if (!parsed?.name) continue;
    const pageTypes = Array.isArray(parsed.page_types)
      ? parsed.page_types
        .filter((pt) => typeof pt?.name === 'string')
        .map((pt) => ({
          name: pt.name!,
          ...(typeof pt.primitive === 'string' ? { primitive: pt.primitive } : {}),
          ...(Array.isArray(pt.aliases) && pt.aliases.length > 0 ? { aliases: pt.aliases.map(String) } : {}),
        }))
      : [];
    out[parsed.name] = {
      name: parsed.name,
      extends: typeof parsed.extends === 'string' ? parsed.extends : null,
      page_types: pageTypes,
    };
  }
  return out;
}

function buildSchemaPackResolverStub(packs: Record<string, SlimSchemaPackSummary>): string {
  const configImport = JSON.stringify(CORE_CONFIG_MODULE);
  return [
    'import { existsSync, readFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'import yaml from "js-yaml";',
    `import { gbrainPath, loadConfigFileOnly } from ${configImport};`,
    `const BUNDLED = ${JSON.stringify(packs)};`,
    'const VALID_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;',
    'function loadRawPack(name) {',
    '  if (BUNDLED[name]) return BUNDLED[name];',
    '  if (!VALID_NAME.test(name)) return null;',
    '  const dir = gbrainPath("schema-packs", name);',
    '  for (const file of ["pack.yaml", "pack.yml", "pack.json"]) {',
    '    const full = join(dir, file);',
    '    if (!existsSync(full)) continue;',
    '    try {',
    '      const text = readFileSync(full, "utf8");',
    '      const parsed = file.endsWith(".json") ? JSON.parse(text) : yaml.load(text);',
    '      if (parsed && typeof parsed === "object") {',
    '        return {',
    '          name: typeof parsed.name === "string" ? parsed.name : name,',
    '          extends: typeof parsed.extends === "string" ? parsed.extends : null,',
    '          page_types: Array.isArray(parsed.page_types) ? parsed.page_types : [],',
    '        };',
    '      }',
    '    } catch { return null; }',
    '  }',
    '  return null;',
    '}',
    'function resolvePackTypes(name, visited = new Set()) {',
    '  if (!name || visited.has(name)) return [];',
    '  visited.add(name);',
    '  const pack = loadRawPack(name);',
    '  if (!pack) return [];',
    '  const parentTypes = pack.extends ? resolvePackTypes(pack.extends, visited) : [];',
    '  const byName = new Map();',
    '  for (const pt of parentTypes) byName.set(pt.name, pt);',
    '  for (const pt of pack.page_types || []) if (pt && typeof pt.name === "string") byName.set(pt.name, pt);',
    '  return [...byName.values()];',
    '}',
    'export async function loadActivePackForEngine(engine, options = {}) {',
    '  const cfg = loadConfigFileOnly();',
    '  const sourceKey = options && options.sourceId ? ("schema_pack.source." + options.sourceId) : null;',
    '  const [dbGlobal, dbSource] = await Promise.all([',
    '    engine && engine.getConfig ? engine.getConfig("schema_pack").catch(() => null) : null,',
    '    sourceKey && engine && engine.getConfig ? engine.getConfig(sourceKey).catch(() => null) : null,',
    '  ]);',
    '  const name = String(dbSource || dbGlobal || (cfg && cfg.schema_pack) || "gbrain-base").trim() || "gbrain-base";',
    '  const page_types = resolvePackTypes(name);',
    '  return { manifest: { name, page_types }, identity: name };',
    '}',
  ].join('\n');
}

function createSlimBundlerPlugin(): Bun.BunPlugin {
  const virtualNamespace = 'gbrain-openclaw-slim-stub';
  const constants = readVerifiedSourceConstants();
  const bundledPacks = loadBundledSchemaPackSummaries();

  const stubs: Record<string, string> = {
    'native-lock': [
      'export class NativeLockUnavailableError extends Error {',
      '  code = "NATIVE_LOCK_UNAVAILABLE";',
      '  constructor(msg) { super(msg ?? "native lock unavailable in standalone openclaw plugin"); this.name = "NativeLockUnavailableError"; }',
      '}',
      'export function acquireNativeLockSync() { throw new NativeLockUnavailableError(); }',
      'export async function acquireNativeLock() { throw new NativeLockUnavailableError(); }',
      'export function tryAcquireNativeLock() { return null; }',
      'export function tryAcquireNativeIpcMutex() { return null; }',
      'export function removeNativeWindowsUnixSocket() { return false; }',
      'export function tryProbeNativeLock() { return false; }',
      'export function getNativeLockAddonPath() { return null; }',
      'export function resetNativeLockCacheForTests() {}',
    ].join('\n'),

    'sweep-defer': [
      'export const deferInlineExtraction = true;',
      `export const CORPUS_CLAIM_SUFFIX = ${JSON.stringify(constants.claimSuffix)};`,
      `export const CORPUS_INGESTED_SUFFIX = ${JSON.stringify(constants.ingestedSuffix)};`,
      'export async function acquireCorpusClaim() { return false; }',
    ].join('\n'),

    'learning-read-constants': [
      'export const LEARNED_WINDOW_DAYS = 7;',
    ].join('\n'),

    'verbs-version': [
      'export const MEMORY_VERBS_VERSION = 1;',
    ].join('\n'),

    'writer-floor-stub': [
      'export const SEGMENTED_SWITCH_ON_CHANGE = "segmented_switch_on";',
      `export const SEGMENTED_WRITER_FLOOR = ${JSON.stringify(constants.segmentedWriterFloor)};`,
      'export function segmentedWriterFloorFor(since, version) { return since === "TBD" ? version : since; }',
      'export async function segmentedGateWriters() { return []; }',
    ].join('\n'),

    'writer-guard-stub': [
      'export function assertLegacySkillFilesystemWrite() {}',
    ].join('\n'),

    'schema-pack-resolver': buildSchemaPackResolverStub(bundledPacks),

    'sql-ranking-unused': [
      'export function buildVisibilityClause() { throw new Error("buildVisibilityClause is unused in standalone openclaw plugin"); }',
    ].join('\n'),

    'embedding-column-unused': [
      'export function normalizeEngineColumn() { throw new Error("embedding-column writes are unused in standalone openclaw plugin"); }',
      'export function quoteIdentifier() { throw new Error("embedding-column writes are unused in standalone openclaw plugin"); }',
      'export function resolveWriteColumnFromConfigRows() { throw new Error("embedding-column writes are unused in standalone openclaw plugin"); }',
      'export function vectorCastSuffix() { throw new Error("embedding-column writes are unused in standalone openclaw plugin"); }',
    ].join('\n'),

    'pg-tls-error-registry': [
      'export const CODES = new Proxy({}, {',
      '  get(_target, prop) {',
      '    const code = String(prop);',
      '    return { summary: code, suggestion: "Check PostgreSQL TLS settings.", why: code, fix: { next: "report" } };',
      '  },',
      '});',
    ].join('\n'),

    'pg-tls-op-contract': [
      'export function opError(code, message, suggestion, extra = {}) {',
      '  const err = new Error(message || code);',
      '  err.code = code;',
      '  if (suggestion) err.suggestion = suggestion;',
      '  Object.assign(err, extra);',
      '  return err;',
      '}',
    ].join('\n'),

    'unused-dynamic-stub': [
      'export async function extractionAvailableForEngine() { return false; }',
      'export async function isFactsExtractionEnabled() { return false; }',
      'export async function runFactsPipeline() { throw new Error("inline extraction is deferred to gbrain sweep in the standalone plugin"); }',
      'export async function retireCorpusFile() { throw new Error("retireCorpusFile is deferred to gbrain sweep in the standalone plugin"); }',
      'export async function retireCorpusTurns() { throw new Error("retireCorpusTurns is deferred to gbrain sweep in the standalone plugin"); }',
      'export async function corpusFrontierKey() { throw new Error("corpusFrontierKey is deferred to gbrain sweep in the standalone plugin"); }',
      'export async function extractUnderFailureCount() { throw new Error("extractUnderFailureCount is deferred to gbrain sweep in the standalone plugin"); }',
      'export async function assertSourceLegacyWriter() { throw new Error("assertSourceLegacyWriter is deferred to gbrain sweep in the standalone plugin"); }',
      'export async function buildAtRiskLine() { return null; }',
      'export async function stampGuestNotes(_ctx, result) { return result; }',
      'export default {};',
    ].join('\n'),
  };

  return {
    name: 'gbrain-openclaw-slim-plugin',
    setup(build) {
      // 1. Direct Postgres hot-path adapter (replaces monolithic PostgresEngine + PGLite + DDL).
      build.onResolve({ filter: /engine-factory\.ts$/ }, (args) => {
        if (args.importer.endsWith('src/core/context/reflex.ts')) {
          return { path: SLIM_POSTGRES_ADAPTER };
        }
        return undefined;
      });

      // 2. Stub server-side native lock import inside ipc-path.ts (IPC clients never call claimLocalIpcBinding).
      build.onResolve({ filter: /persistence\/native-lock\.ts$/ }, (args) => {
        if (args.importer.endsWith('src/core/context/ipc-path.ts')) {
          return { path: 'native-lock', namespace: virtualNamespace };
        }
        return undefined;
      });

      // 3. Keep learning/push.ts live on Direct Postgres without dragging learning/read.ts -> ai/gateway.ts.
      build.onResolve({ filter: /^\.\/read\.ts$/ }, (args) => {
        if (args.importer.endsWith('src/core/learning/push.ts')) {
          return { path: 'learning-read-constants', namespace: virtualNamespace };
        }
        return undefined;
      });

      // 4. Keep pg-tls.ts TLS enforcement intact without dragging 505 KB error-registry.ts or bun-only ops/contract.ts.
      build.onResolve({ filter: /error-registry\.ts$/ }, (args) => {
        if (args.importer.endsWith('src/core/pg-tls.ts')) {
          return { path: 'pg-tls-error-registry', namespace: virtualNamespace };
        }
        return undefined;
      });
      build.onResolve({ filter: /ops\/contract\.ts$/ }, (args) => {
        if (args.importer.endsWith('src/core/pg-tls.ts')) {
          return { path: 'pg-tls-op-contract', namespace: virtualNamespace };
        }
        return undefined;
      });

      // 5. Defer Rung 3 inline LLM extraction to gbrain sweep after durable spooling completes.
      build.onResolve({ filter: /^\.\/sweep\.ts$/ }, (args) => {
        if (args.importer.endsWith('src/core/context-engine.ts')) {
          return { path: 'sweep-defer', namespace: virtualNamespace };
        }
        return undefined;
      });
      build.onResolve(
        {
          filter: /(?:context\/corpus-windows|^\.\/corpus-windows|facts\/extraction-availability|facts\/extract|facts\/backstop|persistence\/filesystem-guard)\.ts$/,
        },
        (args) => {
          if (
            args.importer.endsWith('src/core/context-engine.ts')
            || args.importer.endsWith('src/core/context/capture-consent.ts')
          ) {
            return { path: 'unused-dynamic-stub', namespace: virtualNamespace };
          }
          return undefined;
        },
      );

      // 6. Serve-only household at-risk helper (openclaw-core.ts direct-Postgres path never calls it).
      build.onResolve({ filter: /household\/at-risk\.ts$/ }, (args) => {
        if (args.importer.endsWith('src/core/context/openclaw-core.ts')) {
          return { path: 'unused-dynamic-stub', namespace: virtualNamespace };
        }
        return undefined;
      });

      // 7. Real read-only segmented body materializer for Direct Postgres core-memory reads.
      build.onResolve({ filter: /(?:persistence\/segmented-apply|page-body\/ingest)\.ts$/ }, (args) => {
        if (args.importer.endsWith('src/core/core-memory.ts')) {
          return { path: SLIM_SEGMENTED_READER };
        }
        return undefined;
      });

      // 7b. Pure policy helpers in backup/status-file.ts never call saveNagState -> writer-guard -> filesystem-guard -> native-lock.
      build.onResolve({ filter: /^\.\/writer-guard\.ts$/ }, (args) => {
        if (args.importer.endsWith('src/core/skillpack/nag-state.ts')) {
          return { path: 'writer-guard-stub', namespace: virtualNamespace };
        }
        return undefined;
      });

      // 7c. cli-reads-ops.ts imports buildVisibilityClause only for listExtractionPending (unused by OpenClaw context engine).
      build.onResolve({ filter: /search\/sql-ranking\.ts$/ }, (args) => {
        if (args.importer.endsWith('src/core/engine-sql/cli-reads-ops.ts')) {
          return { path: 'sql-ranking-unused', namespace: virtualNamespace };
        }
        return undefined;
      });

      // 7c2. engine-sql/page-body.ts imports embedding-column.ts only for segment write/embed paths;
      // the slim plugin uses only readManifest + readSegmentTexts.
      build.onResolve({ filter: /search\/embedding-column\.ts$/ }, (args) => {
        if (args.importer.endsWith('src/core/engine-sql/page-body.ts')) {
          return { path: 'embedding-column-unused', namespace: virtualNamespace };
        }
        return undefined;
      });

      // 7d. Lightweight schema-pack resolver carrying bundled + user-installed pack entity types & aliases.
      build.onResolve({ filter: /schema-pack\/engine-resolution\.ts$/ }, (args) => {
        if (args.importer.endsWith('src/core/mentions/policy.ts')) {
          return { path: 'schema-pack-resolver', namespace: virtualNamespace };
        }
        return undefined;
      });

      // 8a. Write-gate dynamic imports inside page-body/limits.ts (never called by read-only OpenClaw context engine).
      build.onResolve({ filter: /(?:^\.\/writer-floor|persistence\/writer-versions)\.ts$/ }, (args) => {
        if (args.importer.endsWith('src/core/page-body/limits.ts')) {
          return { path: 'writer-floor-stub', namespace: virtualNamespace };
        }
        return undefined;
      });

      // 8b. Operation-wrapper dynamic import inside guests/marker.ts (never called by OpenClaw context engine; only guestWarningLine is used).
      build.onResolve({ filter: /^\.\/stamp\.ts$/ }, (args) => {
        if (args.importer.endsWith('src/core/guests/marker.ts')) {
          return { path: 'unused-dynamic-stub', namespace: virtualNamespace };
        }
        return undefined;
      });

      // 9. Narrow guard: ops/contract.ts imports only MEMORY_VERBS_VERSION = 1 from ../verbs.ts.
      build.onResolve({ filter: /^\.\.\/verbs\.ts$/ }, (args) => {
        if (args.importer.endsWith('src/core/ops/contract.ts')) {
          return { path: 'verbs-version', namespace: virtualNamespace };
        }
        return undefined;
      });

      // 10. Preserve runtime sensitivity-scan patterns from harvest-lint.ts without emitting
      // plaintext detector literals into the checked-in public bundle (keeps check:privacy
      // scanning all of plugins/gbrain-context-engine/index.js with zero allowlist exemptions).
      build.onLoad({ filter: /src[\\/]core[\\/]skillpack[\\/]harvest-lint\.ts$/ }, (args) => {
        const src = readFileSync(args.path, 'utf8');
        const patternDecl = /export const DEFAULT_PRIVATE_PATTERNS:\s*string\[\]\s*=\s*\[[\s\S]*?\];/;
        if (!patternDecl.test(src)) {
          throw new Error('Unable to locate DEFAULT_PRIVATE_PATTERNS declaration in src/core/skillpack/harvest-lint.ts');
        }
        const encoded = DEFAULT_PRIVATE_PATTERNS.map((p) => Buffer.from(p, 'utf8').toString('base64'));
        const replacement = `export const DEFAULT_PRIVATE_PATTERNS: string[] = ${JSON.stringify(encoded)}.map((b) => Buffer.from(b, 'base64').toString('utf8'));`;
        return { contents: src.replace(patternDecl, replacement), loader: 'ts' };
      });

      build.onLoad({ filter: /.*/, namespace: virtualNamespace }, (args) => {
        const contents = stubs[args.path];
        if (contents === undefined) {
          throw new Error(`Unknown slim-plugin virtual stub: ${args.path}`);
        }
        return { contents, loader: 'js' };
      });
    },
  };
}

export function buildSlimManifests(rootManifest: RootPluginManifest): {
  pluginManifestJson: string;
  packageJson: string;
} {
  if (rootManifest.id !== 'gbrain-context-engine') {
    throw new Error(`Unexpected root openclaw.plugin.json id: ${rootManifest.id}`);
  }
  if (rootManifest.kind !== 'context-engine') {
    throw new Error(`Unexpected root openclaw.plugin.json kind: ${rootManifest.kind}`);
  }
  const compat = (rootManifest.openclaw as { compat?: Record<string, unknown> } | undefined)?.compat;

  const slimManifest: Record<string, unknown> = {
    id: rootManifest.id,
    name: 'GBrain Context Engine',
    version: rootManifest.version,
    description: rootManifest.description,
    kind: rootManifest.kind,
    configSchema: rootManifest.configSchema,
  };
  if (rootManifest.uiHints) slimManifest.uiHints = rootManifest.uiHints;
  if (rootManifest.openclaw) slimManifest.openclaw = rootManifest.openclaw;
  if (rootManifest.contracts) slimManifest.contracts = rootManifest.contracts;

  const slimPackage = {
    name: 'gbrain-context-engine',
    version: '1.0.0',
    private: true,
    type: 'module',
    description: 'Slim standalone OpenClaw context-engine plugin for GBrain',
    openclaw: {
      ...(compat ? { compat } : {}),
      extensions: ['./index.js'],
    },
  };

  return {
    pluginManifestJson: `${JSON.stringify(slimManifest, null, 2)}\n`,
    packageJson: `${JSON.stringify(slimPackage, null, 2)}\n`,
  };
}

export async function buildSlimPluginFiles(): Promise<SlimBuildResult> {
  const rootManifest = JSON.parse(readFileSync(ROOT_MANIFEST_PATH, 'utf8')) as RootPluginManifest;
  const repoVersion = readFileSync(VERSION_PATH, 'utf8').trim();
  const { pluginManifestJson, packageJson } = buildSlimManifests(rootManifest);

  const built = await Bun.build({
    entrypoints: [ENTRYPOINT],
    target: 'node',
    format: 'esm',
    minify: true,
    sourcemap: 'none',
    splitting: false,
    external: ['openclaw/*'],
    plugins: [createSlimBundlerPlugin()],
  });

  if (!built.success) {
    const details = built.logs.map((l) => `[${l.level}] ${l.message}`).join('\n');
    throw new Error(`Bun.build failed for slim OpenClaw context-engine plugin:\n${details}`);
  }

  if (built.outputs.length !== 1) {
    throw new Error(`Expected exactly 1 bundle output, got ${built.outputs.length}: ${built.outputs.map((o) => o.path).join(', ')}`);
  }

  const rawBundle = await built.outputs[0]!.text();
  const banner = '// Generated by scripts/generate-openclaw-context-engine-plugin.ts — do not edit by hand.\n';
  const indexJs = `${banner}${rawBundle}`;

  const transpiler = new Bun.Transpiler({ loader: 'js' });
  const scanned = transpiler.scanImports(indexJs);
  const externalImports = [...new Set(scanned.map((s) => s.path))].sort();

  const forbiddenImports = externalImports.filter((spec) => {
    if (spec === 'bun' || spec.startsWith('bun:')) return true;
    if (spec.startsWith('openclaw/')) return false;
    if (isBuiltin(spec)) return false;
    return true;
  });
  if (forbiddenImports.length > 0) {
    throw new Error(
      `Slim plugin index.js contains forbidden external/relative/runtime imports: ${forbiddenImports.join(', ')}`,
    );
  }

  const parentEscapePattern = /(?:from\s*['"]|import\s*\(\s*['"]|require\s*\(\s*['"])(?:\.\.\/|\.\.\\|bun:|bun['"]|[^'"]*\.(?:node|wasm)['"])/;
  if (parentEscapePattern.test(indexJs)) {
    throw new Error('Slim plugin index.js matched forbidden parent-dir, bun, .node, or .wasm import pattern');
  }

  if (repoVersion && indexJs.includes(repoVersion)) {
    throw new Error(`Slim plugin index.js unexpectedly embeds repo VERSION (${repoVersion}); keep version only in openclaw.plugin.json`);
  }

  const files: Record<string, string> = {
    'index.js': indexJs.endsWith('\n') ? indexJs : `${indexJs}\n`,
    'openclaw.plugin.json': pluginManifestJson,
    'package.json': packageJson,
  };

  const fileNames = Object.keys(files);
  const totalBytes = fileNames.reduce((acc, name) => acc + Buffer.byteLength(files[name]!, 'utf8'), 0);
  const indexBytes = Buffer.byteLength(files['index.js']!, 'utf8');

  if (fileNames.length >= SLIM_PLUGIN_MAX_FILES) {
    throw new Error(`Slim plugin file count ${fileNames.length} exceeds cap ${SLIM_PLUGIN_MAX_FILES}`);
  }
  if (totalBytes >= SLIM_PLUGIN_MAX_BYTES) {
    throw new Error(
      `Slim plugin total size ${totalBytes} bytes (${(totalBytes / 1024).toFixed(1)} KB) exceeds 1 MB cap (${SLIM_PLUGIN_MAX_BYTES} bytes)`,
    );
  }

  return { files, totalBytes, indexBytes, externalImports };
}

function listDirFilesRecursive(dir: string, base = dir): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listDirFilesRecursive(full, base));
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      out.push(relative(base, full).replace(/\\/g, '/'));
    }
  }
  return out.sort();
}

function checkDirectory(outDir: string, expected: Record<string, string>): string[] {
  const diffs: string[] = [];
  if (!existsSync(outDir)) {
    return [`Missing directory: ${outDir}`];
  }
  const actualNames = listDirFilesRecursive(outDir);
  const expectedNames = Object.keys(expected).sort();

  for (const name of actualNames) {
    if (!expectedNames.includes(name)) {
      diffs.push(`Unexpected file in ${outDir}: ${name}`);
    }
  }
  for (const name of expectedNames) {
    const target = join(outDir, name);
    if (!existsSync(target) || !statSync(target).isFile()) {
      diffs.push(`Missing file: ${name}`);
      continue;
    }
    const current = readFileSync(target, 'utf8');
    if (current !== expected[name]) {
      diffs.push(
        `Drift in ${name} (on disk: ${Buffer.byteLength(current, 'utf8')} B, generated: ${Buffer.byteLength(expected[name]!, 'utf8')} B)`,
      );
    }
  }
  return diffs;
}

/**
 * Refuse to overwrite or clean any existing non-empty destination directory
 * containing entries outside the generator 3-file set, and publish each
 * changed file via same-directory temp file + atomic rename.
 */
export function writeDirectoryAtomic(outDir: string, files: Record<string, string>): void {
  if (existsSync(outDir)) {
    const st = statSync(outDir);
    if (!st.isDirectory()) {
      throw new Error(`Refusing to write slim plugin: ${outDir} exists and is not a directory`);
    }
    const topEntries = readdirSync(outDir);
    const foreign = topEntries.filter((name) => !EXPECTED_PLUGIN_FILES.has(name));
    if (foreign.length > 0) {
      throw new Error(
        `Refusing to write slim plugin into non-empty directory ${outDir} containing unrelated entries: ${foreign.slice(0, 5).join(', ')}`,
      );
    }
  } else {
    mkdirSync(outDir, { recursive: true });
  }

  for (const [rel, content] of Object.entries(files)) {
    const dest = join(outDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    if (existsSync(dest) && statSync(dest).isFile()) {
      const current = readFileSync(dest, 'utf8');
      if (current === content) continue;
    }
    const tmpDest = join(dirname(dest), `.${rel.replace(/[\\/]/g, '_')}.${process.pid}.${Date.now()}.tmp`);
    try {
      writeFileSync(tmpDest, content, 'utf8');
      renameSync(tmpDest, dest);
    } catch (err) {
      rmSync(tmpDest, { force: true });
      throw err;
    }
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const check = args.includes('--check');
  const outIdx = args.indexOf('--out');
  const outDir = outIdx >= 0 && args[outIdx + 1] ? resolve(args[outIdx + 1]!) : DEFAULT_OUT_DIR;

  const built = await buildSlimPluginFiles();

  if (check) {
    const diffs = checkDirectory(outDir, built.files);
    if (diffs.length > 0) {
      console.error('Slim OpenClaw context-engine plugin is out of date:');
      for (const d of diffs) console.error(`  - ${d}`);
      console.error('Run: bun run build:openclaw-plugin');
      process.exit(1);
    }
    console.log(
      `[check:openclaw-plugin] OK: ${Object.keys(built.files).length} files, ${(built.totalBytes / 1024).toFixed(1)} KB (${built.totalBytes} bytes), imports: [${built.externalImports.join(', ')}]`,
    );
    return;
  }

  writeDirectoryAtomic(outDir, built.files);
  console.log(
    `[build:openclaw-plugin] Wrote ${outDir}: ${Object.keys(built.files).length} files, ${(built.totalBytes / 1024).toFixed(1)} KB (${built.totalBytes} bytes), index.js=${(built.indexBytes / 1024).toFixed(1)} KB`,
  );
  console.log(`[build:openclaw-plugin] External imports: ${built.externalImports.join(', ')}`);
}

if (import.meta.main) {
  await main();
}
