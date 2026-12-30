/**
 * Takes the agent policy's tool hooks out of Claude Code or Codex when the person removes gbrain from it
 * (`gbrain setup <harness> --remove`, `gbrain bootstrap uninstall`): only the hooks of this gbrain folder.
 * They stay while another setup connection of that harness uses the folder, and while the brain enforces the
 * owner's policy, because `gbrain policy enforce advisory` is where the owner turns that off.
 */
import { policyDir, readServedFile } from '../policy/served.ts';
import { localSetupRecords } from './local-receipts.ts';
import { removePolicyHook, type PolicyHookHarness, type PolicyHookPaths } from './policy-hook.ts';

export interface PolicyHookStep { step: 'policy'; action: 'remove' | 'keep' | 'skip'; detail: string }

export function policyHookRemovalSteps(harness: PolicyHookHarness, home: string, opts: { dryRun?: boolean; receiptPath?: string; brainDeleted?: boolean; paths?: PolicyHookPaths } = {}): PolicyHookStep[] {
  const paths = { ...opts.paths, policyDir: policyDir(home) };
  const planned = removePolicyHook({ harness, paths, dryRun: true });
  if (planned.action !== 'remove') return planned.detail.startsWith('policy hooks left') ? [{ step: 'policy', action: 'skip', detail: planned.detail }] : [];
  if (!opts.brainDeleted) {
    const other = localSetupRecords(home).find(r => r.harness === harness && r.path !== opts.receiptPath);
    if (other) return [{ step: 'policy', action: 'keep', detail: `gbrain's policy hooks in ${planned.path}: the '${other.name}' connection still uses this brain` }];
    const served = readServedFile(home);
    if ('snapshot' in served && served.snapshot.enforcement.mode === 'enforced') {
      return [{ step: 'policy', action: 'keep', detail: `gbrain's policy hooks in ${planned.path}: this brain enforces your agent policy. To take them out, run \`gbrain policy enforce advisory\` in your own terminal, then \`gbrain setup ${harness} --remove\` again` }];
    }
  }
  const done = opts.dryRun ? planned : removePolicyHook({ harness, paths });
  return [{ step: 'policy', action: done.action === 'remove' ? 'remove' : 'skip', detail: done.detail }];
}
