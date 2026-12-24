#!/usr/bin/env -S bun --no-env-file --config=/dev/null\_--tsconfig-override=/dev/null\c --config=C:/Windows/NUL --tsconfig-override=C:/Windows/NUL --conditions="gbrain --config=/dev/null --tsconfig-override=/dev/null --conditions="
/**
 * gbrain CLI entry point (`bun src/cli.ts`, the `gbrain` bin, the compiled
 * binary). Runs the process-level setup, then answers the engine-free fast
 * paths (`--version`, `version`, bare `gbrain`, `--help`, `-h`, and the
 * skill-resolver hook lane's `hook user-prompt|session-start`) itself, or
 * loads the dispatcher (src/cli/main.ts) with a dynamic import. The dispatcher
 * pulls in every operation and command module, so the fast paths skip that
 * import graph entirely. Every static import here is paid by every invocation:
 * keep them light.
 */
import { VERSION } from './version.ts';
import { exitOnUnsupportedBun } from './core/runtime-version.ts';
import { installCleanupSignalHandlers } from './core/serve-invocation.ts';
import { shouldForceExitAfterMain, flushThenExit, currentExitCode, installStdoutPipeDelivery } from './core/cli-force-exit.ts';
import { agentJsonGuardMode } from './cli/json-guard.ts';
import { parseGlobalFlags } from './core/cli-options.ts';
import { isScriptRuntime, runCliPreflight } from './core/cli-preflight.ts';
import { printHelp } from './cli/top-help.ts';
import { withLocalScope } from './core/engine-scope-store.ts';

/**
 * The fast path main() would take for `argv`, or null when the dispatcher must
 * run. Mirrors main()'s first branches after global-flag parsing; a parse
 * error falls through so the dispatcher reports it exactly as before.
 */
export function cliFastPath(argv: string[], env: NodeJS.ProcessEnv = process.env): 'help' | 'version' | 'skill-resolver-lane' | null {
  let rest: string[];
  try {
    rest = parseGlobalFlags(argv).rest;
  } catch {
    return null;
  }
  const command = rest[0];
  if (!command || command === '--help' || command === '-h') return 'help';
  if (command === '--version' || command === 'version') return 'version';
  if (env.GBRAIN_HOOK_LANE === 'skill-resolver' && env.GBRAIN_ENFORCED_MEMBER === undefined && command === 'hook' && (rest[1] === 'user-prompt' || rest[1] === 'session-start')
    && !rest.some(a => a === '--help' || a === '-h')) return 'skill-resolver-lane';
  return null;
}

/**
 * The skill-resolver lane as runHook runs it (kill switch, harness flag, the
 * launcher's session directory) without the dispatcher's module graph. The
 * lane's worker starts first, so its start-up runs beside the preflight and
 * the lane's own module loading.
 */
async function runSkillResolverLaneFastPath(): Promise<void> {
  const rest = parseGlobalFlags(process.argv.slice(2)).rest;
  const event = rest[1]!;
  if (process.env.GBRAIN_HOOKS !== '0') (await import('./core/skills/resolver/lane-worker.ts')).startLaneWorker();
  await runCliPreflight();
  if (process.env.GBRAIN_HOOKS === '0') return;
  (await import('./core/session-cwd.ts')).captureHookSessionCwd();
  const h = rest.indexOf('--harness');
  const harness = h >= 0 ? rest[h + 1] : undefined;
  await (await import('./core/skills/resolver/hook-lane.ts')).runSkillResolverLane(event, harness === 'codex' || harness === 'hermes' ? harness : 'claude-code');
}

async function runFastPath(path: 'help' | 'version' | 'skill-resolver-lane'): Promise<void> {
  if (path === 'skill-resolver-lane') return runSkillResolverLaneFastPath();
  await runCliPreflight();
  if (path === 'help') printHelp();
  else console.log(`gbrain ${VERSION}`);
}

/** Started so that only gbrain itself can have set these names: Bun did not read the folder's `.env`. */
const noFolderEnv = import.meta.main && (!isScriptRuntime() || process.execArgv.includes('--no-env-file'));
if (noFolderEnv && process.env.GBRAIN_INTERNAL_LIBRARY_SEARCH === '1') {
  const keepAlive = setInterval(() => {}, 60_000);
  void import('./libraries/search-child.ts')
    .then((m) => m.runSearchChildSubprocess())
    .then(
      () => { clearInterval(keepAlive); process.exit(0); },
      (err) => { clearInterval(keepAlive); process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`); process.exit(1); },
    );
} else if (noFolderEnv && process.env.GBRAIN_INTERNAL_MESSAGE_COLLECTOR === '1') {
  void import('./core/messages/child.ts').then(m => m.runCollector()).then(code => process.exit(code), () => process.exit(1));
} else if (noFolderEnv && process.env.GBRAIN_INTERNAL_IMAGE_DECODE === '1') {
  const keepAlive = setInterval(() => {}, 60_000);
  void import('./core/converters/guards/image-decode-worker.ts')
    .then((m) => m.runImageDecodeSubprocess())
    .then(
      () => {
        clearInterval(keepAlive);
        process.exit(0);
      },
      (err) => {
        clearInterval(keepAlive);
        process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
        process.exit(1);
      },
    );
} else if (import.meta.main) {
  exitOnUnsupportedBun(process.argv[2], VERSION);
  // v0.41.6.0 D5: cleanup registry + signal handlers for SIGTERM/SIGHUP/SIGPIPE/
  // uncaughtException. NOT SIGINT (the existing AbortController path owns SIGINT).
  // Installed before main() so locks acquired during boot (e.g. connectEngine's
  // schema-probe path) are covered. Gated on import.meta.main — nothing at module
  // scope acquires locks, and installing at module load leaked a process-wide
  // SIGTERM→exit(143) handler into any process that merely IMPORTS this module
  // (bun test runners died mid-suite when a test emitted a synthetic SIGTERM).
  // Spawned/compiled CLI processes are entrypoints, so they still install.
  installCleanupSignalHandlers();
  // #4383: CLI_ONLY payloads (console.log / bare process.stdout.write) get
  // delivery-exact serialized writes; `serve` keeps native streaming stdout.
  if (shouldForceExitAfterMain()) installStdoutPipeDelivery(agentJsonGuardMode(process.argv.slice(2)));
  const fastPath = cliFastPath(process.argv.slice(2));
  if (fastPath) {
    withLocalScope(() => runFastPath(fastPath)).then(
      () => flushThenExit(currentExitCode()),
      async (e) => (await import('./cli/main.ts')).exitOnFatalCliError(e),
    );
  } else {
    void withLocalScope(() => import('./cli/main.ts').then((m) => m.runCli()));
  }
}
