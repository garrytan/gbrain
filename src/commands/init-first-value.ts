/**
 * `gbrain init`'s first-run step (GST-4182 A5b, A5c). runInit calls
 * finishFirstRun once, after the branch that ran has closed its engine (so the
 * PGLite lock is free); it does nothing unless that branch created a new brain.
 *
 *  - Setup migrations: the ones a new brain starts with are finished with
 *    setup's fresh-brain policy (setup-migrations.ts) through a child of this
 *    same CLI, so a new brain lists none pending and holds what
 *    `gbrain apply-migrations --yes --no-autopilot-install` would leave
 *    (preferences, the shared-skills checkpoint). v0.11.0 stays pending when
 *    it would edit a host AGENTS.md or cron manifest, as in setup.
 *  - Memory check: a throwaway check brain under a temp HOME and GBRAIN_HOME
 *    (keyless, no database URL, no provider key), where child commands create
 *    a PGLite brain, `remember` a unique nonce (content_origin tool_output,
 *    provenance install-check) and `recall` it; the temp home is deleted
 *    either way. The user's brain gets no test fact.
 *  - Readout: engine, brain path, keys, setup migrations, the memory check
 *    and the hosted option (once), then the quickstart, last on screen. With
 *    --json the same facts are the document's `first_value`.
 *
 * GBRAIN_INIT_SKIP_FIRST_RUN=1 skips the migrations and the check and leaves
 * init's output as it was before (the pending line, no first_value): the check
 * brain's own init sets it, and so do the test preloads, so the hundreds of
 * tests that create a brain do not each run both (the tests of this step
 * unset it).
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, configPath, type GBrainConfig } from '../core/config.ts';
import { listRecipes } from '../core/ai/recipes/index.ts';
import { resolveChildCliInvocation } from '../core/minions/job-isolation.ts';
import { hostedOptionMuted, writeHostedOption } from '../core/onboard/hosted-option.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { bunSpawn } from '../core/spawn.ts';
import type { McpSurface } from '../mcp/surface.ts';
import { takeFreshInstallStamp } from './migrations/fresh-install.ts';
import { harnessRegistrationCommand } from './init-first-run.ts';
import { setInitJsonResult } from './init-json.ts';
import { applyFreshSetupMigrations, setupMigrationsLine, type SetupMigrationsOutcome } from './setup-migrations.ts';

export const SKIP_FIRST_RUN_ENV = 'GBRAIN_INIT_SKIP_FIRST_RUN';
const STEP_TIMEOUT_MS = 90_000;
const ENGINE_LABEL: Record<GBrainConfig['engine'], string> = { pglite: 'PGLite (local Postgres)', postgres: 'Postgres', rust: 'Rust' };

export interface MemoryCheck { status: 'passed' | 'failed' | 'skipped'; code?: string; message?: string; elapsed_ms?: number; check_brain_deleted?: boolean }
interface QuickstartOpts { emptyBrain?: boolean; onPglite?: boolean; keyless?: boolean; surface?: McpSurface }

let quickstart: QuickstartOpts | null = null;
/** The human epilogues hand their quickstart here, so it prints after the readout. */
export function deferQuickstart(opts: QuickstartOpts): void {
  quickstart = opts;
}

/** The check brain's environment: its own HOME and GBRAIN_HOME, no database URL, no brain pin, no provider key. */
function checkEnv(home: string): Record<string, string> {
  const drop = new Set(['DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_SOURCE', 'GBRAIN_BRAIN_ID', 'GBRAIN_JOB_CHILD_CLI', 'GBRAIN_SURFACE', 'GBRAIN_IN_AGENT_SETUP', 'GBRAIN_REMOTE_CLIENT_SECRET',
    ...listRecipes().flatMap(r => [...(r.auth_env?.required ?? []), ...(r.auth_env?.optional ?? [])])]);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !drop.has(k)) env[k] = v;
  return { ...env, HOME: home, USERPROFILE: home, GBRAIN_HOME: home, [SKIP_FIRST_RUN_ENV]: '1', GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_NO_AUTOPILOT_INSTALL: '1' };
}

/** Save a unique nonce on a throwaway check brain and require recall to return it; the check brain is deleted either way. */
export async function memoryCheck(cli: readonly string[]): Promise<MemoryCheck> {
  const started = Date.now();
  const nonce = `gbrain-first-run-check-${crypto.randomUUID()}`;
  let home = '';
  let env: Record<string, string> = {};
  const step = async (verb: string, args: string[]): Promise<any> => {
    const child = bunSpawn([...cli, ...args, '--json'], { cwd: home, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: STEP_TIMEOUT_MS });
    const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (exit !== 0) throw Object.assign(new Error(`gbrain ${verb} exited ${exit}: ${err.trim().split('\n').at(-1) ?? ''}`), { code: `check_${verb}_failed` });
    return JSON.parse(out);
  };
  let result: MemoryCheck;
  try {
    home = mkdtempSync(join(tmpdir(), 'gbrain-first-run-check-'));
    env = checkEnv(home);
    await step('init', ['init', '--pglite', '--no-embedding']);
    await step('remember', ['--brain', 'host', 'remember', `gbrain first-run memory check ${nonce}`, '--content-origin', 'tool_output', '--provenance', 'install-check']);
    const recalled = await step('recall', ['--brain', 'host', 'recall', '--query', nonce]);
    const found = (recalled.facts ?? []).some((f: { fact?: unknown }) => String(f.fact ?? '').includes(nonce));
    result = found ? { status: 'passed' } : { status: 'failed', code: 'nonce_not_recalled', message: 'recall did not return the note the check brain had just saved' };
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    result = { status: 'failed', code: typeof code === 'string' && code.startsWith('check_') ? code : 'check_failed', message: e instanceof Error ? e.message : String(e) };
  }
  try { if (home) rmSync(home, { recursive: true, force: true }); } catch { /* reported as check_brain_deleted: false */ }
  return { ...result, elapsed_ms: Date.now() - started, check_brain_deleted: !home || !existsSync(home) };
}

