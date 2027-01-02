/**
 * commands/connectors/index.ts — thin dispatcher for `gbrain connectors <sub>`.
 *
 * Peeled-façade dir (ER-2): each subcommand is its own module so no handler
 * balloons past the module-size ratchet. This file only routes + prints help.
 *
 *   gbrain connectors auth <provider> [--account NAME] [--cookie V|--token V] [--no-browser] [--try-oauth] [--force]
 *   gbrain connectors status [provider] [--account NAME] [--json]
 *   gbrain connectors sync <provider> [--account NAME]|--all [--full] [--dry-run] [--limit N] [--window-days N] [--max-requests N] [--deadline D] [--source id] [--same ID,ID] [--as-new ID,ID] [--embed] [--background]
 *   gbrain connectors logout <provider> [--account NAME]
 *   gbrain connectors providers
 */

import type { BrainEngine } from '../../core/engine.ts';
import type { CliDispatchContext } from '../../cli/command-table.ts';
import { setCliExitVerdict } from '../../core/cli-force-exit.ts';
import { connectorProviders } from '../../core/connectors/registry.ts';

function printHelp(): void {
  console.log(
    [
      'gbrain connectors — sync your own AI-assistant chat history into the brain',
      '',
      'Live sync of ChatGPT, Claude and Perplexity conversations using your own session',
      'credential. Cookie paste-in is the primary lane. (For the manual export-file',
      'lane, see the conversation-archive skill / `gbrain transcripts ingest`.)',
      '',
      'Subcommands:',
      '  auth <provider>       Store a session credential and verify it.',
      '                          --cookie <v>|-   raw Cookie header (- = read stdin)',
      '                          --token <v>      bearer accessToken (advanced)',
      '                          --token -        fireflies, slack: the API key or app token on stdin (probed before it is saved)',
      '                          --try-oauth      attempt OAuth PKCE first (chatgpt; best-effort)',
      '                          --no-browser     print the authorize URL instead of opening',
      '                          --force          save even if the probe fails',
      '  status [provider]     Show credential/sync state (never prints secrets). --json',
      '  sync <provider>|--all Fetch new conversations and ingest them (--all: providers with auto_sync on).',
      '                          --full --dry-run --limit N --window-days N --source <id>',
      '                          --max-requests N (at most 10000) --deadline <90s|30m|2h>',
      '                          --embed --background',
      '                          --same ID,ID     leave these conversations on the older page that holds them',
      '                          --as-new ID,ID   save these on a page of their own, although an older page looks like them',
      '  logout <provider>     Delete a stored credential.',
      '  providers             List available connector providers.',
      '',
      'Several sign-ins of one provider: add --account <name> to auth, status, sync or logout.',
      'Each has its own progress; auto_sync covers all of a provider\'s sign-ins.',
      '',
      'Runs on the host machine only; credentials live in ~/.gbrain, encrypted once `gbrain custody` is set up.',
      'Distinct from `gbrain connect` (which onboards THIS agent to a remote brain).',
    ].join('\n'),
  );
}

export async function runConnectors(engine: BrainEngine, args: string[], dispatch: Pick<CliDispatchContext, 'makeContext'> = {}): Promise<void> {
  const sub = args[0];
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    printHelp();
    return;
  }
  const rest = args.slice(1);
  switch (sub) {
    case 'providers': {
      for (const p of connectorProviders) {
        console.log(`${p.name}\t${p.spoolFormat}\tstrategies: ${p.strategies.join(', ')}\t(${p.specTarget.status})`);
      }
      return;
    }
    case 'auth': {
      const { runConnectorAuth } = await import('./auth.ts');
      await runConnectorAuth(engine, rest);
      return;
    }
    case 'status': {
      const { runConnectorStatus } = await import('./status.ts');
      await runConnectorStatus(engine, rest);
      return;
    }
    case 'sync': {
      const { runConnectorSyncCmd } = await import('./sync.ts');
      await runConnectorSyncCmd(engine, rest, dispatch);
      return;
    }
    case 'logout': {
      const { runConnectorLogout } = await import('./auth.ts');
      await runConnectorLogout(rest);
      return;
    }
    default:
      console.error(`Unknown connectors subcommand: ${sub}`);
      printHelp();
      setCliExitVerdict(1);
  }
}
