/**
 * GST-4740: gbrain setup openclaw canonicalizes symlinked OpenClaw state and
 * plugin paths and deduplicates plugins.load.paths by canonical realpath so
 * symlinked ~/.openclaw mounts never accumulate duplicate entries.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { runCli } from './helpers/cli-spawn.ts';
import { withEnv } from './helpers/with-env.ts';
import { brainFirstLedgerPath, brainFirstTarget, canonicalizePath, openclawConfigPath, openclawStateDir, priorBrainFirst, readBrainFirstLedger, removeBrainFirst, syncBrainFirst, type BrainFirstAccess } from '../src/core/setup/brain-first.ts';
import { OPENCLAW_TURN_PLUGIN_ID, dedupeOpenclawPluginLoadPaths, openclawPluginRegistered, openclawTurnPluginDir, removeOpenclawTurnPlugin, syncOpenclawTurnPlugin } from '../src/core/setup/openclaw-turn-plugin.ts';
import { OPENCLAW_SKILL_PLUGIN_ID, openclawSkillPluginDir, removeOpenclawSkillPlugin, syncOpenclawSkillPlugin } from '../src/core/setup/openclaw-skill-plugin.ts';
import { priorSkillLoading, readSkillLoadingLedger, removeSkillsBlock, resolveSkillLoading, skillLoadingLedgerPath, syncSkillsBlock } from '../src/core/setup/skills-block.ts';

setDefaultTimeout(120_000);
const CLI = resolve(import.meta.dir, '..', 'src', 'cli.ts');
const NODE = Bun.which('node');
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

interface SymlinkBox {
  root: string;
  home: string;
  persist: string;
  symlinkState: string;
  realState: string;
  configPath: string;
  callsLog: string;
  gbrainBin: string;
  openclawBin: string;
  env: Record<string, string | undefined>;
}

/**
 * Simulates real OpenClaw CLI config behavior:
 * - `plugins install --link <path>` appends `<path>` using exact string Set equality
 *   and records `plugins.installs.<id>.sourcePath` / `installPath` as `<path>`;
 * - `config set plugins.load.paths <json> --strict-json` parses strict JSON and replaces the array;
 * - `plugins enable <id>` and `config set plugins.entries.<id>.hooks.allowConversationAccess true` update entries;
 * - `plugins uninstall <id> --force` removes ONLY exact string matches of `plugins.installs.<id>.sourcePath`
 *   from `plugins.load.paths` (matching upstream OpenClaw's uninstallPlugin).
 */
const FAKE_OPENCLAW_SCRIPT = String.raw`#!/bin/sh
echo "$*" >> "$OPENCLAW_CALLS"
cfg="${"$"}{OPENCLAW_CONFIG_PATH:-${"$"}{OPENCLAW_STATE_DIR:-$HOME/.openclaw}/openclaw.json}"
case "$1 $2" in
  "plugins install")
    node -e '
      const fs = require("fs");
      const path = require("path");
      const [cfgPath, linkPath] = process.argv.slice(1);
      const doc = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, "utf8")) : {};
      doc.plugins = doc.plugins || {};
      doc.plugins.load = doc.plugins.load || {};
      const existing = Array.isArray(doc.plugins.load.paths) ? doc.plugins.load.paths : [];
      doc.plugins.load.paths = Array.from(new Set([...existing, linkPath]));
      let id = path.basename(linkPath);
      try {
        const manifest = JSON.parse(fs.readFileSync(path.join(linkPath, "openclaw.plugin.json"), "utf8"));
        if (typeof manifest.id === "string" && manifest.id) id = manifest.id;
      } catch {}
      doc.plugins.installs = doc.plugins.installs || {};
      doc.plugins.installs[id] = { source: "path", sourcePath: linkPath, installPath: linkPath };
      fs.writeFileSync(cfgPath, JSON.stringify(doc, null, 2));
    ' "$cfg" "$4"
    ;;
  "plugins enable")
    node -e '
      const fs = require("fs");
      const [cfgPath, id] = process.argv.slice(1);
      const doc = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, "utf8")) : {};
      doc.plugins = doc.plugins || {};
      doc.plugins.entries = doc.plugins.entries || {};
      doc.plugins.entries[id] = { ...(doc.plugins.entries[id] || {}), enabled: true };
      fs.writeFileSync(cfgPath, JSON.stringify(doc, null, 2));
    ' "$cfg" "$3"
    ;;
  "config set")
    node -e '
      const fs = require("fs");
      const [cfgPath, key, value, flag] = process.argv.slice(1);
      const doc = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, "utf8")) : {};
      doc.plugins = doc.plugins || {};
      if (key === "plugins.load.paths") {
        if (flag !== "--strict-json") { console.error("expected --strict-json"); process.exit(1); }
        const parsed = JSON.parse(value);
        if (!Array.isArray(parsed)) { console.error("expected array"); process.exit(1); }
        doc.plugins.load = doc.plugins.load || {};
        doc.plugins.load.paths = parsed;
      } else if (key.startsWith("plugins.entries.") && key.endsWith(".hooks.allowConversationAccess")) {
        const id = key.split(".")[2];
        doc.plugins.entries = doc.plugins.entries || {};
        doc.plugins.entries[id] = { ...(doc.plugins.entries[id] || {}), hooks: { allowConversationAccess: value === "true" } };
      }
      fs.writeFileSync(cfgPath, JSON.stringify(doc, null, 2));
    ' "$cfg" "$3" "$4" "$5"
    ;;
  "plugins inspect")
    printf '{"id":"%s","status":"loaded","imported":true,"hooks":["before_prompt_build"]}\n' "$3"
    ;;
  "plugins uninstall")
    node -e '
      const fs = require("fs");
      const [cfgPath, id] = process.argv.slice(1);
      const doc = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, "utf8")) : {};
      const sourcePath = doc.plugins?.installs?.[id]?.sourcePath;
      if (sourcePath && Array.isArray(doc.plugins?.load?.paths)) {
        doc.plugins.load.paths = doc.plugins.load.paths.filter((p) => p !== sourcePath);
      }
      if (doc.plugins?.entries) delete doc.plugins.entries[id];
      if (doc.plugins?.installs) delete doc.plugins.installs[id];
      fs.writeFileSync(cfgPath, JSON.stringify(doc, null, 2));
    ' "$cfg" "$3"
    ;;
  "gateway call")
    echo '{"ok":false,"error":{"type":"gateway_transport_error"}}'
    exit 1
    ;;
  "skills list")
    exit 1
    ;;
esac
`;

