/**
 * GBRA-161: the pure decision of one publication (no I/O). Given the live generation, the items as stored, the proposed
 * result and the settings, it returns what to write, retire and keep, or why the result is held (D4). publish.ts runs
 * it under the key lock and applies the answer in the activation transaction.
 *
 * Ownership: an item is the key's when the live generation recorded it, or when it carries the key's origin metadata and
 * either the result reproduces it or retained producer evidence shows it unedited (`evidence`, legacy adoption). Any other
 * live row with the key's origin metadata is protected: never retired, listed in the outcome.
 */
import type { GenerationsConfig } from './config.ts';
import type { HeldReason, InputState, ItemRow, ProposedItem } from './contract.ts';

/** The live generation as the ledger records it: owned item keys and their identity hashes at that generation. */
export interface LiveGeneration { id: number; generation: number; inputPin: string | null; inputSize: number | null; items: Map<string, string>; locator?: string | null }

/** Below this many retirements in one run window the ratio half of the valve does not apply (a small brain retiring a few items). */
export const VALVE_RATIO_MIN = 25;

export interface PlanInput {
  live: LiveGeneration | null;
  rows: ReadonlyMap<string, ItemRow>;
  proposal: readonly ProposedItem[];
  /** For an empty result: whether its empty-source proof held under the lock. */
  proofHolds: boolean;
  input: InputState | null;
  config: GenerationsConfig;
  modelProduced: boolean;
  /**
   * The producer wrote the proposal itself under new keys (publishesInPlace: synthesis): the floor measures the result
   * against the live generation's items alone, never against the outputs this run just wrote.
   */
  inPlace?: boolean;
  strictOrder?: boolean;
  /** A partial result (input cut short): writes its items, retires nothing. */
  additive: boolean;
  evidence: ReadonlySet<string>;
  valve: { windowRetired: number; ownedTotal: number };
  /** The held reason an operator release overrides (`shrunk`, `valve`, `attempts_exhausted`). */
  release?: HeldReason;
  /** An operator release that touches only items the ledger recorded as they are now (`releaseKeepsEdited`); `evidence` is not consulted. */
  keepEdited?: boolean;
  /** An approved retirement (previewed repair or automatic withdrawal): retire matched live keys, keep the rest; no floor or valve. */
  approvedRetire?: readonly string[];
  /** The identity each approved key had when selected/previewed; a key edited since is not retired. */
  approvedExpect?: Readonly<Record<string, string>>;
  /** Automatic non-operator retirement: require database-verified provenance and unedited live eligibility; skip segmented rows instead of holding siblings. */
  approvedRequireEvidence?: boolean;
  /** Keys currently free of user curation/edits for automatic retirement (recorded and unrecorded alike). */
  autoRetireEligible?: ReadonlySet<string>;
  /** Selection-time identity binding for non-approved automatic retirements (withdrawn candidates); changed rows stay live and report mismatched. */
  retireExpect?: Readonly<Record<string, string>>;
  /** Minimum shrink-floor denominator (preserved when retrying a held shrink right after retiring withdrawn quotes). */
  minFloorBase?: number;
}

export type Plan =
  | { kind: 'publish'; puts: ProposedItem[]; kept: string[]; adopted: string[]; retires: string[]; carried: string[]; edited: string[]; protectedKeys: string[]; mismatched?: string[] }
  | { kind: 'held'; reason: HeldReason; context: Record<string, unknown> }
  | { kind: 'unchanged'; edited: string[]; protectedKeys: string[]; mismatched?: string[] };

