/**
 * #9652: retire stale generated concepts whose live atom count dropped below TIER_T3_MIN (2).
 *
 * Runs at the end of a complete `synthesize_concepts` pass (unmanaged or managed) through the
 * `concept` generation adapter (`src/core/generations/adapters/concepts.ts`):
 *   - Active concepts (>= 2 live atoms) are recorded as live items in the generation.
 *   - Generated concepts (`synthesized_by: synthesize_concepts*`, no curated sections/fences)
 *     no longer in the active set are versioned, soft-deleted, and stamped `retired_by: synthesis-cleanup`.
 *   - Human-authored concepts and generated concepts with curated sections/fences are never touched.
 *   - On unmanaged brains with `cycle.synthesize_concepts.write_through`, retired files are removed
 *     through the phase's write-through hook so sync cannot resurrect them.
 */
import type { BrainEngine } from '../engine.ts';
import { digest } from '../persistence/digest.ts';
import { maintenancePreflight, type MaintenanceAuthority } from '../persistence/prepared-maintenance.ts';
import type { ProposedItem } from '../generations/contract.ts';
import { publishGeneration, type PublishRequest } from '../generations/publish.ts';
import { planManagedGeneration } from '../generations/managed.ts';
import { admitInPlaceGeneration, resumeRetireMembers } from '../generations/managed-retire.ts';
import {
  CONCEPT_KIND,
  CONCEPT_NO_ACTIVE_GROUPS_REASON,
  conceptGenerationAdapter,
  conceptOwnerKey,
  type ConceptGenerationContext,
} from '../generations/adapters/concepts.ts';
import { derivedWriteThrough, reportDerivedWriteThrough, type DerivedWriteThrough } from './derived-write-through.ts';
import type { PhaseResult } from '../cycle.ts';

export interface ConceptRetirementInput {
  engine: BrainEngine;
  sourceId: string;
  brainDir?: string;
  dryRun: boolean;
  /** True when the run evaluated all live atoms without a query failure or whole-run abort. */
  complete: boolean;
  /** True when atoms came from the synthetic `_atoms` test seam (skip DB retirement). */
  syntheticAtoms: boolean;
  /** Live atoms observed during this run (for deterministic input pin). */
  atoms: ReadonlyArray<{ slug: string; revision?: string; concept_refs: readonly string[] }>;
  /** Full slugs (`concepts/<stem>`) that met the >= 2 live atom threshold this run. */
  activeConceptSlugs: readonly string[];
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

export async function reconcileConceptGeneration(input: ConceptRetirementInput): Promise<ConceptRetirementOutcome> {
  const { engine, sourceId, dryRun, complete, syntheticAtoms, activeConceptSlugs } = input;
  let conceptFiles = input.conceptFiles ?? null;
  if (dryRun || !complete || syntheticAtoms) return { retired: [], conceptFiles };

  const activeSet = [...new Set(activeConceptSlugs)].sort();
  const key = { kind: CONCEPT_KIND, sourceId, ownerKey: conceptOwnerKey(sourceId) };
  const atomPin = digest([
    'concept-atoms-v1',
    [...input.atoms]
      .map((a) => [a.slug, a.revision ?? '', [...a.concept_refs].sort()])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  ]);
  const context: ConceptGenerationContext = { atomInput: { pin: atomPin, size: input.atoms.length } };
  const rows = await conceptGenerationAdapter.readItems(engine, key, activeSet, context);
  const items: ProposedItem[] = activeSet.flatMap((slug) => {
    const row = rows.get(slug);
    return row?.live && row.owned ? [{ key: slug, content: '', identityHash: row.identityHash }] : [];
  });

  // Fast path: when no owned live concepts exist in this source (neither active nor stale),
  // avoid opening maintenance preflight or writing an empty generation row on an untouched brain.
  const anyOwnedLive = [...rows.values()].some((row) => row.live && row.owned);
  if (items.length === 0 && !anyOwnedLive) return { retired: [], conceptFiles };

  const maintenance = input.maintenance !== undefined
    ? input.maintenance
    : await maintenancePreflight(engine, sourceId, input.brainDir);

  if (maintenance) {
    await resumeRetireMembers(engine, maintenance, CONCEPT_KIND);
  }

  const request: PublishRequest<ConceptGenerationContext> = {
    key,
    items,
    input: context.atomInput,
    context,
    ...(items.length === 0 ? { proof: { kind: 'originIneligible', reason: CONCEPT_NO_ACTIVE_GROUPS_REASON } } : {}),
  };

  let retired: string[] = [];
  if (maintenance) {
    const plan = await planManagedGeneration(engine, conceptGenerationAdapter, request);
    if (plan.kind === 'held') return { retired: [], held: plan.outcome.reason, conceptFiles };
    if (plan.kind === 'unchanged') return { retired: [], conceptFiles };
    await admitInPlaceGeneration(engine, maintenance, plan);
    retired = plan.members.filter((m) => m.action === 'retire').map((m) => m.slug);
  } else {
    const outcome = await publishGeneration(engine, conceptGenerationAdapter, request);
    if (outcome.state === 'held') return { retired: [], held: outcome.reason, conceptFiles };
    if (outcome.state === 'unchanged') return { retired: [], conceptFiles };
    retired = outcome.retired;
    if (retired.length > 0) {
      if (input.conceptFiles === undefined) {
        conceptFiles = await derivedWriteThrough(engine, 'synthesize_concepts', sourceId, { managed: false, dryRun: false });
      }
      if (conceptFiles) await conceptFiles.write([], retired);
    }
  }
  return { retired, conceptFiles };
}

/** Runs stale-concept retirement when no qualifying atom groups exist, returning either the retirement result or the skipped fallback. */
export async function emptyConceptPhaseResult(
  input: Omit<ConceptRetirementInput, 'activeConceptSlugs'>,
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
      atoms_seen: input.atoms.length,
      groups_found: 0,
      dry_run: input.dryRun,
    },
  }, cleanup.conceptFiles, 'concept');
}
