/**
 * gbrain policy setup --harness and gbrain policy test (three-features plan item 10; R2-I, R2-N).
 *
 * setup turns enforcement on for one harness in four steps, each idempotent, so the printed continuation (the same
 * command again) finishes whatever is left and keeps what is done:
 *   1. policy: keep the served owner policy, or apply a preset (--preset, or ask-all when there is none). A preset that
 *      only narrows applies without a code; a widening one stays pending with the owner's command.
 *   2. enforcement: enforced, which asks the owner for the one code (a terminal with no agent marker).
 *   3. hooks: the PreToolUse and PostToolUse hooks for Claude Code or Codex (setup/policy-hook.ts syncPolicyHook, written
 *      once, Codex trust entries owned by their hash), or, for OpenClaw, a check that the gbrain plugin carrying the
 *      before_tool_call gate is installed (gbrain setup openclaw installs it).
 *   4. served: publish served.json, the file the hooks fall back to.
 * The answer names each step's state, the effective protection (active, restart, needs_retrust or not_active), the
 * served revisions and a diagnostic without file contents. The exit code is 1 whenever the harness is not protected
 * once setup returns, so a script never reads a half-done setup as done.
 *
 * test <tool> [--input <json>] [--harness h] prints what the pre hook answers for that call, through serve's logic
 * read-only and from served.json, without holding anything or making an approval request.
 */
import type { BrainEngine } from '../core/engine.ts';
import { OperationError } from '../core/ops/contract.ts';
import { opError } from '../core/ops/contract.ts';
import type { TerminalProbe } from '../core/policy/authority.ts';
import { DEFAULT_PRESET, findPreset, layerPreset, POLICY_PRESETS } from '../core/policy/presets.ts';
import { applyPolicyChange, resolvePolicy } from '../core/policy/store.ts';
import { readEnforcement, setEnforcement } from '../core/policy/enforcement.ts';
import { stateFix } from '../core/policy/check.ts';
import { readToolMap } from '../core/policy/tool-map.ts';
import { readServedFile, tryPublishServedPolicy } from '../core/policy/served.ts';
import { decideFromFile, HOOK_HARNESSES, isHookHarness, renderHookOutput, type HookHarness } from '../core/policy/hook.ts';
import { previewPreTool } from '../core/policy/hook-serve.ts';
import { inspectPolicyHook, policyHookEnforcement, reconcilePolicyHooks, syncPolicyHook, type PolicyHookPaths } from '../core/setup/policy-hook.ts';

export type SetupStepName = 'policy' | 'hooks' | 'enforcement' | 'served';
export interface SetupStep { step: SetupStepName; state: 'done' | 'kept' | 'pending' | 'failed' | 'planned'; detail: string; next?: string[] }
export type Protection = 'active' | 'restart' | 'needs_retrust' | 'not_active';

export interface PolicySetupResult {
  harness: HookHarness;
  steps: SetupStep[];
  protection: Protection;
  enforcement: string;
  revisions: Record<string, string | null>;
  /** The command that finishes what is left (it keeps every done step), or null when nothing is. */
  next: string[] | null;
  diagnostic?: string;
}

export interface PolicySetupOptions {
  harness: HookHarness;
  preset?: string;
  dryRun?: boolean;
  gbrainBin: string | null;
  gbrainHome?: string;
  probe?: TerminalProbe;
  paths?: PolicyHookPaths;
  /** The served.json home (default: this install's). */
  home?: string;
  /** OpenClaw: the installed gbrain plugin code version (test seam; default reads OpenClaw's plugin dir). */
  openclawPlugin?: () => number | null;
}

function argvOf(o: PolicySetupOptions): string[] {
  return ['gbrain', 'policy', 'setup', '--harness', o.harness, ...(o.preset ? ['--preset', o.preset] : [])];
}

