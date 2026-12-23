/**
 * The one access check for work items.
 *
 * A login is limited to one project and optionally to a task, an objective and
 * a list of domains. Those limits are written once, in withinWorkLimits, and
 * applied here: to open a work item, to decide whether one may be created, and
 * to list. Every statement about a work item takes a value only this module can
 * make, so a handler that skips the check does not compile.
 *
 *   WorkHandle       a work item this login may read, and change if it was opened for that
 *   WorkPermit       a work item this login may create
 *   WorkLimits       what a listing may return
 *   UnresolvedWork   an alert about work this login cannot see, or that is not there
 *   SweepScope       the sweeper, which has no login
 *
 * Work outside the limits is refused exactly like work that does not exist.
 * Work that belongs to another thread than the login's can be read, not changed.
 */
import { randomUUID } from 'node:crypto';
import {
  insertWorkObjective,
  isWithinWorkLimits,
  lockOverdueWorkPickups,
  lockStalledWork,
  lockWorkRequest,
  selectOpenableWorkIds,
  selectRequestedWorkId,
  selectWorkEventByIdempotencyKey,
  selectWorkObjective,
  selectWorkObjectiveForUpdate,
  selectWorkRoute,
  type NewWorkDetails,
  type RawWorkObjectiveRow,
  type WorkGraphSqlExec,
} from '../engine-sql/work-graph.ts';
import { selectWorkFindings, type RawWorkFindingRow } from '../engine-sql/work-graph-findings.ts';
import { joinKey, parseJsonObject, WorkGraphError, zeroDisclosureError, type WorkPrincipal } from './types.ts';

/** The private fields make each class nominal: an object with the same shape is not one. The classes are exported as types only. */
class WorkLimits {
  readonly #checked = true;
  readonly sweep = false;
  constructor(
    readonly project_id: string,
    readonly task_id: string | null,
    readonly objective_id: string | null,
    readonly isolation_domains: string[],
    /** Limits what the login may change, not what it may see. */
    readonly thread_id: string | null,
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
    /** False for an id this login may not choose. It can still open work that has it. */
    readonly may_create: boolean,
    /** Names the request that asked the server for an id, so its repeat finds the work it made. */
    readonly request_key: string | null,
  ) {}

  get project_id(): string {
    return this.limits.project_id;
  }
}

export type { SweepScope, UnresolvedWork, WorkHandle, WorkLimits, WorkPermit };

/** What the login may list in the project it asks for. A login that names no project gets nothing. */
export function limitsFor(principal: WorkPrincipal, projectId: unknown): WorkLimits {
  if (!principal.project_id || principal.project_id !== projectId) throw zeroDisclosureError();
  return new WorkLimits(principal.project_id, principal.task_id, principal.objective_id, principal.isolation_domains, principal.thread_id);
}

function opened(row: RawWorkObjectiveRow | undefined): WorkHandle {
  if (!row) throw zeroDisclosureError();
  return new WorkHandle(row);
}

/** Taken work belongs to its thread until it is released. A released item keeps the thread's name and belongs to nobody. */
function openedForChange(row: RawWorkObjectiveRow | undefined, limits: WorkLimits): WorkHandle {
  const work = opened(row);
  const { state, thread_id } = work.row;
  if (limits.thread_id !== null && thread_id !== null && thread_id !== limits.thread_id && state !== 'unclaimed') {
    throw new WorkGraphError('ERR_NOT_FOUND_OR_DENIED', 'This work belongs to another thread. This login is held to one thread, so it cannot change it.');
  }
  return work;
}

/** For reading only. A change needs lockWork. */
export async function readWork(exec: WorkGraphSqlExec, principal: WorkPrincipal, projectId: string, objectiveId: string): Promise<WorkHandle> {
  return opened((await selectWorkObjective(exec, limitsFor(principal, projectId), objectiveId))[0]);
}

export async function lockWork(exec: WorkGraphSqlExec, principal: WorkPrincipal, projectId: string, objectiveId: string): Promise<WorkHandle> {
  const limits = limitsFor(principal, projectId);
  return openedForChange((await selectWorkObjectiveForUpdate(exec, limits, objectiveId))[0], limits);
}

/** For a notice, which adds a line to the history and changes nothing else. Takes no lock. */
export async function openWorkForNotice(exec: WorkGraphSqlExec, principal: WorkPrincipal, projectId: string, objectiveId: string): Promise<WorkHandle> {
  const limits = limitsFor(principal, projectId);
  return openedForChange((await selectWorkObjective(exec, limits, objectiveId))[0], limits);
}

/** The prerequisites of a work item that this login may open. Nothing says that there are others. */
export async function openablePrerequisites(exec: WorkGraphSqlExec, principal: WorkPrincipal, work: WorkHandle): Promise<string[]> {
  const openable = new Set(await selectOpenableWorkIds(exec, limitsFor(principal, work.project_id), work.row.depends_on));
  return work.row.depends_on.filter((id) => openable.has(id));
}

/** Whether this login may open an item that a reply to someone else names. */
export async function mayOpen(exec: WorkGraphSqlExec, principal: WorkPrincipal, work: WorkHandle, objectiveId: string): Promise<boolean> {
  return (await selectOpenableWorkIds(exec, limitsFor(principal, work.project_id), [objectiveId])).length > 0;
}

