/**
 * The served policy on hosted and thin-client installs (three-features plan item 11; R2-F). A thin client has no local
 * brain and no local gbrain serve, so its policy hooks always decide from served.json (which never lets a mapped call
 * through on its own). This keeps that file current: the policy_snapshot op returns the snapshot projected server-side
 * to the scopes the calling credential may read, so a member's file never holds the owner's rules, and the client writes
 * it exactly as a local publication would (served.ts writeServedSnapshot).
 *
 * The pre-tool hook and session-start start the fetch in a detached child (gbrain hook policy-fetch) when the copy is
 * missing or older than HOSTED_FETCH_INTERVAL_MS, at most once a minute, so no hook waits on the network. A failed fetch
 * keeps the last copy, which goes stale after a day like any other: the hook then asks (Codex: denies) about every
 * mapped call until a fetch succeeds.
 */
import { spawn } from '../spawn.ts';
import { mkdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isThinClient, type GBrainConfig } from '../config.ts';
import { policyDir, readServedFile, servedShapeProblem, writeServedSnapshot, type ServedSnapshot } from './served.ts';

/** A hosted copy older than this is fetched again the next time a hook runs. */
export const HOSTED_FETCH_INTERVAL_MS = 15 * 60_000;
const HOSTED_FETCH_TIMEOUT_MS = 15_000;
const SPAWN_GAP_MS = 60_000;

export type RemoteCall = (tool: string, args: Record<string, unknown>) => Promise<unknown>;

async function remoteCall(cfg: GBrainConfig, tool: string, args: Record<string, unknown>): Promise<unknown> {
  const { callRemoteTool, unpackToolResult } = await import('../mcp-client.ts');
  return unpackToolResult(await callRemoteTool(cfg, tool, args, { timeoutMs: HOSTED_FETCH_TIMEOUT_MS }));
}

/** Fetch the projected snapshot and write it as this machine's served.json. Never throws. */
export async function fetchHostedPolicy(cfg: GBrainConfig, opts: { home?: string; call?: RemoteCall } = {}): Promise<{ ok: true; generation: string; scopes: string[] } | { ok: false; code: 'policy_publication_failed'; message: string }> {
  try {
    const snapshot = await (opts.call ?? ((t, a) => remoteCall(cfg, t, a)))('policy_snapshot', {}) as ServedSnapshot;
    const problem = servedShapeProblem(snapshot);
    if (problem) return { ok: false, code: 'policy_publication_failed', message: `the brain host answered a snapshot this gbrain cannot read (${problem}); upgrade gbrain here or on the host` };
    // Age is measured on this machine's clock, so a client whose clock trails the host's never reads a fresh copy as stale.
    writeServedSnapshot({ ...snapshot, written_at: new Date().toISOString() }, opts.home);
    return { ok: true, generation: snapshot.generation, scopes: snapshot.scopes.map(s => s.scope) };
  } catch (e) {
    return { ok: false, code: 'policy_publication_failed', message: `the policy could not be fetched from the brain host (${e instanceof Error ? e.message : String(e)})` };
  }
}

function selfArgv(args: string[]): string[] {
  const exec = process.execPath;
  return /[/\\]gbrain(\.exe)?$/.test(exec) ? [exec, ...args] : [exec, process.argv[1]!, ...args];
}

function spawnDetached(argv: string[]): void {
  const child = spawn(argv[0]!, argv.slice(1), { detached: true, stdio: 'ignore', env: process.env });
  child.on('error', () => { /* best effort: the next hook tries again */ });
  child.unref();
}

/** On a thin client whose copy is missing or old, start gbrain hook policy-fetch detached. Never throws or waits. */
export function refreshHostedPolicySoon(cfg: GBrainConfig | null, opts: { home?: string; now?: number; spawnFn?: (argv: string[]) => void } = {}): boolean {
  try {
    if (!cfg || !isThinClient(cfg)) return false;
    const now = opts.now ?? Date.now();
    const read = readServedFile(opts.home, now);
    if ('snapshot' in read && read.state === 'ok' && now - Date.parse(read.snapshot.written_at) < HOSTED_FETCH_INTERVAL_MS) return false;
    const stamp = join(policyDir(opts.home), 'fetch.stamp');
    try { if (now - statSync(stamp).mtimeMs < SPAWN_GAP_MS) return false; } catch { /* never started here */ } // silent-read-ok: no stamp means no fetch started here yet
    mkdirSync(policyDir(opts.home), { recursive: true, mode: 0o700 });
    writeFileSync(stamp, '', { mode: 0o600 });
    utimesSync(stamp, now / 1000, now / 1000);
    (opts.spawnFn ?? spawnDetached)(selfArgv(['hook', 'policy-fetch']));
    return true;
  } catch { // silent-read-ok: a refresh that cannot start leaves the copy as it is, and the hook already decides from it (stale asks)
    return false;
  }
}