/** One line per step, before anything is written: the plan the owner approves with the one code. */
export async function setupPlan(engine: BrainEngine, o: PolicySetupOptions): Promise<string[]> {
  const owner = await resolvePolicy(engine, 'owner');
  const mode = (await readEnforcement(engine)).mode;
  const map = await readToolMap(engine);
  const preset = o.preset ?? (owner.state === 'none' ? DEFAULT_PRESET : null);
  return [
    `gbrain policy setup --harness ${o.harness} will:`,
    `  1. policy: ${preset ? `apply the ${preset} preset (no code when it only narrows what agents may do)` : `keep the owner policy (${owner.state}${owner.served_revision ? `, revision ${owner.served_revision}` : ''})`}`,
    `  2. enforcement: ${mode === 'enforced' ? 'already enforced' : `${mode} → enforced (asks you for one code)`}`,
    `  3. hooks: ${o.harness === 'openclaw' ? 'check that gbrain\'s OpenClaw plugin (its before_tool_call gate) is installed' : `write gbrain's PreToolUse and PostToolUse hooks for ${o.harness}`}`,
    '  4. served: publish served.json, which the hooks read when gbrain serve is not running',
    `  Tool map (${map.source === 'owner' ? 'yours' : 'the shipped default'}): ${map.entries.map(e => `${e.id} → ${e.verb}`).join(', ')}`,
  ];
}

const confirmNext = (e: unknown): string[] | undefined => {
  const fix = e instanceof OperationError ? (e as OperationError & { fix?: { argv?: string[] } }).fix : undefined;
  return fix?.argv;
};
const why = (e: unknown): string => e instanceof OperationError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e);

