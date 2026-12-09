import { afterAll, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  buildSchemaPackResolverStub,
  buildSlimPluginFiles,
  GENERATED_BANNER,
  SLIM_PLUGIN_MAX_BYTES,
  SLIM_PLUGIN_MAX_FILES,
  SLIM_PLUGIN_REL_DIR,
  writeDirectoryAtomic,
} from '../scripts/generate-openclaw-context-engine-plugin.ts';
import {
  buildSlimPostgresPoolOptions,
  createEngine as createSlimPostgresEngine,
  resolveSlimPoolSize,
  resolveSlimRlsScopesValue,
  runWithSlimRlsScope,
  SlimPostgresContextEngine,
} from '../scripts/lib/openclaw-slim-postgres.ts';
import {
  materializedSnapshot,
  materializeSegmentedBody,
} from '../scripts/lib/openclaw-slim-segmented.ts';
import { stampOnly } from '../scripts/release-restamp.ts';
import {
  applyCheckpointPollResult,
  CHECKPOINT_DEFERRED_REPOLL_MS,
  CHECKPOINT_DEFERRED_WINDOW_MS,
  CHECKPOINT_POLL_LIMIT,
  markMemoDeferred,
  resetMemoForNewSegment,
  resolveCorpusDirValue,
  shouldPollCheckpointMemo,
  type CheckpointMemo,
} from '../src/core/context/checkpoint-policy.ts';
import { withEnv } from './helpers/with-env.ts';

const ROOT = join(import.meta.dir, '..');
const SLIM_DIR = join(ROOT, SLIM_PLUGIN_REL_DIR);
const SLIM_INDEX_PATH = 'plugins/gbrain-context-engine/index.js';
const SLIM_MANIFEST_PATH = 'plugins/gbrain-context-engine/openclaw.plugin.json';
const SLIM_PACKAGE_PATH = 'plugins/gbrain-context-engine/package.json';
const tempRoots: string[] = [];

afterAll(() => {
  for (const dir of tempRoots) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function listFilesRecursive(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full, base));
    else out.push(full.slice(base.length + 1).replace(/\\/g, '/'));
  }
  return out.sort();
}