export function planGeneration(input: PlanInput): Plan {
  const { live, rows, proposal, config } = input;
  if (input.approvedRetire) return planApprovedRetirement(input, input.approvedRetire, input.approvedExpect);
  const proposed = new Map(proposal.map(item => [item.key, item]));
  const recorded = new Set([...(live?.items.keys() ?? [])].filter(key => rows.get(key)?.live));
  const unrecorded = [...rows.values()].filter(row => row.owned && row.live && !recorded.has(row.key));
  const edited = new Set(input.keepEdited ? [...rows.values()].filter(row => isEdited(input, row, proposed.get(row.key))).map(row => row.key) : []);
  const adoptable = new Set(unrecorded.filter(row => !edited.has(row.key) && (proposed.has(row.key) || input.evidence.has(row.key))).map(row => row.key));
  const protectedRecorded = new Set(
    input.additive || !input.autoRetireEligible
      ? []
      : [...recorded].filter(key => !proposed.has(key) && !edited.has(key) && (!input.autoRetireEligible!.has(key) || !matchesRecordedIdentity(live!.items.get(key), rows.get(key)))),
  );
  const ownedBefore = new Set([...recorded, ...adoptable]);
  const mismatched = !input.additive && input.retireExpect
    ? Object.entries(input.retireExpect)
      .filter(([key, wanted]) => !proposed.has(key) && !edited.has(key) && Boolean(rows.get(key)?.live && rows.get(key)!.identityHash !== wanted))
      .map(([key]) => key)
      .sort()
    : [];
  const mismatchedSet = new Set(mismatched);
  const protectedKeys = [...new Set([
    ...unrecorded.filter(row => !adoptable.has(row.key) && !edited.has(row.key)).map(row => row.key),
    ...protectedRecorded,
  ])].sort();
  const retires = input.additive ? [] : [...ownedBefore].filter(key => !proposed.has(key) && !edited.has(key) && !protectedRecorded.has(key) && !mismatchedSet.has(key)).sort();
  const puts = proposal.filter(item => { if (edited.has(item.key)) return false; const row = rows.get(item.key); return !row || !row.live || row.identityHash !== item.identityHash; });
  const same = proposal.filter(item => !puts.includes(item) && !edited.has(item.key)).map(item => item.key);
  const kept = same.filter(key => recorded.has(key));
  const adopted = same.filter(key => !recorded.has(key));
  const carried = [...recorded].filter(key => edited.has(key) || (mismatchedSet.has(key) && !protectedRecorded.has(key)) || (input.additive && !proposed.has(key))).sort();
  const ratio = live?.inputSize && input.input ? Math.min(1, input.input.size / live.inputSize) : 1;
  const context = { owned: ownedBefore.size, result: proposal.length, puts: puts.length, retires: retires.length, floor: config.shrinkFloor,
    input_ratio: Number(ratio.toFixed(4)), input_size: input.input?.size ?? null, live_input_size: live?.inputSize ?? null, protected: protectedKeys.length };
  const held = (reason: HeldReason, extra: Record<string, unknown> = {}): Plan => ({ kind: 'held', reason, context: { ...context, ...extra } });

  const touched = [...puts.map(item => item.key), ...retires];
  if (touched.some(key => rows.get(key)?.segmented)) return held('segmented_unsupported');
  if (input.strictOrder) {
    const orders = proposal.map(item => item.order);
    const tied = orders.filter((order, index) => order === undefined || orders.indexOf(order) !== index);
    if (tied.length) return held('tie', { tied: tied.length });
  }
  if (!proposal.length && retires.length && !input.proofHolds) return held('no_proof');
  if (Math.max(puts.length, retires.length) > config.maxItems) return held('oversize', { max_items: config.maxItems });
  const shrinkReleased = input.release === 'shrunk' || input.release === 'attempts_exhausted';
  const floorBase = Math.max(input.inPlace ? recorded.size : ownedBefore.size, input.minFloorBase ?? 0);
  const shrinksGeneration = retires.length > 0 || protectedRecorded.size > 0;
  if (input.modelProduced && !input.additive && !shrinkReleased && proposal.length && shrinksGeneration && proposal.length < floorBase
    && proposal.length < config.shrinkFloor * floorBase * ratio) return held('shrunk');
  if (retires.length) {
    const total = (input.release === 'valve' ? 0 : input.valve.windowRetired) + retires.length;
    const ratioLimit = config.valveMaxRatio * Math.max(input.valve.ownedTotal, ownedBefore.size);
    if (total > config.valveMaxPerRun || (input.release !== 'valve' && total > VALVE_RATIO_MIN && total > ratioLimit)) {
      return held('valve', { window_retired: input.valve.windowRetired, max_per_run: config.valveMaxPerRun, max_ratio: config.valveMaxRatio, owned_total: input.valve.ownedTotal });
    }
  }
  const unchangedCarried = carried.length === 0 || (!input.additive && !edited.size && carried.every(key => mismatchedSet.has(key)));
  const expectedRecorded = carried.length && unchangedCarried ? new Map<string, unknown>([...proposed, ...carried.map(key => [key, true] as const)]) : proposed;
  if (live && !puts.length && !retires.length && !adopted.length && unchangedCarried && !protectedRecorded.size && sameKeys(recorded, expectedRecorded)) {
    return { kind: 'unchanged', edited: [...edited].sort(), protectedKeys, ...(mismatched.length ? { mismatched } : {}) };
  }
  return { kind: 'publish', puts, kept, adopted, retires, carried, edited: [...edited].sort(), protectedKeys, ...(mismatched.length ? { mismatched } : {}) };
}

