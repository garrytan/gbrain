/**
 * `gbrain autopilot embed [--yes]` (#14386): the user's yes to the paid embedding autopilot waits with. Engine-free, so
 * it works while autopilot holds a PGLite brain; autopilot reads the yes in its next cycle and embeds.
 */
import { approveAutopilotEmbedding, autopilotEmbedWaitText, embedWaitFix, hostAutopilotEmbedWait } from '../core/autopilot-embed-ask.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { derivedCapUsd, isConsentRefusal, printConsentRefusal, requireConsent } from '../core/consent.ts';

export async function runAutopilotEmbedCommand(args: string[]): Promise<void> {
  const json = args.includes('--json');
  const other = args.find(a => !['--embed', '--yes', '--json'].includes(a));
  if (other) { console.error(`gbrain autopilot embed takes only --yes and --json, not ${other}.`); process.exit(2); }
  const wait = hostAutopilotEmbedWait();
  if (!wait) {
    console.log(json ? JSON.stringify({ action: 'nothing_waits' }) : 'Autopilot does not wait with any embedding on this host.');
    return;
  }
  const fix = embedWaitFix(null, wait);
  const upTo = wait.est_usd === null ? null : derivedCapUsd(wait.est_usd);
  try {
    await requireConsent({
      command: 'autopilot', effects: ['paid'], actor: 'agent', what: 'Autopilot embeds the files that wait', why: autopilotEmbedWaitText(wait),
      risk: 'Spends money with your embedding provider. Finding words keeps working without it.', user_message: fix.user_message!,
      argv: ['gbrain', 'autopilot', 'embed'], est_usd: wait.est_usd, args,
    }, { note: () => {} });
  } catch (e) {
    if (!isConsentRefusal(e)) throw e;
    setCliExitVerdict(printConsentRefusal(e, { json }));
    return;
  }
  approveAutopilotEmbedding(upTo);
  console.log(json ? JSON.stringify({ action: 'approved', files: wait.files, est_usd: wait.est_usd, up_to_usd: upTo })
    : 'Saved. Autopilot embeds these files in its next cycle. Progress: gbrain autopilot --status');
}
