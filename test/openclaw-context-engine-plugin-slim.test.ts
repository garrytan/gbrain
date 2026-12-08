import { afterAll, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  buildSlimPluginFiles,
  SLIM_PLUGIN_MAX_BYTES,
  SLIM_PLUGIN_MAX_FILES,
  SLIM_PLUGIN_REL_DIR,
} from '../scripts/generate-openclaw-context-engine-plugin.ts';
import { createEngine as createSlimPostgresEngine } from '../scripts/lib/openclaw-slim-postgres.ts';
import { stampOnly } from '../scripts/release-restamp.ts';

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

  it('slim Direct Postgres adapter exposes every read/query method used by the OpenClaw hot path', async () => {
    await expect(createSlimPostgresEngine({ engine: 'pglite' } as never)).rejects.toThrow(
      /only supports direct postgres engines/i,
    );
    const engine = await createSlimPostgresEngine({ engine: 'postgres', database_url: 'postgresql://localhost/test' });
    expect(engine.kind).toBe('postgres');
    const requiredMethods = [
      'connect',
      'disconnect',
      'executeRaw',
      'getConfig',
      'getConfigValues',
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
      'getPage',
    ] as const;
    for (const method of requiredMethods) {
      expect(typeof (engine as unknown as Record<string, unknown>)[method], `missing method ${method}`).toBe('function');
    }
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
