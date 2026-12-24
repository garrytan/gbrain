/**
 * gbrain hook pre-tool | post-tool (GST-4183 3c-B; three-features plan PR 3 item 9; R2-E, R2-I, R2-O, R2-P): the harness
 * policy hook. Engine-free like every hook event: it asks a running gbrain serve over its socket (authoritative: the
 * policy, tool map, budgets and approvals read now, policy/hook-serve.ts) and, only when serve cannot answer, decides
 * from the served snapshot file (policy/served.ts), which never lets a mapped call through. The whole call is bounded by
 * HOOK_DEADLINE_MS; past it the answer is policy_hook_timeout (ask; deny on Codex).
 *
 * --harness claude-code (default) | codex | openclaw picks the output shape (policy/hook.ts renderHookOutput). The hook
 * entry is written once with no matcher (R2-I); the shell prefilter in front of it (setup/policy-hook.ts) skips gbrain
 * for a tool the published map does not name. Heartbeat lines carry the event, the code and the duration, never the
 * tool input.
 */
import { isThinClient, loadConfig, type GBrainConfig } from '../core/config.ts';
import { tryLoadConfig } from '../cli/safe-config.ts';
import { hookResolveSocketForConfig, IPC_UNAVAILABLE, readIpcSecretForConfig, requestPolicyHook } from '../core/context/resolve-ipc.ts';
import { boundHookInput } from '../core/context/policy-hook-ipc.ts';
import { writeHeartbeat } from '../core/context/hook-heartbeat.ts';
import { decideFromFile, HOOK_DEADLINE_MS, isHookHarness, renderHookOutput, timeoutAnswer, toolCallOf, type HookAnswer, type HookCode, type HookHarness, type ToolCall } from '../core/policy/hook.ts';
import { POLICY_BRAIN_ENV, POLICY_ENFORCEMENT_ENV, UNKNOWN_BRAIN } from '../core/policy/enforcement.ts';
import { readServedFile } from '../core/policy/served.ts';
import { spoolPost } from '../core/policy/post-spool.ts';
import { fetchHostedPolicy, refreshHostedPolicySoon } from '../core/policy/hosted.ts';

export interface PolicyHookIo {
  stdin?: string;
  write?: (s: string) => void;
  /** undefined: the real config; null: none (no serve to ask). */
  configOverride?: GBrainConfig | null;
  /** The gbrain home served.json is read from and the post spool written to (default: this install's). */
  home?: string;
  /** Test seam for the thin-client fetch (gbrain hook policy-fetch). */
  spawnFn?: (argv: string[]) => void;
  deadlineMs?: number;
  /** The brain_ref the hook's command says the policy is enforced for, or null (default: its GBRAIN_POLICY_ENFORCEMENT and GBRAIN_POLICY_BRAIN). */
  enforcedFor?: string | null;
  disableTelemetry?: boolean;
}

async function readStdin(io: PolicyHookIo, ms: number): Promise<Record<string, unknown> | null> {
  const raw = io.stdin ?? await new Promise<string>((resolve) => {
    if (process.stdin.isTTY) return resolve('');
    let buf = '';
    const t = setTimeout(() => resolve(buf), ms);
    (t as { unref?: () => void }).unref?.();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c: string) => { buf += c; });
    process.stdin.on('end', () => { clearTimeout(t); resolve(buf); });
    process.stdin.on('error', () => { clearTimeout(t); resolve(buf); });
  });
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
  } catch { return null; }
}

const configOf = (io: PolicyHookIo): GBrainConfig | null => io.configOverride !== undefined ? io.configOverride : tryLoadConfig();

/** Serve's answer, or null when serve cannot give one (not running, older, refused). The input goes bounded (boundHookInput). */
async function askServe(cfg: GBrainConfig | null, phase: 'pre' | 'post', call: ToolCall, brain: string | null): Promise<HookAnswer | null> {
  const socket = await hookResolveSocketForConfig(cfg, undefined, { delegation: true }).catch(() => null);
  const secret = socket ? readIpcSecretForConfig(cfg) : null;
  if (!socket || !secret) return null;
  const res = await requestPolicyHook(socket, { secret, phase, harness: call.harness, tool: call.tool, ...boundHookInput(call.input),
    ...(call.tool_use_id ? { tool_use_id: call.tool_use_id } : {}), ...(call.session ? { session: call.session } : {}),
    ...(call.session_scope ? { session_scope: call.session_scope } : {}), ...(call.failed ? { failed: true } : {}), ...(brain !== null ? { brain } : {}) });
  if (res === IPC_UNAVAILABLE || 'degraded' in res || !res.ok || !res.decision) return null;
  // A serve from before the brain check may hold another brain: its "no opinion" is not proof that nothing covers the call.
  if (brain !== null && res.brain !== brain && res.decision === 'none') return null;
  return {
    decision: res.decision,
    via: 'serve',
    ...(res.code ? { code: res.code as HookCode } : {}),
    ...(res.reason ? { reason: res.reason } : {}),
    ...(res.action_id ? { action_id: res.action_id } : {}),
    ...(res.side_effects ? { side_effects: res.side_effects } : {}),
    ...(res.docs ? { docs: res.docs } : {}),
  };
}

