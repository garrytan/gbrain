/**
 * Thin wrapper over @gskills/core/hook-lane wiring gbrain's host-specs paths,
 * Codex hooks.json reader, detached gbrain spawn, SessionStart saves refresh,
 * and compiled-aware hook-worker entry URL.
 */
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { dormancyRecorder } from '@gskills/core/dormancy';
import {
  readLaneSettings as coreReadLaneSettings,
  runSkillResolverLane as coreRunSkillResolverLane,
  skillResolverOwner as coreSkillResolverOwner,
  type LaneHarness,
  type LaneIo as CoreLaneIo,
} from '@gskills/core/hook-lane';
import type { EffectiveCodexHook, HostAdapters } from '@gskills/core/resolver';
import { assertCatalogName, logsDir } from '@gskills/core/resolver/paths';
import {
  claudeManagedSettingsPaths,
  claudeUserSettingsPath,
  claudeUserSkillsDir,
  codexConfigPath,
  codexHooksPath,
} from '../../bootstrap/host-specs.ts';
import { spawn } from '../../spawn.ts';
import { gbrainHostPaths, gbrainRuntime } from './host.ts';
import { startLaneWorker, workerEntry, WORKER_SRC_PATH } from './lane-worker.ts';

export {
  LANE_DEADLINE_MS,
  LANE_ROUTER_MARGIN_MS,
  LANE_WORKER_START_MS,
  LANE_STDIN_CAP_BYTES,
  HERMES_HOOK_FIELDS,
  LANE_PAYLOAD_CHARS_DEFAULT,
  LANE_PAYLOAD_CHARS_MIN,
  LANE_PAYLOAD_CHARS_MAX,
  CLAUDE_PLUGINS_CATALOG,
  userCatalogName,
  projectCatalogPrefix,
  type LaneHarness,
  type LaneSettings,
  type LaneLogLine,
  type LaneRouterLog,
  type LaneVectorsLog,
} from '@gskills/core/hook-lane';
export { startLaneWorker, WORKER_SRC_PATH };
export type { LaneWorkerPins, LaneWorkerTurn } from './hook-worker.ts';

const SPAWN_INTERVAL_MS = 60_000;
const HOOKS_CAP_BYTES = 1024 * 1024;

function selfArgv(args: readonly string[]): string[] {
  const exec = process.execPath;
  return /[/\\]gbrain(\.exe)?$/.test(exec) ? [exec, ...args] : [exec, process.argv[1]!, ...args];
}

const defaultEnv = (): NodeJS.ProcessEnv => process.env;

function spawnDetachedRaw(argv: readonly string[], env: NodeJS.ProcessEnv): void {
  const child = spawn(argv[0]!, argv.slice(1), { detached: true, stdio: 'ignore', env });
  child.on('error', () => { /* best effort */ });
  child.unref();
}

async function scheduleObserveRefresh(
  home: string,
  harness: LaneHarness,
  spawnFn: (argv: string[]) => void,
): Promise<void> {
  const stamp = join(logsDir(home), `spawn-${assertCatalogName(`observe-${harness}`)}.stamp`);
  try {
    if (Date.now() - (await stat(stamp)).mtimeMs < SPAWN_INTERVAL_MS) return;
  } catch { /* silent-read-ok: no recent spawn stamp yet */ }
  try {
    await mkdir(logsDir(home), { recursive: true, mode: 0o700 });
    await writeFile(stamp, '', { mode: 0o600 });
    spawnFn(selfArgv(['skills', 'saves', '--refresh', '--harness', harness, '--limit', '0', '--json']));
  } catch { /* best effort */ }
}

