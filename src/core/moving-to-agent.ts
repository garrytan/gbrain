/**
 * What gbrain stops doing by itself because the user's agent does it: working out facts, promises, snippets, concepts
 * and opinions from text, and running its own agent on request. Announced here and in deprecations.d; the code goes on or
 * after MOVING_REMOVAL_DATE. gbrain keeps storing, dating, linking, finding and undoing what the agent hands it.
 *
 * A listed command or setting prints the `fact_finding_moves_to_agent` notice when it is used; an MCP tool sends it as a
 * coaching notice, so at most once a session. It still runs.
 */
import type { Notice } from './agent-output.ts';
import { getCliOptions } from './cli-options.ts';

export const MOVING_REMOVAL_DATE = '2027-01-12';

const REMEMBER = 'your agent reads the text and saves what lasts with `remember`';
const PUT_PAGE = 'your agent writes the page with `put_page`';

/** `gbrain <command> [<subcommand>]`, and what does the job instead. */
const COMMANDS: Record<string, string> = {
  'agent run': 'start the work in your own agent; it reaches gbrain over MCP',
  'eval conversation-parser': 'nothing; the model fallback it measures goes too',
  'eval synthesize-concepts': 'nothing; the step it measures goes too',
  'extract-conversation-facts': REMEMBER,
  'facts retry-dead': REMEMBER,
  'notability-eval': 'nothing; the filter it measures goes too',
  'takes extract': 'your agent saves an opinion with `takes_add`',
  'takes propose': 'your agent saves an opinion with `takes_add`',
};

/** `gbrain dream --phase <name>`. */
const PHASES: Record<string, string> = {
  conversation_facts_backfill: REMEMBER,
  extract_atoms: PUT_PAGE,
  facts_drain: REMEMBER,
  propose_takes: 'your agent saves an opinion with `takes_add`',
  synthesize_concepts: PUT_PAGE,
};
/** `gbrain jobs submit <name>`. */
const JOBS: Record<string, string> = {
  'extract-atoms-drain': PUT_PAGE,
  'extract-conversation-facts': REMEMBER,
  'extract-takes-from-pages': 'your agent saves an opinion with `takes_add`',
  'facts-absorb': REMEMBER,
  subagent: COMMANDS['agent run']!,
  subagent_aggregator: COMMANDS['agent run']!,
};

/** MCP tools, by operation name. */
const TOOLS: Record<string, string> = {
  extract_facts: 'read the text yourself and save what lasts with `remember`',
  submit_agent: 'do the work yourself with the gbrain tools',
};

/** Settings; a trailing `.*` covers everything under it. */
export const MOVING_SETTINGS = [
  'conversation_parser.llm_fallback_enabled', 'cycle.extract_atoms.*', 'cycle.propose_takes.*', 'cycle.synthesize_concepts.*',
  'dream.propose_takes.*', 'facts.absorb_*', 'facts.agent_noise_scrubber', 'facts.attribution', 'facts.dedup_veto', 'facts.drain_*',
  'facts.entity_inference', 'facts.extract_cron_jobs', 'facts.extraction_*', 'facts.page_write_notability_filter',
  'loops.extraction_*', 'models.dream.extract_atoms',
] as const;

const covers = (pattern: string, key: string) => (pattern.endsWith('*') ? key.startsWith(pattern.slice(0, -1)) : key === pattern);

const text = (what: string, instead: string) => `${what} goes away on or after ${MOVING_REMOVAL_DATE}; it still works until then. `
  + `gbrain stops working out facts from text by itself and keeps storing and finding them. Instead: ${instead}. docs/guides/facts-from-your-agent.md`;

export function movingToolNotice(tool: string): Notice {
  return { code: 'fact_finding_moves_to_agent', kind: 'coaching', why: text(tool, TOOLS[tool]!) };
}

/** The notice text for a CLI call, or null. Only the words of the call count, not what they are applied to. Switching a step off is what the guide says to do, so that stays quiet. */
export function movingCommandText(command: string, args: readonly string[]): string | null {
  const words = [command, `${command} ${args[0] ?? ''}`];
  for (const name of words) if (COMMANDS[name]) return text(`gbrain ${name}`, COMMANDS[name]!);
  if (command === 'dream') {
    const named = args.flatMap((a, i) => (a === '--phase' ? [args[i + 1] ?? ''] : []));
    const phase = [...named, ...(args.includes('--drain') ? ['extract_atoms'] : [])].find(name => PHASES[name]);
    if (phase) return text(`gbrain dream --phase ${phase}`, PHASES[phase]!);
  }
  if (command === 'jobs' && args[0] === 'submit' && JOBS[args[1] ?? '']) return text(`the ${args[1]} job`, JOBS[args[1]!]!);
  if (command === 'config' && args[0] === 'set') {
    const [key = '', value = ''] = args.slice(1).filter(a => !a.startsWith('-'));
    if (!/^(false|0|off|no)$/i.test(value) && MOVING_SETTINGS.some(pattern => covers(pattern, key))) return text(`${key}`, 'nothing to set; tell your agent what it should save');
  }
  return null;
}

export function noteMovingCommand(command: string, args: readonly string[]): void {
  const line = getCliOptions().quiet ? null : movingCommandText(command, args);
  if (line) process.stderr.write(`[gbrain notice fact_finding_moves_to_agent] ${line}\n`);
}
