/**
 * A stand-in for OpenClaw's api.runtime.system.runCommandWithTimeout, and a record of what the gateway's own process starts.
 * Import it before the plugin: from then on every child_process start outside the runner is listed in `startedHere`.
 * Like OpenClaw's, the runner resolves for every program that ran, with an exit code, a timeout or an abort, and rejects
 * only when the program could not be started.
 */
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const { spawn } = childProcess;
export const startedHere = [];
export const throughRunner = [];

for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']) {
  const real = childProcess[name];
  childProcess[name] = (...args) => { startedHere.push([args[0], ...(Array.isArray(args[1]) ? args[1] : [])].join(' ')); return real(...args); };
}
syncBuiltinESMExports();

export function runCommandWithTimeout(argv, { timeoutMs, input, env, baseEnv = process.env, cwd, signal }) {
  throughRunner.push(argv.join(' '));
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { cwd, env: { ...baseEnv, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', termination = 'exit';
    const stop = (why) => () => { termination = why; child.kill('SIGKILL'); };
    const timer = timeoutMs === undefined ? undefined : setTimeout(stop('timeout'), timeoutMs);
    signal?.addEventListener('abort', stop('signal'), { once: true });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    child.stdout.setEncoding('utf8').on('data', (text) => { stdout += text; });
    child.stderr.setEncoding('utf8').on('data', (text) => { stderr += text; });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('close', (code, killedBy) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code: termination === 'timeout' ? code || 124 : code, signal: killedBy, killed: child.killed, termination, noOutputTimedOut: false });
    });
  });
}
