/**
 * Routed objective creation.
 *
 * Routes come from the operator's routes file; the code ships none. A liaison
 * creates work through work_routes, so a task can only land in the
 * project of the captain that route names. A captain creates in its own project.
 * Neither gains read access to the project it routes into.
 */
import {
  insertRoutedWorkObjective,
  insertWorkEvent,
  insertWorkOutbox,
  insertWorkRouteIfAbsent,
  selectWorkEventByIdempotencyKey,
  selectWorkObjective,
  selectWorkRoute,
  type WorkGraphSqlExec,
} from '../engine-sql/work-graph.ts';
import { assertPrincipalCanAccessObjective, canUseDomain } from './auth.ts';
import {
  buildIdempotencyKey,
  parseJsonObject,
  requireText,
  validatePinnedSkillRefs,
  WorkGraphError,
  zeroDisclosureError,
  type WorkPrincipal,
  type WorkRouteSeed,
} from './types.ts';

const DEFAULT_PICKUP_GRACE_SECONDS = 300;
const MAX_GRACE_SECONDS = 86_400;
const MAX_PREREQUISITES = 100;

export function parseGraceSeconds(args: Record<string, unknown>, key: string): number {
  const raw = args[key];
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1 || raw > MAX_GRACE_SECONDS) {
    throw new WorkGraphError('ERR_ADMIN_ACTION_DENIED', `${key} must be an integer from 1 to ${MAX_GRACE_SECONDS}.`);
  }
  return raw;
}

/** Prerequisites already exist when work names them, so a cycle can never form. One elsewhere looks like one that is not there. */
async function resolvePrerequisites(
  tx: WorkGraphSqlExec,
  principal: WorkPrincipal,
  projectId: string,
  raw: unknown,
): Promise<string[]> {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_PREREQUISITES || raw.some((id) => typeof id !== 'string' || id.trim().length === 0)) {
    throw new WorkGraphError('ERR_ADMIN_ACTION_DENIED', `depends_on must be a list of at most ${MAX_PREREQUISITES} objective ids.`);
  }
  const ids = [...new Set((raw as string[]).map((id) => id.trim()))];
  if (ids.length > 0 && principal.project_id !== projectId) throw zeroDisclosureError();
  for (const id of ids) assertPrincipalCanAccessObjective(principal, projectId, (await selectWorkObjective(tx, id))[0]);
  return ids;
}

/** A captain gets the same reply for a repository with no route and for one routed to another project. */
function noRouteError(principal: WorkPrincipal): WorkGraphError {
  return new WorkGraphError('ERR_NOT_FOUND_OR_DENIED', principal.role === 'liaison'
    ? 'No route is configured for this source_repo. The operator adds one to the routes file (GBWORK_ROUTES_FILE).'
    : 'No route from this source_repo to your project is configured. The operator adds one to the routes file (GBWORK_ROUTES_FILE).');
}

const ROUTE_FIELDS = ['source_repo', 'project_id', 'isolation_domain', 'captain_principal'] as const;