async function readCodexHooksDirect(hooksFile: string, eventKey: 'SessionStart' | 'UserPromptSubmit'): Promise<readonly EffectiveCodexHook[]> {
  try {
    if ((await stat(hooksFile)).size > HOOKS_CAP_BYTES) return [];
    const doc = JSON.parse(await readFile(hooksFile, 'utf8')) as { hooks?: Record<string, unknown> } | null;
    const groups = doc?.hooks?.[eventKey];
    if (!Array.isArray(groups)) return [];
    const out: EffectiveCodexHook[] = [];
    for (const g of groups) {
      const hooks = (g as { hooks?: unknown } | null)?.hooks;
      if (!Array.isArray(hooks)) continue;
      for (const e of hooks) {
        const command = (e as { command?: unknown } | null)?.command;
        if (typeof command === 'string') out.push({ command });
      }
    }
    return out;
  } catch { /* silent-read-ok: missing or unreadable Codex hooks.json means no Codex carrier */
    return [];
  }
}

function laneRuntime(env: NodeJS.ProcessEnv | undefined, managedDir: string | undefined) {
  const paths = env
    ? gbrainHostPaths({ env, managedDir })
    : {
        ...gbrainHostPaths({ managedDir }),
        claudeUserSettings: claudeUserSettingsPath(),
        claudeManagedSettings: claudeManagedSettingsPaths(managedDir),
        claudeUserSkillsDir: claudeUserSkillsDir(),
        codexHooksFile: codexHooksPath(),
        codexConfigFile: codexConfigPath(),
      };
  return gbrainRuntime({ env, managedDir, paths });
}

export async function readLaneSettings(home: string, env: NodeJS.ProcessEnv = defaultEnv()) {
  return coreReadLaneSettings(join(home, 'config.json'), env);
}

export async function skillResolverOwner(
  harness: LaneHarness,
  event: 'user-prompt' | 'session-start',
  cwd: string,
  managedDir?: string,
): Promise<string | undefined> {
  const runtime = laneRuntime(undefined, managedDir);
  return coreSkillResolverOwner(
    harness,
    event,
    cwd,
    runtime,
    {
      effectiveCodexHooks: (eventKey) => readCodexHooksDirect(runtime.paths.codexHooksFile, eventKey),
      resolveForeignConfigFile: (root) => join(root, 'config.json'),
    },
    defaultEnv(),
  );
}

export interface LaneIo extends Omit<CoreLaneIo, 'runtime' | 'adapters' | 'workerEntryUrl'> {
  spawn?: (argv: string[]) => void;
  managedDir?: string;
}

export async function runSkillResolverLane(event: string, harness: LaneHarness, io: LaneIo = {}): Promise<number> {
  const runtime = laneRuntime(io.env, io.managedDir);
  const env = io.env ?? defaultEnv();
  const spawnWithIo = (argv: string[]) => (io.spawn ? io.spawn(argv) : spawnDetachedRaw(argv, env));
  const adapters: HostAdapters = {
    effectiveCodexHooks: (eventKey) => readCodexHooksDirect(runtime.paths.codexHooksFile, eventKey),
    resolveForeignConfigFile: (root) => join(root, 'config.json'),
    dormancy: dormancyRecorder,
    onSessionStartRefresh: (h, home) => scheduleObserveRefresh(home, h, spawnWithIo),
    spawn: {
      spawnDetached(argv, opts) {
        const cmd = argv[0] === 'gbrain' ? selfArgv(argv.slice(1)) : [...argv];
        if (io.spawn) { io.spawn(cmd); return true; }
        spawnDetachedRaw(cmd, opts.env ?? env);
        return true;
      },
      spawnSync() {
        return { status: null, stdout: '', stderr: '', timedOut: false };
      },
    },
  };
  const stdin = io.stdin ?? (harness === 'hermes' && typeof Bun !== 'undefined'
    ? (Bun.stdin.stream() as unknown as NodeJS.ReadableStream & { isTTY?: boolean })
    : undefined);
  return coreRunSkillResolverLane(event, harness, {
    ...io,
    ...(stdin ? { stdin } : {}),
    runtime,
    adapters,
    workerEntryUrl: workerEntry(),
  });
}
