/**
 * #13297, the CLI half of `writer_source_sync` (core/persistence/source-sync-run.ts): a plain-folder or connector sync
 * while another process holds the brain. The owner runs this very command and hosted-run-client.ts prints what it says.
 * False when the owner does not host this command (a Git source, an older owner): `writer_sync` takes it.
 */
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { GBrainConfig } from '../core/config.ts';
import { getCliOptions } from '../core/cli-options.ts';
import { promptYesNo } from '../core/confirm-prompt.ts';
import { opError } from '../core/ops/contract.ts';
import { engineLabel, type ResidentOwner } from '../core/persistence/resident-owner.ts';
import { followHostedRun, hostedRunSender, hostedStart, ownerHosts } from './hosted-run-client.ts';
import { reportPersistenceCliError } from './persistence-delegate.ts';

export async function maybeHostSourceSync(args: string[], config: GBrainConfig, owner: ResidentOwner, brainId: string): Promise<boolean> {
  try {
    if (!await ownerHosts(owner, 'writer_source_sync')) return false;
  } catch (error) {
    if (await reportPersistenceCliError(error, args.includes('--json'))) return true;
    throw error;
  }
  const ownerGone = () => opError('owner_unavailable', 'The process that holds this brain stopped before the sync finished.',
    'What it had imported is saved. Run the same command again: it continues from there.',
    { fix: { argv: ['gbrain', 'sync', ...args], consent: [], actor: 'agent', requires_exclusive: false, why: 'The same options resume the sync from what was saved.' } });
  const send = hostedRunSender('writer_source_sync', randomUUID(), config, ownerGone);
  const wire = args.map((arg, i) => args[i - 1] === '--repo' && arg && !arg.startsWith('--') ? resolve(arg) : arg);
  const start = await send(hostedStart(wire, getCliOptions().brain ?? null, brainId, Boolean(process.stdin.isTTY && process.stdout.isTTY)));
  if (start.hosted !== true) return false;
  process.stderr.write(`[sync] Running inside the registered ${engineLabel(owner.engine)} owner (PID ${owner.holder.pid}), which holds this brain.\n`);
  const { renderSyncRefusals } = await import('../cli/commands/sync.ts');
  await renderSyncRefusals(args, () => followHostedRun(owner, send, {
    ownerGone, ask: async question => ({ yes: await promptYesNo(question) }),
    onFailure: `[sync] This sync ran inside the process that holds the brain (PID ${owner.holder.pid}). It uses the environment that process was started with, so an API key or token set only in this shell is not visible to it.`,
  }));
  return true;
}
