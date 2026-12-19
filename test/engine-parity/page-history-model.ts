/**
 * Pure test-only reference model for composed page-history transitions.
 *
 * ZERO production imports: this module defines its own synthetic page state,
 * symbolic revision constraints, expected-transcript builder, and exact
 * first-mismatch comparator independently of src/ and rust/.
 */

export interface PlainPageBody {
  readonly type: 'note';
  readonly title: string;
  readonly compiled_truth: string;
  readonly timeline: string;
}

export interface PageHistoryKey {
  readonly sourceId: string;
  readonly slug: string;
}

export type PageCellState =
  | { readonly status: 'absent' }
  | { readonly status: 'live'; readonly body: PlainPageBody; readonly version: number | null }
  | { readonly status: 'hidden'; readonly lastBody: PlainPageBody };

export type PageHistoryCommand =
  | {
      readonly stepId: string;
      readonly op: 'putPage';
      readonly key: PageHistoryKey;
      readonly body: PlainPageBody;
      readonly expectedRevisionRef?: string;
      readonly captureRevisionAs?: string;
    }
  | {
      readonly stepId: string;
      readonly op: 'softDeletePage';
      readonly key: PageHistoryKey;
    }
  | {
      readonly stepId: string;
      readonly op: 'restorePage';
      readonly key: PageHistoryKey;
    }
  | {
      readonly stepId: string;
      readonly op: 'deletePage';
      readonly key: PageHistoryKey;
    };

export interface PageHistoryScenario {
  readonly sourceId: string;
  readonly target: PageHistoryKey;
  readonly control: PageHistoryKey;
  readonly commands: readonly PageHistoryCommand[];
}

export type StepOutcome =
  | { readonly kind: 'ok'; readonly value: { readonly slug: string } | boolean | null }
  | { readonly kind: 'error'; readonly code: string };

export interface PageView {
  readonly sourceId: string;
  readonly slug: string;
  readonly deleted: boolean;
  readonly body: PlainPageBody;
}

export interface SnapshotView {
  readonly sourceId: string;
  readonly slug: string;
  readonly body: PlainPageBody;
}

export interface ListEntryView {
  readonly sourceId: string;
  readonly slug: string;
  readonly deleted: boolean;
  readonly body: PlainPageBody;
}

export interface KeyObservation {
  readonly normalGet: PageView | null;
  readonly includeDeletedGet: PageView | null;
  readonly snapshotNormal: SnapshotView | null;
}

export interface StepObservations {
  readonly target: KeyObservation;
  readonly control: KeyObservation;
  readonly scopedList: readonly ListEntryView[];
  readonly scopedListIncludeDeleted: readonly ListEntryView[];
}

export type RevisionConstraint =
  | { readonly kind: 'absent' }
  | {
      readonly kind: 'present';
      readonly bindRef?: string;
      readonly mustEqualRefs: readonly string[];
      readonly mustDifferFromRefs: readonly string[];
    };

export interface ExpectedStep {
  readonly stepIndex: number;
  readonly stepId: string;
  readonly op: PageHistoryCommand['op'];
  readonly outcome: StepOutcome;
  readonly revisionConstraint: RevisionConstraint;
  readonly observations: StepObservations;
}

export interface ExpectedTranscript {
  readonly sourceId: string;
  readonly target: PageHistoryKey;
  readonly control: PageHistoryKey;
  readonly steps: readonly ExpectedStep[];
}

export interface RawObservedStep {
  readonly stepIndex: number;
  readonly stepId: string;
  readonly op: PageHistoryCommand['op'];
  readonly outcome: StepOutcome;
  readonly targetSnapshotRevision: string | null | undefined;
  readonly observations: StepObservations;
}

export interface ComparableStep {
  readonly stepIndex: number;
  readonly stepId: string;
  readonly op: PageHistoryCommand['op'];
  readonly outcome: StepOutcome;
  readonly revisionChecks: {
    readonly present: boolean;
    readonly boundRef: string | null;
    readonly equalRefsSatisfied: readonly boolean[];
    readonly differRefsSatisfied: readonly boolean[];
  };
  readonly observations: StepObservations;
}

