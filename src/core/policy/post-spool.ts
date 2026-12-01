/**
 * The post-tool spool (GST-4183 3c-B part 2): a post-tool hook that cannot reach gbrain serve keeps the call on disk
 * instead of dropping it, so a spend held at pre (or answered from the file and approved in the harness) is still
 * settled or recorded once serve is back. Without it the hold ages out after HOLD_TTL_MS and the spend stops counting
 * toward a week or month budget a day after it ran.
 *
 * One JSON line per call in <gbrain home>/policy/post-spool.jsonl (0600 in a 0700 directory): the harness, the tool,
 * the bounded input, the tool_use_id and when the call ended; never more than SPOOL_MAX_BYTES. gbrain serve replays it
 * on every publisher tick (served.ts): the file is renamed first, so two serves never replay one line twice, and each
 * line goes through the same post handler with the time it was spooled. The ledger keys every hook write by its
 * tool_use_id, so a line replayed twice still records the call once: a claimed file is removed only after its lines are
 * settled or put back, and a serve that dies mid-replay leaves it for the next tick. A line whose replay throws is put
 * back for the next tick.
 */
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import type { GBrainConfig } from '../config.ts';
import type { PolicyHookRequest } from '../context/policy-hook-ipc.ts';
import { policyDir } from './served.ts';

export const SPOOL_MAX_BYTES = 4 * 1024 * 1024;

export interface SpooledPost { at: string; harness: string; tool: string; input: unknown; tool_use_id: string; session?: string; failed?: true; truncated?: true }

const spoolPath = (home?: string): string => join(policyDir(home), 'post-spool.jsonl');

/** Keep one unsettled post. false when it was not kept (no id, or the spool is full). Never throws. */
export function spoolPost(entry: SpooledPost, home?: string): boolean {
  try {
    if (!entry.tool_use_id) return false;
    const dir = policyDir(home);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const path = spoolPath(home);
    const line = JSON.stringify(entry) + '\n';
    if ((existsSync(path) ? statSync(path).size : 0) + line.length > SPOOL_MAX_BYTES) return false;
    appendFileSync(path, line, { mode: 0o600 });
    return true;
  } catch { // silent-read-ok: a post that cannot be kept answers like before (no opinion); its hold ages out
    return false;
  }
}

/** gbrain serve: settle every spooled post. Returns how many lines were replayed and how many were put back. */
export async function replayPostSpool(engine: BrainEngine, config: GBrainConfig | null, home?: string): Promise<{ replayed: number; kept: number }> {
  const dir = policyDir(home);
  if (!existsSync(dir)) return { replayed: 0, kept: 0 };
  const mine = join(dir, `post-spool.${process.pid}.replaying`);
  try { if (existsSync(spoolPath(home))) renameSync(spoolPath(home), mine); } catch { /* another serve took it */ } // silent-read-ok: a spool another serve renamed first is that serve's to replay
  // A replaying file left by a serve that died mid-replay is picked up too (its lines are idempotent).
  const files = readdirSync(dir).filter(f => /^post-spool\.\d+\.replaying$/.test(f) && (f === `post-spool.${process.pid}.replaying` || !pidAlive(Number(f.split('.')[1]))));
  const { policyHookOnServe } = await import('./hook-serve.ts');
  let replayed = 0;
  let keptCount = 0;
  for (const f of files) {
    const path = join(dir, f);
    const kept: SpooledPost[] = [];
    let text = '';
    try { text = readFileSync(path, 'utf8'); } catch { continue; } // silent-read-ok: a file another serve already took holds nothing for this one
    for (const line of text.split('\n').filter(Boolean)) {
      let e: SpooledPost;
      try { e = JSON.parse(line) as SpooledPost; } catch { continue; } // silent-read-ok: a torn line (a hook killed mid-append) holds no call to settle
      const req: PolicyHookRequest = { kind: 'policy_hook', protocol: 2, secret: '', phase: 'post', harness: e.harness, tool: e.tool, input: e.input, tool_use_id: e.tool_use_id,
        ...(e.session ? { session: e.session } : {}), ...(e.failed ? { failed: true } : {}), ...(e.truncated ? { truncated: true } : {}) };
      const at = new Date(e.at);
      try {
        const res = await policyHookOnServe(engine, config, req, Number.isFinite(at.getTime()) ? at : new Date());
        if (res.ok) replayed++;
      } catch { kept.push(e); }
    }
    for (const e of kept) spoolPost(e, home);
    rmSync(path, { force: true });
    keptCount += kept.length;
  }
  return { replayed, kept: keptCount };
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}
