/**
 * Routed objective creation.
 *
 * Routes come from the operator's routes file; the code ships none. A liaison
 * creates work through work_routes, so a task can only land in the
 * project of the captain that route names. A captain creates in its own project.
 * Neither gains read access to the project it routes into, so a liaison does not
 * choose the id there: the server makes it, and repeating event_id returns it.
 */
import {
  insertWorkEvent,
  insertWorkOutbox,
  insertWorkRouteIfAbsent,
  selectWorkEventByIdempotencyKey,
  selectWorkRoute,
  type WorkGraphSqlExec,
} from '../engine-sql/work-graph.ts';
import { createWork, permitCreate, readPermitted, readWork, type WorkHandle } from './access.ts';
import {
  buildIdempotencyKey,
  optionalText,
  parseJsonObject,
  requireText,
  validatePinnedSkillRefs,
  WorkGraphError,
  zeroDisclosureError,
  type WorkPrincipal,
  type WorkRouteSeed,
} from './types.ts';

export const DEFAULT_PICKUP_GRACE_SECONDS = 300;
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
): Promise<WorkHandle[]> {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_PREREQUISITES || raw.some((id) => typeof id !== 'string' || id.trim().length === 0)) {
    throw new WorkGraphError('ERR_ADMIN_ACTION_DENIED', `depends_on must be a list of at most ${MAX_PREREQUISITES} objective ids.`);
  }
  const ids = [...new Set((raw as string[]).map((id) => id.trim()))];
  const works: WorkHandle[] = [];
  for (const id of ids) works.push(await readWork(tx, principal, projectId, id));
  return works;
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

export async function handleCreateObjective(
  tx: WorkGraphSqlExec,
  principal: WorkPrincipal,
  args: Record<string, unknown>,
  nowIso: string,
): Promise<Record<string, unknown>> {
  if (principal.role !== 'captain' && principal.role !== 'liaison') {
    throw new WorkGraphError('ERR_SCOPE_DENIED', 'Only a captain or liaison may create objectives.');
  }
  const objectiveId = optionalText(args, 'objective_id');
  const eventId = requireText(args, 'event_id');
  const title = args.title === undefined ? null : requireText(args, 'title');
  const graceSeconds = args.pickup_grace_seconds === undefined ? DEFAULT_PICKUP_GRACE_SECONDS : parseGraceSeconds(args, 'pickup_grace_seconds');
  const progressGrace = args.progress_grace_seconds === undefined ? null : parseGraceSeconds(args, 'progress_grace_seconds');
  const pinnedRefs = validatePinnedSkillRefs(args.pinned_skill_refs);
  const taskId = typeof args.task_id === 'string' && args.task_id.trim() ? args.task_id.trim() : undefined;
  const permit = await permitCreate(tx, principal, { objective_id: objectiveId, repeat: ['work_create_objective', eventId] }, args.source_repo === undefined
    ? { project_id: requireText(args, 'project_id'), isolation_domain: requireText(args, 'isolation_domain') }
    : { source_repo: requireText(args, 'source_repo'), project_id: args.project_id }, taskId);
  const prerequisites = await resolvePrerequisites(tx, principal, permit.project_id, args.depends_on);

  const work = await createWork(tx, permit, {
    pinnedSkillRefs: JSON.stringify(pinnedRefs),
    decisionContext: JSON.stringify({ ...parseJsonObject(args.decision_context), ...(title === null ? {} : { title }) }),
    nextActionOwner: permit.owner_principal,
    pickupGraceSeconds: graceSeconds,
    progressGraceSeconds: progressGrace,
    dependsOn: prerequisites,
  });
  const idemKey = permit.request_key ?? buildIdempotencyKey(permit.project_id, permit.isolation_domain, permit.objective_id, 1, eventId);
  if (!work) {
    const prior = (await selectWorkEventByIdempotencyKey(tx, await readPermitted(tx, permit), idemKey))[0];
    if (prior?.event_kind === 'objective_created' && prior.actor_principal === principal.principal_id) {
      return { ...parseJsonObject(prior.result_json), duplicate_suppressed: true };
    }
    throw zeroDisclosureError();
  }

  const inserted = work.row;
  const result = {
    ok: true,
    objective_id: inserted.objective_id,
    project_id: inserted.project_id,
    isolation_domain: inserted.isolation_domain,
    revision: Number(inserted.revision),
    state: inserted.state,
    next_action_owner: inserted.next_action_owner,
    pickup_grace_seconds: Number(inserted.pickup_grace_seconds),
    depends_on: inserted.depends_on,
    effect_count: Number(inserted.effect_count),
    duplicate_suppressed: false,
  };
  await insertWorkEvent(tx, work, [
    eventId, idemKey, 1,
    'objective_created', principal.principal_id, null,
    null, inserted.state, null, Number(inserted.state_rank), false,
    JSON.stringify({ title, source_repo: args.source_repo ?? null }), JSON.stringify(result), nowIso,
  ]);
  await insertWorkOutbox(tx, work, [idemKey, 1, 'objective_routed', permit.owner_principal]);
  return result;
}