/** The memory check as one readout clause; setup prints it for the brain its init child created. */
export function memoryLine(m: MemoryCheck): string {
  if (m.status === 'passed') return `passed: a throwaway check brain saved a note and recalled it (${((m.elapsed_ms ?? 0) / 1000).toFixed(1)} s), then was deleted; your brain holds no test fact`;
  if (m.status === 'skipped') return `skipped (${m.code})`;
  return `failed (${m.code}): ${m.message}. Your brain was created; \`gbrain doctor\` checks it`;
}

function printQuickstart(opts: QuickstartOpts): void {
  const register = harnessRegistrationCommand(opts.surface);
  console.log('');
  console.log(`→ Do this next — give your agent memory${register ? ' (copy this command)' : ''}:`);
  if (register) console.log(`  ${register}`);
  else console.log('  (register gbrain with your agent app first: install gbrain globally so the registration can use its absolute path, then follow docs/protocol/MEMORY_VERBS_v1.md)');
  console.log('Then open a NEW session of your agent: it saves what you ask it to remember and recalls it in later sessions.');
  console.log('');
  console.log('Note: memories agents save are readable by every agent connected to');
  console.log('this brain; use visibility:"private" for local-only facts.');
  console.log('Other harnesses (Codex, OpenClaw): docs/protocol/MEMORY_VERBS_v1.md');
  console.log('If `claude` is not found: install Claude Code first, or use the per-harness blocks in that doc.');
  console.log('');
  console.log('More: '
    + (opts.emptyBrain ? `bulk-load notes \`gbrain import <dir>${opts.keyless ? ' --no-embed' : ''}\` · ` : '')
    + (opts.onPglite ? 'scale up `gbrain migrate --to postgres --plan` · ' : '')
    + 'health `gbrain doctor`');
}

/** runInit's last step: finish a new brain's setup migrations, run the memory check, then the readout or `first_value`. */
export async function finishFirstRun(json: boolean): Promise<void> {
  const stamp = takeFreshInstallStamp();
  const shown = quickstart;
  quickstart = null;
  if (!stamp) {
    if (shown) printQuickstart(shown);
    return;
  }
  const skip = process.env[SKIP_FIRST_RUN_ENV] === '1';
  const { GBRAIN_JOB_CHILD_CLI: _workerCli, ...ownEnv } = process.env;
  const invocation = skip ? null : resolveChildCliInvocation(ownEnv, process.execPath, process.argv[1], () => null);
  const cli = invocation ? [invocation.cmd, ...invocation.argsPrefix] : null;
  let o: SetupMigrationsOutcome | null = null;
  try { o = cli ? applyFreshSetupMigrations(cli) : null; } catch { /* the brain exists; the pending line below names the finishing command */ }
  console.error(setupMigrationsLine('init', stamp.stamped.length, stamp.pending_fresh_install, o));
  const memory: MemoryCheck = cli && (json || shown) ? await memoryCheck(cli) : { status: 'skipped', code: skip ? SKIP_FIRST_RUN_ENV : cli ? 'no_readout' : 'no_cli_for_children' };
  if (o?.failed) setCliExitVerdict(1); // failed setup is not a complete setup; deferred host-file work (pending) stays exit 0
  const pending = o ? o.left : stamp.pending_fresh_install;
  const migrations = { applied: o?.applied ?? [], pending, ...(o?.failed ? { failed: o.failed } : {}) };
  if (json) return skip ? undefined : setInitJsonResult({ first_value: { setup_migrations: migrations, memory_check: memory } });
  if (!shown) return;
  const cfg = loadConfig();
  console.log('');
  console.log('First run:');
  console.log(`  Engine: ${ENGINE_LABEL[cfg?.engine ?? 'pglite']}, ${cfg?.database_path ? `brain at ${cfg.database_path}` : `its URL is in ${configPath()}`}`);
  console.log(cfg?.embedding_disabled ? '  Keys: none (keyless: keyword search, and nothing leaves this machine)' : `  Keys: embedding with ${cfg?.embedding_model ?? 'the configured provider'}`);
  console.log(`  Setup migrations: ${migrations.applied.length} applied; ${o?.failed ? `one failed (${o.failed}); ` : ''}${pending.length ? `${pending.length} pending (gbrain apply-migrations --yes --no-autopilot-install)` : 'none pending'}.`);
  console.log(`  Memory check: ${memoryLine(memory)}.`);
  writeHostedOption('init', hostedOptionMuted());
  printQuickstart(shown);
}