export async function policySetup(engine: BrainEngine, o: PolicySetupOptions): Promise<PolicySetupResult> {
  const steps: SetupStep[] = [];
  let diagnostic: string | undefined;
  const fail = (step: SetupStepName, e: unknown, next?: string[]) => { diagnostic ??= why(e); steps.push({ step, state: next ? 'pending' : 'failed', detail: why(e), ...(next ? { next } : {}) }); };

  // 1. policy
  const owner = await resolvePolicy(engine, 'owner');
  const presetName = o.preset ?? (owner.state === 'none' ? DEFAULT_PRESET : undefined);
  if (presetName) {
    const preset = findPreset(presetName);
    if (!preset) throw opError('invalid_params', `Unknown preset ${presetName}.`, `Run gbrain policy presets; known: ${POLICY_PRESETS.map(p => p.name).join(', ')}.`);
    if (o.dryRun) steps.push({ step: 'policy', state: 'planned', detail: `apply the ${preset.name} preset` });
    else try {
      const layered = layerPreset(preset, owner.approval);
      const r = await applyPolicyChange(engine, { scope: 'owner', rules: layered.rules, preset: layered.preset, narrowingOnly: true, probe: o.probe, change: `set to the ${preset.name} preset by gbrain policy setup` });
      steps.push({ step: 'policy', state: r.status === 'unchanged' ? 'kept' : 'done', detail: r.status === 'unchanged' ? `already ${preset.name}` : `now ${preset.name} (revision ${r.revision})` });
    } catch (e) { fail('policy', e, confirmNext(e) ?? ['gbrain', 'policy', 'init', '--preset', preset.name]); }
  } else if (owner.state === 'ok') steps.push({ step: 'policy', state: 'kept', detail: `serving revision ${owner.served_revision}` });
  else steps.push({ step: 'policy', state: 'pending', detail: `the owner policy is ${owner.state}, so agents get ask-first answers until the owner fixes it`, ...(stateFix(owner)?.argv ? { next: stateFix(owner)!.argv! } : {}) });

  // 2. enforcement: the one code.
  const said = o.harness === 'openclaw' ? null : inspectPolicyHook(o.harness, o.paths);
  const before = await readEnforcement(engine);
  if (before.mode === 'enforced' && !before.unverified) steps.push({ step: 'enforcement', state: 'kept', detail: 'already enforced' });
  else if (o.dryRun) steps.push({ step: 'enforcement', state: 'planned', detail: `${before.mode} → enforced` });
  else try {
    await setEnforcement(engine, 'enforced', { probe: o.probe });
    steps.push({ step: 'enforcement', state: 'done', detail: `${before.mode} → enforced` });
  } catch (e) { fail('enforcement', e, confirmNext(e) ?? ['gbrain', 'policy', 'enforce', 'enforced']); }

  // 3. hooks, after the code: only a brain the owner enforced may take over a hook that is enforced for another one
  let hookState: 'active' | 'restart' | 'needs_retrust' | 'missing' = 'missing';
  let wrote = false;
  if (o.harness === 'openclaw') {
    let version: number | null = null;
    const need = (await import('../core/setup/openclaw-skill-plugin-code.ts')).OPENCLAW_SKILL_PLUGIN_CODE_VERSION;
    try { version = (o.openclawPlugin ?? (await import('../core/setup/openclaw-skill-plugin.ts')).openclawLoaderVersion)(); } catch { version = null; }
    const ok = version !== null && version >= need;
    hookState = ok ? 'active' : 'missing';
    steps.push(ok ? { step: 'hooks', state: 'kept', detail: `gbrain's OpenClaw plugin (code ${version}) gates before_tool_call` }
      : { step: 'hooks', state: 'pending', detail: version === null ? 'gbrain\'s OpenClaw plugin is not installed, so nothing gates OpenClaw\'s tool calls'
        : `gbrain's OpenClaw plugin is code ${version}, older than this gbrain's policy gate (code ${need}: stale-copy gating and dispatched MCP tool names)`, next: ['gbrain', 'setup', 'openclaw'] });
  } else {
    const out = syncPolicyHook({ harness: o.harness, enforcement: await policyHookEnforcement(engine), gbrainBin: o.gbrainBin, ...(o.gbrainHome ? { gbrainHome: o.gbrainHome } : {}), ...(o.paths ? { paths: o.paths } : {}), dryRun: o.dryRun, rerun: argvOf(o).join(' ') });
    if (out.action === 'print') { diagnostic ??= out.detail; steps.push({ step: 'hooks', state: 'failed', detail: out.detail, ...(out.next ? { next: out.next.split(' ') } : {}) }); }
    else steps.push({ step: 'hooks', state: o.dryRun ? 'planned' : out.action === 'keep' ? 'kept' : 'done', detail: out.detail });
    wrote = out.restart;
  }

  // 4. served
  let servedOk = true;
  if (o.dryRun) steps.push({ step: 'served', state: 'planned', detail: 'publish served.json' });
  else {
    const published = await tryPublishServedPolicy(engine, o.home ? { home: o.home } : {});
    servedOk = published.ok;
    if (published.ok) steps.push({ step: 'served', state: 'done', detail: `served.json generation ${published.generation}` });
    else fail('served', new Error(`${published.code}: ${published.message}`));
  }

  // The hooks' own commands say what the brain says now, and what they protect is read back from the files.
  let elsewhere: string[] | null = null;
  if (!o.dryRun) {
    for (const m of await reconcilePolicyHooks(engine, o.paths ? { paths: o.paths } : {})) {
      const own = m.harness === o.harness;
      if (own) wrote ||= m.state === 'updated';
      const rerun = ['gbrain', 'policy', 'setup', '--harness', m.harness];
      if (m.state === 'failed') {
        if (!own) elsewhere ??= rerun;
        if (!own || !steps.some(s => s.step === 'hooks' && s.state === 'failed')) fail('hooks', new Error(m.detail), own ? undefined : rerun);
      } else if ((m.state === 'unmarked' || m.state === 'needs_retrust') && !own) steps.push({ step: 'hooks', state: 'kept', detail: m.detail });
    }
    if (o.harness !== 'openclaw') {
      const seen = inspectPolicyHook(o.harness, o.paths);
      // Turning enforcement on writes the hook too, also when it fails afterwards.
      wrote ||= seen.mark !== said?.mark || seen.brain !== said?.brain;
      const failed = steps.some(s => s.step === 'hooks' && s.state === 'failed');
      hookState = seen.state === 'needs_retrust' ? 'needs_retrust' : seen.state === 'active' && seen.mark === 'enforced' && !failed ? (wrote ? 'restart' : 'active') : 'missing';
      if (seen.state === 'needs_retrust') steps.push({ step: 'hooks', state: 'pending', detail: seen.detail });
    }
  }

  const mode = (await readEnforcement(engine)).mode;
  const protection: Protection = mode !== 'enforced' || hookState === 'missing' || !servedOk ? 'not_active' : hookState;
  const open = steps.some(s => s.state === 'pending' || s.state === 'failed');
  const revisions = Object.fromEntries(await Promise.all((['owner', 'company'] as const).map(async s => [s, (await resolvePolicy(engine, s)).served_revision] as const)));
  return { harness: o.harness, steps, protection, enforcement: mode, revisions, next: open && !o.dryRun ? (elsewhere && protection !== 'not_active' && protection !== 'needs_retrust' ? elsewhere : argvOf(o)) : null, ...(diagnostic ? { diagnostic } : {}) };
}

