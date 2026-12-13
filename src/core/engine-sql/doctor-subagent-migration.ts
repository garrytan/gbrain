/**
 * Read-only SQL snapshot for the Stage 1 `subagent_runner_migration` doctor check (GST-6681).
 *
 * Scans ALL queues for public `subagent` and `subagent_aggregator` jobs (excluding internal
 * Dream `dream-inline-*` / `dream:*` and `book-mirror:*` rows across both active and
 * released idempotency keys) and live (non-deleted) OAuth clients carrying the `agent` scope.
 * Missing tables (`minion_jobs` or `oauth_clients` on pre-migration brains) degrade
 * independently; every other error is rethrown.
 */
import type { EngineRawRead } from './cli-reads-ops.ts';
import { isMissingSchemaObject } from '../utils.ts';

export type NonterminalJobStatus = 'waiting' | 'active' | 'delayed' | 'paused' | 'waiting-children';

export interface SubagentMigrationDbSnapshot {
  minionJobsTablePresent: boolean;
  nonterminalTotal: number;
  nonterminalByStatus: Record<NonterminalJobStatus, number>;
  nonterminalQueues: string[];
  completed30d: number;
  oauthClientsTablePresent: boolean;
  agentScopeClientIds: string[];
}

const NONTERMINAL_STATUSES: readonly NonterminalJobStatus[] = [
  'waiting',
  'active',
  'delayed',
  'paused',
  'waiting-children',
];

const SUBAGENT_MIGRATION_JOBS_SQL = `
  SELECT
    status,
    queue,
    COUNT(*)::int AS n,
    COUNT(*) FILTER (
      WHERE status = 'completed'
        AND COALESCE(finished_at, updated_at, created_at) >= now() - interval '30 days'
    )::int AS completed_30d
  FROM minion_jobs
  WHERE name IN ('subagent', 'subagent_aggregator')
    AND queue NOT LIKE 'dream-inline-%'
    AND COALESCE(idempotency_key, '') NOT LIKE 'dream:%'
    AND COALESCE(idempotency_key, '') NOT LIKE 'book-mirror:%'
    AND COALESCE(data->>'__released_idempotency_key', '') NOT LIKE 'dream:%'
    AND COALESCE(data->>'__released_idempotency_key', '') NOT LIKE 'book-mirror:%'
    AND (
      status IN ('waiting', 'active', 'delayed', 'paused', 'waiting-children')
      OR (
        status = 'completed'
        AND COALESCE(finished_at, updated_at, created_at) >= now() - interval '30 days'
      )
    )
  GROUP BY status, queue
  ORDER BY queue ASC, status ASC
`;

const LIVE_OAUTH_CLIENTS_SQL = `
  SELECT client_id, scope
  FROM oauth_clients
  WHERE (to_jsonb(oauth_clients)->>'deleted_at') IS NULL
  ORDER BY client_id ASC
`;

function isNonterminalStatus(status: string): status is NonterminalJobStatus {
  return (NONTERMINAL_STATUSES as readonly string[]).includes(status);
}

function hasExplicitAgentScope(scope: string | null | undefined): boolean {
  if (typeof scope !== 'string' || scope.trim() === '') return false;
  return scope.split(/[\s,]+/).includes('agent');
}

export interface RawReadExecutor {
  executeRaw: EngineRawRead;
}

export async function readSubagentMigrationSnapshot(source: EngineRawRead | RawReadExecutor): Promise<SubagentMigrationDbSnapshot> {
  const raw: EngineRawRead = typeof source === 'function' ? source : (sql, params) => source.executeRaw(sql, params);
  const nonterminalByStatus: Record<NonterminalJobStatus, number> = {
    waiting: 0,
    active: 0,
    delayed: 0,
    paused: 0,
    'waiting-children': 0,
  };
  let minionJobsTablePresent = true;
  let nonterminalTotal = 0;
  let completed30d = 0;
  const queueSet = new Set<string>();

  try {
    const rows = await raw<{ status: string; queue: string; n: number | string; completed_30d: number | string }>(
      SUBAGENT_MIGRATION_JOBS_SQL,
    );
    for (const row of rows) {
      const count = Number(row.n ?? 0);
      const completed = Number(row.completed_30d ?? 0);
      if (completed > 0) completed30d += completed;
      if (isNonterminalStatus(row.status) && count > 0) {
        nonterminalByStatus[row.status] += count;
        nonterminalTotal += count;
        if (typeof row.queue === 'string' && row.queue.length > 0) queueSet.add(row.queue);
      }
    }
  } catch (err) {
    if (isMissingSchemaObject(err, 'table', 'minion_jobs')) {
      minionJobsTablePresent = false;
    } else {
      throw err;
    }
  }

  let oauthClientsTablePresent = true;
  const agentScopeClientIds: string[] = [];

  try {
    const rows = await raw<{ client_id: string; scope: string | null }>(LIVE_OAUTH_CLIENTS_SQL);
    for (const row of rows) {
      if (hasExplicitAgentScope(row.scope)) {
        agentScopeClientIds.push(row.client_id);
      }
    }
  } catch (err) {
    if (isMissingSchemaObject(err, 'table', 'oauth_clients')) {
      oauthClientsTablePresent = false;
    } else {
      throw err;
    }
  }

  return {
    minionJobsTablePresent,
    nonterminalTotal,
    nonterminalByStatus,
    nonterminalQueues: [...queueSet].sort(),
    completed30d,
    oauthClientsTablePresent,
    agentScopeClientIds,
  };
}
