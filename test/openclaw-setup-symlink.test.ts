/**
 * GST-4740: gbrain setup openclaw canonicalizes symlinked OpenClaw state and
 * plugin paths and deduplicates plugins.load.paths by canonical realpath so
 * symlinked ~/.openclaw mounts never accumulate duplicate entries.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runCli } from './helpers/cli-spawn.ts';
import { withEnv } from './helpers/with-env.ts';
import { canonicalizePath, openclawConfigPath, openclawStateDir, type BrainFirstAccess } from '../src/core/setup/brain-first.ts';
import { OPENCLAW_TURN_PLUGIN_ID, dedupeOpenclawPluginLoadPaths, openclawPluginRegistered, openclawTurnPluginDir, syncOpenclawTurnPlugin } from '../src/core/setup/openclaw-turn-plugin.ts';
import { OPENCLAW_SKILL_PLUGIN_ID, openclawSkillPluginDir } from '../src/core/setup/openclaw-skill-plugin.ts';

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
 *   (the exact upstream behavior that duplicates symlink + realpath entries);
 * - `config set plugins.load.paths <json> --strict-json` parses strict JSON and replaces the array;
 * - `plugins enable <id>` and `config set plugins.entries.<id>.hooks.allowConversationAccess true` update entries.
 */
const FAKE_OPENCLAW_SCRIPT = String.raw`#!/bin/sh
echo "$*" >> "$OPENCLAW_CALLS"
cfg="${"$"}{OPENCLAW_CONFIG_PATH:-${"$"}{OPENCLAW_STATE_DIR:-$HOME/.openclaw}/openclaw.json}"
case "$1 $2" in
  "plugins install")
    node -e '
      const fs = require("fs");
      const [cfgPath, linkPath] = process.argv.slice(1);
      const doc = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, "utf8")) : {};
      doc.plugins = doc.plugins || {};
      doc.plugins.load = doc.plugins.load || {};
      const existing = Array.isArray(doc.plugins.load.paths) ? doc.plugins.load.paths : [];
      doc.plugins.load.paths = Array.from(new Set([...existing, linkPath]));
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
      const doc = readDoc();
      doc.plugins = doc.plugins || {};
      doc.plugins.load = doc.plugins.load || {};
      const existing = Array.isArray(doc.plugins.load.paths) ? doc.plugins.load.paths : [];
      doc.plugins.load.paths = Array.from(new Set([...existing, argv[4]]));
      writeFileSync(configPath, JSON.stringify(doc, null, 2));
    } else if (argv[1] === 'plugins' && argv[2] === 'enable') {
      const doc = readDoc();
      doc.plugins = doc.plugins || {};
      doc.plugins.entries = doc.plugins.entries || {};
      doc.plugins.entries[argv[3]!] = { ...(doc.plugins.entries[argv[3]!] || {}), enabled: true };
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
      const noBin = syncOpenclawTurnPlugin({ access, dryRun: false, openclawBin: null });
      expect(noBin.action).toBe('print');
      expect(noBin.commands).toEqual([
        `openclaw config set plugins.load.paths '${JSON.stringify([realTurnDir])}' --strict-json`,
      ]);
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