export function describeSetup(r: PolicySetupResult): string {
  const label: Record<Protection, string> = {
    active: `${r.harness} is protected: its tool calls go through gbrain's policy hook.`,
    restart: `${r.harness} is protected from its next session: start a new session so it loads the hook.`,
    needs_retrust: 'Codex does not trust gbrain\'s policy hook yet: trust it in Codex\'s /hooks, then run this again.',
    not_active: `${r.harness} is not protected yet: the steps below are left.`,
  };
  return [...r.steps.map(s => `${s.step}: ${s.state} (${s.detail})${s.next ? `. Next: ${s.next.join(' ')}` : ''}`), label[r.protection],
    ...(r.next ? [`Finish with: ${r.next.join(' ')} (it keeps every done step)`] : [])].join('\n');
}

export interface PolicyTestResult {
  tool: string;
  harness: HookHarness;
  mapped: { entry: string; verb: string } | null;
  serve: { decision: string; code?: string; reason?: string };
  file: { decision: string; code?: string; reason?: string; state: string };
  output: string;
}

/** gbrain policy test: the hook's answer for one call, with serve's logic and from served.json; reads only. */
export async function policyTest(engine: BrainEngine, o: { tool: string; input: unknown; harness: HookHarness; home?: string }): Promise<PolicyTestResult> {
  const preview = await previewPreTool(engine, { harness: o.harness, tool: o.tool, input: o.input });
  const read = readServedFile(o.home);
  const file = decideFromFile(read, { harness: o.harness, tool: o.tool, input: o.input });
  const served = preview.answer;
  const output = renderHookOutput(o.harness, 'pre', { decision: served.decision ?? 'none', ...(served.code ? { code: served.code as never } : {}), ...(served.reason ? { reason: served.reason } : {}) }).stdout.trim();
  return {
    tool: o.tool, harness: o.harness,
    mapped: preview.mapped ? { entry: preview.mapped.entry.id, verb: preview.mapped.effect.verb } : null,
    serve: { decision: served.decision ?? 'none', ...(served.code ? { code: served.code } : {}), reason: served.reason ?? (preview.mapped ? (preview.enforced ? 'allowed by the policy' : 'enforcement is not on, so the hook stays silent') : 'unmapped: no tool map entry names this call, so the hook stays silent') },
    file: { decision: file.decision, state: read.state, ...(file.code ? { code: file.code } : {}), ...(file.reason ? { reason: file.reason } : {}) },
    output,
  };
}

export function describeTest(r: PolicyTestResult): string {
  return [`${r.tool}: ${r.mapped ? `mapped by ${r.mapped.entry} (${r.mapped.verb})` : 'unmapped'}`,
    `With gbrain serve: ${r.serve.decision}${r.serve.reason ? ` (${r.serve.reason})` : ''}`,
    `Without it (served.json ${r.file.state}): ${r.file.decision}${r.file.reason ? ` (${r.file.reason})` : ''}`,
    `${r.harness} reads: ${r.output || '(nothing: no opinion)'}`].join('\n');
}

export function harnessOf(args: string[], fallback: HookHarness | null): HookHarness {
  const i = args.indexOf('--harness');
  const h = i >= 0 ? args[i + 1] : fallback;
  if (!isHookHarness(h)) throw opError('invalid_params', `--harness must be one of ${HOOK_HARNESSES.join(', ')}.`, `Pass --harness ${HOOK_HARNESSES.join('|')}.`);
  return h;
}
