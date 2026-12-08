#!/usr/bin/env bun
/**
 * Generate the slim, self-contained OpenClaw context-engine plugin directory
 * at `plugins/gbrain-context-engine/` (or `--out <dir>`).
 *
 * OpenClaw 2026.12.4 snapshots every directory in `plugins.load.paths` into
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

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';

export const SLIM_PLUGIN_REL_DIR = 'plugins/gbrain-context-engine';
export const SLIM_PLUGIN_MAX_BYTES = 1024 * 1024; // 1 MB hard ceiling
export const SLIM_PLUGIN_MAX_FILES = 20;

const ROOT = resolve(import.meta.dir, '..');
const DEFAULT_OUT_DIR = join(ROOT, SLIM_PLUGIN_REL_DIR);
const ENTRYPOINT = join(ROOT, 'src/openclaw-context-engine.ts');
const SLIM_POSTGRES_ADAPTER = join(ROOT, 'scripts/lib/openclaw-slim-postgres.ts');
const ROOT_MANIFEST_PATH = join(ROOT, 'openclaw.plugin.json');
const VERSION_PATH = join(ROOT, 'VERSION');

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

function createSlimBundlerPlugin(): Bun.BunPlugin {
  const virtualNamespace = 'gbrain-openclaw-slim-stub';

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
      'export const CORPUS_CLAIM_SUFFIX = ".claim";',
      'export const CORPUS_INGESTED_SUFFIX = ".ingested";',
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
      'export const SEGMENTED_WRITER_FLOOR = "0.60.340.0";',
      'export function segmentedWriterFloorFor(since, version) { return since === "TBD" ? version : since; }',
      'export async function segmentedGateWriters() { return []; }',
    ].join('\n'),

    'writer-guard-stub': [
      'export function assertLegacySkillFilesystemWrite() {}',
    ].join('\n'),

    'schema-pack-fallback': [
      'export async function loadActivePackForEngine() { throw new Error("schema-pack file assets are not bundled in standalone openclaw plugin"); }',
    ].join('\n'),

    'sql-ranking-unused': [
      'export function buildVisibilityClause() { throw new Error("buildVisibilityClause is unused in standalone openclaw plugin"); }',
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
      'export async function gateCorpusFile() { return { action: "skip", reason: "sweep_deferred" }; }',
      'export async function extractionAvailableForEngine() { return false; }',
      'export async function isFactsExtractionEnabled() { return false; }',
      'export async function resolveCorpusFileSource() { return { ok: false, reason: "sweep_deferred" }; }',
      'export async function runFactsPipeline() { throw new Error("inline extraction is deferred to gbrain sweep in the standalone plugin"); }',
      'export function speakerOf() { return {}; }',
      'export async function buildAtRiskLine() { return null; }',
      'export async function materializedSnapshot(_exec, snap) { return snap; }',
      'export async function materializeSegmentedBody() { return { compiled_truth: "" }; }',
      'export const VERBS = {};',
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

      // 7. Segmented body materializer fallback inside core-memory.ts (avoids pulling persistence/write graph).
      build.onResolve({ filter: /(?:persistence\/segmented-apply|page-body\/ingest)\.ts$/ }, (args) => {
        if (args.importer.endsWith('src/core/core-memory.ts')) {
          return { path: 'unused-dynamic-stub', namespace: virtualNamespace };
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

      // 7d. cli-reads-ops.ts imports buildVisibilityClause only for listExtractionPending (unused by OpenClaw context engine).
      build.onResolve({ filter: /search\/sql-ranking\.ts$/ }, (args) => {
        if (args.importer.endsWith('src/core/engine-sql/cli-reads-ops.ts')) {
          return { path: 'sql-ranking-unused', namespace: virtualNamespace };
        }
        return undefined;
      });

      // 7c. title-matches.ts falls back cleanly to ALWAYS_LINKABLE_TYPES when schema-pack YAML assets are absent under Node.
      build.onResolve({ filter: /schema-pack\/engine-resolution\.ts$/ }, (args) => {
        if (args.importer.endsWith('src/core/mentions/policy.ts')) {
          return { path: 'schema-pack-fallback', namespace: virtualNamespace };
        }
        return undefined;
      });

      // 8a. Write-gate dynamic imports inside page-body/limits.ts (never called by read-only OpenClaw context engine; avoids behavior-change-notice + native-lock).
      build.onResolve({ filter: /(?:^\.\/writer-floor|persistence\/writer-versions)\.ts$/ }, (args) => {
        if (args.importer.endsWith('src/core/page-body/limits.ts')) {
          return { path: 'writer-floor-stub', namespace: virtualNamespace };
        }
        return undefined;
      });

      // 8. Operation-wrapper dynamic import inside guests/marker.ts (never called by OpenClaw context engine; only guestWarningLine is used).
      build.onResolve({ filter: /^\.\/stamp\.ts$/ }, (args) => {
        if (args.importer.endsWith('src/core/guests/marker.ts')) {
          return { path: 'unused-dynamic-stub', namespace: virtualNamespace };
        }
        return undefined;
      });

      // 9. Guard against verbs.ts dragging the full operations registry via ops/contract.ts (only MEMORY_VERBS_VERSION = 1 is read).
      build.onResolve({ filter: /\/verbs\.ts$/ }, () => ({
        path: 'verbs-version',
        namespace: virtualNamespace,
      }));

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
  const indexJs = rawBundle.startsWith('//') ? `${banner}${rawBundle}` : `${banner}${rawBundle}`;

  // Verify self-containment via Bun's JS import scanner.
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

  // Also ensure no dynamic require/import escapes to parent directories or native/wasm assets.
  const parentEscapePattern = /(?:from\s*['"]|import\s*\(\s*['"]|require\s*\(\s*['"])(?:\.\.\/|\.\.\\|bun:|bun['"]|[^'"]*\.(?:node|wasm)['"])/;
  if (parentEscapePattern.test(indexJs)) {
    throw new Error('Slim plugin index.js matched forbidden parent-dir, bun, .node, or .wasm import pattern');
  }

  // Ensure VERSION is not embedded in index.js so stamp-only releases never churn the bundle.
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

function writeDirectoryAtomic(outDir: string, files: Record<string, string>): void {
  mkdirSync(dirname(outDir), { recursive: true });
  const stageDir = mkdtempSync(join(tmpdir(), 'gbrain-slim-plugin-stage-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const dest = join(stageDir, rel);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, content, 'utf8');
    }
    // Remove stale files in outDir before copying fresh files so directory stays clean.
    if (existsSync(outDir)) {
      for (const existing of listDirFilesRecursive(outDir)) {
        if (!(existing in files)) {
          rmSync(join(outDir, existing), { force: true });
        }
      }
    }
    mkdirSync(outDir, { recursive: true });
    for (const [rel, content] of Object.entries(files)) {
      const dest = join(outDir, rel);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, content, 'utf8');
    }
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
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