describe('slim standalone plugins/gbrain-context-engine/ artifact', () => {
  it('stays under 1 MB and under 20 files with zero forbidden imports or embedded VERSION', () => {
    expect(existsSync(SLIM_DIR)).toBe(true);
    const files = listFilesRecursive(SLIM_DIR);
    expect(files).toEqual(['index.js', 'openclaw.plugin.json', 'package.json']);
    expect(files.length).toBeLessThan(SLIM_PLUGIN_MAX_FILES);

    const totalBytes = files.reduce((sum, rel) => sum + statSync(join(SLIM_DIR, rel)).size, 0);
    expect(totalBytes).toBeGreaterThan(50_000);
    expect(totalBytes).toBeLessThan(SLIM_PLUGIN_MAX_BYTES);

    const indexJs = readFileSync(join(ROOT, SLIM_INDEX_PATH), 'utf8');
    const scanned = new Bun.Transpiler({ loader: 'js' }).scanImports(indexJs);
    const specs = [...new Set(scanned.map((s) => s.path))].sort();
    for (const spec of specs) {
      expect(spec === 'bun' || spec.startsWith('bun:'), `forbidden bun import: ${spec}`).toBe(false);
      expect(spec.startsWith('..'), `forbidden parent-dir import: ${spec}`).toBe(false);
      expect(spec.endsWith('.node') || spec.endsWith('.wasm'), `forbidden binary import: ${spec}`).toBe(false);
      expect(spec.startsWith('openclaw/') || isBuiltin(spec), `unexpected external import: ${spec}`).toBe(true);
    }

    const repoVersion = readFileSync(join(ROOT, 'VERSION'), 'utf8').trim();
    expect(indexJs.includes(repoVersion)).toBe(false);
  });

  it('keeps slim openclaw.plugin.json and package.json synced with root openclaw.plugin.json', () => {
    const rootManifest = JSON.parse(readFileSync(join(ROOT, 'openclaw.plugin.json'), 'utf8'));
    const slimManifest = JSON.parse(readFileSync(join(ROOT, SLIM_MANIFEST_PATH), 'utf8'));
    const slimPkg = JSON.parse(readFileSync(join(ROOT, SLIM_PACKAGE_PATH), 'utf8'));

    expect(slimManifest.id).toBe(rootManifest.id);
    expect(slimManifest.version).toBe(rootManifest.version);
    expect(slimManifest.description).toBe(rootManifest.description);
    expect(slimManifest.kind).toBe('context-engine');
    expect(slimManifest.configSchema).toEqual(rootManifest.configSchema);
    expect(slimManifest.uiHints).toEqual(rootManifest.uiHints);
    expect(slimManifest.openclaw).toEqual(rootManifest.openclaw);
    expect(slimManifest.contracts).toEqual(rootManifest.contracts);

    // Bundle-only root fields must not bleed into the standalone context-engine manifest.
    expect(slimManifest.skills).toBeUndefined();
    expect(slimManifest.mcpServers).toBeUndefined();
    expect(slimManifest.shared_deps).toBeUndefined();
    expect(slimManifest.excluded_from_install).toBeUndefined();
    expect(slimManifest.family).toBeUndefined();

    expect(slimPkg.type).toBe('module');
    expect(slimPkg.openclaw?.extensions).toEqual(['./index.js']);
    expect(slimPkg.openclaw?.compat).toEqual(rootManifest.openclaw?.compat);
  });

  it('rebuilds deterministically and matches committed files byte-for-byte', async () => {
    const [first, second] = await Promise.all([buildSlimPluginFiles(), buildSlimPluginFiles()]);
    expect(Object.keys(first.files).sort()).toEqual(['index.js', 'openclaw.plugin.json', 'package.json']);
    for (const [name, content] of Object.entries(first.files)) {
      expect(second.files[name]).toBe(content);
      expect(readFileSync(join(SLIM_DIR, name), 'utf8')).toBe(content);
    }
  });

  it('loads and executes full context-engine lifecycle from an isolated temp capture dir under Node', () => {
    const isolated = makeTempDir('gbrain-slim-node-capture-');
    const runnerScript = join(isolated, 'verify-node.mjs');
    writeFileSync(
      runnerScript,
      `import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = ${JSON.stringify(isolated)};
const captureDir = join(root, 'plugin-captures', 'gbrain-context-engine');
const homeDir = join(root, 'home');
const workspace = join(root, 'workspace');
const disabledWorkspace = join(root, 'disabled-workspace');
const foldDir = join(root, 'folds');

const sessionFile = join(root, 'sess-fold.jsonl');
mkdirSync(join(workspace, 'ops'), { recursive: true });
mkdirSync(disabledWorkspace, { recursive: true });
mkdirSync(join(homeDir, '.gbrain'), { recursive: true });
writeFileSync(join(homeDir, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite' }));
writeFileSync(join(workspace, 'ops', 'tasks.md'), '## Today\\n- [ ] slim-capture-live-canary\\n');
writeFileSync(join(disabledWorkspace, '.gbrain-context-disabled'), '');
writeFileSync(
  sessionFile,
  [
    JSON.stringify({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'Remember durable-spool-canary from isolated capture.' }] } }),
    JSON.stringify({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'Noted durable-spool-canary.' }] } }),
  ].join('\\n') + '\\n',
);

const t0 = performance.now();
cpSync(${JSON.stringify(SLIM_DIR)}, captureDir, { recursive: true });
const copyMs = performance.now() - t0;

const t1 = performance.now();
const mod = await import(pathToFileURL(join(captureDir, 'index.js')).href);
const importMs = performance.now() - t1;

const plugin = mod.default;
const engines = new Map();
const hooks = new Map();
const tools = [];
plugin.register({
  pluginConfig: {
    workspaceDir: workspace,
    promptCacheMode: 'tail_ephemeral',
    contextFolding: true,
    contextFoldingMinChars: 120,
    contextFoldingKeepSteps: 1,
    contextFoldingDir: foldDir,
  },
  config: {
    plugins: {
      entries: {
        'gbrain-context-engine': {
          enabled: true,
          hooks: { allowModelRequest: true, allowConversationAccess: true },
        },
      },
    },
  },
  registerContextEngine(id, factory) { engines.set(id, factory); },
  on(name, fn) { hooks.set(name, fn); },
  registerTool(factory) { tools.push(factory); },
  logger: { info() {}, warn() {}, error() {}, debug() {} },
});

const engine = engines.get('gbrain-context-engine')({ workspaceDir: workspace });
const ownerSessionKey = 'agent:main:main';
const groupSessionKey = 'agent:main:telegram:group:-100123';

// 1. Owner assemble + tail_ephemeral before_model_request (including Anthropic trailing clear_at system block)
const ownerAssembled = await engine.assemble({
  sessionId: 'sess-owner',
  sessionKey: ownerSessionKey,
  turnId: 'turn-1',
  messages: [{ role: 'user', content: 'Check today tasks' }],
  tokenBudget: 8000,
});

const bmr = hooks.get('before_model_request');
const anthropicPayload = {
  model: 'claude-opus-5-5',
  system: [{ type: 'text', text: 'Frozen system', cache_control: { type: 'ephemeral' } }],
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'Check today tasks', cache_control: { type: 'ephemeral' } }] },
    { role: 'system', content: [{ type: 'text', text: 'OpenClaw runtime context' }], clear_at: 'next_user_message' },
  ],
};
const hookRes = await bmr(
  { runtime: 'embedded', provider: 'anthropic', model: 'claude-opus-5-5', payload: anthropicPayload, sessionKey: ownerSessionKey, sessionId: 'sess-owner' },
  { sessionKey: ownerSessionKey, sessionId: 'sess-owner', workspaceDir: workspace },
);

// 2. Non-owner shared group must fail closed (no owner injection, compact skipped as non_owner_session)
const groupAssembled = await engine.assemble({
  sessionId: 'sess-group',
  sessionKey: groupSessionKey,
  turnId: 'turn-g1',
  messages: [{ role: 'user', content: 'Hi group' }],
  tokenBudget: 8000,
});
const groupCompact = await engine.compact({
  sessionId: 'sess-group',
  sessionKey: groupSessionKey,
  messages: [{ role: 'user', content: 'Hi group' }, { role: 'assistant', content: 'Hello' }],
  tokenBudget: 8000,
  currentTokenCount: 100,
});

// 3. Context folding + unfold tool parity
const hugeToolOutput = 'alpha-marker\\n' + 'line-content-'.repeat(40) + '\\nomega-marker';
const foldMessages = [
  { role: 'user', content: 'Run check 1' },
  { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'read_log', input: {} }] },
  { role: 'toolResult', toolCallId: 't1', toolName: 'read_log', content: hugeToolOutput },
  { role: 'user', content: 'Run check 2' },
  { role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'read_log', input: {} }] },
  { role: 'toolResult', toolCallId: 't2', toolName: 'read_log', content: 'recent-small-result' },
];
const foldedAssemble = await engine.assemble({
  sessionId: 'sess-fold',
  sessionKey: ownerSessionKey,
  messages: foldMessages,
  tokenBudget: 8000,
});
const compactFold = await engine.compact({
  sessionId: 'sess-fold',
  sessionKey: ownerSessionKey,
  sessionFile,
  messages: foldMessages,
  tokenBudget: 300,
  currentTokenCount: 280,
});
const postCompactAssemble = await engine.assemble({
  sessionId: 'sess-fold',
  sessionKey: ownerSessionKey,
  messages: foldMessages,
  tokenBudget: 300,
});
const unfoldTool = tools[0]({ sessionId: 'sess-fold', sessionKey: ownerSessionKey, workspaceDir: workspace });
const unfolded = await unfoldTool.execute('call-1', { id: 'f1' });

// 4. Disabled workspace sentinel returns zero-IPC pass-through
const disabledEngine = engines.get('gbrain-context-engine')({ workspaceDir: disabledWorkspace });
const disabledCompact = await disabledEngine.compact({ sessionId: 's-dis', messages: [] });

// 5. Durable spooling verification (corpus dir populated by owner compact)
const corpusRoot = join(homeDir, '.gbrain', 'transcripts', 'corpus');
const spooledFiles = existsSync(corpusRoot)
  ? readdirSync(corpusRoot, { recursive: true }).map(String).filter((f) => f.endsWith('.txt'))
  : [];

console.log(JSON.stringify({
  copyMs: +copyMs.toFixed(2),
  importMs: +importMs.toFixed(2),
  pluginId: plugin.id,
  engineIds: [...engines.keys()],
  hookNames: [...hooks.keys()],
  unfoldToolName: unfoldTool.name,
  ownerHasFrozenSystem: typeof ownerAssembled.systemPromptAddition === 'string' || ownerAssembled.systemPromptAddition === undefined,
  hookApplied: Boolean(hookRes?.payload),
  hookLastRole: hookRes?.payload?.messages?.at(-1)?.role ?? null,
  hookSerialized: JSON.stringify(hookRes?.payload?.messages ?? []),
  groupSystemPrompt: groupAssembled.systemPromptAddition ?? null,
  groupCheckpointReason: groupCompact?.result?.gbrain_checkpoint?.reason ?? null,
  foldedCount: postCompactAssemble.messages.length,
  foldedHasNote: JSON.stringify(postCompactAssemble.messages).includes('f1'),
  compactFoldPath: compactFold?.result?.gbrain_fold?.path ?? null,
  unfoldText: JSON.stringify(unfolded),
  disabledReason: disabledCompact?.reason ?? null,
  compactCheckpoint: compactFold?.result?.gbrain_checkpoint ?? null,
  spooledCount: spooledFiles.length,
  spooledBody: spooledFiles.length ? readFileSync(join(corpusRoot, spooledFiles[0]), 'utf8') : '',
}));
`,
      'utf8',
    );

    const raw = execFileSync('node', [runnerScript], {
      cwd: isolated,
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: join(isolated, 'home'),
        GBRAIN_HOME: join(isolated, 'home'),
        GBRAIN_DATABASE_URL: '',
        DATABASE_URL: '',
      },
    });
    const out = JSON.parse(raw.trim());

    // gstack-timing-ok: GST-5882 slim plugin capture copy budget (<200ms vs 22-25s monorepo root)
    expect(out.copyMs).toBeLessThan(200);
    // gstack-timing-ok: GST-5882 cold isolated capture + Node import ceiling (<2s in CI)
    expect(out.copyMs + out.importMs).toBeLessThan(2000);
    expect(out.pluginId).toBe('gbrain-context-engine');
    expect(out.engineIds).toEqual(['gbrain-context', 'gbrain-context-engine']);
    expect(out.hookNames).toEqual(['before_prompt_build', 'before_model_request']);
    expect(out.unfoldToolName).toBe('unfold');
    expect(out.hookApplied).toBe(true);
    // Trailing Anthropic system(clear_at) message remains last; live context inserted cleanly into user message before it.
    expect(out.hookLastRole).toBe('system');
    expect(out.hookSerialized).toContain('slim-capture-live-canary');
    // Shared group fails closed.
    expect(out.groupSystemPrompt).toBeNull();
    expect(out.groupCheckpointReason).toBe('non_owner_session');
    // Context folding + unfold works from isolated capture dir.
    expect(out.compactFoldPath).toBe('fold');
    expect(out.unfoldText).toContain('alpha-marker');
    expect(out.unfoldText).toContain('omega-marker');
    // Disabled sentinel opts out cleanly.
    expect(out.disabledReason).toBe('gbrain_context_disabled');
    // Owner compact spools durably to corpus dir (status=banked, never skipped/error).
    expect(out.compactCheckpoint?.status).toBe('banked');
    expect(out.spooledCount).toBeGreaterThanOrEqual(1);
    expect(out.spooledBody).toContain('durable-spool-canary');
  });

  it('loads cleanly from an isolated temp capture dir under Bun as well', async () => {
    const isolated = makeTempDir('gbrain-slim-bun-capture-');
    const captureDir = join(isolated, 'gbrain-context-engine');
    cpSync(SLIM_DIR, captureDir, { recursive: true });
    const mod = await import(pathToFileURL(join(captureDir, 'index.js')).href);
    expect(mod.default?.id).toBe('gbrain-context-engine');
    expect(typeof mod.default?.register).toBe('function');
  });

  it('slim Direct Postgres adapter exposes every BrainEngine method called in the compiled bundle', async () => {
    await expect(createSlimPostgresEngine({ engine: 'pglite' } as never)).rejects.toThrow(
      /only supports direct postgres engines/i,
    );

    // #427 DB-routing hygiene: missing config.database_url MUST reject on connect() even when process.env.DATABASE_URL is set.
    await withEnv({ DATABASE_URL: 'postgresql://unwanted-env-fallback:5432/wrongdb' }, async () => {
      const noUrlEngine = await createSlimPostgresEngine({ engine: 'postgres' } as never);
      await expect(noUrlEngine.connect({ engine: 'postgres' } as never)).rejects.toThrow(
        /requires database_url/i,
      );
    });

    const engine = await createSlimPostgresEngine({ engine: 'postgres', database_url: 'postgresql://localhost/test' });
    expect(engine.kind).toBe('postgres');

    // Unconnected executeRaw fails cleanly; unconnected disconnect() is a safe no-op.
    await expect(engine.executeRaw('SELECT 1')).rejects.toThrow(/not connected/i);
    await expect(engine.disconnect()).resolves.toBeUndefined();

    // Scan every BrainEngine method declared in src/core/engine.ts that appears in the compiled index.js bundle.
    const indexJs = readFileSync(join(ROOT, SLIM_INDEX_PATH), 'utf8');
    // test-reads-source-ok[structural]: enumerates BrainEngine interface method names to verify every call in the compiled bundle exists on SlimPostgresContextEngine
    const engineIface = readFileSync(join(ROOT, 'src/core/engine.ts'), 'utf8');
    const ifaceMethods = [...new Set([...engineIface.matchAll(/^  ([a-zA-Z0-9_]+)\(/gm)].map((m) => m[1]!))].sort();
    const protoMethods = new Set(Object.getOwnPropertyNames(SlimPostgresContextEngine.prototype));

    const missingInBundle: string[] = [];
    for (const name of ifaceMethods) {
      if (
        indexJs.includes(`.${name}(`)
        || indexJs.includes(`?.${name}(`)
        || indexJs.includes(`.${name}?.`)
      ) {
        if (!protoMethods.has(name)) missingInBundle.push(name);
      }
    }
    expect(missingInBundle).toEqual([]);

    // Explicit floor of critical hot-path methods including batch snapshots & segmented reads.
    for (const method of [
      'connect',
      'disconnect',
      'executeRaw',
      'getConfig',
      'getConfigValues',
      'getAllConfig',
      'listConfigKeys',
      'readStoredConfigValue',
      'readPersistenceBrainId',
      'listSourceRecords',
      'listLocalPathSources',
      'listSourceRoutingRows',
      'listActiveSourceConfigs',
      'readSourceRow',
      'getSource',
      'countDefaultSourceSplit',
      'listAllSources',
      'readReflexLiveKeys',
      'readReflexPages',
      'readPageTrustRows',
      'readRowTrustRows',
      'listHeldFenceCells',
      'readFenceOverlayRows',
      'resolveAliases',
      'readPageSnapshot',
      'readPageSnapshotsBatch',
      'readManifest',
      'readSegmentTexts',
      'readSegmentedVersionBodyBytes',
      'getPage',
    ] as const) {
      expect(typeof (engine as unknown as Record<string, unknown>)[method], `missing method ${method}`).toBe('function');
    }
  });

  it('buildSlimPostgresPoolOptions configures transaction-pooler pipeline, in-flight watchdog, and session timeouts', () => {
    const cleanEnv: Record<string, string | undefined> = {};
    const direct = buildSlimPostgresPoolOptions('postgresql://db.example.com:5432/gbrain', cleanEnv);
    expect(direct.max).toBe(4);
    expect(direct.prepare).toBeUndefined();
    expect(direct.max_pipeline).toBeUndefined();
    expect(direct.inflight_timeout as number).toBeGreaterThan(0);
    expect(direct.inflight_max as number).toBeGreaterThan(0);
    expect(direct.inflight_grace as number).toBeGreaterThan(0);
    expect((direct.connection as Record<string, unknown>).statement_timeout).toBe('5min');
    expect((direct.connection as Record<string, unknown>).idle_in_transaction_session_timeout).toBe('5min');
    expect((direct.connection as Record<string, unknown>).application_name).toBe('gbrain-openclaw-plugin');
    expect(typeof direct.onnotice).toBe('function');
    expect((direct.types as Record<string, unknown>).bigint).toBeDefined();

    // Honor GBRAIN_POOL_SIZE when configured by operator (default 4).
    expect(resolveSlimPoolSize(cleanEnv)).toBe(4);
    expect(resolveSlimPoolSize({ GBRAIN_POOL_SIZE: '2' })).toBe(2);
    expect(resolveSlimPoolSize({ GBRAIN_POOL_SIZE: '1' })).toBe(1);
    const capped = buildSlimPostgresPoolOptions('postgresql://db.example.com:5432/gbrain', { GBRAIN_POOL_SIZE: '2' });
    expect(capped.max).toBe(2);

    // Supabase transaction pooler (:6543) MUST disable prepared statements + implicit pipelining (#6543) while capping tx batches.
    const pooler = buildSlimPostgresPoolOptions('postgresql://aws-0-us-west-2.pooler.supabase.com:6543/postgres', {
      GBRAIN_STATEMENT_TIMEOUT: '30s',
    });
    expect(pooler.prepare).toBe(false);
    expect(pooler.max_pipeline).toBe(0);
    expect(pooler.transaction_pipeline).toBe(100);
    expect(pooler.inflight_timeout).toBe(60);
    expect((pooler.connection as Record<string, unknown>).statement_timeout).toBe('30s');

    // Slim bundle keeps Rung 3 sweep_deferred handoff and bundled schema-pack entity types.
    const indexJs = readFileSync(join(ROOT, SLIM_INDEX_PATH), 'utf8');
    expect(indexJs).toContain('sweep_deferred');
    expect(indexJs).toContain('gbrain-base');
  });

  it('runWithSlimRlsScope binds app.scopes inside a READ ONLY transaction when GBRAIN_RLS_SCOPE_BINDING is enabled', async () => {
    expect(resolveSlimRlsScopesValue(['source-a', 'source-b'], 'ignored')).toBe('source-a,source-b');
    expect(resolveSlimRlsScopesValue(undefined, 'source-a')).toBe('source-a');
    expect(resolveSlimRlsScopesValue(undefined, undefined)).toBe('*');

    const calls: Array<{ mode: string; query: string; params?: unknown[] }> = [];
    const fakeSql = {
      async unsafe(query: string, params?: unknown[]) {
        calls.push({ mode: 'pool', query, params });
        return [{ ok: 1 }];
      },
      async begin<T>(options: string, cb: (tx: { unsafe: (q: string, p?: unknown[]) => Promise<Iterable<unknown>> }) => Promise<T>): Promise<T> {
        const tx = {
          async unsafe(query: string, params?: unknown[]) {
            calls.push({ mode: `tx:${options}`, query, params });
            return [{ ok: 1 }];
          },
        };
        return cb(tx);
      },
    };

    // Flag off: pure pool pass-through (zero extra transactions).
    await withEnv({ GBRAIN_RLS_SCOPE_BINDING: undefined }, async () => {
      calls.length = 0;
      const rows = await runWithSlimRlsScope(fakeSql, ['source-a'], undefined, (exec) => exec('SELECT 1'));
      expect(rows).toEqual([{ ok: 1 }]);
      expect(calls).toEqual([{ mode: 'pool', query: 'SELECT 1', params: [] }]);
    });

    // Flag on: READ ONLY transaction sets transaction-local app.scopes before snapshot query.
    await withEnv({ GBRAIN_RLS_SCOPE_BINDING: '1' }, async () => {
      calls.length = 0;
      const rows = await runWithSlimRlsScope(fakeSql, ['source-a', 'source-b'], undefined, (exec) => exec('SELECT id FROM pages WHERE slug = $1', ['alice-example']));
      expect(rows).toEqual([{ ok: 1 }]);
      expect(calls).toEqual([
        { mode: 'tx:read only', query: "SELECT set_config('app.scopes', $1, true)", params: ['source-a,source-b'] },
        { mode: 'tx:read only', query: 'SELECT id FROM pages WHERE slug = $1', params: ['alice-example'] },
      ]);
    });
  });

  it('Direct Postgres compact() returns banked/sweep_deferred quickly even when DB is unreachable and honors DB corpus dir precedence', async () => {
    // DB override beats file config and default (matching src/core/sweep.ts:746).
    expect(resolveCorpusDirValue('/db/corpus', '/file/corpus', '/default/corpus', (p) => p.startsWith('/'))).toBe('/db/corpus');
    expect(resolveCorpusDirValue(null, '/file/corpus', '/default/corpus', (p) => p.startsWith('/'))).toBe('/file/corpus');
    expect(resolveCorpusDirValue(null, null, '/default/corpus', (p) => p.startsWith('/'))).toBe('/default/corpus');
    expect(CHECKPOINT_DEFERRED_REPOLL_MS).toBeGreaterThan(0);
    expect(CHECKPOINT_DEFERRED_WINDOW_MS).toBeGreaterThan(CHECKPOINT_DEFERRED_REPOLL_MS);

    // Deferred sweep checkpoints stay eligible for bounded time-based re-poll past CHECKPOINT_POLL_LIMIT.
    const memo: CheckpointMemo = { links: [], polls: 0, expectSeg: null, settled: false };
    resetMemoForNewSegment(memo, 'seg-new');
    markMemoDeferred(memo, 1_000_000);
    for (let i = 0; i < CHECKPOINT_POLL_LIMIT; i += 1) {
      expect(shouldPollCheckpointMemo(memo, 1_000_000 + i * 1000)).toBe(true);
      applyCheckpointPollResult(memo, [{ slug: 'old', title: 'Old', seg: 'seg-old' }], 1_000_000 + i * 1000);
    }
    expect(memo.settled).toBe(false);
    // Immediate next turn (< 60s) skips polling; after 60s re-polls and settles when sweep publishes seg-new.
    expect(shouldPollCheckpointMemo(memo, 1_000_000 + 10_000)).toBe(false);
    expect(shouldPollCheckpointMemo(memo, 1_000_000 + CHECKPOINT_DEFERRED_REPOLL_MS + 10_000)).toBe(true);
    applyCheckpointPollResult(memo, [{ slug: 'new', title: 'New', seg: 'seg-new' }], 1_000_000 + CHECKPOINT_DEFERRED_REPOLL_MS + 10_000);
    expect(memo.settled).toBe(true);
    expect(memo.deferred).toBe(false);

    // Run isolated Node compact() against an unreachable Direct Postgres URL:
    // deferInlineExtraction must trigger BEFORE opening PG for inline harvest so compact() banks fast.
    const isolated = makeTempDir('gbrain-slim-pg-defer-');
    const captureDir = join(isolated, 'capture');
    const homeDir = join(isolated, 'home');
    const workspace = join(isolated, 'workspace');
    const sessionFile = join(isolated, 'sess-pg.jsonl');
    cpSync(SLIM_DIR, captureDir, { recursive: true });
    mkdirSync(join(homeDir, '.gbrain'), { recursive: true });
    mkdirSync(workspace, { recursive: true });
    writeFileSync(
      join(homeDir, '.gbrain', 'config.json'),
      JSON.stringify({ engine: 'postgres', database_url: 'postgresql://127.0.0.1:1/unreachable' }),
    );
    writeFileSync(
      sessionFile,
      [
        JSON.stringify({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'Remember pg-defer-canary.' }] } }),
        JSON.stringify({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'Noted pg-defer-canary.' }] } }),
      ].join('\n') + '\n',
    );
    const runner = join(isolated, 'pg-defer.mjs');
    writeFileSync(
      runner,
      [
        "import { existsSync, readdirSync } from 'node:fs';",
        "import { join } from 'node:path';",
        "import { pathToFileURL } from 'node:url';",
        `const mod = await import(pathToFileURL(${JSON.stringify(join(captureDir, 'index.js'))}).href);`,
        "const engines = new Map();",
        "mod.default.register({",
        `  pluginConfig: { workspaceDir: ${JSON.stringify(workspace)} },`,
        "  config: {},",
        "  registerContextEngine(id, f) { engines.set(id, f); },",
        "  on() {},",
        "  registerTool() {},",
        "  logger: { info() {}, warn() {}, error() {}, debug() {} },",
        "});",
        `const engine = engines.get('gbrain-context-engine')({ workspaceDir: ${JSON.stringify(workspace)} });`,
        "const t0 = performance.now();",
        "const res = await engine.compact({",
        "  sessionId: 'sess-pg-defer',",
        "  sessionKey: 'agent:main:main',",
        `  sessionFile: ${JSON.stringify(sessionFile)},`,
        "  messages: [{ role: 'user', content: 'Remember pg-defer-canary.' }],",
        "  tokenBudget: 1000,",
        "  currentTokenCount: 900,",
        "});",
        "const elapsedMs = performance.now() - t0;",
        `const corpusDir = join(${JSON.stringify(homeDir)}, '.gbrain', 'transcripts', 'corpus');`,
        "const spooled = existsSync(corpusDir) ? readdirSync(corpusDir, { recursive: true }).map(String).filter((f) => f.endsWith('.txt')) : [];",
        "console.log(JSON.stringify({ elapsedMs: +elapsedMs.toFixed(1), checkpoint: res?.result?.gbrain_checkpoint ?? null, spooledCount: spooled.length }));",
      ].join('\n'),
    );
    const raw = execFileSync('node', [runner], {
      cwd: isolated,
      encoding: 'utf8',
      env: { ...process.env, HOME: homeDir, GBRAIN_HOME: homeDir },
    });
    const out = JSON.parse(raw.trim());
    expect(out.checkpoint).toEqual({ status: 'banked', reason: 'sweep_deferred' });
    expect(out.spooledCount).toBeGreaterThanOrEqual(1);
    // gstack-timing-ok: GST-5882 unreachable-DB compact must return sweep_deferred well under 8s compact budget
    expect(out.elapsedMs).toBeLessThan(3000);
  });

  it('bundled schema-pack resolver honors GBRAIN_SCHEMA_PACK precedence, dotted pack names, and borrow_from', async () => {
    const tempHome = makeTempDir('gbrain-slim-pack-');
    const dottedName = 'acme.custom.pack.v2.' + 'x'.repeat(55);
    const packDir = join(tempHome, '.gbrain', 'schema-packs', dottedName);
    mkdirSync(packDir, { recursive: true });
    writeFileSync(
      join(packDir, 'pack.json'),
      JSON.stringify({
        name: dottedName,
        extends: 'base-donor',
        borrow_from: [
          { pack: 'extra-donor', types: ['deal', 'inherited_only'] },
          { pack: 'links-only-donor' },
          { pack: 'empty-types-donor', types: [] },
        ],
        page_types: [{ name: 'custom_entity', primitive: 'entity', aliases: ['ce'] }],
      }),
    );

    const stubCode = buildSchemaPackResolverStub({
      'base-donor': { name: 'base-donor', extends: null, page_types: [{ name: 'person', primitive: 'entity' }] },
      'donor-parent': { name: 'donor-parent', extends: null, page_types: [{ name: 'inherited_only', primitive: 'entity' }] },
      'extra-donor': { name: 'extra-donor', extends: 'donor-parent', page_types: [{ name: 'deal', primitive: 'entity' }, { name: 'ignored_type', primitive: 'note' }] },
      'links-only-donor': { name: 'links-only-donor', extends: null, page_types: [{ name: 'must_not_borrow_links_only', primitive: 'entity' }] },
      'empty-types-donor': { name: 'empty-types-donor', extends: null, page_types: [{ name: 'must_not_borrow_empty', primitive: 'entity' }] },
    });
    const jsYamlEntry = join(ROOT, 'node_modules/js-yaml/dist/js-yaml.mjs');
    const stubFile = join(tempHome, 'resolver.mjs');
    writeFileSync(stubFile, stubCode.replace('from "js-yaml"', `from ${JSON.stringify(jsYamlEntry)}`), 'utf8');
    const mod = await import(pathToFileURL(stubFile).href);

    await withEnv({ HOME: tempHome, GBRAIN_HOME: tempHome, GBRAIN_SCHEMA_PACK: dottedName }, async () => {
      const fakeEngine = { async getConfig() { return 'base-donor'; } };
      const resolved = await mod.loadActivePackForEngine(fakeEngine, { sourceId: 'src-a' });
      expect(resolved.manifest.name).toBe(dottedName);
      const names = resolved.manifest.page_types.map((pt: { name: string }) => pt.name).sort();
      expect(names).toEqual(['custom_entity', 'deal', 'person']);
    });

    // Traversal name must be rejected cleanly.
    await withEnv({ HOME: tempHome, GBRAIN_HOME: tempHome, GBRAIN_SCHEMA_PACK: '../escape' }, async () => {
      const resolved = await mod.loadActivePackForEngine({ async getConfig() { return null; } }, {});
      expect(resolved.manifest.page_types).toEqual([]);
    });
  });

  it('docs/mcp/OPENCLAW.md documents gbrain sweep --once and .gitattributes keeps index.js scannable by gitleaks', () => {
    const doc = readFileSync(join(ROOT, 'docs/mcp/OPENCLAW.md'), 'utf8');
    expect(doc).toContain('gbrain sweep --once');
    expect(doc).not.toMatch(/scheduled `gbrain sweep`(?! --once)/);

    const gitattrs = readFileSync(join(ROOT, '.gitattributes'), 'utf8');
    const line = gitattrs.split('\n').find((l) => l.startsWith('plugins/gbrain-context-engine/index.js '));
    expect(line).toBeDefined();
    expect(line).toContain('-merge');
    expect(line).toContain('linguist-generated=true');
    expect(line).not.toContain('-diff');
  });

  it('slim segmented body materializer reconstructs plain and withdrawn segmented core pages without tripping throwing getters', async () => {
    const seg1 = new TextEncoder().encode('First part of core truth.\n');
    const seg2 = new TextEncoder().encode('Second part of core truth.');
    const segTl = new TextEncoder().encode('2026-12-08: milestone');
    const sha1 = new Uint8Array(32).fill(1);
    const sha2 = new Uint8Array(32).fill(2);
    const sha3 = new Uint8Array(32).fill(3);
    const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

    const fakeEngine = {
      kind: 'postgres',
      async readSegmentedPageHead() {
        return undefined;
      },
      async readManifest() {
        return [
          { pageId: 42, bodyGeneration: 3, region: 'truth', seq: 0, byteOffset: 0, byteLen: seg1.byteLength, sha256: sha1, kind: 'text', heading: null, anchor: null },
          { pageId: 42, bodyGeneration: 3, region: 'truth', seq: 1, byteOffset: seg1.byteLength, byteLen: seg2.byteLength, sha256: sha2, kind: 'text', heading: null, anchor: null },
          { pageId: 42, bodyGeneration: 3, region: 'timeline', seq: 0, byteOffset: 0, byteLen: segTl.byteLength, sha256: sha3, kind: 'text', heading: null, anchor: null },
        ];
      },
      async readSegmentTexts(_sourceId: string, hashes: readonly Uint8Array[]) {
        const map = new Map<string, Uint8Array>();
        const all = new Map<string, Uint8Array>([
          [hex(sha1), seg1],
          [hex(sha2), seg2],
          [hex(sha3), segTl],
        ]);
        for (const h of hashes) {
          const v = all.get(hex(h));
          if (v) map.set(hex(h), v);
        }
        return map;
      },
      async executeRaw() {
        return [];
      },
    } as never;

    const totalBytes = seg1.byteLength + seg2.byteLength + segTl.byteLength;
    const plain = await materializeSegmentedBody(fakeEngine, 42, 'default', { generation: 3, bodyBytes: totalBytes });
    expect(plain.compiled_truth).toBe('First part of core truth.\nSecond part of core truth.');
    expect(plain.timeline).toBe('2026-12-08: milestone');

    // Simulate a real unread segmented Page with throwing getters (like rowToPage creates) — spread would throw!
    const unreadPage: Record<string, unknown> = {
      id: 42,
      slug: 'core-profile',
      source_id: 'default',
      title: 'Core Profile',
      body_storage: 'segmented',
      body_bytes: totalBytes,
    };
    Object.defineProperty(unreadPage, 'compiled_truth', {
      enumerable: true,
      configurable: true,
      get() { throw new Error('page_body_segmented getter tripped'); },
    });
    Object.defineProperty(unreadPage, 'timeline', {
      enumerable: true,
      configurable: true,
      get() { throw new Error('page_body_segmented getter tripped'); },
    });

    const snap = await materializedSnapshot(fakeEngine, {
      page: unreadPage as never,
      bodyGeneration: 3,
      withdrawals: [],
      globalPurges: null,
    } as never);
    expect(snap?.page.compiled_truth).toBe('First part of core truth.\nSecond part of core truth.');
    expect(snap?.page.timeline).toBe('2026-12-08: milestone');
  });

  it('Part6 typed slim reads preserve Postgres member SQL, parameters, rows, misses and errors', async () => {
    const { PostgresEngine } = await import('../src/core/postgres-engine.ts');
    const cases = [
      { method: 'readGuestMarks' as const, args: [[42, 7, 42]] as const, rows: [
        { page_id: 42, sender_label: 'First', group_slug: 'team', audience_member: 'reader', saved_at: '2026-12-08', writer_kind: 'oauth_client', writer_id: 'broker', promoted: true },
        { page_id: 7, sender_label: 'Second', group_slug: 'team', audience_member: 'reader', saved_at: new Date('2026-12-08T00:00:00Z'), writer_kind: 'oauth_client', writer_id: 'broker', promoted: false },
      ] },
      { method: 'readSyncDispatchRow' as const, args: ['source-a'] as const, rows: [
        { id: 'source-a', archived: false, config: { role: 'primary' }, incarnation: '123', local_path: '/workspace', claimed: true, company_receipt: true, modes: [true] },
      ] },
      { method: 'readSegmentedPageHead' as const, args: [42] as const, rows: [
        { id: '42', source_id: 'source-a', slug: 'core-profile', body_storage: 'segmented', body_generation: '3', body_bytes: '9007199254740993', body_lines: '12', truth_bytes: '9007199254740992', body_flags: { truth: true }, segmenter_version: 1, revision: '8' },
      ] },
    ];
    for (const c of cases) {
      for (const mode of ['rows', 'miss', 'error'] as const) {
        const rows = mode === 'miss' ? [] : c.rows;
        const failure = new Error(`typed-slim-${c.method}`);
        const traces: Array<Array<{ sql: string; params: unknown[] | undefined }>> = [];
        for (const engine of [new PostgresEngine(), new SlimPostgresContextEngine()]) {
          const trace: Array<{ sql: string; params: unknown[] | undefined }> = [];
          traces.push(trace);
          engine.executeRaw = async <R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<R[]> => {
            trace.push({ sql, params });
            if (mode === 'error') throw failure;
            return rows as R[];
          };
          const invoke = () => (engine[c.method] as (...args: unknown[]) => Promise<unknown>).apply(engine, [...c.args]);
          if (mode === 'error') await expect(invoke()).rejects.toBe(failure);
          else expect(await invoke()).toEqual(c.method === 'readGuestMarks' ? rows : rows[0]);
          expect(trace.length).toBe(1);
        }
        expect(traces[1]).toEqual(traces[0]);
        expect(traces[0]![0]!.sql.length).toBeGreaterThan(0);
      }
    }
  });

  it('writeDirectoryAtomic verifies plugin ownership by content, cleans stale temp files, and refuses unrelated JS packages', () => {
    const foreignDir = makeTempDir('gbrain-slim-foreign-');
    writeFileSync(join(foreignDir, 'README.md'), 'keep me safe\n', 'utf8');
    expect(() => writeDirectoryAtomic(foreignDir, { 'index.js': `${GENERATED_BANNER}\n`, 'openclaw.plugin.json': '{"id":"gbrain-context-engine"}', 'package.json': '{}' }))
      .toThrow(/unrelated entries/i);
    expect(readFileSync(join(foreignDir, 'README.md'), 'utf8')).toBe('keep me safe\n');

    // Unrelated JS package containing ONLY package.json + index.js (no openclaw.plugin.json) MUST be refused.
    const unrelatedJsDir = makeTempDir('gbrain-slim-unrelated-js-');
    writeFileSync(join(unrelatedJsDir, 'package.json'), '{"name":"unrelated-app"}\n', 'utf8');
    writeFileSync(join(unrelatedJsDir, 'index.js'), 'console.log("do not overwrite");\n', 'utf8');
    expect(() => writeDirectoryAtomic(unrelatedJsDir, { 'index.js': `${GENERATED_BANNER}\n`, 'openclaw.plugin.json': '{"id":"gbrain-context-engine"}', 'package.json': '{}' }))
      .toThrow(/missing openclaw\.plugin\.json/i);
    expect(readFileSync(join(unrelatedJsDir, 'index.js'), 'utf8')).toBe('console.log("do not overwrite");\n');

    // Directory with wrong manifest id or non-generated index.js MUST also be refused.
    const wrongIdDir = makeTempDir('gbrain-slim-wrong-id-');
    writeFileSync(join(wrongIdDir, 'openclaw.plugin.json'), '{"id":"other-plugin"}\n', 'utf8');
    expect(() => writeDirectoryAtomic(wrongIdDir, { 'index.js': `${GENERATED_BANNER}\n`, 'openclaw.plugin.json': '{"id":"gbrain-context-engine"}', 'package.json': '{}' }))
      .toThrow(/expected "gbrain-context-engine"/i);

    const handEditedIndexDir = makeTempDir('gbrain-slim-hand-index-');
    writeFileSync(join(handEditedIndexDir, 'openclaw.plugin.json'), '{"id":"gbrain-context-engine"}\n', 'utf8');
    writeFileSync(join(handEditedIndexDir, 'index.js'), '// custom hand-written file\n', 'utf8');
    expect(() => writeDirectoryAtomic(handEditedIndexDir, { 'index.js': `${GENERATED_BANNER}\n`, 'openclaw.plugin.json': '{"id":"gbrain-context-engine"}', 'package.json': '{}' }))
      .toThrow(/generator banner/i);

    // Valid empty dir -> populated -> stale crashed temp file left behind -> cleanly removed and updated.
    const cleanDir = makeTempDir('gbrain-slim-atomic-');
    writeDirectoryAtomic(cleanDir, {
      'index.js': `${GENERATED_BANNER}\n// v1\n`,
      'openclaw.plugin.json': '{"id":"gbrain-context-engine"}\n',
      'package.json': '{"name":"gbrain-context-engine"}\n',
    });
    writeFileSync(join(cleanDir, '.index.js.99999.1700000000000.tmp'), 'partial', 'utf8');
    writeDirectoryAtomic(cleanDir, {
      'index.js': `${GENERATED_BANNER}\n// v2\n`,
      'openclaw.plugin.json': '{"id":"gbrain-context-engine"}\n',
      'package.json': '{"name":"gbrain-context-engine"}\n',
    });
    expect(readdirSync(cleanDir).sort()).toEqual(['index.js', 'openclaw.plugin.json', 'package.json']);
    expect(readFileSync(join(cleanDir, 'index.js'), 'utf8')).toBe(`${GENERATED_BANNER}\n// v2\n`);
  });

  it('release-restamp --stamp-only syncs slim openclaw.plugin.json version without touching index.js', () => {
    const dir = makeTempDir('gbrain-slim-stamp-');
    const curVer = '0.60.822.0';
    const nextVer = '0.60.823.0';
    const put = (rel: string, content: string) => {
      const full = join(dir, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content, 'utf8');
    };
    put('VERSION', `${curVer}\n`);
    put('package.json', JSON.stringify({ name: 'gbrain', version: curVer }, null, 2) + '\n');
    put('openclaw.plugin.json', JSON.stringify({ id: 'gbrain-context-engine', version: curVer }, null, 2) + '\n');
    put('.codex-plugin/plugin.json', JSON.stringify({ name: 'gbrain', version: curVer }, null, 2) + '\n');
    put('.claude-plugin/plugin.json', JSON.stringify({ name: 'gbrain', version: curVer }, null, 2) + '\n');
    put('BOOTSTRAP_FOR_AGENTS.md', `<!-- gbrain-runbook-stamp: ${curVer} -->\n# Bootstrap\n`);

    cpSync(SLIM_DIR, join(dir, SLIM_PLUGIN_REL_DIR), { recursive: true });
    // Pin slim manifest version to curVer for the fixture regardless of current repo VERSION.
    const slimManifestPath = join(dir, SLIM_PLUGIN_REL_DIR, 'openclaw.plugin.json');
    const slimManifest = JSON.parse(readFileSync(slimManifestPath, 'utf8'));
    slimManifest.version = curVer;
    writeFileSync(slimManifestPath, JSON.stringify(slimManifest, null, 2) + '\n', 'utf8');
    const indexBefore = readFileSync(join(dir, SLIM_PLUGIN_REL_DIR, 'index.js'), 'utf8');

    const written = stampOnly(dir, nextVer);
    expect(written).toContain(`${SLIM_PLUGIN_REL_DIR}/openclaw.plugin.json`);
    expect(written).not.toContain(`${SLIM_PLUGIN_REL_DIR}/index.js`);
    expect(JSON.parse(readFileSync(slimManifestPath, 'utf8')).version).toBe(nextVer);
    expect(readFileSync(join(dir, SLIM_PLUGIN_REL_DIR, 'index.js'), 'utf8')).toBe(indexBefore);
  });
});
