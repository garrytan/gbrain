/**
 * GST-6681 Stage 1 read-only doctor check (`subagent_runner_migration`).
 *
 * Inventories active usage of GBrain's deprecated public AI subagent runner:
 *   1. Nonterminal public `subagent` / `subagent_aggregator` jobs across ALL
 *      queues and all 5 nonterminal states (`waiting`, `active`, `delayed`,
 *      `paused`, `waiting-children`), excluding internal Dream and book-mirror
 *      work.
 *   2. Loaded `GBRAIN_PLUGIN_PATH` plugins that actually ship markdown subagent
 *      definitions (`subagents.length > 0`; skillpack-only plugins stay silent).
 *   3. Live (non-deleted) OAuth clients carrying the `agent` scope.
 *
 * Completed public subagent jobs in the last 30 days are reported as
 * informational detail ONLY — they never raise `status: 'warn'` on their own.
 * Never mutates database state or config.
 */
import type { BrainEngine } from '../../../core/engine.ts';
import { readSubagentMigrationSnapshot, type NonterminalJobStatus } from '../../../core/engine-sql/doctor-subagent-migration.ts';
import { loadPluginsFromEnv } from '../../../core/minions/plugin-loader.ts';
import { BRAIN_TOOL_ALLOWLIST } from '../../../core/minions/tools/brain-allowlist.ts';
import { SUBAGENT_MIGRATION_DOC_DEPRECATED } from '../../../core/minions/subagent-deprecation.ts';
import type { Check } from '../../doctor.ts';
import { checkError } from '../check-fix.ts';
import { rethrowCapabilityRefusal } from '../../../core/engine-capability-refusal.ts';

const STATUS_ORDER: readonly NonterminalJobStatus[] = [
  'waiting',
  'active',
  'delayed',
  'paused',
  'waiting-children',
];

export async function checkSubagentRunnerMigration(
  engine: BrainEngine,
  opts: { envPluginPath?: string } = {},
): Promise<Check> {
  try {
    const snapshot = await readSubagentMigrationSnapshot(engine);
    const validAgentToolNames = new Set<string>([...BRAIN_TOOL_ALLOWLIST].map(n => `brain_${n}`));
    const loadedPlugins = loadPluginsFromEnv({
      validAgentToolNames,
      ...(opts.envPluginPath !== undefined ? { envPath: opts.envPluginPath } : {}),
      emitDeprecationNotice: false,
    });
    const subagentPlugins = loadedPlugins.plugins
      .filter(p => p.subagents.length > 0)
      .map(p => ({ name: p.manifest.name, subagent_count: p.subagents.length }));

    const hasActiveUsage =
      snapshot.nonterminalTotal > 0 ||
      subagentPlugins.length > 0 ||
      snapshot.agentScopeClientIds.length > 0;

    const details = {
      nonterminal_jobs: {
        total: snapshot.nonterminalTotal,
        by_status: snapshot.nonterminalByStatus,
        queues: snapshot.nonterminalQueues,
      },
      completed_30d: snapshot.completed30d,
      subagent_plugins: subagentPlugins,
      agent_scope_clients: {
        count: snapshot.agentScopeClientIds.length,
        client_ids: snapshot.agentScopeClientIds,
      },
      docs: SUBAGENT_MIGRATION_DOC_DEPRECATED,
    };

    if (!hasActiveUsage) {
      const historyNote = snapshot.completed30d > 0
        ? ` (${snapshot.completed30d} completed public subagent job(s) in the last 30d; info only — no action needed)`
        : '';
      return {
        name: 'subagent_runner_migration',
        status: 'ok',
        message: `No active public AI subagent jobs, subagent plugins, or agent-scoped OAuth clients.${historyNote}`,
        details,
      };
    }

    const findings: string[] = [];
    if (snapshot.nonterminalTotal > 0) {
      const breakdown = STATUS_ORDER
        .filter(s => snapshot.nonterminalByStatus[s] > 0)
        .map(s => `${snapshot.nonterminalByStatus[s]} ${s}`)
        .join(', ');
      const queues = snapshot.nonterminalQueues.length > 0
        ? ` across queue(s) ${snapshot.nonterminalQueues.join(', ')}`
        : '';
      findings.push(`${snapshot.nonterminalTotal} nonterminal public subagent job(s) (${breakdown})${queues}`);
    }
    if (subagentPlugins.length > 0) {
      const list = subagentPlugins.map(p => `${p.name}(${p.subagent_count})`).join(', ');
      findings.push(`${subagentPlugins.length} markdown subagent plugin(s): ${list}`);
    }
    if (snapshot.agentScopeClientIds.length > 0) {
      findings.push(`${snapshot.agentScopeClientIds.length} live agent-scoped OAuth client(s)`);
    }
    if (snapshot.completed30d > 0) {
      findings.push(`${snapshot.completed30d} completed public subagent job(s) in the last 30d (info)`);
    }

    const actions: string[] = [];
    if (snapshot.nonterminalTotal > 0) {
      const firstStatus = STATUS_ORDER.find(s => snapshot.nonterminalByStatus[s] > 0) ?? 'waiting';
      const queueFlag = snapshot.nonterminalQueues[0] ? ` --queue ${snapshot.nonterminalQueues[0]}` : '';
      actions.push(
        `inspect with \`gbrain jobs list --name subagent --status ${firstStatus}${queueFlag} --limit 500 --json\` (repeat per active status/queue and for subagent_aggregator), ` +
        'export transcripts with `gbrain agent logs <id>`, or cancel with `gbrain jobs cancel <id>`',
      );
    }
    if (snapshot.agentScopeClientIds.length > 0) {
      actions.push('review OAuth clients with `gbrain auth clients --json`');
    }
    if (subagentPlugins.length > 0) {
      actions.push('move markdown subagent prompts out of GBRAIN_PLUGIN_PATH');
    }

    return {
      name: 'subagent_runner_migration',
      status: 'warn',
      message:
        `Deprecated public AI subagent runner still has active usage: ${findings.join('; ')}. ` +
        `Next: ${actions.join('; ')}. Guide: ${SUBAGENT_MIGRATION_DOC_DEPRECATED}`,
      details,
    };
  } catch (e) {
    rethrowCapabilityRefusal(e);
    return checkError('subagent_runner_migration', 'check subagent runner migration readiness', e);
  }
}