/** An alert is kept even when its work cannot be opened, so that case has a value of its own that names no work item. */
export async function lockWorkForAlert(
  exec: WorkGraphSqlExec,
  principal: WorkPrincipal,
  projectId: string,
  objectiveId: string,
): Promise<WorkHandle | UnresolvedWork> {
  const limits = limitsFor(principal, projectId);
  const row = (await selectWorkObjectiveForUpdate(exec, limits, objectiveId))[0];
  return row ? openedForChange(row, limits) : new UnresolvedWork(projectId);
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

/** The work a caller asks for: an id it chose, or null for one from the server. */
export interface WorkRequest {
  objective_id: string | null;
  /** The tool and event_id. Left out when the caller stores its own reply. */
  repeat?: readonly [tool: string, eventId: string];
}

/**
 * Decides which work item a request is about and whether this login may create it.
 * Only a liaison may leave its own project, and only along a route; its other
 * limits still apply there. Without a task_id the work takes the login's task.
 *
 * Creating work under an id that is taken would tell the caller so. Only a login
 * that can see every item of the project may choose one, or a login held to that
 * item and to nothing else. Held to a domain or task too, it cannot see its own
 * item when that lies outside them.
 */
async function judgeRequest(
  exec: WorkGraphSqlExec,
  principal: WorkPrincipal,
  request: WorkRequest,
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
    limits = new WorkLimits(route.project_id, principal.task_id, principal.objective_id, principal.isolation_domains, principal.thread_id);
    domain = route.isolation_domain;
    owner = route.captain_principal;
  }
  const atHome = limits.project_id === principal.project_id;
  const named = request.objective_id ?? (atHome ? principal.objective_id : null);
  let objectiveId = named ?? `obj_${randomUUID()}`;
  if (!(await isWithinWorkLimits(exec, limits, [limits.project_id, taskId, objectiveId, domain]))) throw zeroDisclosureError();
  const seesNamed = principal.task_id === null && principal.isolation_domains.length === 0;
  const mayCreate = named === null || (atHome && seesNamed);

  let requestKey: string | null = null;
  if (named === null && request.repeat) {
    const heldTo = JSON.stringify([principal.task_id, principal.isolation_domains.toSorted()]);
    requestKey = joinKey('created', ...request.repeat, principal.project_id, principal.principal_id, heldTo);
    await lockWorkRequest(exec, limits, requestKey);
    objectiveId = (await selectRequestedWorkId(exec, limits, requestKey)) ?? objectiveId;
  }
  return new WorkPermit(limits, objectiveId, domain, taskId, owner, mayCreate, requestKey);
}

/** Refuses an id this login may not choose, in the same words whether or not it is taken. */
export async function permitCreate(
  exec: WorkGraphSqlExec,
  principal: WorkPrincipal,
  request: WorkRequest,
  target: WorkTarget,
  taskId?: string | null,
): Promise<WorkPermit> {
  const permit = await judgeRequest(exec, principal, request, target, taskId);
  if (!permit.may_create) {
    throw new WorkGraphError('ERR_NOT_FOUND_OR_DENIED', principal.objective_id === null
      ? 'This login cannot choose the id of new work there. Leave the id out: the server makes one and returns it.'
      : 'This login is held to one work item and cannot create work there. A login that sees the whole project creates it; this login can then open or claim it if its other limits allow.');
  }
  return permit;
}

/** Null when the id is already taken in the project, or is one this login may not choose. */
export async function createWork(exec: WorkGraphSqlExec, permit: WorkPermit, details: NewWorkDetails): Promise<WorkHandle | null> {
  if (!permit.may_create) return null;
  const row = (await insertWorkObjective(exec, permit, details))[0];
  return row ? new WorkHandle(row) : null;
}

/** The item a repeated create finds in place of a new one, under the limits its permit was given. */
export async function readPermitted(exec: WorkGraphSqlExec, permit: WorkPermit): Promise<WorkHandle> {
  return opened((await selectWorkObjective(exec, permit.limits, permit.objective_id))[0]);
}

/**
 * A claim may create its work, so it needs a permit, and its login may be held to one thread.
 * An id this login may not choose is not refused here: it may name work that is waiting.
 */
export async function permitClaim(
  exec: WorkGraphSqlExec,
  principal: WorkPrincipal,
  request: WorkRequest,
  target: { project_id: string; isolation_domain: string },
  threadId: string,
): Promise<WorkPermit> {
  if (principal.thread_id !== null && principal.thread_id !== threadId) throw zeroDisclosureError();
  return judgeRequest(exec, principal, request, target);
}

/** The work a permitted claim is about. A claim names the domain the work is stored in. */
export async function lockPermitted(exec: WorkGraphSqlExec, permit: WorkPermit): Promise<WorkHandle> {
  const row = (await selectWorkObjectiveForUpdate(exec, permit.limits, permit.objective_id))[0];
  if (row?.isolation_domain !== permit.isolation_domain) throw zeroDisclosureError();
  return openedForChange(row, permit.limits);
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
