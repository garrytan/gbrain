/**
 * #9652: retire stale generated concepts whose live atom count dropped below TIER_T3_MIN (2).
 *
 * Runs after a complete `synthesize_concepts` pass (unmanaged or managed) through the per-concept
 * `concept` generation adapter (`src/core/generations/adapters/concepts.ts`, owner key `concept:<slug>`):
 *   - For each live owned generated concept not in `activeConceptSlugs`:
 *     1. Checks `signal?.aborted` before each publication.
 *     2. Ensures the live generation ledger records the concept's current identity hash (establishing
 *        a baseline generation when pre-upgrade or rewritten in-place) so `gbrain repair generations
 *        --kind concept --mode restore` always has a matching predecessor preimage.
 *     3. Activates an empty successor generation bound to BOTH the live DB atom pin AND the concept's
 *        exact page identity hash (so a concurrent edit between baseline and retirement fences `pin_moved`)
 *        plus an `originIneligible` live atom-count proof, versioning and soft-deleting the concept
 *        (`retired_by: synthesis-cleanup`).
 *   - Human-authored concepts, `concepts/_merged/...`, edited titles, tags, custom frontmatter keys,
 *     and curated sections/fences are omitted by the adapter and never touched.
 *   - On unmanaged brains with `cycle.synthesize_concepts.write_through`, retired files are removed
 *     through the phase's write-through hook so sync cannot resurrect them.
 */
import type { BrainEngine } from '../engine.ts';
import { OperationError } from '../ops/contract.ts';
import { maintenancePreflight, type MaintenanceAuthority } from '../persistence/prepared-maintenance.ts';
import type { ProposedItem } from '../generations/contract.ts';
import { publishGeneration, readLiveGeneration, type PublishRequest } from '../generations/publish.ts';
import { planManagedGeneration } from '../generations/managed.ts';
import { admitInPlaceGeneration, resumeRetireMembers } from '../generations/managed-retire.ts';
import { pageIdentityHash } from '../generations/adapters/page.ts';
import {
  CONCEPT_KIND,
  CONCEPT_NO_ACTIVE_GROUPS_REASON,
  conceptGenerationAdapter,
  conceptInputState,
  conceptOwnerKey,
  readLiveConceptAtomState,
  readOwnedGeneratedConcepts,
} from '../generations/adapters/concepts.ts';
import { derivedWriteThrough, reportDerivedWriteThrough, type DerivedWriteThrough } from './derived-write-through.ts';
import type { PhaseResult } from '../cycle.ts';

export interface ConceptRetirementInput {
  engine: BrainEngine;
  sourceId: string;
  brainDir?: string;
  dryRun: boolean;
  /** True when the run evaluated all live atoms and redirects without query failure or whole-run abort. */
  complete: boolean;
  /** True when atoms came from the synthetic `_atoms` test seam (skip DB retirement). */
  syntheticAtoms: boolean;
  /** Full slugs (`concepts/<stem>`) that met the >= 2 live atom threshold this run. */
  activeConceptSlugs: readonly string[];
  /** Abort signal checked before each per-concept publication. */
  signal?: AbortSignal;
  /** Existing maintenance authority if already resolved; undefined triggers lazy preflight only when stale concepts exist. */
  maintenance?: MaintenanceAuthority | null;
  /** Existing write-through hook if already resolved; undefined resolves lazily when unmanaged retirements happen. */
  conceptFiles?: DerivedWriteThrough | null;
}

export interface ConceptRetirementOutcome {
  retired: string[];
  held?: string;
  conceptFiles: DerivedWriteThrough | null;
}

async function publishOne(
  engine: BrainEngine,
  maintenance: MaintenanceAuthority | null,
  request: PublishRequest<undefined>,
): Promise<{ retired: string[]; held?: string; fenced?: boolean }> {
  try {
    if (maintenance) {
      const plan = await planManagedGeneration(engine, conceptGenerationAdapter, request);
      if (plan.kind === 'held') return { retired: [], held: plan.outcome.reason };
      if (plan.kind === 'unchanged') return { retired: [] };
      await admitInPlaceGeneration(engine, maintenance, plan);
      return { retired: plan.members.filter((m) => m.action === 'retire').map((m) => m.slug) };
    }
    const outcome = await publishGeneration(engine, conceptGenerationAdapter, request);
    if (outcome.state === 'held') return { retired: [], held: outcome.reason };
    if (outcome.state === 'unchanged') return { retired: [] };
    return { retired: outcome.retired };
  } catch (err) {
    if (err instanceof OperationError && (err.code === 'generation_fenced' || err.code === 'generation_live_conflict' || err.code === 'page_identity_changed')) {
      return { retired: [], fenced: true };
    }
    const code = err instanceof OperationError ? err.code : (err as { code?: unknown })?.code;
    return { retired: [], held: typeof code === 'string' && code ? code : 'retirement_error' };
  }
}