export interface TranscriptMismatch {
  readonly stepIndex: number;
  readonly stepId: string;
  readonly field: string;
  readonly expected: unknown;
  readonly actual: unknown;
  readonly reason: string;
}

export interface TranscriptCheckResult {
  readonly ok: boolean;
  readonly matchedSteps: number;
  readonly totalSteps: number;
  readonly mismatches: readonly TranscriptMismatch[];
  readonly comparableSteps: readonly ComparableStep[];
  readonly boundRevisions: Readonly<Record<string, string>>;
}

export interface ArmCompletenessReport {
  readonly status: 'complete' | 'incomplete';
  readonly required: readonly string[];
  readonly executed: readonly string[];
  readonly missing: readonly string[];
}

export const REQUIRED_THREE_BACKENDS = ['pglite', 'postgres', 'rust'] as const;

export const PR1_SOURCE_ID = 'refbrain-iso';

export const PR1_TARGET_KEY: PageHistoryKey = {
  sourceId: PR1_SOURCE_ID,
  slug: 'notes/refbrain-target',
};

export const PR1_CONTROL_KEY: PageHistoryKey = {
  sourceId: PR1_SOURCE_ID,
  slug: 'notes/refbrain-control',
};

export const PR1_BODY_CTRL: PlainPageBody = {
  type: 'note',
  title: 'Synthetic Control Page',
  compiled_truth: 'Synthetic control body 0000.',
  timeline: '',
};

export const PR1_BODY_A: PlainPageBody = {
  type: 'note',
  title: 'Synthetic Target A',
  compiled_truth: 'Synthetic target body A-1001.',
  timeline: '',
};

export const PR1_BODY_B: PlainPageBody = {
  type: 'note',
  title: 'Synthetic Target B',
  compiled_truth: 'Synthetic target body B-2002.',
  timeline: '',
};

export const PR1_BODY_C: PlainPageBody = {
  type: 'note',
  title: 'Synthetic Target C',
  compiled_truth: 'Synthetic target body C-3003.',
  timeline: '',
};

export const PR1_SCENARIO: PageHistoryScenario = {
  sourceId: PR1_SOURCE_ID,
  target: PR1_TARGET_KEY,
  control: PR1_CONTROL_KEY,
  commands: [
    { stepId: 'step0_seed_control', op: 'putPage', key: PR1_CONTROL_KEY, body: PR1_BODY_CTRL },
    { stepId: 'step1_put_a', op: 'putPage', key: PR1_TARGET_KEY, body: PR1_BODY_A, captureRevisionAs: 'r1' },
    {
      stepId: 'step2_put_b_with_r1',
      op: 'putPage',
      key: PR1_TARGET_KEY,
      body: PR1_BODY_B,
      expectedRevisionRef: 'r1',
      captureRevisionAs: 'r2',
    },
    {
      stepId: 'step3_put_c_stale_r1',
      op: 'putPage',
      key: PR1_TARGET_KEY,
      body: PR1_BODY_C,
      expectedRevisionRef: 'r1',
    },
    { stepId: 'step4_soft_delete_k', op: 'softDeletePage', key: PR1_TARGET_KEY },
    { stepId: 'step5a_restore_k_first', op: 'restorePage', key: PR1_TARGET_KEY },
    { stepId: 'step5b_restore_k_repeat', op: 'restorePage', key: PR1_TARGET_KEY },
    { stepId: 'step6_delete_k', op: 'deletePage', key: PR1_TARGET_KEY },
  ],
};

function keyId(key: PageHistoryKey): string {
  return `${key.sourceId}\u0000${key.slug}`;
}

