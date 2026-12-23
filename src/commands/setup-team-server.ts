/**
 * Design 2 (GST-3989, approved 2026-11-29): a team brain on PGLite runs as one always-on server on this computer, and
 * Postgres once a second computer joins. A stdio entry would hold the PGLite brain itself and keep every member's HTTP
 * key out, so `gbrain setup <harness> --template team` issues the owner a member key too and wires the owner's agent
 * over HTTP with it (`gbrain bootstrap harness --token-file`), like every member's. The key stays off gbrain's own
 * command lines and the output; Claude Code's registration still hands it to `claude mcp add`.
 */
import type { Notice } from '../core/agent-output.ts';
import { bunSpawnSync } from '../core/spawn.ts';
import { HARNESS_PENDING_VERIFY_EXIT_CODE } from '../core/exit-codes.ts';
import { removeCodexHooks } from '../core/bootstrap/codex-hooks.ts';
import { claudeSetupPaths, readSetupReceipt, removeClaudeSetup } from '../core/setup/claude-code.ts';
import { codexSetupPaths, readCodexSetupReceipt, removeCodexSetup } from '../core/setup/codex.ts';
import { getCliOptions } from '../core/cli-options.ts';
import { HOST_BRAIN_ID } from '../core/brain-registry.ts';
import { selectedBrainId } from '../core/brain-resolver.ts';
import { GBrainError } from '../core/types.ts';
import { opError, type OperationError } from '../core/ops/contract.ts';
import { teamBlocked } from './access-team.ts';
import type { LayoutOutcome } from './setup-brain-layout.ts';

export interface TeamServerRun {
  harness: 'claude-code' | 'codex';
  label: string;
  name: string;
  scope: string;
  launcher: string;
  source: string | null;
  /** No brain yet: setup creates a keyless PGLite one first. */
  fresh: boolean;
  dryRun: boolean;
  /** The gbrain plugin that serves this host's entry, if any; it binds no member. */
  plugin: string | null;
  /** setup's own consent: hooks unless --no-hooks or GBRAIN_HOOKS=0, transcript capture only with --capture. */
  hooks: boolean;
  capture: boolean;
  /** What setup's consent resolution said (an opt-out that won, GBRAIN_HOOKS=0). */
  consentNotes: string[];
  /** --no-instructions: the bootstrap child writes no brain-first block either. */
  noInstructions: boolean;
  /** A harness installed here whose sessions serve several people (sharedStdioHarness): they would inherit the owner's key. */
  shared: string | null;
  /** The GBRAIN_HOME this run sets up: an earlier `gbrain setup` of this install is retired by its receipt. */
  brainHome: string;
}

/** Only the brain on this computer runs as the team server; a mount chosen with --brain or GBRAIN_BRAIN_ID keeps setup's other lane. */
export const hostBrainChosen = (): boolean => { const b = getCliOptions().brain ?? process.env.GBRAIN_BRAIN_ID?.trim(); return !b || b === HOST_BRAIN_ID; };

/** With no brain named, the directory's own brain would get the team and its keys while this computer's gets the wiring; refuse before either. */
export function folderBrainRefusal(): OperationError | null {
  let brain: string;
  try { brain = selectedBrainId(); } catch (e) {
    if (e instanceof GBrainError) return opError('invalid_params', `${e.problem}: ${e.cause_description}.`, "Use --brain host for this computer's own brain, or --brain with the name of another one (`gbrain mounts list` shows them).");
    throw e;
  }
  return brain === HOST_BRAIN_ID ? null
    : opError('invalid_params', `This directory uses brain ${brain}, and no brain was named for the team. Nothing was changed.`, `Add --brain host to set up this computer's own brain, or --brain ${brain} for that one.`);
}

/**
 * An earlier `gbrain setup` of this install under the same name: its stdio entry and hooks (transcript capture included)
 * would outlive the HTTP wiring that replaces them, so they are removed by the fingerprints its receipt recorded.
 */
async function retireSetup(r: TeamServerRun, dryRun: boolean): Promise<Step[]> {
  const note = (s: { step: string; action: string; detail: string }): Step => ({ step: s.step, action: s.action, detail: `${s.detail} (setup's stdio connection, replaced by the HTTP one)` });
  try {
    if (r.harness === 'codex') {
      const path = codexSetupPaths(r.name).receiptPath;
      const prior = readCodexSetupReceipt(path).setup;
      return prior && prior.status !== 'removed' && prior.gbrain_home === r.brainHome ? (await removeCodexSetup(prior, path, { dryRun })).steps.map(note) : [];
    }
    const path = claudeSetupPaths({ name: r.name, scope: 'user' }).receiptPath;
    const prior = readSetupReceipt(path).setup;
    return prior && prior.status !== 'removed' && prior.gbrain_home === r.brainHome && prior.scope === 'user' ? (await removeClaudeSetup(prior, path, { dryRun })).steps.map(note) : [];
  } catch (e) {
    return [{ step: 'mcp', action: 'preserve', detail: `setup's earlier ${r.label} connection could not be removed (${(e as Error).message}); remove it with gbrain setup ${r.harness} --remove` }];
  }
}
type Step = { step: string; action: string; detail: string };
type Verify = { ok: boolean; reason: string; message: string };
export interface TeamServerDeps {
  /** setup's brain layout with the team template, the owner's key included. */
  layout: () => Promise<{ outcome: LayoutOutcome | null; notices: (base: Notice[]) => Notice[] }>;
  /** Creates the brain; throws when init fails, with nothing else written. */
  init: () => Notice[];
  finish: (doc: { dryRun: boolean; steps: Step[]; states: string[]; verify: Verify | null; notices: Notice[]; notes: string[]; layout: LayoutOutcome | null }) => Promise<number>;
  refuse: (e: OperationError) => Promise<number>;
}

