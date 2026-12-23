/**
 * What gbrain stops doing by itself because the user's agent does it: working out facts, promises, events, snippets and
 * notes from text, and running its own agent for that. Announced here and in deprecations.d; the code goes on or after
 * MOVING_REMOVAL_DATE. gbrain keeps storing, dating, linking, finding and undoing what the agent hands it.
 *
 * Every use of a listed command, setting or MCP tool prints the `fact_finding_moves_to_agent` notice once; it still runs.
 */
import type { Notice } from './agent-output.ts';

export const MOVING_REMOVAL_DATE = '2027-01-12';

const REMEMBER = 'your agent reads the text and saves what lasts with `remember`';
const PUT_PAGE = 'your agent writes the page with `put_page`';

/** `gbrain <command> [<subcommand>]`, and what does the job instead. */
const COMMANDS: Record<string, string> = {
  'agent run': 'start the work in your own agent; it reaches gbrain over MCP',
  'book-mirror': `ask your agent to read the book in parts; ${PUT_PAGE}, one per chapter`,
  'dream reset-key': PUT_PAGE,
  'dream retriage': PUT_PAGE,
  'eval conversation-parser': 'nothing; the model fallback it measures goes too',
  'eval synthesize-concepts': 'nothing; the step it measures goes too',
  'extract-conversation-facts': REMEMBER,
  'facts retry-dead': REMEMBER,
  'notability-eval': 'nothing; the filter it measures goes too',
  'takes extract': 'your agent saves an opinion with `takes_add`',
  'takes propose': 'your agent saves an opinion with `takes_add`',
};

/** `gbrain dream --phase <name>` and `gbrain jobs submit <name>`. */
const PHASES: Record<string, string> = {
  chronicle: 'your agent reads the meeting and saves its dated events',
  conversation_facts_backfill: REMEMBER,
  extract_atoms: PUT_PAGE,
  facts_drain: REMEMBER,
  patterns: PUT_PAGE,
  propose_takes: 'your agent saves an opinion with `takes_add`',
  synthesize: PUT_PAGE,
  synthesize_concepts: PUT_PAGE,
};
const JOBS = new Set(['subagent', 'subagent_aggregator']);

/** MCP tools, by operation name. */
const TOOLS: Record<string, string> = {
  chronicle_backfill: PHASES.chronicle!,
  extract_facts: 'read the text yourself and save what lasts with `remember`',
  submit_agent: 'do the work yourself with the gbrain tools',
};

/** Settings; a trailing `.*` covers everything under it. */
export const MOVING_SETTINGS = [
  'agent.doom_loop.*', 'agent.max_output_tokens', 'agent.use_gateway_loop', 'auto_chronicle', 'chronicle.auto_*',
  'chronicle.job_budget_usd', 'chronicle.judge_max_tokens', 'chronicle.max_events_per_page', 'conversation_parser.llm_fallback_enabled',
  'cycle.extract_atoms.*', 'cycle.propose_takes.*', 'cycle.synthesize_concepts.*', 'dream.patterns.*', 'dream.propose_takes.*',
  'dream.synthesize.*', 'dream.triage.*', 'extraction.date_grounding', 'facts.absorb_*', 'facts.agent_noise_scrubber', 'facts.attribution', 'facts.dedup_veto',
  'facts.drain_*', 'facts.entity_inference', 'facts.extract_cron_jobs',
  'facts.extraction_*', 'facts.page_write_notability_filter', 'generations.synthesis.retire_previous',
  'loops.extraction_*', 'models.dream.extract_atoms', 'models.dream.patterns', 'models.dream.synthesize*',
  'models.dream.triage', 'models.subagent', 'models.tier.subagent',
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
    const at = args.findIndex(a => a === '--phase' || a.startsWith('--phase='));
    const phase = at < 0 ? (args.includes('--drain') ? 'extract_atoms' : '') : args[at]!.includes('=') ? args[at]!.slice('--phase='.length) : args[at + 1] ?? '';
    if (PHASES[phase]) return text(`gbrain dream --phase ${phase}`, PHASES[phase]!);
  }
  if (command === 'jobs' && args[0] === 'submit' && JOBS.has(args[1] ?? '')) return text(`the ${args[1]} job`, COMMANDS['agent run']!);
  if (command === 'config' && args[0] === 'set') {
    const [key = '', value = ''] = args.slice(1).filter(a => !a.startsWith('-'));
    if (!/^(false|0|off|no)$/i.test(value) && MOVING_SETTINGS.some(pattern => covers(pattern, key))) return text(`${key}`, 'nothing to set; tell your agent what it should save');
  }
  return null;
}

export function noteMovingCommand(command: string, args: readonly string[]): void {
  const line = args.includes('--quiet') ? null : movingCommandText(command, args);
  if (line) process.stderr.write(`[gbrain notice fact_finding_moves_to_agent] ${line}\n`);
}
