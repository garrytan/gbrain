import type { BrainEngine } from '../engine.ts';
import type { PageReadScope } from '../types.ts';
import { isEngineCapabilityRefusal } from '../engine-capability-refusal.ts';
import { callerAccessRecord, currentCallerAccess, currentOwnerOnlyForm } from './private-visibility.ts';
import {
  readProjectionReadinessViaRaw,
  readProjectionReadinessGenerationViaRaw,
} from '../engine-sql/retrieval-coverage.ts';

export interface ProjectionReadinessScope extends PageReadScope {
  pageKind?: string;
  types?: string[];
  excludeSlugPrefixes?: string[];
}

/**
 * `by_design` (#6803): the only unsealed pages in scope are protected-OCR images,
 * which no repair seals (archived sources are already outside every live read).
 */
/** The engine's readiness read: what the probe turns into a status. */
export interface ProjectionReadinessRow { pending: boolean; by_design: boolean }

type ReadinessEngine = Pick<BrainEngine, 'readProjectionReadinessGeneration' | 'readProjectionReadiness'>
  & Partial<Pick<BrainEngine, 'executeRaw'>>;

/**
 * The readiness read through the engine that serves it: the typed member when the engine implements it, else the
 * same statement the member renders, run through `executeRaw` exactly as this read always ran on master (an engine
 * built before the member, or a partial engine in a test, answers it there). The same holds for the generation read.
 */
function readinessRead(engine: ReadinessEngine, scope: ProjectionReadinessScope): Promise<ProjectionReadinessRow> {
  if (typeof engine.readProjectionReadiness === 'function') return engine.readProjectionReadiness(scope);
  if (typeof engine.executeRaw !== 'function') return Promise.reject(new TypeError('no readiness member and no executeRaw'));
  return readProjectionReadinessViaRaw(engine, scope);
}

export interface ProjectionReadiness {
  status: 'ready' | 'projection_pending' | 'by_design' | 'unknown';
  ready: boolean;
  hint?: string;
}

export const PROJECTION_READINESS_CACHE_ENV = 'GBRAIN_PROJECTION_READINESS_CACHE';
const MAX_ENTRIES_PER_ENGINE = 256;
let readinessCache = new WeakMap<object, Map<string, { generation: string; value: ProjectionReadiness }>>();

/** Test seam: forget every cached answer. */
export function __resetProjectionReadinessCacheForTests(): void { readinessCache = new WeakMap(); }

/** Every input the probe's SQL reads from the caller, normalized so equal scopes share one key. */
function scopeKey(scope: ProjectionReadinessScope): string {
  const sorted = (values?: string[]) => values === undefined ? null : [...new Set(values)].sort();
  const access = currentCallerAccess();
  const hasRecord = callerAccessRecord() !== null;
  return JSON.stringify([
    scope.sourceId ?? null, sorted(scope.sourceIds), scope.excludePrivate === true, scope.requireSafeChunks === true,
    scope.minTrust ?? null, scope.suppressFlagged === true, scope.beforeDate ?? null, scope.beforeDateInclusive === true,
    scope.pageKind ?? null, sorted(scope.types), sorted(scope.excludeSlugPrefixes),
    hasRecord, access.hidePrivate, access.owner, access.ownerReads === true, access.strictScopedPrivacy === true,
    access.restricted, access.lineage, access.ownerReadsRestricted, access.labelledOnly,
    access.liveFolderCoverage === true, access.applyRemoteReadPolicy,
    access.remotePolicy?.privacyRelaxed ?? null, access.remotePolicy?.restricted ?? null,
    access.identity, access.audienceIdentities, access.audienceKindMembers, access.satisfiedRuleIds,
    access.privateReadableSources, access.folderCoverage, currentOwnerOnlyForm(),
  ]);
}

/**
 * Whether the current text projections cover the visible scope. A repeat call reuses the last answer while its
 * generation holds; an unknown result is never cached. A typed capability refusal is not an unknown result.
 */
export async function probeProjectionReadiness(engine: ReadinessEngine, scope: ProjectionReadinessScope = {}): Promise<ProjectionReadiness> {
  if (process.env[PROJECTION_READINESS_CACHE_ENV] === '0' || callerAccessRecord()?.liveFolderCoverage === true) return probeUncached(engine, scope);
  // Fail-soft, as the generation read always was: a missing member or a failed read
  // falls back to an uncached probe (the typed member replaces the raw statement).
  let generation: string | null;
  try {
    generation = typeof engine.readProjectionReadinessGeneration === 'function'
      ? await engine.readProjectionReadinessGeneration()
      : typeof engine.executeRaw === 'function'
        ? await readProjectionReadinessGenerationViaRaw(engine)
        : null;
  } catch { // silent-read-ok: a failed generation read means "do not cache"; the uncached probe below still answers truthfully.
    generation = null;
  }  if (generation === null) return probeUncached(engine, scope);
  const key = scopeKey(scope);
  let entries = readinessCache.get(engine);
  const hit = entries?.get(key);
  if (hit?.generation === generation) return hit.value;
  const value = await probeUncached(engine, scope);
  if (value.status === 'unknown') return value;
  if (!entries) readinessCache.set(engine, entries = new Map());
  if (entries.size >= MAX_ENTRIES_PER_ENGINE) entries.clear();
  entries.set(key, { generation, value });
  return value;
}

async function probeUncached(engine: ReadinessEngine, scope: ProjectionReadinessScope): Promise<ProjectionReadiness> {
  let row: ProjectionReadinessRow;
  try {
    row = await readinessRead(engine, scope);
    if (typeof row?.pending !== 'boolean') throw new Error('Invalid readiness result');
  } catch (err) {
    if (isEngineCapabilityRefusal(err)) throw err;
    return {
      status: 'unknown', ready: false,
      hint: 'Projection readiness could not be checked; do not treat these results as proof of a complete index. Run `gbrain doctor` locally to diagnose.',
    };
  }
  if (row.pending) return {
    status: 'projection_pending', ready: false,
    hint: 'Current text projections are pending in the visible scope; results may be incomplete. Run `gbrain doctor` locally to inspect recovery. This read does not repair or embed content.',
  };
  return { status: row.by_design ? 'by_design' : 'ready', ready: true };
}
