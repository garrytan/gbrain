/**
 * policy-hook-removal.ts — taking gbrain's policy hooks out with the rest of gbrain (#13626).
 *
 * `gbrain setup <harness> --remove` and `gbrain bootstrap uninstall` both go through policyHookRemoval: it looks first,
 * asks the owner for the code when a hook may be enforcing the owner's policy, and only then hands back `apply`, so a
 * caller can ask before it tears anything down and remove the hooks after that worked. `--yes` never stands for the code.
 *
 * The code is asked for when a hook says enforced, when it does not say (an older gbrain wrote it: nobody guesses), and
 * when this gbrain folder's served.json or prefilter map says enforced or cannot be read. Only this folder's hooks are taken out;
 * another folder's hook is named and left. The policy itself stays in the brain.
 */
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import type { Action } from '../agent-output.ts';
import { opError, OperationError } from '../ops/contract.ts';
import { confirmOnTerminal, type TerminalProbe } from '../policy/authority.ts';
import { policyDir, PREFILTER_ENFORCED_FOR, prefilterPath, readServedFile, servedPath } from '../policy/served.ts';
import { shellQuote } from '../shell-quote.ts';
import { localSetupRecords } from './local-receipts.ts';
import { policyHooksHere, POLICY_HOOK_LANE_TOKEN, removePolicyHook, type PolicyHookHarness, type PolicyHookPaths } from './policy-hook.ts';

export { isPolicyHookHarness } from './policy-hook.ts';

export interface PolicyHookRemovalRow {
  harness: PolicyHookHarness;
  action: 'remove' | 'would_remove' | 'keep' | 'skip' | 'failed';
  path: string;
  detail: string;
  /** The owner has to type a code before these hooks go. */
  owner_code: boolean;
  /** Start a new session of the harness so it stops running them. */
  restart: boolean;
}

interface Opts {
  harnesses: readonly PolicyHookHarness[];
  /** The gbrain folder being removed (its policy directory names the hooks that are ours). */
  home: string;
  /** What the owner runs in their own terminal when this process cannot ask them. */
  argv: string[];
  paths?: PolicyHookPaths;
  probe?: TerminalProbe;
  /** Another connection's receipt keeps the hooks; this one's own does not count. */
  receiptPath?: string;
  dryRun?: boolean;
}

const list = (parts: string[]) => parts.join(' and ');

/** Why the owner has to confirm, or null when nothing says the policy is enforced. */
function whyCode(home: string, marks: Array<string | null>): string | null {
  if (marks.includes('enforced')) return 'the hook says your agent policy is enforced';
  if (marks.includes(null)) return 'the hook is from an older gbrain and does not say whether your agent policy is enforced';
  // Whether this folder's copy of the policy exists has to be known: a folder nobody may look into is not one without a policy.
  const unknown = (file: string) => `gbrain cannot tell whether your agent policy is enforced (${file} cannot be read)`;
  let snapshot = false;
  for (const file of [servedPath(home), prefilterPath(home)]) {
    try { lstatSync(file); }
    catch (e) {
      if (['ENOENT', 'ENOTDIR'].includes(String((e as NodeJS.ErrnoException).code))) continue;
      return unknown(file);
    }
    if (file === servedPath(home)) { snapshot = true; continue; }
    try { if (readFileSync(file, 'utf8').startsWith(PREFILTER_ENFORCED_FOR)) return 'your agent policy is enforced'; } catch { return unknown(file); }
  }
  const served = readServedFile(home);
  if (served.state === 'missing' && snapshot) return unknown(servedPath(home));
  if (served.state === 'malformed') return `gbrain cannot tell whether your agent policy is enforced (${served.detail})`;
  return 'snapshot' in served && served.snapshot.enforcement.mode === 'enforced' ? 'your agent policy is enforced' : null;
}

