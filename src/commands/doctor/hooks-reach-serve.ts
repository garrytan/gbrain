/**
 * Do the lifecycle hooks reach a `gbrain serve` of this brain? They have no other way to it: without one, sessions
 * start and run without GBrain's help, and the hooks stay silent by design. Read by the `bootstrap_hooks_heartbeat`
 * check from the hook log, so it also speaks when it has been so for days and nothing runs at the moment.
 */
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfigFileOnly } from '../../core/config.ts';
import type { HookHeartbeatEntry } from '../../core/context/hook-heartbeat.ts';
import { hookIpcForConfig, ipcRunDir, socketHasLiveListener } from '../../core/context/resolve-ipc.ts';
import type { Check } from '../doctor.ts';
import { doctorVerify } from './check-fix.ts';

/** The hooks that ask a serve for context. */
const ASKING = new Set(['session-start', 'user-prompt', 'compact']);
/** Fewer than this in a row is a serve that was just starting or restarting. */
export const UNREACHED_MIN = 3;
/** Older than this, nobody uses the hooks any more. */
const STALE_MS = 14 * 24 * 60 * 60 * 1000;

const NO_ANSWER = new Set(['no_serve', 'ipc_unavailable', 'serve_not_ready']);
const unreached = (e: HookHeartbeatEntry) => e.no_serve === true || (e.outcome === 'degraded' && NO_ANSWER.has(e.reason ?? ''));
/** Proof that a serve answered. An `ok` that asked nobody (`rule_only`, `empty_window`) or cannot tell proves nothing. */
const reached = (e: HookHeartbeatEntry) => e.event === 'session-start' ? e.core_revision !== undefined || e.reason === 'stale_serve_no_core'
  : e.outcome === 'ok' ? e.reason === undefined || e.reason === 'empty_block' || e.reason === 'trimmed' : e.reason === 'server_budget' || e.reason === 'source_mismatch';

/** The hooks since the last answer that found no serve, oldest first; empty when they are fewer than UNREACHED_MIN or long past. */
export function unreachedHooks(log: HookHeartbeatEntry[], now = Date.now()): HookHeartbeatEntry[] {
  const asked = log.filter((e) => ASKING.has(e.event));
  const run = asked.slice(asked.findLastIndex(reached) + 1).filter(unreached);
  const last = Date.parse(run.at(-1)?.ts ?? '');
  return run.length >= UNREACHED_MIN && now - last < STALE_MS ? run : [];
}

type Finding = Pick<Check, 'status' | 'message' | 'fix' | 'details'>;

/** Null when the hooks reach a serve, or there is nothing to say about it. */
export async function hooksReachServeFinding(log: HookHeartbeatEntry[]): Promise<Finding | null> {
  const run = unreachedHooks(log);
  if (run.length === 0) return null;
  // What a hook reads: config.json without this shell's GBRAIN_DATABASE_URL.
  const cfg = loadConfigFileOnly();
  const ipc = await hookIpcForConfig(cfg, process.env.GBRAIN_SOURCE).catch(() => null);
  const live = ipc && await socketHasLiveListener(ipc.socket) ? ipc.socket : null;
  const since = run[0]!.ts, last = run.at(-1)!.ts;
  const what = `the last ${run.length} hooks that asked a gbrain serve of this brain for context reached none (${since} to ${last})`;
  const details = { unreached: run.length, since, last, serve_listening: live !== null };
  if (live) {
    const bound = (() => { try { return statSync(live).mtimeMs; } catch { return Date.now(); } })();
    if (run.filter((e) => Date.parse(e.ts) > bound).length < UNREACHED_MIN) {
      return { status: 'ok', message: `${what}, but one is listening now: the next session gets its context`, details };
    }
    return warn(`${what}, although one is listening: the hooks may start another gbrain than the serve, or it answers too slowly.`,
      'Restart gbrain serve and the agent app, so that both run the installed gbrain; then start a new session.', { ...details, code: 'hooks_reach_no_serve' });
  }
  if (cfg?.database_url && await otherServeListens()) {
    return warn(`${what}, so sessions run without GBrain's help. A gbrain serve is running here, but for another database address than database_url in config.json, which the hooks read.`,
      'Make database_url in config.json name the same host, port, user and database as the address gbrain serve is started with (GBRAIN_DATABASE_URL), then restart gbrain serve.', { ...details, code: 'hooks_read_another_database' });
  }
  return warn(`${what}, so sessions run without GBrain's help, and none is listening now.`,
    'Start one: `gbrain serve --http` keeps running for every session, or connect the agent app with `gbrain setup claude-code` (or `codex`), which starts one with each session. Then start a new session.', { ...details, code: 'hooks_reach_no_serve' });
}

function warn(message: string, wayOut: string, details: Record<string, unknown>): Finding {
  return { status: 'warn', message: `${message} ${wayOut}`, details,
    fix: { consent: [], actor: 'user', requires_exclusive: false, verify: doctorVerify('bootstrap_hooks_heartbeat'), why: 'Hooks have no other way to the brain than a running gbrain serve.', user_message: wayOut } };
}

async function otherServeListens(): Promise<boolean> {
  let names: string[] = [];
  try { names = readdirSync(ipcRunDir()).filter((n) => /^(resolve|read)-.*\.sock$/.test(n)); } catch { return false; } // silent-read-ok: without a run folder no serve listens
  for (const name of names) if (await socketHasLiveListener(join(ipcRunDir(), name))) return true;
  return false;
}