function makeSymlinkBox(opts: { withSkill?: boolean } = {}): SymlinkBox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-openclaw-symlink-')));
  roots.push(root);
  const home = join(root, 'home');
  const persist = join(root, 'persist');
  const realState = join(persist, '.openclaw');
  const symlinkState = join(home, '.openclaw');
  const binDir = join(root, 'bin');

  mkdirSync(home, { recursive: true });
  mkdirSync(join(realState, 'workspace'), { recursive: true });
  mkdirSync(binDir, { recursive: true });
  symlinkSync(realState, symlinkState);

  const configPath = join(realState, 'openclaw.json');
  writeFileSync(configPath, '{}\n');

  if (opts.withSkill) {
    const skillDir = join(realState, 'workspace', 'skills', 'deploy-service');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: deploy-service\ndescription: Deploy a service to production\n---\nSteps.\n');
  }

  const gbrainBin = join(binDir, 'gbrain');
  writeFileSync(gbrainBin, `#!/bin/sh\nexec '${process.execPath}' --no-env-file '${CLI}' "$@"\n`);
  chmodSync(gbrainBin, 0o755);

  const openclawBin = join(binDir, 'openclaw');
  writeFileSync(openclawBin, FAKE_OPENCLAW_SCRIPT);
  chmodSync(openclawBin, 0o755);

  const callsLog = join(root, 'openclaw-calls.log');
  const pathEnv = [binDir, NODE ? join(NODE, '..') : '', '/usr/bin', '/bin'].filter(Boolean).join(':');
  const env: Record<string, string | undefined> = {
    HOME: home,
    GBRAIN_HOME: home,
    PATH: pathEnv,
    OPENCLAW_CALLS: callsLog,
    OPENCLAW_HOME: undefined,
    OPENCLAW_STATE_DIR: undefined,
    OPENCLAW_CONFIG_PATH: undefined,
    OPENCLAW_WORKSPACE_DIR: undefined,
    OPENCLAW_PROFILE: undefined,
    GBRAIN_AGENT_INSTRUCTIONS: undefined,
    GBRAIN_SKILL_LOADING: undefined,
    GBRAIN_HOOKS: undefined,
    DATABASE_URL: undefined,
    GBRAIN_DATABASE_URL: undefined,
  };
  return { root, home, persist, symlinkState, realState, configPath, callsLog, gbrainBin, openclawBin, env };
}

/** In-process runner implementing the same real OpenClaw config mutations as FAKE_OPENCLAW_SCRIPT. */
function inProcessOpenclawRunner(configPath: string) {
  const calls: string[][] = [];
  const run = (argv: string[]) => {
    calls.push(argv);
    const readDoc = () => (existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) : {});
    if (argv[1] === 'plugins' && argv[2] === 'install' && argv[3] === '--link') {
      const linkPath = argv[4]!;
      const doc = readDoc();
      doc.plugins = doc.plugins || {};
      doc.plugins.load = doc.plugins.load || {};
      const existing = Array.isArray(doc.plugins.load.paths) ? doc.plugins.load.paths : [];
      doc.plugins.load.paths = Array.from(new Set([...existing, linkPath]));
      let id = linkPath.split('/').at(-1) ?? '';
      try {
        const manifest = JSON.parse(readFileSync(join(linkPath, 'openclaw.plugin.json'), 'utf8'));
        if (typeof manifest.id === 'string' && manifest.id) id = manifest.id;
      } catch {} // silent-read-ok: test fake falls back to directory basename if manifest is absent
      doc.plugins.installs = doc.plugins.installs || {};
      doc.plugins.installs[id] = { source: 'path', sourcePath: linkPath, installPath: linkPath };
      writeFileSync(configPath, JSON.stringify(doc, null, 2));
    } else if (argv[1] === 'plugins' && argv[2] === 'enable') {
      const doc = readDoc();
      doc.plugins = doc.plugins || {};
      doc.plugins.entries = doc.plugins.entries || {};
      doc.plugins.entries[argv[3]!] = { ...(doc.plugins.entries[argv[3]!] || {}), enabled: true };
      writeFileSync(configPath, JSON.stringify(doc, null, 2));
    } else if (argv[1] === 'plugins' && argv[2] === 'uninstall') {
      const id = argv[3]!;
      const doc = readDoc();
      const sourcePath = doc.plugins?.installs?.[id]?.sourcePath;
      if (sourcePath && Array.isArray(doc.plugins?.load?.paths)) {
        doc.plugins.load.paths = doc.plugins.load.paths.filter((p: unknown) => p !== sourcePath);
      }
      if (doc.plugins?.entries) delete doc.plugins.entries[id];
      if (doc.plugins?.installs) delete doc.plugins.installs[id];
      writeFileSync(configPath, JSON.stringify(doc, null, 2));
    } else if (argv[1] === 'config' && argv[2] === 'set') {
      const doc = readDoc();
      doc.plugins = doc.plugins || {};
      const key = argv[3]!;
      const value = argv[4]!;
      if (key === 'plugins.load.paths') {
        if (argv[5] !== '--strict-json') return { ok: false, output: 'expected --strict-json' };
        doc.plugins.load = doc.plugins.load || {};
        doc.plugins.load.paths = JSON.parse(value);
      } else if (key.startsWith('plugins.entries.') && key.endsWith('.hooks.allowConversationAccess')) {
        const id = key.split('.')[2]!;
        doc.plugins.entries = doc.plugins.entries || {};
        doc.plugins.entries[id] = { ...(doc.plugins.entries[id] || {}), hooks: { allowConversationAccess: value === 'true' } };
      }
      writeFileSync(configPath, JSON.stringify(doc, null, 2));
    }
    return { ok: true, output: '' };
  };
  return { calls, run };
}

const readLoadPaths = (configPath: string): string[] => {
  const doc = JSON.parse(readFileSync(configPath, 'utf8'));
  return doc?.plugins?.load?.paths ?? [];
};

const readCallsLog = (logPath: string): string[] =>
  (existsSync(logPath) ? readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean) : []);