export async function runTeamServerSetup(r: TeamServerRun, d: TeamServerDeps): Promise<number> {
  if (r.scope === 'project') {
    process.stderr.write('gbrain setup: a team brain is wired at user scope only (the owner connects over HTTP); drop --scope project.\n');
    return 2;
  }
  if (r.shared) {
    return d.refuse(opError('setup_team_unbound', `The team template sets this brain to serve several people, but ${r.shared} is installed on this host, and the sessions it starts for other people would inherit the owner's key from ${r.label}'s user-scope entry. Nothing was written.`,
      `Set up the team without wiring this host (gbrain access team --members ... --yes), then connect each person's own agent with their own member key.`));
  }
  if (r.plugin) {
    return d.refuse(opError('setup_team_unbound', `The team template sets this brain to serve several people, but a gbrain plugin serves this host's ${r.harness} connection and binds it to no member; the owner's own agent would then not read as the owner. Nothing was written.`,
      'Disable the gbrain plugin for this host, then run setup again.'));
  }
  const wire = [r.launcher, 'bootstrap', 'harness', '--harness', r.harness, '--name', r.name, ...(r.source ? ['--source', r.source] : []), ...(r.hooks ? [] : ['--no-hooks']), ...(r.capture ? [] : ['--no-capture']), ...(r.noInstructions ? ['--no-instructions'] : []), '--brain', HOST_BRAIN_ID];
  const shown = (keyPath: string) => ['gbrain', ...wire.slice(1), '--token-file', keyPath, '--yes'].join(' ');
  const notes = [
    ...r.consentNotes,
    `A team brain runs as one always-on server on this computer: start and keep \`gbrain serve --http\` running (or \`gbrain mcp expose\`); ${r.label} connects to it at http://127.0.0.1:3131/mcp with the owner's own key.`,
    'When a second computer runs gbrain on this brain, move it to Postgres first: gbrain migrate --to postgres.',
  ];
  const steps: Step[] = r.fresh ? [{ step: 'brain', action: 'create', detail: 'gbrain init --pglite --no-embedding' }] : [];
  if (r.dryRun) {
    steps.push(...await retireSetup(r, true));
    steps.push({ step: 'mcp', action: 'write', detail: `${r.label} connects over HTTP with the owner's own key (${shown('<owner key>')})` },
      { step: 'hooks', action: r.hooks ? 'write' : 'skip', detail: !r.hooks ? 'no hooks (--no-hooks)' : r.capture ? 'per-turn and transcript capture hooks' : `per-turn hooks; no transcript capture (accept with --capture)${r.harness === 'codex' ? "; an earlier gbrain SessionEnd capture hook is removed" : ''}` });
    const layout = await d.layout();
    return d.finish({ dryRun: true, steps, states: [], verify: null, notices: layout.notices([]), notes, layout: layout.outcome });
  }
  let notices: Notice[] = [];
  if (r.fresh) {
    try { notices = d.init(); } catch (e) {
      process.stderr.write(`gbrain setup: ${(e as Error).message}\n`);
      return 1;
    }
  }
  const layout = await d.layout();
  const team = layout.outcome?.team?.result;
  const key = team?.keys.find((k) => k.member === team.roster.owner && k.action !== 'blocked');
  if (!team || team.error || teamBlocked(team) || !key) {
    return d.finish({ dryRun: false, steps, states: [], verify: null, notices: layout.notices(notices), notes, layout: layout.outcome });
  }
  steps.push(...await retireSetup(r, false));
  // bootstrap harness skips the Codex capture hook under --no-capture but never removes one an earlier setup wrote, so a declined capture removes it here.
  if (r.harness === 'codex' && !r.capture) {
    const removed = removeCodexHooks();
    if (removed.removed) steps.push({ step: 'hooks', action: 'remove', detail: `gbrain's SessionEnd transcript capture hook in ${removed.hooksPath} (capture declined)` });
  }
  const child = bunSpawnSync([...wire, '--token-file', key.path, '--yes', '--json'], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: process.env });
  let status = 'failed';
  try { status = (JSON.parse(child.stdout?.toString() ?? '') as { status?: string }).status ?? status; } catch { /* no result document */ }
  const wired = child.exitCode === 0 || child.exitCode === HARNESS_PENDING_VERIFY_EXIT_CODE;
  steps.push({ step: 'mcp', action: wired ? 'write' : 'failed', detail: `${r.label} over HTTP with the owner's own key (${shown(key.path)}): ${status}` });
  if (!wired) process.stderr.write(`${child.stderr?.toString() ?? ''}gbrain setup: the team is set up, but wiring ${r.label} failed; fix the error above, then run: ${shown(key.path)}\n`);
  const verify: Verify = status === 'ok'
    ? { ok: true, reason: 'http_verified', message: 'gbrain serve --http answered with the owner key.' }
    : { ok: false, reason: status, message: 'Wired while no gbrain serve --http answered; start it, then re-run the same gbrain bootstrap harness command to verify.' };
  const code = await d.finish({ dryRun: false, steps, states: wired ? ['configured', ...(verify.ok ? ['connection-verified'] : [])] : [], verify, notices: layout.notices(notices), notes, layout: layout.outcome });
  return wired ? code : 1;
}