function refusal(argv: string[], where: string, why: string, e: OperationError): OperationError {
  const command = argv.map(shellQuote).join(' ');
  const cause = e.reason === 'agent_marker' ? 'this process may be the agent itself' : e.reason === 'no_terminal' ? 'no terminal is attached to ask on' : 'the code was not typed';
  const fix: Action = { argv, consent: [], actor: 'user', requires_exclusive: false,
    why: `Taking out a policy hook that may be enforcing the policy needs the owner's own confirmation (${cause}).`,
    user_message: `Run this in your own terminal, outside the agent session: ${command} — it shows which policy hooks it removes and asks you to type a short code.` };
  return opError('policy_confirm_required', `gbrain's policy hooks in ${where} were left in place: ${why}, and ${cause}.`,
    `Ask the owner to run ${command} in their own terminal, outside the agent session. Do not retry it here, and do not edit the hooks out by hand for them.`,
    { fix, reason: e.reason, ...(e.detail ? { detail: e.detail } : {}) });
}

/**
 * Look at the hooks of this gbrain folder and get the owner's code where it is needed. Throws before anything is changed:
 * policy_confirm_required when the owner did not confirm, or a plain error when a file that holds the hooks cannot be read
 * or changed. `apply` removes them, and refuses a file whose hooks, or whose enforcement, changed since.
 */
export async function policyHookRemoval(opts: Opts): Promise<{ rows: PolicyHookRemovalRow[]; apply: () => PolicyHookRemovalRow[] }> {
  const paths = { ...opts.paths, policyDir: opts.paths?.policyDir ?? policyDir(opts.home) };
  /** Another connection of this harness that still uses this gbrain folder. */
  const otherUser = (harness: PolicyHookHarness) => opts.receiptPath === undefined ? undefined : localSetupRecords(opts.home).find(r => r.harness === harness && r.path !== opts.receiptPath);
  const stay = (row: PolicyHookRemovalRow, name: string): PolicyHookRemovalRow => ({ ...row, action: 'keep', owner_code: false, restart: false, detail: `the policy hooks in ${row.path} stay: the gbrain connection '${name}' still uses this gbrain folder` });
  const plans = opts.harnesses.map(harness => {
    const here = policyHooksHere(harness, paths);
    const why = here.commands.length ? whyCode(opts.home, here.marks) : null;
    const row: PolicyHookRemovalRow = { harness, action: 'skip', path: here.path, detail: `no policy hook in ${here.path}`, owner_code: why !== null, restart: false };
    const others = here.elsewhere ? `; the policy hook of another gbrain folder in ${here.path} stays` : '';
    if (!here.commands.length) return { here, why, row: { ...row, detail: here.elsewhere ? `the policy hook in ${here.path} belongs to another gbrain folder and stays` : row.detail } };
    const user = otherUser(harness);
    if (user) return { here, why: null, row: stay(row, user.name) };
    const check = removePolicyHook({ harness, paths, dryRun: true });
    if (check.failed) throw new Error(`${check.detail}. Fix that and run this again, or delete the entries that contain ${POLICY_HOOK_LANE_TOKEN} from that file by hand`);
    return { here, why, row: { ...row, action: 'would_remove' as const, restart: true, detail: `${check.detail}${why ? `, after you type a code, because ${why}` : ''}${others}` } };
  });
  const going = plans.filter(p => p.row.action === 'would_remove');
  const asked = going.filter(p => p.why);
  if (asked.length && !opts.dryRun) {
    const where = list(asked.map(p => p.here.path));
    const digest = createHash('sha256').update(JSON.stringify(['remove-policy-hooks', opts.home, ...asked.map(p => [p.row.harness, p.here.path, p.here.commands])])).digest('hex');
    try {
      await confirmOnTerminal({ argv: opts.argv, digest, probe: opts.probe, subject: 'removal of the policy hooks', summary: [
        `This removes gbrain's policy hooks from ${where}.`, `They stop checking tool calls there, and ${asked[0]!.why}.`, 'The policy itself stays in the brain.'] });
    } catch (e) { throw e instanceof OperationError ? refusal(opts.argv, where, asked[0]!.why!, e) : e; }
  }
  return {
    rows: plans.map(p => p.row),
    apply: () => plans.map(({ here, why, row }): PolicyHookRemovalRow => {
      if (row.action !== 'would_remove' || opts.dryRun) return row;
      const fail = (detail: string): PolicyHookRemovalRow => ({ ...row, action: 'failed', restart: false, detail: `${detail}. To finish, run gbrain setup ${row.harness} --remove, or delete the entries that contain ${POLICY_HOOK_LANE_TOKEN} from that file by hand` });
      if (!why && whyCode(opts.home, here.marks)) return fail(`the policy hooks in ${here.path} were left as they are: your agent policy was enforced in the meantime`);
      const user = otherUser(row.harness);
      if (user) return stay(row, user.name);
      const done = removePolicyHook({ harness: row.harness, paths, commands: here.commands });
      return done.failed || done.action !== 'remove' ? fail(done.detail) : { ...row, action: 'remove', detail: `${done.detail}${here.elsewhere ? `; the policy hook of another gbrain folder in ${here.path} stays` : ''}` };
    }),
  };
}

