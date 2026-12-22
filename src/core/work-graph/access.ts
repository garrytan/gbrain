/**
 * The one access check for work items.
 *
 * A login is limited to one project and optionally to a task, an objective and
 * a list of domains. Those limits are written once, in withinWorkLimits, and
 * applied here: to open a work item, to decide whether one may be created, and
 * to list. Every statement about a work item takes a value only this module can
 * make, so a handler that skips the check does not compile.
 *
 *   WorkHandle       a work item this login may read and change
 *   WorkPermit       a work item this login may create
 *   WorkLimits       what a listing may return
 *   UnresolvedWork   an alert about work this login cannot see, or that is not there
 *   SweepScope       the sweeper, which has no login
 *
 * Work outside the limits is refused exactly like work that does not exist.
 */
import {
  insertWorkObjective,
  isWithinWorkLimits,
  lockOverdueWorkPickups,
  lockStalledWork,
  selectWorkEventByIdempotencyKey,
  selectWorkObjective,
  selectWorkObjectiveForUpdate,
  selectWorkRoute,
  type NewWorkDetails,
  type RawWorkObjectiveRow,
  type WorkGraphSqlExec,
} from '../engine-sql/work-graph.ts';
import { selectWorkFindings, type RawWorkFindingRow } from '../engine-sql/work-graph-findings.ts';
import { parseJsonObject, WorkGraphError, zeroDisclosureError, type WorkPrincipal } from './types.ts';

/** The private fields make each class nominal: an object with the same shape is not one. The classes are exported as types only. */
class WorkLimits {
  readonly #checked = true;
  readonly sweep = false;
  constructor(
    readonly project_id: string,
    readonly task_id: string | null,
    readonly objective_id: string | null,
    readonly isolation_domains: string[],
  ) {}

  /** Limited to less than the whole project. */
  get narrowed(): boolean {
    return this.isolation_domains.length > 0 || this.task_id !== null || this.objective_id !== null;
  }
}

class SweepScope {
  readonly #checked = true;
  readonly sweep = true;
}

class WorkHandle {
  readonly #checked = true;
  readonly resolved = true;
  readonly project_id: string;
  readonly objective_id: string;
  readonly isolation_domain: string;
  /** The item as it was when it was opened. */
  constructor(readonly row: Readonly<RawWorkObjectiveRow>) {
    this.project_id = row.project_id;
    this.objective_id = row.objective_id;
    this.isolation_domain = row.isolation_domain;
  }
}

class UnresolvedWork {
  readonly #checked = true;
  readonly resolved = false;
  readonly objective_id = null;
  readonly isolation_domain = 'unresolved';
  constructor(readonly project_id: string) {}
}

class WorkPermit {
  readonly #checked = true;
  constructor(
    readonly limits: WorkLimits,
    readonly objective_id: string,
    readonly isolation_domain: string,
    readonly task_id: string | null,
    readonly owner_principal: string,
  ) {}

  get project_id(): string {
    return this.limits.project_id;
  }
}

export type { SweepScope, UnresolvedWork, WorkHandle, WorkLimits, WorkPermit };

/** What the login may list in the project it asks for. A login that names no project gets nothing. */
export function limitsFor(principal: WorkPrincipal, projectId: unknown): WorkLimits {
  if (!principal.project_id || principal.project_id !== projectId) throw zeroDisclosureError();
  return new WorkLimits(principal.project_id, principal.task_id, principal.objective_id, principal.isolation_domains);
}

function opened(row: RawWorkObjectiveRow | undefined): WorkHandle {
  if (!row) throw zeroDisclosureError();
  return new WorkHandle(row);
}

/** Takes no lock. A state change needs lockWork. */
export async function readWork(exec: WorkGraphSqlExec, principal: WorkPrincipal, projectId: string, objectiveId: string): Promise<WorkHandle> {
  return opened((await selectWorkObjective(exec, limitsFor(principal, projectId), objectiveId))[0]);
}

export async function lockWork(exec: WorkGraphSqlExec, principal: WorkPrincipal, projectId: string, objectiveId: string): Promise<WorkHandle> {
  return opened((await selectWorkObjectiveForUpdate(exec, limitsFor(principal, projectId), objectiveId))[0]);
}

/** An alert is kept even when its work cannot be opened, so that case has a value of its own that names no work item. */
export async function lockWorkForAlert(
  exec: WorkGraphSqlExec,
  principal: WorkPrincipal,
  projectId: string,
  objectiveId: string,
): Promise<WorkHandle | UnresolvedWork> {
  const row = (await selectWorkObjectiveForUpdate(exec, limitsFor(principal, projectId), objectiveId))[0];
  return row ? new WorkHandle(row) : new UnresolvedWork(projectId);
}

/** Where new work goes: a project and domain the caller names, or the operator's route for a repository. */
export type WorkTarget =
  | { project_id: string; isolation_domain: string; source_repo?: undefined }
  | { source_repo: string; project_id?: unknown };