/** Reads a routes file: a JSON list of { source_repo, project_id, isolation_domain, captain_principal }. */
export function parseWorkRoutes(text: string): WorkRouteSeed[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`The routes file is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!Array.isArray(raw)) throw new Error('The routes file must be a JSON list.');
  const seen = new Set<string>();
  return raw.map((entry: unknown, i) => {
    const row = (entry ?? {}) as Record<string, unknown>;
    const values = ROUTE_FIELDS.map((field) => {
      const value = row[field];
      if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`Route ${i + 1} in the routes file needs a non-empty ${field}.`);
      return value.trim();
    });
    const [source_repo, project_id, isolation_domain, captain_principal] = values as [string, string, string, string];
    if (seen.has(source_repo)) throw new Error(`The routes file lists ${source_repo} twice.`);
    seen.add(source_repo);
    return { source_repo, project_id, isolation_domain, captain_principal };
  });
}

/** Adds routes for repositories that have none. A stored route always wins; the repositories whose file entry differs are returned. */
export async function addMissingWorkRoutes(exec: WorkGraphSqlExec, routes: readonly WorkRouteSeed[]): Promise<string[]> {
  const kept: string[] = [];
  for (const r of routes) {
    await insertWorkRouteIfAbsent(exec, [r.source_repo, r.project_id, r.isolation_domain, r.captain_principal]);
    const stored = (await selectWorkRoute(exec, r.source_repo))[0];
    if (stored && ROUTE_FIELDS.some((field) => stored[field] !== r[field])) kept.push(r.source_repo);
  }
  return kept;
}

async function resolveTarget(
  tx: WorkGraphSqlExec,
  principal: WorkPrincipal,
  args: Record<string, unknown>,
): Promise<{ projectId: string; domain: string; owner: string }> {
  if (args.source_repo === undefined) {
    const projectId = requireText(args, 'project_id');
    if (projectId !== principal.project_id) throw zeroDisclosureError();
    return { projectId, domain: requireText(args, 'isolation_domain'), owner: principal.principal_id };
  }
  const route = (await selectWorkRoute(tx, requireText(args, 'source_repo')))[0];
  if (!route || (principal.role !== 'liaison' && route.project_id !== principal.project_id)) throw noRouteError(principal);
  if (args.project_id !== undefined && args.project_id !== route.project_id) throw zeroDisclosureError();
  return { projectId: route.project_id, domain: route.isolation_domain, owner: route.captain_principal };
}

export async function handleCreateObjective(
  tx: WorkGraphSqlExec,
  principal: WorkPrincipal,
  args: Record<string, unknown>,
  nowIso: string,
): Promise<Record<string, unknown>> {
  if (principal.role !== 'captain' && principal.role !== 'liaison') {
    throw new WorkGraphError('ERR_SCOPE_DENIED', 'Only a captain or liaison may create objectives.');
  }
  const objectiveId = requireText(args, 'objective_id');
  const eventId = requireText(args, 'event_id');
  const title = args.title === undefined ? null : requireText(args, 'title');
  const graceSeconds = args.pickup_grace_seconds === undefined ? DEFAULT_PICKUP_GRACE_SECONDS : parseGraceSeconds(args, 'pickup_grace_seconds');
  const progressGrace = args.progress_grace_seconds === undefined ? null : parseGraceSeconds(args, 'progress_grace_seconds');
  const pinnedRefs = validatePinnedSkillRefs(args.pinned_skill_refs);
  const target = await resolveTarget(tx, principal, args);
  if (!canUseDomain(principal, target.domain)) throw zeroDisclosureError();
  const taskId = typeof args.task_id === 'string' && args.task_id.trim() ? args.task_id.trim() : principal.task_id;
  if (principal.task_id !== null && taskId !== principal.task_id) throw zeroDisclosureError();
  if (principal.objective_id !== null && objectiveId !== principal.objective_id) throw zeroDisclosureError();
  const dependsOn = await resolvePrerequisites(tx, principal, target.projectId, args.depends_on);

  const inserted = (await insertRoutedWorkObjective(tx, [
    objectiveId, target.domain, target.projectId, taskId,
    JSON.stringify(pinnedRefs), JSON.stringify({ ...parseJsonObject(args.decision_context), ...(title === null ? {} : { title }) }),
    target.owner, graceSeconds, progressGrace, dependsOn,
  ]))[0];
  const idemKey = buildIdempotencyKey(target.projectId, target.domain, objectiveId, 1, eventId);
  if (!inserted) {
    const prior = (await selectWorkEventByIdempotencyKey(tx, idemKey))[0];
    if (prior?.event_kind === 'objective_created' && prior.actor_principal === principal.principal_id) {
      return { ...parseJsonObject(prior.result_json), duplicate_suppressed: true };
    }
    throw zeroDisclosureError();
  }

  const result = {
    ok: true,
    objective_id: inserted.objective_id,
    project_id: inserted.project_id,
    isolation_domain: inserted.isolation_domain,
    revision: Number(inserted.revision),
    state: inserted.state,
    next_action_owner: inserted.next_action_owner,
    pickup_grace_seconds: Number(inserted.pickup_grace_seconds),
    depends_on: dependsOn,
    effect_count: Number(inserted.effect_count),
    duplicate_suppressed: false,
  };
  await insertWorkEvent(tx, [
    eventId, idemKey, objectiveId, target.domain, target.projectId, 1,
    'objective_created', principal.principal_id, null,
    null, inserted.state, null, Number(inserted.state_rank), false,
    JSON.stringify({ title, source_repo: args.source_repo ?? null }), JSON.stringify(result), nowIso,
  ]);
  await insertWorkOutbox(tx, [idemKey, objectiveId, target.projectId, 1, 'objective_routed', target.owner]);
  return result;
}
