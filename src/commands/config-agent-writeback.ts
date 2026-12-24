/**
 * `gbrain config set|get memory.agent_writeback` (GBRA-219). Kept out of
 * runConfig, which sits at its function-size ceiling. DB-only: the setting and
 * its audit row commit in one transaction. The host brain's config.json gets a
 * copy for the instruction files its harnesses load, which are rewritten with
 * it; the capture lanes never read that copy.
 */
import type { BrainEngine } from '../core/engine.ts';
import { loadConfig, loadConfigFileOnly, saveConfig } from '../core/config.ts';
import { AGENT_WRITEBACK_KEY, AGENT_WRITEBACK_VALUES, parseAgentWriteback, resolveAgentWriteback, writeAgentWriteback, type AgentWritebackValue } from '../core/facts/writeback-settings.ts';

export { AGENT_WRITEBACK_KEY };

/** Copy the agent mode to config.json when it changed (`mode`), then rewrite the installed instruction text to match. */
export async function applySavingToInstructions(mode?: AgentWritebackValue): Promise<void> {
  const cfg = loadConfigFileOnly();
  if (cfg && mode !== undefined) {
    const { agent_writeback: _previous, ...memory } = cfg.memory ?? {};
    saveConfig({ ...cfg, memory: mode === 'inherit' ? memory : { ...memory, agent_writeback: mode } });
  }
  (await import('../core/setup/instruction-refresh.ts')).refreshInstalledInstructions();
}

/**
 * `gbrain post-upgrade`, once the host brain is open: a choice made while only the database held it (over MCP, or before
 * config.json got a copy) reaches the installed instruction text.
 */
export async function carrySavingChoiceToInstructions(engine: BrainEngine): Promise<void> {
  const memory = loadConfigFileOnly()?.memory ?? {};
  const agent = parseAgentWriteback(await engine.getConfig(AGENT_WRITEBACK_KEY));
  const operatorOff = (await engine.getConfig('memory.auto_writeback'))?.trim().toLowerCase() === 'off' && memory.auto_writeback !== 'off';
  if (!operatorOff && (!agent || agent === (memory.agent_writeback ?? 'inherit'))) return;
  if (operatorOff) {
    const cfg = loadConfigFileOnly();
    if (cfg) saveConfig({ ...cfg, memory: { ...memory, auto_writeback: 'off' } });
  }
  await applySavingToInstructions(agent ?? undefined);
}

export async function setAgentWritebackFromCli(engine: BrainEngine, value: string, hostBrain: boolean): Promise<void> {
  const mode = parseAgentWriteback(value);
  if (!mode) {
    console.error(`[config] ${AGENT_WRITEBACK_KEY} must be one of: ${AGENT_WRITEBACK_VALUES.join(' | ')}. Nothing was written.`);
    process.exit(1);
  }
  try {
    const { previous } = await writeAgentWriteback(engine, mode, { actor: 'operator', client_id: null, transport: 'cli' });
    console.log(`Set ${AGENT_WRITEBACK_KEY} = ${mode} (db plane; was ${previous ?? 'inherit'})`);
    if (hostBrain) await applySavingToInstructions(mode);
    console.log('This changes what agents are told to save. Background capture (session hooks) still follows memory.auto_writeback.');
  } catch (e) {
    console.error(`[config] ERROR: the write did not confirm (${e instanceof Error ? e.name : 'error'}), so it may or may not have landed.`);
    console.error(`[config] Read it back with \`gbrain config get ${AGENT_WRITEBACK_KEY}\` before re-running.`);
    process.exit(1);
  }
}

/** Unset is a real value (inherit), not a missing key. */
export async function printUnsetAgentWriteback(engine: BrainEngine): Promise<void> {
  const agent = await resolveAgentWriteback(engine, loadConfig());
  console.log('inherit');
  console.error(`[config] source: unset (inherits memory.auto_writeback, salient when that is unset too); agents are told: ${agent.bundle.mode}${agent.status === 'degraded' ? ` (degraded: ${agent.reasons.join(', ')})` : ''}`);
}

/** The `config get memory.auto_writeback` source-line suffix when agents are told something else. */
export async function agentWritebackNote(engine: BrainEngine): Promise<string> {
  const agent = await resolveAgentWriteback(engine, loadConfig());
  if (agent.source === 'operator') return '';
  if (agent.source === 'default') return `; agents are told: ${agent.bundle.mode} (the default)`;
  return `; agents are told: ${agent.bundle.mode} (${AGENT_WRITEBACK_KEY} ${agent.source === 'fail_closed' ? 'unreadable or invalid, failing closed' : agent.override})`;
}
