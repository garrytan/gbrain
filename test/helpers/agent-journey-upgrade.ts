/**
 * The brain and the CLI runners shared by the upgrade fixtures: test/agent-journey-upgrade.serial.test.ts,
 * test/agent-journey-upgrade-harness.serial.test.ts and test/agent-journey-upgrade-jobs.serial.test.ts.
 * Keyless PGLite in hermetic HOME = GBRAIN_HOME; real subprocess CLI (`bun --no-env-file src/cli.ts`), hard timeouts.
 */
import { expect } from 'bun:test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { makeDoctorHome, runGbrain, type DoctorHome, type GbrainRun } from './doctor-json-golden.ts';
import { PROVIDER_ENV_KEYS } from './provider-env.ts';

const REPO = join(import.meta.dir, '..', '..');
export const CLI = join(REPO, 'src', 'cli.ts');
export const MARKER = 'zelkova-upgrade-fixture';

const homes: DoctorHome[] = [];
/** Each test file calls this from its afterAll. */
export function cleanUp(): void { for (const h of homes) h.cleanup(); }

/** A hermetic home without the bundled skills, removed by cleanUp(). */
export function upgradeHome(prefix: string): DoctorHome {
  const h = makeDoctorHome(prefix);
  homes.push(h);
  rmSync(h.skillsDir, { recursive: true, force: true });
  return h;
}

/** A hermetic home with a keyless PGLite brain and three imported notes (the frozen capture's fixture). */
export async function upgradedBrain(prefix: string, initArgs: string[] = ['init', '--pglite', '--no-embedding'], env: Record<string, string | undefined> = {}): Promise<DoctorHome> {
  const h = upgradeHome(prefix);
  const init = await run(h, initArgs, env);
  expect(init.exitCode, init.stderr).toBe(0);
  const notes = join(h.home, 'notes');
  mkdirSync(notes, { recursive: true });
  for (const n of ['alpha', 'beta', 'gamma']) {
    writeFileSync(join(notes, `${n}.md`), `---\ntitle: ${n} note\n---\n\n# ${n} note\n\nThe ${MARKER} ${n} fact lives here.\n`);
  }
  const imported = await run(h, ['import', notes, '--no-embed'], env);
  expect(imported.exitCode, imported.stderr).toBe(0);
  return h;
}

/** The hermetic CLI env of test/helpers/doctor-json-golden.ts (no network preload when `net` is set). */
export function childEnv(h: DoctorHome, extra: Record<string, string | undefined> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  for (const k of PROVIDER_ENV_KEYS) delete env[k];
  for (const k of ['DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_REMOTE_CLIENT_SECRET', 'GBRAIN_PGLITE_SNAPSHOT', 'GBRAIN_SKILLS_DIR', 'GBRAIN_SOURCE',
    'GBRAIN_SERVE_FAIL_FAST', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_SANDBOX', 'CODEX_CI', 'CODEX_HOME', 'OPENCODE', 'OPENCODE_PID', 'XDG_CONFIG_HOME']) delete env[k];
  Object.assign(env, {
    HOME: h.home, GBRAIN_HOME: h.home, GBRAIN_AUDIT_DIR: join(h.home, 'audit'), GBRAIN_SKIP_STARTUP_HOOKS: '1', NO_COLOR: '1',
    PATH: [join(h.home, 'bin'), '/usr/bin', '/bin'].join(delimiter),
  });
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

export function run(h: DoctorHome, args: string[], env: Record<string, string | undefined> = {}, timeoutMs = 120_000): Promise<GbrainRun> {
  return runGbrain(h, args, env, timeoutMs);
}

/** A CLI run with network allowed (row 5 talks to the local provider stub). */
export async function runNet(h: DoctorHome, args: string[], env: Record<string, string | undefined>, timeoutMs = 120_000) {
  const proc = Bun.spawn([process.execPath, '--no-env-file', CLI, ...args], { cwd: h.work, env: childEnv(h, env), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const killer = setTimeout(() => proc.kill(9), timeoutMs);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { stdout, stderr, exitCode };
  } finally {
    clearTimeout(killer);
  }
}

/** A section of the contract v1 release entry (v0.60.46.0), which later entries may repeat headings of. */
export function changelogSection(heading: string): string {
  const entry = readFileSync(join(REPO, 'CHANGELOG.md'), 'utf8').split('\n## [0.60.46.0]')[1] ?? '';
  const after = entry.split(heading)[1] ?? '';
  return after.split('\n## [')[0];
}