/** The line a person reads for one row, or null when there is nothing to say. */
export function removalLine(r: PolicyHookRemovalRow): string | null {
  if (r.action === 'skip') return r.detail.startsWith('no policy hook') ? null : `kept: ${r.detail}`;
  if (r.action === 'keep') return `kept: ${r.detail}`;
  if (r.action === 'failed') return `not removed: ${r.detail}`;
  return r.action === 'would_remove' ? `would remove: ${r.detail}` : `removed: ${r.detail}. Start a new ${r.harness} session, so it stops running them. The policy itself stays in the brain`;
}

/** `gbrain setup <harness> --remove`: the connection is already gone, so a hook that cannot go is reported and exits 1. */
export async function setupPolicyHookRemoval(opts: { harness: PolicyHookHarness; home: string; name: string; receiptPath: string; dryRun: boolean; say: (line: string) => void; paths?: PolicyHookPaths; probe?: TerminalProbe }): Promise<{ failed: boolean; hooks?: PolicyHookRemovalRow; refusal?: OperationError; error?: string }> {
  const argv = ['gbrain', 'setup', opts.harness, '--remove', ...(opts.name === 'gbrain' ? [] : ['--name', opts.name])];
  try {
    const row = (await policyHookRemoval({ ...opts, harnesses: [opts.harness], argv })).apply()[0]!;
    const line = removalLine(row);
    if (line) (row.action === 'failed' ? (l: string) => process.stderr.write(`gbrain setup: ${l}\n`) : opts.say)(line);
    return { failed: row.action === 'failed', hooks: row };
  } catch (e) {
    if (e instanceof OperationError) {
      process.stderr.write(`gbrain setup: ${e.message}\n${e.fix?.user_message ?? e.suggestion}\n`);
      return { failed: true, refusal: e };
    }
    process.stderr.write(`gbrain setup: ${(e as Error).message}\n`);
    return { failed: true, error: (e as Error).message };
  }
}

/** `gbrain bootstrap uninstall`: call it before the teardown (it throws to stop there), and what it returns after it. */
export async function uninstallPolicyHooks(home: string, rest: string[], test: Pick<Opts, 'paths' | 'probe'> = {}): Promise<() => number> {
  const { apply } = await policyHookRemoval({ ...test, harnesses: ['claude-code', 'codex'], home, argv: ['gbrain', 'bootstrap', 'uninstall', ...rest] });
  return () => {
    const rows = apply();
    for (const r of rows) { const line = removalLine(r); if (line) (r.action === 'failed' ? console.error : console.log)(line); }
    return rows.some(r => r.action === 'failed') ? 1 : 0;
  };
}