export async function decidePolicyHook(io: PolicyHookIo, phase: 'pre' | 'post', call: ToolCall): Promise<HookAnswer> {
  const cfg = configOf(io);
  const enforcedFor = phase === 'post' ? null : io.enforcedFor !== undefined ? io.enforcedFor : process.env[POLICY_ENFORCEMENT_ENV] === 'enforced' ? process.env[POLICY_BRAIN_ENV] || UNKNOWN_BRAIN : null;
  const served = await askServe(cfg, phase, call, enforcedFor).catch(() => null);
  if (served) return served;
  refreshHostedPolicySoon(cfg, { ...(io.home ? { home: io.home } : {}), ...(io.spawnFn ? { spawnFn: io.spawnFn } : {}) });
  if (phase === 'post') {
    // Serve settles it when it is back (post-spool.ts), so the spend is neither dropped nor left to age out. A thin client
    // has no local serve to replay a spool, so it keeps nothing.
    const kept = call.tool_use_id && !isThinClient(cfg) ? spoolPost({ at: new Date().toISOString(), harness: call.harness, tool: call.tool, ...boundHookInput(call.input), tool_use_id: call.tool_use_id,
      ...(call.session ? { session: call.session } : {}), ...(call.failed ? { failed: true } : {}) }, io.home) : false;
    return { decision: 'none', via: kept ? 'spool' : 'file' };
  }
  // A pre hook decides from the file, which only tightens.
  return decideFromFile(readServedFile(io.home), call, enforcedFor);
}

/** gbrain hook policy-fetch: a thin client refreshes served.json from its brain host (hosted.ts); elsewhere a no-op. */
async function runPolicyFetch(io: PolicyHookIo): Promise<number> {
  let cfg: GBrainConfig | null;
  try {
    cfg = io.configOverride !== undefined ? io.configOverride : loadConfig();
  } catch (e) {
    process.stderr.write(`config_unreadable: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
  if (!cfg || !isThinClient(cfg)) return 0;
  const fetched = await fetchHostedPolicy(cfg, io.home ? { home: io.home } : {});
  if (!fetched.ok) process.stderr.write(`${fetched.code}: ${fetched.message}\n`);
  return fetched.ok ? 0 : 1;
}

export async function runPolicyHook(event: 'pre-tool' | 'post-tool' | 'policy-fetch', args: string[], io: PolicyHookIo = {}): Promise<number> {
  if (event === 'policy-fetch') return runPolicyFetch(io);
  const t0 = Date.now();
  const i = args.indexOf('--harness');
  const harness: HookHarness = i >= 0 && isHookHarness(args[i + 1]) ? args[i + 1] as HookHarness : 'claude-code';
  const phase = event === 'pre-tool' ? 'pre' : 'post';
  const deadline = io.deadlineMs ?? HOOK_DEADLINE_MS;
  const work = (async () => {
    const call = toolCallOf(harness, await readStdin(io, deadline));
    return call ? decidePolicyHook(io, phase, call) : { decision: 'none' as const };
  })();
  const answer = await new Promise<HookAnswer>((resolve) => {
    const t = setTimeout(() => resolve(phase === 'pre' ? timeoutAnswer() : { decision: 'none', via: 'deadline' }), deadline);
    (t as { unref?: () => void }).unref?.();
    work.then(a => { clearTimeout(t); resolve(a); }, () => { clearTimeout(t); resolve(phase === 'pre' ? timeoutAnswer() : { decision: 'none' }); });
  });
  const out = renderHookOutput(harness, phase, answer);
  if (out.stdout) (io.write ?? ((s: string) => process.stdout.write(s)))(out.stdout);
  if (!io.disableTelemetry) {
    await writeHeartbeat({ ts: new Date().toISOString(), event, outcome: answer.via === 'serve' || answer.decision === 'none' ? 'ok' : 'degraded',
      reason: answer.code ?? (answer.via ? 'via_' + answer.via : 'none'), duration_ms: Date.now() - t0 }).catch(() => undefined);
  }
  return out.exit;
}