describe('OpenClaw symlink canonicalization and plugins.load.paths dedupe (GST-4740)', () => {
  const access: BrainFirstAccess = { kind: 'mcp', server: 'gbrain' };

  test('non-existent leaf plugin directories under symlinked ~/.openclaw canonicalize via nearest existing ancestor', async () => {
    const b = makeSymlinkBox();
    expect(existsSync(join(b.realState, 'gbrain'))).toBe(false);
    await withEnv(b.env, async () => {
      expect(openclawStateDir()).toBe(b.realState);
      expect(openclawConfigPath()).toBe(join(b.realState, 'openclaw.json'));
      expect(openclawTurnPluginDir()).toBe(join(b.realState, 'gbrain', OPENCLAW_TURN_PLUGIN_ID));
      expect(openclawSkillPluginDir()).toBe(join(b.realState, 'gbrain', OPENCLAW_SKILL_PLUGIN_ID));
    });
  });

  test('OPENCLAW_STATE_DIR override pointing to a symlink canonicalizes cleanly', async () => {
    const b = makeSymlinkBox();
    await withEnv({ ...b.env, OPENCLAW_STATE_DIR: b.symlinkState }, async () => {
      expect(openclawStateDir()).toBe(b.realState);
      expect(openclawTurnPluginDir()).toBe(join(b.realState, 'gbrain', OPENCLAW_TURN_PLUGIN_ID));
      expect(openclawSkillPluginDir()).toBe(join(b.realState, 'gbrain', OPENCLAW_SKILL_PLUGIN_ID));
    });
  });

  test('symlinked ~/.openclaw resolves to canonical path on first install and stays at one entry across repeated re-runs', async () => {
    const b = makeSymlinkBox();
    const realTurnDir = join(b.realState, 'gbrain', OPENCLAW_TURN_PLUGIN_ID);
    await withEnv(b.env, async () => {
      const first = inProcessOpenclawRunner(b.configPath);
      const o1 = syncOpenclawTurnPlugin({ access, dryRun: false, openclawBin: '/bin/openclaw', run: first.run });
      expect(o1.action).toBe('write');
      expect(o1.path).toBe(realTurnDir);
      expect(first.calls[0]).toEqual(['/bin/openclaw', 'plugins', 'install', '--link', realTurnDir, '--force', '--accept-capabilities']);
      expect(readLoadPaths(b.configPath)).toEqual([realTurnDir]);

      const second = inProcessOpenclawRunner(b.configPath);
      const o2 = syncOpenclawTurnPlugin({ access, dryRun: false, openclawBin: '/bin/openclaw', run: second.run });
      expect(o2).toMatchObject({ action: 'keep', unchanged: true, path: realTurnDir });
      expect(second.calls).toEqual([]);
      expect(readLoadPaths(b.configPath)).toEqual([realTurnDir]);
    });
  });

  test('pre-existing realpath entry + re-run through symlinked ~/.openclaw produces zero duplicate entries (unchanged and upgraded)', async () => {
    const b = makeSymlinkBox();
    const realTurnDir = join(b.realState, 'gbrain', OPENCLAW_TURN_PLUGIN_ID);
    await withEnv(b.env, async () => {
      const seed = inProcessOpenclawRunner(b.configPath);
      syncOpenclawTurnPlugin({ access, dryRun: false, openclawBin: '/bin/openclaw', run: seed.run });
      writeFileSync(b.configPath, JSON.stringify({
        plugins: {
          load: { paths: [realTurnDir] },
          entries: { [OPENCLAW_TURN_PLUGIN_ID]: { enabled: true, hooks: { allowConversationAccess: true } } },
        },
      }));

      expect(openclawPluginRegistered(OPENCLAW_TURN_PLUGIN_ID, join(b.symlinkState, 'gbrain', OPENCLAW_TURN_PLUGIN_ID))).toBe(true);

      // Unchanged re-run skips all CLI calls and keeps one entry.
      const rerun = inProcessOpenclawRunner(b.configPath);
      const o = syncOpenclawTurnPlugin({ access, dryRun: false, openclawBin: '/bin/openclaw', run: rerun.run });
      expect(o).toMatchObject({ action: 'keep', unchanged: true });
      expect(rerun.calls).toEqual([]);
      expect(readLoadPaths(b.configPath)).toEqual([realTurnDir]);

      // Changed files (access change) re-installs with canonical path and keeps one entry.
      const upgrade = inProcessOpenclawRunner(b.configPath);
      const oUp = syncOpenclawTurnPlugin({ access: { kind: 'mcp', server: 'gbrain-alt' }, dryRun: false, openclawBin: '/bin/openclaw', run: upgrade.run });
      expect(oUp.action).toBe('write');
      expect(upgrade.calls[0]).toEqual(['/bin/openclaw', 'plugins', 'install', '--link', realTurnDir, '--force', '--accept-capabilities']);
      expect(readLoadPaths(b.configPath)).toEqual([realTurnDir]);
    });
  });

  test('pre-existing duplicate symlink + realpath entries collapse cleanly to the single canonical entry', async () => {
    const b = makeSymlinkBox();
    const realTurnDir = join(b.realState, 'gbrain', OPENCLAW_TURN_PLUGIN_ID);
    const symlinkTurnDir = join(b.symlinkState, 'gbrain', OPENCLAW_TURN_PLUGIN_ID);
    const otherPlugin = join(b.persist, 'other-plugin');
    mkdirSync(otherPlugin, { recursive: true });

    await withEnv(b.env, async () => {
      // Seed files first, then write a pre-existing config with duplicate symlink + realpath entries.
      syncOpenclawTurnPlugin({ access, dryRun: false, openclawBin: '/bin/openclaw', run: inProcessOpenclawRunner(b.configPath).run });
      writeFileSync(b.configPath, JSON.stringify({
        plugins: {
          load: { paths: [otherPlugin, symlinkTurnDir, realTurnDir] },
          entries: { [OPENCLAW_TURN_PLUGIN_ID]: { enabled: true, hooks: { allowConversationAccess: true } } },
        },
      }));

      const cleanup = inProcessOpenclawRunner(b.configPath);
      const o = syncOpenclawTurnPlugin({ access, dryRun: false, openclawBin: '/bin/openclaw', run: cleanup.run });
      expect(o.action).toBe('keep');
      expect(o.unchanged).toBeUndefined();
      expect(readLoadPaths(b.configPath)).toEqual([otherPlugin, realTurnDir]);

      // Subsequent re-run is a pure no-op.
      const again = inProcessOpenclawRunner(b.configPath);
      const o2 = syncOpenclawTurnPlugin({ access, dryRun: false, openclawBin: '/bin/openclaw', run: again.run });
      expect(o2).toMatchObject({ action: 'keep', unchanged: true });
      expect(again.calls).toEqual([]);
      expect(readLoadPaths(b.configPath)).toEqual([otherPlugin, realTurnDir]);
    });
  });

  test('pre-existing single symlink-alias entry canonicalizes before install on upgrade so zero duplicates are created', async () => {
    const b = makeSymlinkBox();
    const realTurnDir = join(b.realState, 'gbrain', OPENCLAW_TURN_PLUGIN_ID);
    const symlinkTurnDir = join(b.symlinkState, 'gbrain', OPENCLAW_TURN_PLUGIN_ID);

    await withEnv(b.env, async () => {
      syncOpenclawTurnPlugin({ access, dryRun: false, openclawBin: '/bin/openclaw', run: inProcessOpenclawRunner(b.configPath).run });
      writeFileSync(b.configPath, JSON.stringify({
        plugins: {
          load: { paths: [symlinkTurnDir] },
          entries: { [OPENCLAW_TURN_PLUGIN_ID]: { enabled: true, hooks: { allowConversationAccess: true } } },
        },
      }));

      const upgrade = inProcessOpenclawRunner(b.configPath);
      const o = syncOpenclawTurnPlugin({ access: { kind: 'mcp', server: 'gbrain-v2' }, dryRun: false, openclawBin: '/bin/openclaw', run: upgrade.run });
      expect(o.action).toBe('write');
      expect(readLoadPaths(b.configPath)).toEqual([realTurnDir]);
    });
  });

  test('CLI integration: gbrain setup openclaw (turn rule + skill resolver) through symlinked ~/.openclaw keeps single canonical paths and collapses duplicates', async () => {
    const b = makeSymlinkBox({ withSkill: true });
    const realTurnDir = join(b.realState, 'gbrain', OPENCLAW_TURN_PLUGIN_ID);
    const realSkillDir = join(b.realState, 'gbrain', OPENCLAW_SKILL_PLUGIN_ID);
    const symlinkTurnDir = join(b.symlinkState, 'gbrain', OPENCLAW_TURN_PLUGIN_ID);
    const symlinkSkillDir = join(b.symlinkState, 'gbrain', OPENCLAW_SKILL_PLUGIN_ID);

    // 1. Fresh install via CLI under symlinked ~/.openclaw
    const r1 = await runCli(['setup', 'openclaw', '--instructions-only', '--skill-loading', 'resolve', '--gbrain-bin', b.gbrainBin, '--json'], { env: b.env, timeoutMs: 110_000 });
    expect(r1.exitCode, r1.stderr || r1.stdout).toBe(0);
    expect(readLoadPaths(b.configPath)).toEqual([realTurnDir, realSkillDir]);
    const installCalls1 = readCallsLog(b.callsLog).filter((l) => l.startsWith('plugins install'));
    expect(installCalls1).toEqual([
      `plugins install --link ${realTurnDir} --force --accept-capabilities`,
      `plugins install --link ${realSkillDir} --force --accept-capabilities`,
    ]);

    // 2. Re-run via CLI produces zero new install calls and keeps exact single entries
    const beforeCalls = readCallsLog(b.callsLog).length;
    const r2 = await runCli(['setup', 'openclaw', '--instructions-only', '--skill-loading', 'resolve', '--gbrain-bin', b.gbrainBin, '--json'], { env: b.env, timeoutMs: 110_000 });
    expect(r2.exitCode, r2.stderr || r2.stdout).toBe(0);
    expect(readLoadPaths(b.configPath)).toEqual([realTurnDir, realSkillDir]);
    const afterInstallCalls = readCallsLog(b.callsLog).slice(beforeCalls).filter((l) => l.startsWith('plugins install'));
    expect(afterInstallCalls).toEqual([]);

    // 3. Inject pre-existing duplicate symlink + realpath entries for both plugins and re-run setup
    const cfg = JSON.parse(readFileSync(b.configPath, 'utf8'));
    cfg.plugins.load.paths = [symlinkTurnDir, realTurnDir, symlinkSkillDir, realSkillDir];
    writeFileSync(b.configPath, JSON.stringify(cfg, null, 2));

    const r3 = await runCli(['setup', 'openclaw', '--instructions-only', '--skill-loading', 'resolve', '--gbrain-bin', b.gbrainBin, '--json'], { env: b.env, timeoutMs: 110_000 });
    expect(r3.exitCode, r3.stderr || r3.stdout).toBe(0);
    expect(readLoadPaths(b.configPath)).toEqual([realTurnDir, realSkillDir]);

    // 4. Pre-existing single symlink alias ONLY for gbrain-skill-resolver (turn-rule already canonical)
    cfg.plugins.load.paths = [realTurnDir, symlinkSkillDir];
    writeFileSync(b.configPath, JSON.stringify(cfg, null, 2));
    const dry = await runCli(['setup', 'openclaw', '--instructions-only', '--skill-loading', 'resolve', '--dry-run', '--gbrain-bin', b.gbrainBin, '--json'], { env: b.env, timeoutMs: 110_000 });
    expect(dry.exitCode, dry.stderr || dry.stdout).toBe(0);
    expect(readLoadPaths(b.configPath)).toEqual([realTurnDir, symlinkSkillDir]);
    const dryDoc = JSON.parse(dry.stdout);
    expect(dryDoc.skill_resolver.steps.find((s: any) => s.step === 'install')).toMatchObject({ action: 'run' });

    const r4 = await runCli(['setup', 'openclaw', '--instructions-only', '--skill-loading', 'resolve', '--gbrain-bin', b.gbrainBin, '--json'], { env: b.env, timeoutMs: 110_000 });
    expect(r4.exitCode, r4.stderr || r4.stdout).toBe(0);
    expect(readLoadPaths(b.configPath)).toEqual([realTurnDir, realSkillDir]);

    // 5. Doctor sees the skill resolver plugin as installed under symlinked ~/.openclaw
    const docRun = await runCli(['doctor', '--only', 'skill_resolver', '--json'], { env: b.env, timeoutMs: 60_000 });
    const docCheck = JSON.parse(docRun.stdout).checks.find((c: any) => c.name === 'skill_resolver');
    expect(docCheck?.details?.openclaw?.plugin).toBe('installed');

    // 6. Seed legacy symlink install records + paths, clean up via setup, then --remove leaves zero dangling load paths
    const cfgLegacy = JSON.parse(readFileSync(b.configPath, 'utf8'));
    cfgLegacy.plugins.load.paths = [symlinkTurnDir, symlinkSkillDir];
    cfgLegacy.plugins.installs = {
      [OPENCLAW_TURN_PLUGIN_ID]: { source: 'path', sourcePath: symlinkTurnDir, installPath: symlinkTurnDir },
      [OPENCLAW_SKILL_PLUGIN_ID]: { source: 'path', sourcePath: symlinkSkillDir, installPath: symlinkSkillDir },
    };
    writeFileSync(b.configPath, JSON.stringify(cfgLegacy, null, 2));

    const rClean = await runCli(['setup', 'openclaw', '--instructions-only', '--skill-loading', 'resolve', '--gbrain-bin', b.gbrainBin, '--json'], { env: b.env, timeoutMs: 110_000 });
    expect(rClean.exitCode, rClean.stderr || rClean.stdout).toBe(0);
    expect(readLoadPaths(b.configPath)).toEqual([realTurnDir, realSkillDir]);
    const afterCleanDoc = JSON.parse(readFileSync(b.configPath, 'utf8'));
    expect(afterCleanDoc.plugins.installs[OPENCLAW_TURN_PLUGIN_ID].sourcePath).toBe(realTurnDir);
    expect(afterCleanDoc.plugins.installs[OPENCLAW_SKILL_PLUGIN_ID].sourcePath).toBe(realSkillDir);

    const rRemove = await runCli(['setup', 'openclaw', '--instructions-only', '--skill-loading', 'off', '--remove', '--gbrain-bin', b.gbrainBin, '--json'], { env: b.env, timeoutMs: 110_000 });
    expect(rRemove.exitCode, rRemove.stderr || rRemove.stdout).toBe(0);
    expect(existsSync(realTurnDir)).toBe(false);
    expect(existsSync(realSkillDir)).toBe(false);
    expect(readLoadPaths(b.configPath)).toEqual([]);
  });

  test('canonicalizePath handles relative symlinks, dangling symlinks, and symlink loops safely', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-canon-edge-')));
    roots.push(root);
    const home = join(root, 'home');
    const persist = join(root, 'persist');
    mkdirSync(home, { recursive: true });
    mkdirSync(persist, { recursive: true });

    // Relative dangling symlink whose target dir does not exist yet
    symlinkSync('../persist/.openclaw', join(home, '.openclaw'));
    expect(canonicalizePath(join(home, '.openclaw', 'gbrain', 'gbrain-turn-rule'))).toBe(
      join(persist, '.openclaw', 'gbrain', 'gbrain-turn-rule'),
    );

    // Relative dangling symlink inside another symlinked directory resolves relative to real parent
    const realDir = join(root, 'real-dir');
    const linkDir = join(home, 'link-dir');
    mkdirSync(realDir, { recursive: true });
    symlinkSync(realDir, linkDir);
    symlinkSync('../persist/nested-state', join(realDir, 'dangling'));
    expect(canonicalizePath(join(linkDir, 'dangling', 'gbrain', 'plugin'))).toBe(
      join(persist, 'nested-state', 'gbrain', 'plugin'),
    );

    // Symlink cycle terminates cleanly without throwing
    const loopA = join(root, 'loop-a');
    const loopB = join(root, 'loop-b');
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    expect(canonicalizePath(loopA)).toBe(loopA);
  });

  test('dedupeOpenclawPluginLoadPaths handles tilde aliases, trailing slashes, JSON5 configs, and unrelated plugins', async () => {
    const b = makeSymlinkBox();
    const realTurnDir = join(b.realState, 'gbrain', OPENCLAW_TURN_PLUGIN_ID);
    const symlinkTurnDir = join(b.symlinkState, 'gbrain', OPENCLAW_TURN_PLUGIN_ID);
    const unrelatedReal = join(b.persist, 'third-party-real');
    const unrelatedLink = join(b.home, 'third-party-link');
    mkdirSync(unrelatedReal, { recursive: true });
    symlinkSync(unrelatedReal, unrelatedLink);

    await withEnv(b.env, async () => {
      // Unrelated single symlink stays untouched; tilde + trailing-slash aliases collapse to canonical target
      const d1 = dedupeOpenclawPluginLoadPaths(
        [unrelatedLink, '~/.openclaw/gbrain/gbrain-turn-rule', `${symlinkTurnDir}/`, realTurnDir],
        realTurnDir,
      );
      expect(d1).toEqual({ paths: [unrelatedLink, realTurnDir], changed: true });

      // Clean list reports changed: false
      expect(dedupeOpenclawPluginLoadPaths([unrelatedLink, realTurnDir], realTurnDir)).toEqual({
        paths: [unrelatedLink, realTurnDir],
        changed: false,
      });

      // JSON5 config with comments, single quotes, and unquoted keys deduplicates cleanly
      syncOpenclawTurnPlugin({ access, dryRun: false, openclawBin: '/bin/openclaw', run: inProcessOpenclawRunner(b.configPath).run });
      writeFileSync(
        b.configPath,
        `{\n  // OpenClaw JSON5 config\n  plugins: {\n    load: { paths: ['${symlinkTurnDir}', '${realTurnDir}',], },\n    entries: { 'gbrain-turn-rule': { enabled: true, hooks: { allowConversationAccess: true } } },\n  },\n}\n`,
      );
      // When openclaw is absent on PATH, stay keep + unchanged and advise re-running setup rather than emitting a stale full-array config set snapshot.
      const noBin = syncOpenclawTurnPlugin({ access, dryRun: false, openclawBin: null });
      expect(noBin).toMatchObject({ action: 'keep', unchanged: true });
      expect(noBin.commands).toBeUndefined();
      expect(noBin.detail).toContain('plugins.load.paths');
      expect(noBin.detail).toContain('gbrain setup openclaw');
    });
  });

  test('scoped cleanup leaves unrelated duplicate plugins untouched and stays keep/skip when openclaw is absent on PATH', async () => {
    const b = makeSymlinkBox({ withSkill: true });
    const realTurnDir = join(b.realState, 'gbrain', OPENCLAW_TURN_PLUGIN_ID);
    const realSkillDir = join(b.realState, 'gbrain', OPENCLAW_SKILL_PLUGIN_ID);
    const symlinkSkillDir = join(b.symlinkState, 'gbrain', OPENCLAW_SKILL_PLUGIN_ID);
    const otherReal = join(b.persist, 'other-plugin');
    const otherLink = join(b.home, 'other-plugin');
    mkdirSync(otherReal, { recursive: true });
    symlinkSync(otherReal, otherLink);

    await withEnv(b.env, async () => {
      // Unrelated duplicates are untouched when targetDir is specified, but collapsed when targetDir is omitted.
      expect(dedupeOpenclawPluginLoadPaths([realTurnDir, otherLink, otherReal], realTurnDir)).toEqual({
        paths: [realTurnDir, otherLink, otherReal],
        changed: false,
      });
      expect(dedupeOpenclawPluginLoadPaths([realTurnDir, otherLink, otherReal])).toEqual({
        paths: [realTurnDir, otherReal],
        changed: true,
      });

      // Turn plugin: registered & unchanged with unrelated duplicates and openclawBin=null stays keep + no commands.
      syncOpenclawTurnPlugin({ access, dryRun: false, openclawBin: '/bin/openclaw', run: inProcessOpenclawRunner(b.configPath).run });
      writeFileSync(b.configPath, JSON.stringify({
        plugins: {
          load: { paths: [realTurnDir, otherLink, otherReal] },
          entries: { [OPENCLAW_TURN_PLUGIN_ID]: { enabled: true, hooks: { allowConversationAccess: true } } },
        },
      }));
      const turnRes = syncOpenclawTurnPlugin({ access, dryRun: false, openclawBin: null });
      expect(turnRes).toMatchObject({ action: 'keep', unchanged: true });
      expect(turnRes.commands).toBeUndefined();

      // Skill plugin: install once, then add unrelated duplicates AND symlink alias for skill plugin with openclawBin=null.
      const skillInstallRunner = inProcessOpenclawRunner(b.configPath);
      const s1 = await syncOpenclawSkillPlugin({
        mode: 'live',
        agents: null,
        home: b.home,
        gbrainBin: b.gbrainBin,
        gbrainHomeEnv: b.home,
        dryRun: false,
        deps: {
          openclawBin: '/bin/openclaw',
          nodeBin: null,
          run: (argv) => argv[1] === 'plugins' && argv[2] === 'inspect'
            ? { ok: true, output: JSON.stringify({ id: OPENCLAW_SKILL_PLUGIN_ID, status: 'loaded', imported: true, hooks: ['before_prompt_build'] }) }
            : skillInstallRunner.run(argv),
        },
      });
      expect(s1.error).toBeUndefined();

      // Only unrelated duplicates + openclawBin=null: pure skip, no error, no notes about plugins.load.paths.
      writeFileSync(b.configPath, JSON.stringify({
        plugins: {
          load: { paths: [realTurnDir, realSkillDir, otherLink, otherReal] },
          entries: {
            [OPENCLAW_TURN_PLUGIN_ID]: { enabled: true, hooks: { allowConversationAccess: true } },
            [OPENCLAW_SKILL_PLUGIN_ID]: { enabled: true, hooks: { allowConversationAccess: true } },
          },
        },
      }));
      const sUnrelated = await syncOpenclawSkillPlugin({
        mode: 'live',
        agents: null,
        home: b.home,
        gbrainBin: b.gbrainBin,
        gbrainHomeEnv: b.home,
        dryRun: false,
        deps: { openclawBin: null, nodeBin: null },
      });
      expect(sUnrelated.error).toBeUndefined();
      expect(sUnrelated.steps.find((s) => s.step === 'install')).toMatchObject({ action: 'skip' });
      expect(sUnrelated.notes.some((n) => n.includes('plugins.load.paths'))).toBe(false);

      // Symlink alias on gbrain-skill-resolver + openclawBin=null: stays skip (no exit 3) with a note naming cleanup commands.
      writeFileSync(b.configPath, JSON.stringify({
        plugins: {
          load: { paths: [realTurnDir, symlinkSkillDir, otherLink, otherReal] },
          entries: {
            [OPENCLAW_TURN_PLUGIN_ID]: { enabled: true, hooks: { allowConversationAccess: true } },
            [OPENCLAW_SKILL_PLUGIN_ID]: { enabled: true, hooks: { allowConversationAccess: true } },
          },
        },
      }));
      const sAliasNoBin = await syncOpenclawSkillPlugin({
        mode: 'live',
        agents: null,
        home: b.home,
        gbrainBin: b.gbrainBin,
        gbrainHomeEnv: b.home,
        dryRun: false,
        deps: { openclawBin: null, nodeBin: null },
      });
      expect(sAliasNoBin.error).toBeUndefined();
      expect(sAliasNoBin.steps.find((s) => s.step === 'install')).toMatchObject({ action: 'skip' });
      expect(sAliasNoBin.notes.some((n) => n.includes('plugins.load.paths') && !n.includes('--strict-json'))).toBe(true);

      // Relink-only (load.paths already canonical, installs.<id>.sourcePath is symlink alias) + openclawBin=null names plugins.installs, not load.paths.
      writeFileSync(b.configPath, JSON.stringify({
        plugins: {
          load: { paths: [realTurnDir, realSkillDir] },
          entries: {
            [OPENCLAW_TURN_PLUGIN_ID]: { enabled: true, hooks: { allowConversationAccess: true } },
            [OPENCLAW_SKILL_PLUGIN_ID]: { enabled: true, hooks: { allowConversationAccess: true } },
          },
          installs: {
            [OPENCLAW_SKILL_PLUGIN_ID]: { source: 'path', sourcePath: symlinkSkillDir, installPath: symlinkSkillDir },
          },
        },
      }));
      const sRelinkNoBin = await syncOpenclawSkillPlugin({
        mode: 'live',
        agents: null,
        home: b.home,
        gbrainBin: b.gbrainBin,
        gbrainHomeEnv: b.home,
        dryRun: false,
        deps: { openclawBin: null, nodeBin: null },
      });
      expect(sRelinkNoBin.error).toBeUndefined();
      expect(sRelinkNoBin.steps.find((s) => s.step === 'install')).toMatchObject({ action: 'skip' });
      expect(sRelinkNoBin.notes.some((n) => n.includes('plugins.installs'))).toBe(true);
      expect(sRelinkNoBin.notes.some((n) => n.startsWith('plugins.load.paths'))).toBe(false);
    });
  });

  test('cleanup re-links plugins.installs.<id>.sourcePath so subsequent removeOpenclawTurnPlugin leaves zero dangling paths', async () => {
    const b = makeSymlinkBox();
    const realTurnDir = join(b.realState, 'gbrain', OPENCLAW_TURN_PLUGIN_ID);
    const symlinkTurnDir = join(b.symlinkState, 'gbrain', OPENCLAW_TURN_PLUGIN_ID);

    await withEnv(b.env, async () => {
      syncOpenclawTurnPlugin({ access, dryRun: false, openclawBin: '/bin/openclaw', run: inProcessOpenclawRunner(b.configPath).run });

      // Simulate legacy install via symlink alias where both load.paths and installs.<id>.sourcePath hold symlinkTurnDir.
      writeFileSync(b.configPath, JSON.stringify({
        plugins: {
          load: { paths: [symlinkTurnDir] },
          entries: { [OPENCLAW_TURN_PLUGIN_ID]: { enabled: true, hooks: { allowConversationAccess: true } } },
          installs: { [OPENCLAW_TURN_PLUGIN_ID]: { source: 'path', sourcePath: symlinkTurnDir, installPath: symlinkTurnDir } },
        },
      }));

      const runner = inProcessOpenclawRunner(b.configPath);
      const cleaned = syncOpenclawTurnPlugin({ access, dryRun: false, openclawBin: '/bin/openclaw', run: runner.run });
      expect(cleaned.action).toBe('keep');
      expect(readLoadPaths(b.configPath)).toEqual([realTurnDir]);
      const cfgAfterClean = JSON.parse(readFileSync(b.configPath, 'utf8'));
      expect(cfgAfterClean.plugins.installs[OPENCLAW_TURN_PLUGIN_ID].sourcePath).toBe(realTurnDir);

      // Remove now uninstalls via exact-string sourcePath match and leaves no dangling load paths.
      const removed = removeOpenclawTurnPlugin({ dryRun: false, openclawBin: '/bin/openclaw', run: runner.run });
      expect(removed.action).toBe('remove');
      expect(existsSync(realTurnDir)).toBe(false);
      expect(readLoadPaths(b.configPath)).toEqual([]);

      // Also cover stale install record when plugins.load.paths already holds realTurnDir.
      syncOpenclawTurnPlugin({ access, dryRun: false, openclawBin: '/bin/openclaw', run: inProcessOpenclawRunner(b.configPath).run });
      writeFileSync(b.configPath, JSON.stringify({
        plugins: {
          load: { paths: [realTurnDir] },
          entries: { [OPENCLAW_TURN_PLUGIN_ID]: { enabled: true, hooks: { allowConversationAccess: true } } },
          installs: { [OPENCLAW_TURN_PLUGIN_ID]: { source: 'path', sourcePath: symlinkTurnDir, installPath: symlinkTurnDir } },
        },
      }));
      const relinkRunner = inProcessOpenclawRunner(b.configPath);
      syncOpenclawTurnPlugin({ access, dryRun: false, openclawBin: '/bin/openclaw', run: relinkRunner.run });
      const cfgAfterRelink = JSON.parse(readFileSync(b.configPath, 'utf8'));
      expect(cfgAfterRelink.plugins.installs[OPENCLAW_TURN_PLUGIN_ID].sourcePath).toBe(realTurnDir);
      expect(readLoadPaths(b.configPath)).toEqual([realTurnDir]);
      removeOpenclawTurnPlugin({ dryRun: false, openclawBin: '/bin/openclaw', run: relinkRunner.run });
      expect(readLoadPaths(b.configPath)).toEqual([]);
    });
  });

  test('uninstall unlinks a symlinked plugin directory leaf without deleting its target contents', async () => {
    const b = makeSymlinkBox({ withSkill: true });
    const sharedTarget = join(b.persist, 'shared-external-dir');
    const keepFile = join(sharedTarget, 'keep-me.txt');
    mkdirSync(sharedTarget, { recursive: true });
    writeFileSync(keepFile, 'do not delete\n');

    await withEnv(b.env, async () => {
      const gbrainDir = join(b.realState, 'gbrain');
      mkdirSync(gbrainDir, { recursive: true });
      const turnLink = join(gbrainDir, OPENCLAW_TURN_PLUGIN_ID);
      symlinkSync(sharedTarget, turnLink);

      const runner = inProcessOpenclawRunner(b.configPath);
      const removedTurn = removeOpenclawTurnPlugin({ dryRun: false, openclawBin: '/bin/openclaw', run: runner.run });
      expect(removedTurn.action).toBe('remove');
      expect(existsSync(turnLink)).toBe(false);
      expect(existsSync(sharedTarget)).toBe(true);
      expect(readFileSync(keepFile, 'utf8')).toBe('do not delete\n');

      // Same protection for skill resolver plugin removal
      mkdirSync(gbrainDir, { recursive: true });
      const skillLink = join(gbrainDir, OPENCLAW_SKILL_PLUGIN_ID);
      symlinkSync(sharedTarget, skillLink);
      const removedSkill = removeOpenclawSkillPlugin({
        home: b.home,
        agents: null,
        dryRun: false,
        deps: { openclawBin: '/bin/openclaw', run: runner.run },
      });
      expect(removedSkill?.error).toBeUndefined();
      expect(existsSync(skillLink)).toBe(false);
      expect(existsSync(sharedTarget)).toBe(true);
      expect(readFileSync(keepFile, 'utf8')).toBe('do not delete\n');
    });
  });

  test('repair relinks before pruning load.paths, preserves concurrent registrations, and keeps dir if post-uninstall load path remains', async () => {
    const b = makeSymlinkBox();
    const realTurnDir = join(b.realState, 'gbrain', OPENCLAW_TURN_PLUGIN_ID);
    const symlinkTurnDir = join(b.symlinkState, 'gbrain', OPENCLAW_TURN_PLUGIN_ID);
    const concurrentPlugin = join(b.persist, 'concurrent-plugin');
    mkdirSync(concurrentPlugin, { recursive: true });

    await withEnv(b.env, async () => {
      syncOpenclawTurnPlugin({ access, dryRun: false, openclawBin: '/bin/openclaw', run: inProcessOpenclawRunner(b.configPath).run });
      writeFileSync(b.configPath, JSON.stringify({
        plugins: {
          load: { paths: [symlinkTurnDir] },
          entries: { [OPENCLAW_TURN_PLUGIN_ID]: { enabled: true, hooks: { allowConversationAccess: true } } },
          installs: { [OPENCLAW_TURN_PLUGIN_ID]: { source: 'path', sourcePath: symlinkTurnDir, installPath: symlinkTurnDir } },
        },
      }));

      // 1. If relink (plugins install) fails, plugins.load.paths is NOT pruned prematurely.
      const failRelink = inProcessOpenclawRunner(b.configPath);
      const failed = syncOpenclawTurnPlugin({
        access,
        dryRun: false,
        openclawBin: '/bin/openclaw',
        run: (argv) => (argv[1] === 'plugins' && argv[2] === 'install' ? { ok: false, output: 'install boom' } : failRelink.run(argv)),
      });
      expect(failed.action).toBe('print');
      expect(readLoadPaths(b.configPath)).toEqual([symlinkTurnDir]);

      // 2. When relink succeeds and another plugin registers before cleanup reads, cleanup preserves the concurrent plugin AND runs after install --link.
      const baseRunner = inProcessOpenclawRunner(b.configPath);
      const order: string[] = [];
      const res = syncOpenclawTurnPlugin({
        access,
        dryRun: false,
        openclawBin: '/bin/openclaw',
        run: (argv) => {
          order.push(`${argv[1]} ${argv[2]} ${argv[3] ?? ''}`.trim());
          const out = baseRunner.run(argv);
          if (argv[1] === 'plugins' && argv[2] === 'install') {
            // Simulate another plugin registering right after install --link, before cleanup runs.
            const doc = JSON.parse(readFileSync(b.configPath, 'utf8'));
            doc.plugins.load.paths.push(concurrentPlugin);
            writeFileSync(b.configPath, JSON.stringify(doc, null, 2));
          }
          return out;
        },
      });
      expect(res.action).toBe('keep');
      expect(order.indexOf('plugins install --link')).toBeLessThan(order.indexOf('config set plugins.load.paths'));
      expect(readLoadPaths(b.configPath)).toEqual([realTurnDir, concurrentPlugin]);

      // 3. On uninstall with mismatched sourcePath: if post-uninstall load.paths pruning fails, keep the directory intact; when it succeeds, remove cleanly.
      writeFileSync(b.configPath, JSON.stringify({
        plugins: {
          load: { paths: [realTurnDir, concurrentPlugin] },
          entries: { [OPENCLAW_TURN_PLUGIN_ID]: { enabled: true, hooks: { allowConversationAccess: true } } },
          installs: { [OPENCLAW_TURN_PLUGIN_ID]: { source: 'path', sourcePath: symlinkTurnDir, installPath: symlinkTurnDir } },
        },
      }));
      const uninstallBase = inProcessOpenclawRunner(b.configPath);
      const blockedRemove = removeOpenclawTurnPlugin({
        dryRun: false,
        openclawBin: '/bin/openclaw',
        run: (argv) => (argv[1] === 'config' && argv[2] === 'set' ? { ok: false, output: 'config set failed' } : uninstallBase.run(argv)),
      });
      expect(blockedRemove.action).toBe('print');
      expect(existsSync(realTurnDir)).toBe(true);
      expect(readLoadPaths(b.configPath)).toEqual([realTurnDir, concurrentPlugin]);

      // Re-seed mismatched install record and let post-uninstall pruning succeed: dir is removed and only concurrentPlugin remains.
      writeFileSync(b.configPath, JSON.stringify({
        plugins: {
          load: { paths: [realTurnDir, concurrentPlugin] },
          entries: { [OPENCLAW_TURN_PLUGIN_ID]: { enabled: true, hooks: { allowConversationAccess: true } } },
          installs: { [OPENCLAW_TURN_PLUGIN_ID]: { source: 'path', sourcePath: symlinkTurnDir, installPath: symlinkTurnDir } },
        },
      }));
      const cleanRemove = removeOpenclawTurnPlugin({
        dryRun: false,
        openclawBin: '/bin/openclaw',
        run: inProcessOpenclawRunner(b.configPath).run,
      });
      expect(cleanRemove.action).toBe('remove');
      expect(existsSync(realTurnDir)).toBe(false);
      expect(readLoadPaths(b.configPath)).toEqual([concurrentPlugin]);
    });
  });

  test('upgrading a symlinked ~/.openclaw preserves and consolidates instruction and skill-loading ledger identity', async () => {
    const b = makeSymlinkBox();
    const symlinkAgents = join(b.symlinkState, 'workspace', 'AGENTS.md');
    const realAgents = join(b.realState, 'workspace', 'AGENTS.md');

    await withEnv(b.env, async () => {
      // Seed legacy ledger entries recorded under the pre-fix symlink path with created_file: true and mode: 'spring'.
      mkdirSync(b.home, { recursive: true });
      const legacyTarget = { harness: 'openclaw' as const, path: symlinkAgents, role: 'OpenClaw workspace operating instructions', project: false };
      const bfFirst = syncBrainFirst({
        target: legacyTarget,
        access,
        decision: { value: 'accepted', source: 'default' },
        writer: 'gbrain setup openclaw',
        dryRun: false,
      });
      expect(bfFirst.action).toBe('write');
      const sbFirst = syncSkillsBlock({
        target: legacyTarget,
        launcher: b.gbrainBin,
        decision: { value: 'spring', source: 'flag' },
        writer: 'gbrain setup openclaw',
        dryRun: false,
      });
      expect(sbFirst.action).toBe('write');
      expect(readBrainFirstLedger().map((e) => ({ path: e.path, created_file: e.created_file }))).toEqual([
        { path: symlinkAgents, created_file: true },
      ]);
      expect(readSkillLoadingLedger().map((e) => ({ path: e.path, mode: e.mode, created_file: e.created_file }))).toEqual([
        { path: symlinkAgents, mode: 'spring', created_file: true },
      ]);

      // Now resolve the upgraded canonical target: both ledgers match the legacy symlink entry and preserve settings + ownership.
      const canonicalTarget = brainFirstTarget('openclaw');
      expect('error' in canonicalTarget).toBe(false);
      if ('error' in canonicalTarget) return;
      expect(canonicalTarget.path).toBe(realAgents);

      expect(priorBrainFirst('openclaw', realAgents)).toMatchObject({ status: 'installed', created_file: true });
      const priorSkill = priorSkillLoading('openclaw', realAgents);
      expect(priorSkill).toMatchObject({ mode: 'spring', created_file: true });
      expect(resolveSkillLoading(undefined, priorSkill)).toEqual({ value: 'spring', source: 'prior' });

      // Plain re-sync consolidates both ledgers to one entry (no duplicate) and keeps spring mode + created_file: true.
      const bfSecond = syncBrainFirst({
        target: canonicalTarget,
        access,
        decision: { value: 'accepted', source: 'prior' },
        writer: 'gbrain setup openclaw',
        dryRun: false,
      });
      expect(bfSecond.action).toBe('keep');
      const sbSecond = syncSkillsBlock({
        target: canonicalTarget,
        launcher: b.gbrainBin,
        decision: resolveSkillLoading(undefined, priorSkill),
        writer: 'gbrain setup openclaw',
        dryRun: false,
      });
      expect(sbSecond.action).toBe('keep');
      expect(readBrainFirstLedger()).toHaveLength(1);
      expect(readBrainFirstLedger()[0]).toMatchObject({ path: realAgents, created_file: true });
      expect(readSkillLoadingLedger()).toHaveLength(1);
      expect(readSkillLoadingLedger()[0]).toMatchObject({ path: realAgents, mode: 'spring', created_file: true });

      // Removal deletes the file (because created_file: true survived the upgrade) and leaves zero stale ledger entries.
      const sbOff = removeSkillsBlock({ harness: 'openclaw', path: realAgents, dryRun: false });
      expect(sbOff.action).toBe('remove');
      const bfOff = removeBrainFirst({ harness: 'openclaw', path: realAgents, dryRun: false });
      expect(bfOff.action).toBe('remove');
      expect(existsSync(realAgents)).toBe(false);
      expect(existsSync(brainFirstLedgerPath())).toBe(true);
      expect(existsSync(skillLoadingLedgerPath())).toBe(true);
      expect(readBrainFirstLedger()).toEqual([]);
      expect(readSkillLoadingLedger()).toEqual([]);
    });
  });

  test('mixed legacy+canonical ledgers honor the newest opt-out instead of the oldest symlink row', async () => {
    const b = makeSymlinkBox();
    const symlinkAgents = join(b.symlinkState, 'workspace', 'AGENTS.md');
    const realAgents = join(b.realState, 'workspace', 'AGENTS.md');

    await withEnv(b.env, async () => {
      mkdirSync(dirname(brainFirstLedgerPath()), { recursive: true });
      // Legacy ledger with older symlink-path 'installed' followed by newer canonical-path 'declined'
      writeFileSync(brainFirstLedgerPath(), JSON.stringify({
        version: 1,
        entries: [
          { harness: 'openclaw', path: symlinkAgents, status: 'installed', block_version: 1, access, writer: 'gbrain setup openclaw', created_file: true, updated_at: '2026-10-01T00:00:00.000Z' },
          { harness: 'openclaw', path: realAgents, status: 'declined', block_version: 1, access, writer: 'gbrain setup openclaw', created_file: false, updated_at: '2026-11-01T00:00:00.000Z' },
        ],
      }, null, 2));
      expect(priorBrainFirst('openclaw', realAgents)).toMatchObject({ status: 'declined', path: realAgents });

      // Same for skill-loading ledger: older 'spring' symlink row followed by newer 'off' real row
      writeFileSync(skillLoadingLedgerPath(), JSON.stringify({
        version: 1,
        entries: [
          { harness: 'openclaw', path: symlinkAgents, mode: 'spring', block_version: 1, writer: 'gbrain setup openclaw', created_file: true, updated_at: '2026-10-01T00:00:00.000Z' },
          { harness: 'openclaw', path: realAgents, mode: 'off', block_version: 1, writer: 'gbrain setup openclaw', created_file: false, updated_at: '2026-11-01T00:00:00.000Z' },
        ],
      }, null, 2));
      expect(priorSkillLoading('openclaw', realAgents)).toMatchObject({ mode: 'off', path: realAgents });
      expect(resolveSkillLoading(undefined, priorSkillLoading('openclaw', realAgents))).toEqual({ value: 'off', source: 'prior' });
    });
  });

  test('retry removal resumes pruning when only plugins.load.paths remains, trailing-slash sourcePath triggers relink, and unlinking a leaf symlink still unregisters target', async () => {
    const b = makeSymlinkBox();
    const realTurnDir = join(b.realState, 'gbrain', OPENCLAW_TURN_PLUGIN_ID);
    const sharedTarget = join(b.persist, 'shared-external-plugin');
    const keepFile = join(sharedTarget, 'keep.txt');
    mkdirSync(sharedTarget, { recursive: true });
    writeFileSync(keepFile, 'keep\n');

    await withEnv(b.env, async () => {
      // 1. Trailing slash in plugins.installs.<id>.sourcePath triggers relink so exact-string uninstall works.
      syncOpenclawTurnPlugin({ access, dryRun: false, openclawBin: '/bin/openclaw', run: inProcessOpenclawRunner(b.configPath).run });
      writeFileSync(b.configPath, JSON.stringify({
        plugins: {
          load: { paths: [realTurnDir] },
          entries: { [OPENCLAW_TURN_PLUGIN_ID]: { enabled: true, hooks: { allowConversationAccess: true } } },
          installs: { [OPENCLAW_TURN_PLUGIN_ID]: { source: 'path', sourcePath: `${realTurnDir}/`, installPath: `${realTurnDir}/` } },
        },
      }));
      const relinkRunner = inProcessOpenclawRunner(b.configPath);
      const relinked = syncOpenclawTurnPlugin({ access, dryRun: false, openclawBin: '/bin/openclaw', run: relinkRunner.run });
      expect(relinked.unchanged).toBeUndefined();
      expect(JSON.parse(readFileSync(b.configPath, 'utf8')).plugins.installs[OPENCLAW_TURN_PLUGIN_ID].sourcePath).toBe(realTurnDir);

      // 2. Retry remove from real failure state (entries + installs already deleted, only canonical load path remains):
      //    if prune fails, keep dir; when prune succeeds (even if uninstall would fail on missing record), prune and remove dir cleanly.
      writeFileSync(b.configPath, JSON.stringify({
        plugins: { load: { paths: [realTurnDir] }, entries: {}, installs: {} },
      }));
      const retryBlocked = removeOpenclawTurnPlugin({
        dryRun: false,
        openclawBin: '/bin/openclaw',
        run: (argv) => (argv[1] === 'config' && argv[2] === 'set' ? { ok: false, output: 'config set failed' } : { ok: false, output: 'plugin not found' }),
      });
      expect(retryBlocked.action).toBe('print');
      expect(existsSync(realTurnDir)).toBe(true);
      expect(readLoadPaths(b.configPath)).toEqual([realTurnDir]);

      const retryOkRunner = inProcessOpenclawRunner(b.configPath);
      const retryOk = removeOpenclawTurnPlugin({
        dryRun: false,
        openclawBin: '/bin/openclaw',
        run: (argv) => (argv[1] === 'plugins' && argv[2] === 'uninstall' ? { ok: false, output: 'plugin not found' } : retryOkRunner.run(argv)),
      });
      expect(retryOk.action).toBe('remove');
      expect(existsSync(realTurnDir)).toBe(false);
      expect(readLoadPaths(b.configPath)).toEqual([]);

      // 3. Externally deleted symlink leaf while target stays registered in openclaw.json: --remove still unregisters without touching target.
      writeFileSync(b.configPath, JSON.stringify({
        plugins: {
          load: { paths: [sharedTarget] },
          entries: { [OPENCLAW_TURN_PLUGIN_ID]: { enabled: true, hooks: { allowConversationAccess: true } } },
          installs: { [OPENCLAW_TURN_PLUGIN_ID]: { source: 'path', sourcePath: sharedTarget, installPath: sharedTarget } },
        },
      }));
      expect(existsSync(realTurnDir)).toBe(false);
      const orphanRemove = removeOpenclawTurnPlugin({
        dryRun: false,
        openclawBin: '/bin/openclaw',
        run: inProcessOpenclawRunner(b.configPath).run,
      });
      expect(orphanRemove.action).toBe('remove');
      expect(readLoadPaths(b.configPath)).toEqual([]);
      expect(existsSync(keepFile)).toBe(true);
    });
  });

  test('OPENCLAW_PROFILE with symlinked ~/.openclaw-<profile> canonicalizes cleanly', async () => {
    const b = makeSymlinkBox();
    const realProfileState = join(b.persist, '.openclaw-work');
    mkdirSync(realProfileState, { recursive: true });
    symlinkSync(realProfileState, join(b.home, '.openclaw-work'));
    await withEnv({ ...b.env, OPENCLAW_PROFILE: 'work' }, async () => {
      expect(openclawStateDir()).toBe(realProfileState);
      expect(openclawTurnPluginDir()).toBe(join(realProfileState, 'gbrain', OPENCLAW_TURN_PLUGIN_ID));
    });
  });
});
