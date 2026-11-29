/**
 * Design 2 (GST-3989, approved 2026-11-29): a team brain on PGLite runs as one always-on server on this computer, and
 * Postgres once a second computer joins. A stdio entry would hold the PGLite brain itself and keep every member's HTTP
 * key out, so `gbrain setup <harness> --template team` issues the owner a member key too and wires the owner's agent
 * over HTTP with it (`gbrain bootstrap harness --token-file`), like every member's. The key never reaches a command line
 * or the output.
 */
import type { Notice } from '../core/agent-output.ts';
import { bunSpawnSync } from '../core/spawn.ts';
import { HARNESS_PENDING_VERIFY_EXIT_CODE } from '../core/exit-codes.ts';
import { removeCodexHooks } from '../core/bootstrap/codex-hooks.ts';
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
  if (r.plugin) {
    return d.refuse(opError('setup_team_unbound', `The team template sets this brain to serve several people, but a gbrain plugin serves this host's ${r.harness} connection and binds it to no member; the owner's own agent would then not read as the owner. Nothing was written.`,
      'Disable the gbrain plugin for this host, then run setup again.'));
  }
  const wire = [r.launcher, 'bootstrap', 'harness', '--harness', r.harness, '--name', r.name, ...(r.source ? ['--source', r.source] : []), ...(r.hooks ? [] : ['--no-hooks']), ...(r.capture ? [] : ['--no-capture'])];
  const shown = (keyPath: string) => ['gbrain', ...wire.slice(1), '--token-file', keyPath, '--yes'].join(' ');
  const notes = [
    ...r.consentNotes,
    `A team brain runs as one always-on server on this computer: start and keep \`gbrain serve --http\` running (or \`gbrain mcp expose\`); ${r.label} connects to it at http://127.0.0.1:3131/mcp with the owner's own key.`,
    'When a second computer runs gbrain on this brain, move it to Postgres first: gbrain migrate --to postgres.',
  ];
  const steps: Step[] = r.fresh ? [{ step: 'brain', action: 'create', detail: 'gbrain init --pglite --no-embedding' }] : [];
  if (r.dryRun) {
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