export async function reconcileConceptGeneration(input: ConceptRetirementInput): Promise<ConceptRetirementOutcome> {
  const { engine, sourceId, dryRun, complete, syntheticAtoms, activeConceptSlugs, signal } = input;
  let conceptFiles = input.conceptFiles ?? null;
  if (dryRun || !complete || syntheticAtoms || signal?.aborted) return { retired: [], conceptFiles };

  const activeSet = new Set(activeConceptSlugs);
  let owned;
  try {
    owned = await readOwnedGeneratedConcepts(engine, sourceId);
  } catch {
    return { retired: [], held: 'read_concepts_failed', conceptFiles };
  }
  const stale = owned.filter((row) => !activeSet.has(row.slug));
  if (stale.length === 0 || signal?.aborted) return { retired: [], conceptFiles };

  let maintenance: MaintenanceAuthority | null;
  try {
    maintenance = input.maintenance !== undefined
      ? input.maintenance
      : await maintenancePreflight(engine, sourceId, input.brainDir);
    if (maintenance) await resumeRetireMembers(engine, maintenance, CONCEPT_KIND);
  } catch (err) {
    const code = err instanceof OperationError ? err.code : 'maintenance_preflight_failed';
    return { retired: [], held: code, conceptFiles };
  }

  let atomPin: string;
  let atomCount: number;
  try {
    const state = await readLiveConceptAtomState(engine, sourceId);
    atomPin = state.atomPin;
    atomCount = state.atomCount;
  } catch {
    return { retired: [], held: 'read_atoms_failed', conceptFiles };
  }

  const retired: string[] = [];
  let held: string | undefined;

  for (const row of stale) {
    if (signal?.aborted) break;
    const key = { kind: CONCEPT_KIND, sourceId, ownerKey: conceptOwnerKey(row.slug) };
    const identityHash = pageIdentityHash(row);
    const boundInput = conceptInputState(atomPin, atomCount, row.slug, identityHash);
    const live = await readLiveGeneration(engine, key);

    // Ensure the live generation records this exact pre-retirement identity so `repair generations
    // --kind concept --mode restore` always has a matching predecessor preimage (even on first-run
    // legacy concepts or concepts rewritten in-place before retiring).
    if (!live || live.items.get(row.slug) !== identityHash) {
      const baselineItems: ProposedItem[] = [{ key: row.slug, content: '', identityHash }];
      const baseRes = await publishOne(engine, maintenance, {
        key,
        items: baselineItems,
        input: boundInput,
        expectedGeneration: live?.generation ?? 0,
      });
      if (baseRes.fenced || baseRes.held) {
        if (baseRes.held && !held) held = baseRes.held;
        if (baseRes.held === 'valve') break;
        continue;
      }
    }

    if (signal?.aborted) break;
    const afterBase = await readLiveGeneration(engine, key);
    if (!afterBase || afterBase.items.get(row.slug) !== identityHash) continue;

    // Both atomPin AND identityHash are checked under lock in readInput; a concurrent edit between
    // baseline and retirement fences with pin_moved instead of retiring the concurrent edit.
    const retireRes = await publishOne(engine, maintenance, {
      key,
      items: [],
      input: boundInput,
      expectedGeneration: afterBase.generation,
      proof: { kind: 'originIneligible', reason: CONCEPT_NO_ACTIVE_GROUPS_REASON },
    });
    if (retireRes.held && !held) held = retireRes.held;
    if (retireRes.retired.length > 0) retired.push(...retireRes.retired);
    if (retireRes.held === 'valve') break;
  }

  if (!maintenance && retired.length > 0) {
    try {
      if (input.conceptFiles === undefined) {
        conceptFiles = await derivedWriteThrough(engine, 'synthesize_concepts', sourceId, { managed: false, dryRun: false });
      }
      if (conceptFiles) await conceptFiles.write([], retired);
    } catch {
      if (!held) held = 'write_through_failed';
    }
  }

  return { retired: retired.sort(), ...(held ? { held } : {}), conceptFiles };
}

/** Runs stale-concept retirement when no qualifying atom groups exist, returning either the retirement result or the skipped fallback. */
export async function emptyConceptPhaseResult(
  input: Omit<ConceptRetirementInput, 'activeConceptSlugs'> & { atomsSeen: number },
  skipped: PhaseResult,
): Promise<PhaseResult> {
  const cleanup = await reconcileConceptGeneration({ ...input, activeConceptSlugs: [] });
  if (cleanup.retired.length === 0 && !cleanup.held) return skipped;
  return reportDerivedWriteThrough({
    phase: 'synthesize_concepts',
    status: cleanup.held ? 'warn' : 'ok',
    duration_ms: 0,
    summary: `synthesize_concepts: 0 concepts written (${cleanup.retired.length} stale concept(s) retired)${cleanup.held ? ` (retirement held: ${cleanup.held})` : ''}`,
    details: {
      concepts_written: 0,
      concepts_retired: cleanup.retired,
      ...(cleanup.held ? { retirement_held: cleanup.held } : {}),
      atoms_seen: input.atomsSeen,
      groups_found: 0,
      dry_run: input.dryRun,
    },
  }, cleanup.conceptFiles, 'concept');
}
