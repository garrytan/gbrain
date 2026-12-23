/** D3 curated help for `gbrain onboard` (flags read by src/commands/onboard.ts runOnboard). */
import type { CliHelpSpec } from '../command-table.ts';

export const help: CliHelpSpec = {
  summary: 'Onboarding plan for the brain: what to fix to reach the target score, and optionally run it; --propose brings mail, calendar and agent sessions in and ranks the jobs the brain could take over.',
  usage: [
    'gbrain onboard [--check] [--target-score <n>] [--explain] [--json]',
    'gbrain onboard --auto [--yes | --max-usd <n|off>] [--target-score <n>] [--json]',
    'gbrain onboard --history [--json]',
    'gbrain onboard --propose [--days <n>] [--import-history | --history-decision <id>] [--no-google] [--no-ingest] [--hourly-usd <n> | --no-usd] [--examples] [--yes] [--json]',
  ].join('\n'),
  flags: [
    { name: '--check', type: 'boolean', desc: 'Print the plan; submit nothing (the default mode).' },
    { name: '--auto', type: 'boolean', desc: 'Run the plan\'s job steps (asks first, or without a terminal needs --yes or --max-usd, unless embedding is all it pays for and stays at or below sync.cost_gate_min_usd). Manual-only steps (pack upgrade, takes bootstrap) never run; their commands are printed.', consent: ['paid'] },
    { name: '--max-usd', type: 'string', desc: 'USD cap for --auto, or off / unlimited / none to run uncapped (spend still ledgered).', consent: ['paid'] },
    { name: '--target-score', type: 'number', desc: 'Brain score the plan aims for (default 90).' },
    { name: '--explain', type: 'boolean', desc: 'With --check: per-cluster narrative for an available schema-pack upgrade.' },
    { name: '--history', type: 'boolean', desc: 'Show recent migration impact log entries.' },
    { name: '--json', type: 'boolean', desc: 'Print the stable JSON envelope.' },
    { name: '--propose', type: 'boolean', desc: 'Sync the connected Google sources, offer to import this machine\'s recent agent sessions, then rank the jobs the brain could take over with minutes (and dollars at your rate) saved. No model call.' },
    { name: '--days', type: 'number', desc: 'With --propose: the window in days, 1 to 30 (default 7).' },
    { name: '--budget-ms', type: 'number', desc: 'With --propose: wall-clock budget for the whole run, 10000 to 600000 (default 120000); a sync that runs out resumes next time.' },
    { name: '--import-history', type: 'boolean', desc: 'With --propose: import the previewed agent sessions now instead of offering them (your yes to the import).' },
    { name: '--history-decision', type: 'string', desc: 'With --propose: import exactly the sessions an earlier run previewed under this decision id.' },
    { name: '--history-dir', type: 'string', desc: 'With --propose: read sessions from this folder instead of each harness\'s default.' },
    { name: '--no-google', type: 'boolean', desc: 'With --propose: do not sync Google sources.' },
    { name: '--no-ingest', type: 'boolean', desc: 'With --propose: bring nothing in; rank jobs from what the brain already holds.' },
    { name: '--hourly-usd', type: 'string', desc: 'With --propose: your hourly rate, so time saved also shows in dollars.' },
    { name: '--no-usd', type: 'boolean', desc: 'With --propose: show minutes only.' },
    { name: '--examples', type: 'boolean', desc: 'With --propose: name example pages for each job (owner terminal only).' },
    { name: '--yes', type: 'boolean', desc: 'With --auto: your yes to the plan\'s estimate; the run may spend 1.5 times that estimate (at least $0.25). With --propose: never prompt; take the safe default (offer the import, do not run it).', consent: ['paid'] },
  ],
  examples: [
    'gbrain onboard --json',
    'gbrain onboard --auto --max-usd 5',
    'gbrain onboard --propose',
    'gbrain onboard --propose --import-history --yes --json',
  ],
};