/**
 * Whether a release must leave this live item alone: it is not what the ledger recorded, or the ledger never recorded it.
 * That holds even where it equals the result (a person may have written that, and recording it would pass their edit off
 * as the producer's) and whatever a stored version shows (a person's edit keeps the producer's stamp). An in-place result
 * is the exception: its new pages have no record yet, and a changed one is a live conflict (`puts`), never kept.
 */
function isEdited(input: PlanInput, row: ItemRow, proposed: ProposedItem | undefined): boolean {
  const recorded = input.live?.items.get(row.key);
  if (!row.live || (!proposed && recorded === undefined && !row.owned)) return false;
  if (proposed && input.inPlace && (recorded === undefined || proposed.identityHash !== row.identityHash)) return false;
  return recorded !== row.identityHash;
}

/**
 * Whether something of a released result is live and recorded once the plan is applied, so retiring the rest leaves a
 * replacement. A page the ledger never recorded is none, also where it equals the result: the activation can't name it.
 */
export function resultLands(plan: Extract<Plan, { kind: 'publish' }>, proposal: readonly ProposedItem[]): boolean {
  return !plan.retires.length || !proposal.length || proposal.some(item => !plan.edited.includes(item.key));
}

/** A previewed operator or automatic withdrawal retirement: matched approved keys retire, every other live item is kept. */
function planApprovedRetirement(input: PlanInput, approved: readonly string[], expect?: Readonly<Record<string, string>>): Plan {
  const requireEvidence = input.approvedRequireEvidence === true;
  const recordedMap = input.live?.items ?? new Map<string, string>();
  const recorded = [...recordedMap.keys()].filter(key => input.rows.get(key)?.live);
  const recordedSet = new Set(recorded);
  const approvedUnique = [...new Set(approved)];
  const mismatched = expect
    ? approvedUnique.filter(key => {
        const wanted = expect[key];
        const row = input.rows.get(key);
        return wanted !== undefined && Boolean(row?.live && row.identityHash !== wanted);
      }).sort()
    : [];
  const matched = approvedUnique.filter(key => {
    const row = input.rows.get(key);
    if (!row?.live) return false;
    if (expect && expect[key] !== row.identityHash) return false;
    if (!requireEvidence) return recordedSet.has(key) || row.owned;
    if (input.autoRetireEligible && !input.autoRetireEligible.has(key)) return false;
    if (recordedSet.has(key)) return row.owned && matchesRecordedIdentity(recordedMap.get(key), row);
    return row.owned && input.evidence.has(key);
  }).sort();
  const segmentedSkipped = requireEvidence ? matched.filter(key => input.rows.get(key)?.segmented) : [];
  const retires = requireEvidence ? matched.filter(key => !input.rows.get(key)?.segmented) : matched;
  const retireSet = new Set(retires);
  const protectedSet = new Set<string>([
    ...[...input.rows.values()].filter(row => row.owned && row.live && !recordedSet.has(row.key) && !retireSet.has(row.key)).map(row => row.key),
    ...(requireEvidence ? approvedUnique.filter(key => {
      const row = input.rows.get(key);
      return Boolean(row?.live && !retireSet.has(key) && !mismatched.includes(key));
    }) : []),
    ...segmentedSkipped,
  ]);
  const protectedKeys = [...protectedSet].sort();
  if (!requireEvidence && retires.some(key => input.rows.get(key)?.segmented)) return { kind: 'held', reason: 'segmented_unsupported', context: { retires: retires.length } };
  if (!retires.length) return { kind: 'unchanged', edited: [], protectedKeys, ...(mismatched.length ? { mismatched } : {}) };
  return { kind: 'publish', puts: [], kept: recorded.filter(key => !retireSet.has(key)).sort(), adopted: [], retires, carried: [], edited: [], protectedKeys, ...(mismatched.length ? { mismatched } : {}) };
}

function matchesRecordedIdentity(recordedHash: string | undefined, row: ItemRow | undefined): boolean {
  if (!recordedHash || !row) return false;
  return row.identityHash === recordedHash || row.visibilityVariantHashes?.includes(recordedHash) === true;
}

function sameKeys(a: ReadonlySet<string>, b: ReadonlyMap<string, unknown>): boolean {
  return a.size === b.size && [...a].every(key => b.has(key));
}
