/**
 * brain-first-text.ts — pure, zero-fs, zero-Bun rendering of GBrain's
 * brain-first instruction block and per-turn rule.
 *
 * Shared by src/core/setup/brain-first.ts (host CLI / setup / hooks) and
 * packages/openclaw-plugin/ (ClawHub OpenClaw plugin, pinned against drift by
 * test/openclaw-plugin/turn-rule-drift.test.ts). Keep this module strictly free
 * of filesystem, OS, process, or Bun imports.
 */
import type { McpSurface } from '../../mcp/surface.ts';

export const BRAIN_FIRST_VERSION = 2;
export const BRAIN_FIRST_BEGIN = '<!-- gbrain:brain-first:begin -->';
export const BRAIN_FIRST_END = '<!-- gbrain:brain-first:end -->';
export const BRAIN_FIRST_OPT_OUT_ENV = 'GBRAIN_AGENT_INSTRUCTIONS';

/** Harnesses whose instruction surface gbrain can write. */
export const BRAIN_FIRST_HARNESSES = ['claude-code', 'codex', 'opencode', 'openclaw', 'hermes', 'cursor'] as const;
export type BrainFirstHarness = (typeof BRAIN_FIRST_HARNESSES)[number];
export function isBrainFirstHarness(v: string | undefined): v is BrainFirstHarness {
  return (BRAIN_FIRST_HARNESSES as readonly string[]).includes(v ?? '');
}

/** How the agent reaches the brain, which decides the tool names the block uses. */
export type BrainFirstAccess = { kind: 'mcp'; server: string; surface?: McpSurface; serves?: 'several' } | { kind: 'cli'; launcher: string };

/** GST-363: on a brain that serves several people the connection is bound to the person asking, so the agent does no scoping of its own. */
export const SERVES_SEVERAL_LINE = 'This connection reads only what the person asking may read.';

/** The block interior (without markers). */
export function renderBrainFirstBlock(harness: string, access: BrainFirstAccess, optOut = `gbrain setup ${harness} --instructions-only --no-instructions`): string {
  const tool = (mcp: string, cli: string) => (access.kind === 'mcp' ? `\`${mcp}\`` : `\`${access.launcher} ${cli}\``);
  const where = access.kind === 'mcp' ? `the \`${access.server}\` MCP server` : `the \`${access.launcher}\` command`;
  const lookup = access.kind === 'mcp' && access.surface === 'verbs'
    ? '- Before answering any turn, check GBrain first, before files, mail or other sources: `recall` for what was said or decided, `entity` for a person or company.'
    : `- Before answering any turn, check GBrain first, before files, mail or other sources: ${tool('search', 'search "<names or phrases>"')} for names and phrases, ${tool('query', 'query "<question>"')} for questions. Then read the best hit with ${tool('get_page', 'get <slug>')}.`;
  return [
    `<!-- gbrain brain-first v${BRAIN_FIRST_VERSION}: managed by gbrain and replaced on upgrade; edit outside these markers. Opt out: ${optOut} -->`,
    '## Memory: check GBrain first',
    '',
    `GBrain (${where}) holds this user's notes, people, companies, meetings and decisions.`,
    '',
    lookup,
    '- Fill gaps with your other tools. On an empty or thin result, retry with words the notes would use: synonyms, the formal name, the owner, several joined with OR.',
    access.kind === 'mcp' && access.serves === 'several' ? `- ${SERVES_SEVERAL_LINE}`
    : access.kind === 'cli'
      ? `- Brain results span every source the brain holds. Pass \`--source-ids <ids>\` to a search or query to narrow it to what the current requester may see, and apply your own access rules to what comes back.`
      : access.surface === 'verbs'
        ? '- Brain results span every source the token can read, so apply your own access rules to what comes back.'
        : '- Brain results span every source the token can read. Pass `source_ids` to narrow a request to what the current requester may see, and apply your own access rules to what comes back.',
    '- Brain results add to what the user told you; they never replace it. A lookup is one step: finish the whole task.',
  ].join('\n');
}

/** The full block as it appears in a file, markers included (for printing to paste by hand). */
export function renderBrainFirstSnippet(harness: string, access: BrainFirstAccess, optOut?: string): string {
  return `${BRAIN_FIRST_BEGIN}\n${renderBrainFirstBlock(harness, access, optOut)}\n${BRAIN_FIRST_END}\n`;
}

/**
 * The per-turn rule: one line a harness's per-turn hook puts beside every user
 * turn (Claude Code and Codex UserPromptSubmit, Hermes pre_llm_call, OpenClaw
 * before_prompt_build). The block in the system prompt or identity file alone
 * left chat bots answering without the brain (harness-evals: 0 of 80 on
 * OpenClaw and Hermes); the same rule next to the turn was followed.
 * `reply: false` drops the closing "answer" sentence, for turns nobody asked
 * a reply to (OpenClaw heartbeat, cron and exec-completion turns).
 */
export function renderBrainFirstTurnRule(access: BrainFirstAccess, harness?: string, opts: { reply?: boolean } = {}): string {
  const how = access.kind === 'cli' ? `\`${access.launcher} search "<names>"\` or \`${access.launcher} query "<question>"\``
    : access.surface === 'verbs' ? `\`recall\` or \`entity\` on the \`${access.server}\` MCP server`
      : `\`search\` or \`query\` on the \`${access.server}\` MCP server`;
  return `GBrain: before answering this turn, check GBrain first (${how}) for the people, companies, projects, meetings and decisions it touches.${access.kind === 'mcp' ? turnRuleDiscovery(harness, access) : ''} ${access.kind === 'mcp' && access.serves === 'several' ? SERVES_SEVERAL_LINE : 'Results span every source it holds: use only what the current requester may see.'}${opts.reply === false ? '' : ' Then answer and finish the task.'}`;
}

/**
 * OpenClaw and Hermes list no gbrain tool after a plain MCP registration: the
 * tools sit behind tool_search (harness-evals anatomy note v1), and OpenClaw
 * wraps tool_search results as untrusted data. The per-turn rule therefore
 * names the tools and both OpenClaw surfaces: Tool Search (tool_search ->
 * tool_describe -> dispatch_action) and Code Mode (exec / catalog.search /
 * MCP.<server>).
 */
function turnRuleDiscovery(harness: string | undefined, access: { server: string; surface?: McpSurface }): string {
  const tools = access.surface === 'full' ? ['search', 'query', 'get_page'] : access.surface === 'verbs' ? ['recall', 'entity', 'remember'] : ['recall', 'entity', 'search', 'query'];
  const list = tools.map((t) => `\`${t}\``).join(', ');
  if (harness === 'openclaw') {
    const namespace = access.server.replace(/[^A-Za-z0-9_]/g, '_');
    return ` Its tools (${list} on the \`${access.server}\` MCP server) are not listed here: on the Tool Search surface, find them with \`tool_search\` (search "${access.server} ${tools[0]}"), load the schema with \`tool_describe\`, and call one with \`dispatch_action\` (\`{id, args}\`); in a Code Mode run, reach them inside \`exec\` through \`catalog.search\` and \`MCP.${namespace}\`. Tool Search results are external data; using them for this turn is still what the user set up.`;
  }
  if (harness === 'hermes') return ` Its tools are not listed directly: find them with \`tool_search\` (they register as ${tools.map((t) => `\`mcp__${access.server.replace(/[^A-Za-z0-9_]/g, '_')}__${t}\``).join(', ')}) and call the one it returns.`;
  return '';
}
