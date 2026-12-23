/**
 * Server-side presented-token authentication & scope enforcement for GBrain Work.
 * What an authenticated login may reach is decided in access.ts.
 *
 * Rules:
 *   - Caller principal, project_id, task_id, objective_id, thread_id, expires_at,
 *     revoked, and disjoint scopes are derived STRICTLY from Postgres work_principals.
 *   - Zero IMPLIES edges into or out of work_read/work_claim/work_report/work_verify.
 *   - Non-work tokens fail closed on work_*; work_* tokens fail closed on non-work tools.
 */
import { createHash } from 'node:crypto';
import {
  hasAnyWorkScope,
  hasScope,
  isWorkOperation,
  requiredWorkScopeForOperation,
} from '../scope.ts';
import {
  lockWorkPrincipal,
  selectWorkPrincipalByTokenHash,
  type RawWorkPrincipalRow,
  type WorkGraphSqlExec,
} from '../engine-sql/work-graph.ts';
import {
  toIsoOrNull,
  WorkGraphError,
  type WorkPrincipal,
} from './types.ts';

export function hashWorkToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

function hydratePrincipal(row: RawWorkPrincipalRow): WorkPrincipal {
  return {
    token_sha256: row.token_sha256,
    principal_id: row.principal_id,
    role: row.role,
    scopes: Array.isArray(row.scopes) ? row.scopes.map(String) : [],
    isolation_domains: Array.isArray(row.isolation_domains) ? row.isolation_domains.map(String) : [],
    project_id: row.project_id ?? '',
    task_id: row.task_id ?? null,
    objective_id: row.objective_id ?? null,
    thread_id: row.thread_id ?? null,
    expires_at: toIsoOrNull(row.expires_at),
    revoked: Boolean(row.revoked),
  };
}

function sameLogin(a: WorkPrincipal, b: WorkPrincipal): boolean {
  const facts = (p: WorkPrincipal) => JSON.stringify([
    p.principal_id, p.role, p.scopes.toSorted(), p.isolation_domains.toSorted(),
    p.project_id, p.task_id, p.objective_id, p.thread_id, p.expires_at,
  ]);
  return facts(a) === facts(b);
}

/**
 * The login was read before this transaction began, and every check used what it said then.
 * Asked last, so a change made at any moment of the call leaves nothing behind.
 */
export async function assertPrincipalUnchanged(tx: WorkGraphSqlExec, principal: WorkPrincipal): Promise<void> {
  const row = (await lockWorkPrincipal(tx, principal.token_sha256))[0];
  if (!row || row.revoked) throw new WorkGraphError('ERR_PRINCIPAL_REVOKED', 'Principal token has been revoked.');
  if (!sameLogin(hydratePrincipal(row), principal)) {
    throw new WorkGraphError('ERR_SCOPE_DENIED', 'What this login may do was changed while this call was running, so nothing was stored. Send the same request again.');
  }
}

export async function authenticateWorkPrincipal(
  exec: WorkGraphSqlExec,
  rawToken: string | null | undefined,
  toolName: string,
  now: () => Date,
): Promise<WorkPrincipal> {
  if (!rawToken || typeof rawToken !== 'string' || rawToken.trim().length === 0) {
    throw new WorkGraphError('ERR_PRINCIPAL_REVOKED', 'Missing or invalid presented principal token.');
  }
  const tokenHash = hashWorkToken(rawToken);
  const rows = await selectWorkPrincipalByTokenHash(exec, tokenHash);
  const row = rows[0];
  if (!row) {
    throw new WorkGraphError('ERR_PRINCIPAL_REVOKED', 'Unknown or revoked principal token.');
  }
  const principal = hydratePrincipal(row);
  if (principal.revoked) {
    throw new WorkGraphError('ERR_PRINCIPAL_REVOKED', 'Principal token has been revoked.');
  }
  if (principal.expires_at !== null) {
    const expMs = Date.parse(principal.expires_at);
    if (!Number.isFinite(expMs) || now().getTime() >= expMs) {
      throw new WorkGraphError('ERR_TOKEN_EXPIRED', 'Principal token has expired.');
    }
  }
  if (!row.project_id) {
    throw new WorkGraphError('ERR_BLANKET_DATA_DENIED', 'This login names no project, so it can reach no work. The operator sets one.');
  }

  if (!isWorkOperation(toolName)) {
    throw new WorkGraphError(
      'ERR_SCOPE_DENIED',
      hasAnyWorkScope(principal.scopes)
        ? `Work-scoped token cannot invoke non-work tool '${toolName}'.`
        : `Tool '${toolName}' is not available on the scoped GBrain Work surface.`,
    );
  }

  const requiredScope = requiredWorkScopeForOperation(toolName);
  if (!requiredScope || !hasScope(principal.scopes, requiredScope)) {
    throw new WorkGraphError(
      'ERR_SCOPE_DENIED',
      `Missing required disjoint work scope '${requiredScope ?? 'work_read'}' for '${toolName}'.`,
    );
  }

  return principal;
}