/** A captain gets the same reply for a repository with no route and for one routed to another project. */
function noRouteError(principal: WorkPrincipal): WorkGraphError {
  return new WorkGraphError('ERR_NOT_FOUND_OR_DENIED', principal.role === 'liaison'
    ? 'No route is configured for this source_repo. The operator adds one to the routes file (GBWORK_ROUTES_FILE).'
    : 'No route from this source_repo to your project is configured. The operator adds one to the routes file (GBWORK_ROUTES_FILE).');
}

/**
 * Decides whether this login may create this work item. Only a liaison may leave
 * its own project, and only along a route; its other limits still apply there.
 * Without a task_id the work takes the login's task.
 */
export async function permitCreate(
  exec: WorkGraphSqlExec,
  principal: WorkPrincipal,
  objectiveId: string,
  target: WorkTarget,
  taskId: string | null = principal.task_id,
): Promise<WorkPermit> {
  let limits: WorkLimits;
  let domain: string;
  let owner = principal.principal_id;
  if (target.source_repo === undefined) {
    limits = limitsFor(principal, target.project_id);
    domain = target.isolation_domain;
  } else {
    const route = (await selectWorkRoute(exec, target.source_repo))[0];
    if (!route || !principal.project_id || (principal.role !== 'liaison' && route.project_id !== principal.project_id)) throw noRouteError(principal);
    if (target.project_id !== undefined && target.project_id !== route.project_id) throw zeroDisclosureError();
    limits = new WorkLimits(route.project_id, principal.task_id, principal.objective_id, principal.isolation_domains);
    domain = route.isolation_domain;
    owner = route.captain_principal;
  }
  if (!(await isWithinWorkLimits(exec, limits, [limits.project_id, taskId, objectiveId, domain]))) throw zeroDisclosureError();
  return new WorkPermit(limits, objectiveId, domain, taskId, owner);
}

/** Null when the id is already taken, by anyone. */
export async function createWork(exec: WorkGraphSqlExec, permit: WorkPermit, details: NewWorkDetails): Promise<WorkHandle | null> {
  const row = (await insertWorkObjective(exec, permit, details))[0];
  return row ? new WorkHandle(row) : null;
}

/** The item a repeated create finds in place of a new one, under the limits its permit was given. */
export async function readPermitted(exec: WorkGraphSqlExec, permit: WorkPermit): Promise<WorkHandle> {
  return opened((await selectWorkObjective(exec, permit.limits, permit.objective_id))[0]);
}

/** A claim may create the work it names, so it needs a permit for it, and its login may be held to one thread. */
export async function permitClaim(
  exec: WorkGraphSqlExec,
  principal: WorkPrincipal,
  objectiveId: string,
  target: { project_id: string; isolation_domain: string },
  threadId: string,
): Promise<WorkPermit> {
  if (principal.thread_id !== null && principal.thread_id !== threadId) throw zeroDisclosureError();
  return permitCreate(exec, principal, objectiveId, target);
}

/** The work a permitted claim is about. A claim names the domain the work is stored in. */
export async function lockPermitted(exec: WorkGraphSqlExec, permit: WorkPermit): Promise<WorkHandle> {
  const work = opened((await selectWorkObjectiveForUpdate(exec, permit.limits, permit.objective_id))[0]);
  if (work.isolation_domain !== permit.isolation_domain) throw zeroDisclosureError();
  return work;
}

/** What this login was told when it first made this request about this work. */
export async function storedReply(
  exec: WorkGraphSqlExec,
  principal: WorkPrincipal,
  work: WorkHandle,
  idempotencyKey: string,
): Promise<Record<string, unknown> | null> {
  const event = (await selectWorkEventByIdempotencyKey(exec, work, idempotencyKey))[0];
  if (event?.actor_principal !== principal.principal_id) return null;
  return { ...parseJsonObject(event.result_json), duplicate_suppressed: true };
}

/**
 * The sweeper has no login. Only sweepWorkGraph may call the functions below.
 * Each finds its own rows and takes no id, so none can open a chosen work item.
 */
const SWEEP = new SweepScope();

export async function lockOverdueWorkForSweep(exec: WorkGraphSqlExec, nowIso: string, limit: number): Promise<WorkHandle[]> {
  return (await lockOverdueWorkPickups(exec, SWEEP, [nowIso, limit])).map((row) => new WorkHandle(row));
}

export async function lockStalledWorkForSweep(exec: WorkGraphSqlExec, nowIso: string, limit: number): Promise<WorkHandle[]> {
  return (await lockStalledWork(exec, SWEEP, [nowIso, limit])).map((row) => new WorkHandle(row));
}

export interface UnrecordedFinding {
  work: WorkHandle;
  finding: RawWorkFindingRow;
  event_kind: string;
  event_key: string;
}

export async function findUnrecordedForSweep(exec: WorkGraphSqlExec, nowIso: string, limit: number): Promise<UnrecordedFinding[]> {
  const rows = await selectWorkFindings(exec, SWEEP, [nowIso, null, limit, null, null, null, null]);
  return rows.flatMap((finding) => finding.event_kind === null || finding.event_key === null || finding.objective_id === null
    ? []
    : [{ work: new WorkHandle(finding as RawWorkObjectiveRow & RawWorkFindingRow), finding, event_kind: finding.event_kind, event_key: finding.event_key }]);
}