function listEntrySortKey(entry: ListEntryView): string {
  return [
    entry.sourceId,
    entry.slug,
    entry.deleted ? '1' : '0',
    entry.body.type,
    entry.body.title,
    entry.body.compiled_truth,
    entry.body.timeline,
  ].join('\u0000');
}

/**
 * Canonicalizes an unordered listing by sorting a copy without deduplicating.
 * Harmless permutations compare equal; duplicate rows are preserved and fail.
 */
export function sortUnorderedList(entries: readonly ListEntryView[]): ListEntryView[] {
  return [...entries].sort((a, b) => {
    const ka = listEntrySortKey(a);
    const kb = listEntrySortKey(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
}

function observeCell(key: PageHistoryKey, cell: PageCellState): KeyObservation {
  if (cell.status === 'absent') {
    return { normalGet: null, includeDeletedGet: null, snapshotNormal: null };
  }
  if (cell.status === 'hidden') {
    return {
      normalGet: null,
      includeDeletedGet: { sourceId: key.sourceId, slug: key.slug, deleted: true, body: cell.lastBody },
      snapshotNormal: null,
    };
  }
  return {
    normalGet: { sourceId: key.sourceId, slug: key.slug, deleted: false, body: cell.body },
    includeDeletedGet: { sourceId: key.sourceId, slug: key.slug, deleted: false, body: cell.body },
    snapshotNormal: { sourceId: key.sourceId, slug: key.slug, body: cell.body },
  };
}

function observeWorld(
  scenario: PageHistoryScenario,
  cells: ReadonlyMap<string, PageCellState>,
): StepObservations {
  const targetCell = cells.get(keyId(scenario.target)) ?? { status: 'absent' };
  const controlCell = cells.get(keyId(scenario.control)) ?? { status: 'absent' };
  const liveEntries: ListEntryView[] = [];
  const allEntries: ListEntryView[] = [];
  for (const [k, cell] of cells.entries()) {
    const [sourceId, slug] = k.split('\u0000');
    if (sourceId !== scenario.sourceId) continue;
    if (cell.status === 'live') {
      const row: ListEntryView = { sourceId, slug, deleted: false, body: cell.body };
      liveEntries.push(row);
      allEntries.push(row);
    } else if (cell.status === 'hidden') {
      allEntries.push({ sourceId, slug, deleted: true, body: cell.lastBody });
    }
  }
  return {
    target: observeCell(scenario.target, targetCell),
    control: observeCell(scenario.control, controlCell),
    scopedList: sortUnorderedList(liveEntries),
    scopedListIncludeDeleted: sortUnorderedList(allEntries),
  };
}

/**
 * Pure reducer: computes the full expected transcript strictly from the
 * synthetic command sequence, BEFORE opening any engine.
 */
export function buildExpectedTranscript(scenario: PageHistoryScenario): ExpectedTranscript {
  const cells = new Map<string, PageCellState>();
  const symbolicVersions = new Map<string, { readonly cellKey: string; readonly version: number }>();
  let nextLogicalVersion = 0;
  const targetId = keyId(scenario.target);
  const steps: ExpectedStep[] = [];

  for (let stepIndex = 0; stepIndex < scenario.commands.length; stepIndex++) {
    const cmd = scenario.commands[stepIndex]!;
    const cid = keyId(cmd.key);
    const current = cells.get(cid) ?? { status: 'absent' };
    let outcome: StepOutcome;

    switch (cmd.op) {
      case 'putPage': {
        if (cmd.expectedRevisionRef !== undefined) {
          const bound = symbolicVersions.get(cmd.expectedRevisionRef);
          const matches =
            bound !== undefined &&
            bound.cellKey === cid &&
            current.status === 'live' &&
            current.version !== null &&
            current.version === bound.version;
          if (!matches) {
            outcome = { kind: 'error', code: 'revision_conflict' };
            break;
          }
        }
        nextLogicalVersion += 1;
        cells.set(cid, { status: 'live', body: cmd.body, version: nextLogicalVersion });
        if (cmd.captureRevisionAs !== undefined) {
          symbolicVersions.set(cmd.captureRevisionAs, { cellKey: cid, version: nextLogicalVersion });
        }
        outcome = { kind: 'ok', value: { slug: cmd.key.slug } };
        break;
      }
      case 'softDeletePage': {
        if (current.status === 'live') {
          cells.set(cid, { status: 'hidden', lastBody: current.body });
          outcome = { kind: 'ok', value: { slug: cmd.key.slug } };
        } else {
          outcome = { kind: 'ok', value: null };
        }
        break;
      }
      case 'restorePage': {
        if (current.status === 'hidden') {
          // Version change on hide/restore is intentionally unspecified until contracted.
          cells.set(cid, { status: 'live', body: current.lastBody, version: null });
          outcome = { kind: 'ok', value: true };
        } else {
          outcome = { kind: 'ok', value: false };
        }
        break;
      }
      case 'deletePage': {
        cells.set(cid, { status: 'absent' });
        outcome = { kind: 'ok', value: null };
        break;
      }
    }

    const targetAfter = cells.get(targetId) ?? { status: 'absent' };
    let revisionConstraint: RevisionConstraint;
    if (targetAfter.status !== 'live') {
      revisionConstraint = { kind: 'absent' };
    } else {
      const bindRef =
        cmd.op === 'putPage' && outcome.kind === 'ok' && cid === targetId
          ? cmd.captureRevisionAs
          : undefined;
      const mustEqualRefs: string[] = [];
      const mustDifferFromRefs: string[] = [];
      if (targetAfter.version !== null) {
        for (const [refName, binding] of symbolicVersions.entries()) {
          if (binding.cellKey !== targetId) continue;
          if (refName === bindRef) continue;
          if (binding.version === targetAfter.version) mustEqualRefs.push(refName);
          else mustDifferFromRefs.push(refName);
        }
      }
      revisionConstraint = {
        kind: 'present',
        ...(bindRef !== undefined ? { bindRef } : {}),
        mustEqualRefs,
        mustDifferFromRefs,
      };
    }

    steps.push({
      stepIndex,
      stepId: cmd.stepId,
      op: cmd.op,
      outcome,
      revisionConstraint,
      observations: observeWorld(scenario, cells),
    });
  }

  return {
    sourceId: scenario.sourceId,
    target: scenario.target,
    control: scenario.control,
    steps,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Exact structural comparison that preserves:
 * - null vs undefined vs missing own property,
 * - array order and duplicate elements,
 * - primitive values via Object.is.
 */
export function findFirstValueMismatch(
  expected: unknown,
  actual: unknown,
  path: string,
): { readonly field: string; readonly expected: unknown; readonly actual: unknown; readonly reason: string } | null {
  if (Object.is(expected, actual)) return null;

  if (expected === null || actual === null || expected === undefined || actual === undefined) {
    return {
      field: path,
      expected,
      actual,
      reason: `expected ${expected === null ? 'null' : String(expected)}, got ${actual === null ? 'null' : actual === undefined ? 'undefined' : typeof actual}`,
    };
  }

  if (Array.isArray(expected) || Array.isArray(actual)) {
    if (!Array.isArray(expected) || !Array.isArray(actual)) {
      return { field: path, expected, actual, reason: 'array vs non-array mismatch' };
    }
    const shared = Math.min(expected.length, actual.length);
    for (let i = 0; i < shared; i++) {
      const inner = findFirstValueMismatch(expected[i], actual[i], `${path}[${i}]`);
      if (inner) return inner;
    }
    if (expected.length !== actual.length) {
      return {
        field: path,
        expected,
        actual,
        reason: `expected array length ${expected.length}, got ${actual.length}`,
      };
    }
    return null;
  }

  if (isPlainRecord(expected) && isPlainRecord(actual)) {
    for (const key of Object.keys(expected)) {
      const childPath = `${path}.${key}`;
      if (!Object.prototype.hasOwnProperty.call(actual, key)) {
        return {
          field: childPath,
          expected: expected[key],
          actual: '<missing property>',
          reason: `missing own property "${key}" (expected ${expected[key] === null ? 'null' : typeof expected[key]})`,
        };
      }
      const inner = findFirstValueMismatch(expected[key], actual[key], childPath);
      if (inner) return inner;
    }
    for (const key of Object.keys(actual)) {
      if (!Object.prototype.hasOwnProperty.call(expected, key)) {
        return {
          field: `${path}.${key}`,
          expected: '<absent property>',
          actual: actual[key],
          reason: `unexpected extra property "${key}"`,
        };
      }
    }
    return null;
  }

  return {
    field: path,
    expected,
    actual,
    reason: `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
  };
}

/**
 * Evaluates one arm's raw observed steps against the pre-computed expected
 * transcript. Never updates expected state from engine output.
 */
export function verifyObservedTranscript(
  expected: ExpectedTranscript,
  observed: readonly RawObservedStep[],
): TranscriptCheckResult {
  const mismatches: TranscriptMismatch[] = [];
  const comparableSteps: ComparableStep[] = [];
  const boundRevisions: Record<string, string> = {};
  let matchedSteps = 0;

  if (observed.length !== expected.steps.length) {
    mismatches.push({
      stepIndex: -1,
      stepId: '<transcript>',
      field: 'steps.length',
      expected: expected.steps.length,
      actual: observed.length,
      reason: `expected ${expected.steps.length} steps, got ${observed.length}`,
    });
  }

  const count = Math.min(expected.steps.length, observed.length);
  for (let i = 0; i < count; i++) {
    const exp = expected.steps[i]!;
    const act = observed[i]!;
    const stepPrefix = `steps[${i}]`;
    const stepMismatchesBefore = mismatches.length;

    if (act.stepId !== exp.stepId) {
      mismatches.push({
        stepIndex: i,
        stepId: exp.stepId,
        field: `${stepPrefix}.stepId`,
        expected: exp.stepId,
        actual: act.stepId,
        reason: 'step ordering or id mismatch',
      });
    }

    if (act.op !== exp.op) {
      mismatches.push({
        stepIndex: i,
        stepId: exp.stepId,
        field: `${stepPrefix}.op`,
        expected: exp.op,
        actual: act.op,
        reason: 'operation mismatch',
      });
    }

    const outcomeMismatch = findFirstValueMismatch(exp.outcome, act.outcome, `${stepPrefix}.outcome`);
    if (outcomeMismatch) {
      mismatches.push({ stepIndex: i, stepId: exp.stepId, ...outcomeMismatch });
    }

    // Canonicalize ONLY unordered lists (preserving duplicates); keep every other field exact.
    const normalizedActualObs: StepObservations = {
      target: act.observations.target,
      control: act.observations.control,
      scopedList: sortUnorderedList(act.observations.scopedList),
      scopedListIncludeDeleted: sortUnorderedList(act.observations.scopedListIncludeDeleted),
    };

    const obsMismatch = findFirstValueMismatch(
      exp.observations,
      normalizedActualObs,
      `${stepPrefix}.observations`,
    );
    if (obsMismatch) {
      mismatches.push({ stepIndex: i, stepId: exp.stepId, ...obsMismatch });
    }

    // Validate symbolic revision constraint against this arm's own opaque revision tokens.
    const rev = act.targetSnapshotRevision;
    const constraint = exp.revisionConstraint;
    const equalRefsSatisfied: boolean[] = [];
    const differRefsSatisfied: boolean[] = [];
    let boundRef: string | null = null;

    if (constraint.kind === 'absent') {
      if (rev !== null) {
        mismatches.push({
          stepIndex: i,
          stepId: exp.stepId,
          field: `${stepPrefix}.targetSnapshotRevision`,
          expected: null,
          actual: rev,
          reason: `expected null revision when target is not live, got ${rev === undefined ? 'undefined' : JSON.stringify(rev)}`,
        });
      }
    } else {
      if (typeof rev !== 'string' || rev.length === 0) {
        mismatches.push({
          stepIndex: i,
          stepId: exp.stepId,
          field: `${stepPrefix}.targetSnapshotRevision`,
          expected: '<non-empty string revision>',
          actual: rev,
          reason: 'expected a non-empty snapshot revision string for live target',
        });
      } else {
        if (constraint.bindRef !== undefined) {
          boundRevisions[constraint.bindRef] = rev;
          boundRef = constraint.bindRef;
        }
        for (const refName of constraint.mustEqualRefs) {
          const boundValue = boundRevisions[refName];
          const ok = boundValue !== undefined && rev === boundValue;
          equalRefsSatisfied.push(ok);
          if (!ok) {
            mismatches.push({
              stepIndex: i,
              stepId: exp.stepId,
              field: `${stepPrefix}.targetSnapshotRevision`,
              expected: `===${refName} (${boundValue ?? '<unbound>'})`,
              actual: rev,
              reason: `expected snapshot revision to remain equal to symbolic ref "${refName}"`,
            });
          }
        }
        for (const refName of constraint.mustDifferFromRefs) {
          const boundValue = boundRevisions[refName];
          const ok = boundValue !== undefined && rev !== boundValue;
          differRefsSatisfied.push(ok);
          if (!ok) {
            mismatches.push({
              stepIndex: i,
              stepId: exp.stepId,
              field: `${stepPrefix}.targetSnapshotRevision`,
              expected: `!==${refName} (${boundValue ?? '<unbound>'})`,
              actual: rev,
              reason: `expected snapshot revision to differ from symbolic ref "${refName}"`,
            });
          }
        }
      }
    }

    if (mismatches.length === stepMismatchesBefore) {
      matchedSteps += 1;
    }

    comparableSteps.push({
      stepIndex: i,
      stepId: act.stepId,
      op: act.op,
      outcome: act.outcome,
      revisionChecks: {
        present: typeof rev === 'string' && rev.length > 0,
        boundRef,
        equalRefsSatisfied,
        differRefsSatisfied,
      },
      observations: normalizedActualObs,
    });
  }

  return {
    ok: mismatches.length === 0,
    matchedSteps,
    totalSteps: expected.steps.length,
    mismatches,
    comparableSteps,
    boundRevisions,
  };
}

/**
 * Pure cross-arm agreement check (no independent oracle). Demonstrates what
 * agreement alone catches vs misses when all arms share the same wrong answer.
 */
export function checkCrossArmAgreement(
  armTranscripts: ReadonlyArray<{ readonly backend: string; readonly comparableSteps: readonly ComparableStep[] }>,
): { readonly ok: boolean; readonly firstDisagreement: { readonly backend: string; readonly field: string; readonly expected: unknown; readonly actual: unknown } | null } {
  if (armTranscripts.length < 2) {
    return { ok: true, firstDisagreement: null };
  }
  const [reference, ...others] = armTranscripts;
  for (const other of others) {
    const diff = findFirstValueMismatch(reference!.comparableSteps, other.comparableSteps, 'comparableSteps');
    if (diff) {
      return {
        ok: false,
        firstDisagreement: {
          backend: other.backend,
          field: diff.field,
          expected: diff.expected,
          actual: diff.actual,
        },
      };
    }
  }
  return { ok: true, firstDisagreement: null };
}

export function assessArmCompleteness(
  executedBackends: readonly string[],
  requiredBackends: readonly string[] = REQUIRED_THREE_BACKENDS,
): ArmCompletenessReport {
  const seen = new Set(executedBackends);
  const missing = requiredBackends.filter((backend) => !seen.has(backend));
  return {
    status: missing.length === 0 ? 'complete' : 'incomplete',
    required: [...requiredBackends],
    executed: [...executedBackends],
    missing,
  };
}
