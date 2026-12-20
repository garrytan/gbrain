/**
 * BrainEngine parity — independent page-history checker (PR1, test-only).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a composed single-page lifecycle trace (create, guarded update
 *    with r1 -> r2 != r1, stale update rejected with revision_conflict leaving
 *    body B and r2 intact, soft delete hiding normal reads/listings while
 *    keeping includeDeleted tombstone, restore -> true once, repeat restore ->
 *    false, hard delete removing even includeDeleted) plus an unrelated live
 *    control page in an isolated source must match a pre-computed independent
 *    transcript on every arm (PGLite, Postgres, Rust) after every step.
 *  - Regression: a shared defect across all engines (e.g. leaking a hidden row
 *    in listPages, mutating revision on stale rejection, corrupting body on
 *    restore, or dropping a sibling control page on soft-delete) passes
 *    cross-engine agreement checks when every engine makes the same mistake.
 *  - Why existing coverage misses it: test/engine-parity/pages.test.ts splits
 *    these operations across separate cases in the default source and leaves
 *    several postconditions (hidden listing omission, revision stability after
 *    stale rejection, restored body equality, sibling control survival) to
 *    cross-arm equality rather than independent assertions.
 *  - Seam: none for engine runs (real PGLite, Postgres, Rust engines through
 *    typed BrainEngine methods only). Test-only observation adapters and
 *    slug-agnostic engine-boundary fault proxies exist solely to verify
 *    fail-on-demand mutation killing and baseline-vs-new comparison without
 *    modifying src/ or rust/.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { Page } from '../../src/core/types.ts';
import { createSource, parityArms, resetArm, rustArmTally, type ParityBackend } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import {
  assessArmCompleteness,
  buildExpectedTranscript,
  checkCrossArmAgreement,
  PR1_BODY_A,
  PR1_BODY_B,
  PR1_CONTROL_KEY,
  PR1_SCENARIO,
  PR1_SOURCE_ID,
  PR1_TARGET_KEY,
  REQUIRED_THREE_BACKENDS,
  verifyObservedTranscript,
  type ListEntryView,
  type PageHistoryCommand,
  type PageHistoryKey,
  type PageView,
  type PlainPageBody,
  type RawObservedStep,
  type SnapshotView,
  type StepObservations,
  type StepOutcome,
} from './page-history-model.ts';

// Pre-computed BEFORE opening any engine; never updated from engine outputs.
const EXPECTED_PR1_TRANSCRIPT = buildExpectedTranscript(PR1_SCENARIO);

const { parityTest, arms } = parityArms(testBackends());

const PR1_METHODS = [
  'putPage',
  'readPageSnapshot',
  'getPage',
  'listPages',
  'softDeletePage',
  'restorePage',
  'deletePage',
] as const;

type ObservationAdapter = (ctx: {
  backend: ParityBackend;
  armIndex: number;
  armCount: number;
  step: RawObservedStep;
}) => RawObservedStep;

function toPlainBody(page: Page): PlainPageBody {
  return {
    type: page.type as 'note',
    title: page.title,
    compiled_truth: page.compiled_truth,
    timeline: page.timeline,
  };
}

function toPageView(page: Page | null | undefined): PageView | null {
  if (page === null) return null;
  // Preserve undefined vs null so a missing return fails the strict comparator instead of silently coercing.
  if (page === undefined) return undefined as unknown as PageView | null;
  return {
    sourceId: page.source_id,
    slug: page.slug,
    deleted: page.deleted_at != null,
    body: toPlainBody(page),
  };
}

function toSnapshotView(snap: { page: Page } | null | undefined): SnapshotView | null {
  if (snap === null) return null;
  if (snap === undefined) return undefined as unknown as SnapshotView | null;
  return {
    sourceId: snap.page.source_id,
    slug: snap.page.slug,
    body: toPlainBody(snap.page),
  };
}

function toListEntryView(page: Page): ListEntryView {
  return {
    sourceId: page.source_id,
    slug: page.slug,
    deleted: page.deleted_at != null,
    body: toPlainBody(page),
  };
}

async function observeKey(engine: BrainEngine, key: PageHistoryKey) {
  const normalPage = await engine.getPage(key.slug, { sourceId: key.sourceId });
  const includeDeletedPage = await engine.getPage(key.slug, { sourceId: key.sourceId, includeDeleted: true });
  const snapshot = await engine.readPageSnapshot(key.slug, { sourceId: key.sourceId });
  return {
    normalGet: toPageView(normalPage),
    includeDeletedGet: toPageView(includeDeletedPage),
    snapshotNormal: toSnapshotView(snapshot),
    snapshotRevision: snapshot === null ? null : snapshot === undefined ? undefined : snapshot.revision,
  };
}

async function executeCommand(
  engine: BrainEngine,
  cmd: PageHistoryCommand,
  boundRevisions: Record<string, string>,
): Promise<StepOutcome> {
  try {
    switch (cmd.op) {
      case 'putPage': {
        const expectedRevision =
          cmd.expectedRevisionRef !== undefined ? boundRevisions[cmd.expectedRevisionRef] : undefined;
        if (cmd.expectedRevisionRef !== undefined && expectedRevision === undefined) {
          throw new Error(`Unbound symbolic revision ref: ${cmd.expectedRevisionRef}`);
        }
        const written = await engine.putPage(
          cmd.key.slug,
          {
            type: cmd.body.type,
            title: cmd.body.title,
            compiled_truth: cmd.body.compiled_truth,
            timeline: cmd.body.timeline,
          },
          {
            sourceId: cmd.key.sourceId,
            ...(expectedRevision !== undefined ? { expectedRevision } : {}),
          },
        );
        return { kind: 'ok', value: { slug: written.slug } };
      }
      case 'softDeletePage': {
        const deleted = await engine.softDeletePage(cmd.key.slug, { sourceId: cmd.key.sourceId });
        return { kind: 'ok', value: deleted === null ? null : { slug: deleted.slug } };
      }
      case 'restorePage': {
        const restored = await engine.restorePage(cmd.key.slug, { sourceId: cmd.key.sourceId });
        return { kind: 'ok', value: restored };
      }
      case 'deletePage': {
        await engine.deletePage(cmd.key.slug, { sourceId: cmd.key.sourceId });
        return { kind: 'ok', value: null };
      }
    }
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return { kind: 'error', code: typeof code === 'string' ? code : 'threw' };
  }
}

async function runScenarioOnArm(
  engine: BrainEngine,
  backend: ParityBackend,
  opts: {
    armIndex?: number;
    armCount?: number;
    adapter?: ObservationAdapter;
  } = {},
): Promise<RawObservedStep[]> {
  await createSource(engine, backend, PR1_SOURCE_ID);
  const boundRevisions: Record<string, string> = {};
  const observed: RawObservedStep[] = [];

  for (let stepIndex = 0; stepIndex < PR1_SCENARIO.commands.length; stepIndex++) {
    const cmd = PR1_SCENARIO.commands[stepIndex]!;
    const outcome = await executeCommand(engine, cmd, boundRevisions);

    const targetObs = await observeKey(engine, PR1_TARGET_KEY);
    const controlObs = await observeKey(engine, PR1_CONTROL_KEY);
    const scopedNormal = await engine.listPages({ sourceId: PR1_SOURCE_ID });
    const scopedWithDeleted = await engine.listPages({ sourceId: PR1_SOURCE_ID, includeDeleted: true });

    if (
      cmd.op === 'putPage' &&
      outcome.kind === 'ok' &&
      cmd.captureRevisionAs !== undefined &&
      typeof targetObs.snapshotRevision === 'string' &&
      targetObs.snapshotRevision.length > 0
    ) {
      boundRevisions[cmd.captureRevisionAs] = targetObs.snapshotRevision;
    }

    const rawStep: RawObservedStep = {
      stepIndex,
      stepId: cmd.stepId,
      op: cmd.op,
      outcome,
      targetSnapshotRevision: targetObs.snapshotRevision,
      observations: {
        target: {
          normalGet: targetObs.normalGet,
          includeDeletedGet: targetObs.includeDeletedGet,
          snapshotNormal: targetObs.snapshotNormal,
        },
        control: {
          normalGet: controlObs.normalGet,
          includeDeletedGet: controlObs.includeDeletedGet,
          snapshotNormal: controlObs.snapshotNormal,
        },
        scopedList: scopedNormal.map(toListEntryView),
        scopedListIncludeDeleted: scopedWithDeleted.map(toListEntryView),
      },
    };

    const adapted = opts.adapter
      ? opts.adapter({
          backend,
          armIndex: opts.armIndex ?? 0,
          armCount: opts.armCount ?? 1,
          step: rawStep,
        })
      : rawStep;
    observed.push(adapted);
  }

  return observed;
}

type SharedEngineFault =
  | 'stale_body_revert_to_a'
  | 'hidden_list_leak'
  | 'stale_rejection_mutates_revision'
  | 'restore_corrupts_body'
  | 'soft_delete_drops_sibling'
  | 'second_restore_returns_true';

/**
 * Slug-agnostic engine-boundary shared fault proxy applied identically to EVERY
 * real arm before both unchanged baseline assertions and the new page-history
 * checker. Never modifies production code.
 */
function withSharedFaultEngine(engine: BrainEngine, fault: SharedEngineFault): BrainEngine {
  const keyOf = (sourceId: string | undefined, slug: string) => `${sourceId ?? 'default'}\u0000${slug}`;
  const priorBodyByKey = new Map<string, { title: string; compiled_truth: string; timeline: string }>();
  const latestBodyByKey = new Map<string, { title: string; compiled_truth: string; timeline: string }>();
  let staleWindowKey: string | null = null;
  let staleMutatedRevisionKey: string | null = null;
  let restoredCorruptedKey: string | null = null;
  const softDeletedPages = new Map<string, Page>();
  // For soft_delete_drops_sibling: simulates missing `AND slug = $2` hiding sibling rows in the same source.
  const collateralHiddenKeys = new Set<string>();

  const replaceBody = (page: Page, body: { title: string; compiled_truth: string; timeline: string }): Page => ({
    ...page,
    title: body.title,
    compiled_truth: body.compiled_truth,
    timeline: body.timeline,
  });

  return new Proxy(engine, {
    get(target, prop, receiver) {
      const orig = Reflect.get(target, prop, receiver);
      if (typeof orig !== 'function') return orig;

      if (prop === 'putPage') {
        return async (
          slug: string,
          input: Parameters<BrainEngine['putPage']>[1],
          opts?: Parameters<BrainEngine['putPage']>[2],
        ) => {
          staleWindowKey = null;
          const k = keyOf(opts?.sourceId, slug);
          try {
            const page = await orig.call(target, slug, input, opts);
            const prev = latestBodyByKey.get(k);
            if (prev) priorBodyByKey.set(k, prev);
            latestBodyByKey.set(k, {
              title: page.title,
              compiled_truth: page.compiled_truth,
              timeline: page.timeline,
            });
            collateralHiddenKeys.delete(k);
            return page;
          } catch (error) {
            if ((error as { code?: string } | null)?.code === 'revision_conflict') {
              if (fault === 'stale_body_revert_to_a') staleWindowKey = k;
              if (fault === 'stale_rejection_mutates_revision') staleMutatedRevisionKey = k;
            }
            throw error;
          }
        };
      }

      if (prop === 'softDeletePage') {
        return async (slug: string, opts?: Parameters<BrainEngine['softDeletePage']>[1]) => {
          staleWindowKey = null;
          const src = opts?.sourceId ?? 'default';
          const before = await target.getPage(slug, { sourceId: opts?.sourceId });
          const siblingsBefore =
            fault === 'soft_delete_drops_sibling' ? await target.listPages({ sourceId: src }) : [];
          const res = await orig.call(target, slug, opts);
          if (res !== null && before) {
            softDeletedPages.set(keyOf(before.source_id, before.slug), { ...before, deleted_at: new Date() });
            if (fault === 'soft_delete_drops_sibling') {
              for (const sibling of siblingsBefore) {
                if (sibling.slug !== before.slug) {
                  collateralHiddenKeys.add(keyOf(sibling.source_id, sibling.slug));
                }
              }
            }
          }
          return res;
        };
      }

      if (prop === 'restorePage') {
        return async (slug: string, opts?: Parameters<BrainEngine['restorePage']>[1]) => {
          staleWindowKey = null;
          const k = keyOf(opts?.sourceId, slug);
          const res: boolean = await orig.call(target, slug, opts);
          if (res === true) {
            softDeletedPages.delete(k);
            if (fault === 'restore_corrupts_body') restoredCorruptedKey = k;
          } else if (fault === 'second_restore_returns_true') {
            const live = await target.getPage(slug, { sourceId: opts?.sourceId });
            if (live !== null) return true;
          }
          return res;
        };
      }

      if (prop === 'deletePage') {
        return async (slug: string, opts?: Parameters<BrainEngine['deletePage']>[1]) => {
          staleWindowKey = null;
          softDeletedPages.delete(keyOf(opts?.sourceId, slug));
          return orig.call(target, slug, opts);
        };
      }

      if (prop === 'getPage') {
        return async (slug: string, opts?: Parameters<BrainEngine['getPage']>[1]) => {
          const k = keyOf(opts?.sourceId, slug);
          if (fault === 'soft_delete_drops_sibling' && collateralHiddenKeys.has(k) && !opts?.includeDeleted) {
            return null;
          }
          const page: Page | null = await orig.call(target, slug, opts);
          if (!page) return null;
          const pk = keyOf(page.source_id, page.slug);
          if (fault === 'stale_body_revert_to_a' && staleWindowKey === pk && priorBodyByKey.has(pk)) {
            return replaceBody(page, priorBodyByKey.get(pk)!);
          }
          if (fault === 'restore_corrupts_body' && restoredCorruptedKey === pk) {
            const corrupted = priorBodyByKey.get(pk) ?? {
              title: page.title,
              compiled_truth: 'corrupted-after-restore',
              timeline: page.timeline,
            };
            return replaceBody(page, corrupted);
          }
          return page;
        };
      }

      if (prop === 'readPageSnapshot') {
        return async (slug: string, opts?: Parameters<BrainEngine['readPageSnapshot']>[1]) => {
          const k = keyOf(opts?.sourceId, slug);
          if (fault === 'soft_delete_drops_sibling' && collateralHiddenKeys.has(k) && !opts?.includeDeleted) {
            return null;
          }
          const snap = await orig.call(target, slug, opts);
          if (!snap) return null;
          const pk = keyOf(snap.page.source_id, snap.page.slug);
          if (fault === 'stale_body_revert_to_a' && staleWindowKey === pk && priorBodyByKey.has(pk)) {
            return { ...snap, page: replaceBody(snap.page, priorBodyByKey.get(pk)!) };
          }
          if (fault === 'stale_rejection_mutates_revision' && staleMutatedRevisionKey === pk) {
            return { ...snap, revision: `${snap.revision}-mutated` };
          }
          if (fault === 'restore_corrupts_body' && restoredCorruptedKey === pk) {
            const corrupted = priorBodyByKey.get(pk) ?? {
              title: snap.page.title,
              compiled_truth: 'corrupted-after-restore',
              timeline: snap.page.timeline,
            };
            return { ...snap, page: replaceBody(snap.page, corrupted) };
          }
          return snap;
        };
      }

      if (prop === 'listPages') {
        return async (filters?: Parameters<BrainEngine['listPages']>[0]) => {
          let rows: Page[] = await orig.call(target, filters);
          if (fault === 'soft_delete_drops_sibling' && !filters?.includeDeleted) {
            rows = rows.filter((r) => !collateralHiddenKeys.has(keyOf(r.source_id, r.slug)));
          }
          if (fault === 'stale_body_revert_to_a' && staleWindowKey !== null && priorBodyByKey.has(staleWindowKey)) {
            const body = priorBodyByKey.get(staleWindowKey)!;
            rows = rows.map((r) => (keyOf(r.source_id, r.slug) === staleWindowKey ? replaceBody(r, body) : r));
          }
          if (fault === 'restore_corrupts_body' && restoredCorruptedKey !== null) {
            rows = rows.map((r) => {
              const rk = keyOf(r.source_id, r.slug);
              if (rk !== restoredCorruptedKey) return r;
              const corrupted = priorBodyByKey.get(rk) ?? {
                title: r.title,
                compiled_truth: 'corrupted-after-restore',
                timeline: r.timeline,
              };
              return replaceBody(r, corrupted);
            });
          }
          if (fault === 'hidden_list_leak' && !filters?.includeDeleted) {
            const existing = new Set(rows.map((r) => keyOf(r.source_id, r.slug)));
            for (const [k, hidden] of softDeletedPages.entries()) {
              if (filters?.sourceId && hidden.source_id !== filters.sourceId) continue;
              if (!existing.has(k)) rows = [...rows, { ...hidden, deleted_at: null }];
            }
          }
          return rows;
        };
      }

      if (prop === 'getAllSlugs') {
        return async (opts?: Parameters<BrainEngine['getAllSlugs']>[0]) => {
          const slugs: Set<string> = await orig.call(target, opts);
          if (fault === 'soft_delete_drops_sibling') {
            const src = opts?.sourceId ?? 'default';
            const filtered = new Set<string>();
            for (const s of slugs) {
              if (!collateralHiddenKeys.has(keyOf(src, s))) filtered.add(s);
            }
            return filtered;
          }
          return slugs;
        };
      }

      return orig.bind(target);
    },
  });
}

/**
 * Exact baseline assertions mirrored from test/engine-parity/pages.test.ts:
 *  - lines 68-90 (softDeletePage / restorePage)
 *  - lines 92-100 (deletePage)
 *  - lines 182-196 (putPage refuses a stale expectedRevision)
 * Returns { caught, detail } after running across all open arms + cross-arm toEqual.
 */
async function runBaselinePagesAssertions(
  fault: SharedEngineFault,
): Promise<{ caught: boolean; detail: string }> {
  const ALICE = {
    type: 'person' as const,
    title: 'Alice Example',
    compiled_truth: 'Alice runs product at acme-example.',
    timeline: '- 2026-01-02: joined acme-example',
    frontmatter: { role: 'pm', tags: ['founder'] },
  };
  const ACME = {
    type: 'company' as const,
    title: 'Acme Example',
    compiled_truth: 'Acme builds widgets.',
    timeline: '',
  };

  try {
    // 1. Baseline stale-revision case (pages.test.ts:182-196)
    const staleReturns: unknown[] = [];
    for (const arm of arms()) {
      await resetArm(arm);
      const engine = withSharedFaultEngine(arm.engine, fault);
      await engine.putPage('people/alice-example', ALICE);
      const snap = await engine.readPageSnapshot('people/alice-example', { sourceId: 'default' });
      await engine.putPage(
        'people/alice-example',
        { ...ALICE, compiled_truth: 'first edit' },
        { expectedRevision: snap!.revision },
      );
      let code: string | null = null;
      try {
        await engine.putPage(
          'people/alice-example',
          { ...ALICE, compiled_truth: 'second edit' },
          { expectedRevision: snap!.revision },
        );
      } catch (error) {
        code = (error as { code?: string }).code ?? 'threw';
      }
      expect(code).toBe('revision_conflict');
      const read = await engine.readPageSnapshot('people/alice-example', { sourceId: 'default' });
      expect(read?.page.compiled_truth).toBe('first edit');
      staleReturns.push({ code, body: read?.page.compiled_truth });
    }
    for (let i = 1; i < staleReturns.length; i++) {
      expect(staleReturns[i]).toEqual(staleReturns[0]);
    }

    // 2. Baseline softDelete/restore case (pages.test.ts:68-90)
    const softReturns: unknown[] = [];
    for (const arm of arms()) {
      await resetArm(arm);
      const engine = withSharedFaultEngine(arm.engine, fault);
      await engine.putPage('people/alice-example', ALICE);
      await engine.putPage('companies/acme-example', ACME);
      const deleted = await engine.softDeletePage('people/alice-example');
      expect(deleted).toEqual({ slug: 'people/alice-example' });
      const again = await engine.softDeletePage('people/alice-example');
      const hidden = await engine.getPage('people/alice-example');
      expect(hidden).toBeNull();
      const visibleWithFlag = await engine.getPage('people/alice-example', { includeDeleted: true });
      expect(visibleWithFlag?.deleted_at).toBeInstanceOf(Date);
      const listed = (await engine.listPages()).map((p) => p.slug);
      const slugsWhileDeleted = [...(await engine.getAllSlugs())].sort();
      const restored = await engine.restorePage('people/alice-example');
      expect(restored).toBe(true);
      const restoredAgain = await engine.restorePage('people/alice-example');
      expect(restoredAgain).toBe(false);
      const back = await engine.getPage('people/alice-example');
      expect(back?.deleted_at ?? null).toBeNull();
      softReturns.push({
        again,
        listed,
        slugsWhileDeleted,
        back: back
          ? {
              slug: back.slug,
              type: back.type,
              title: back.title,
              compiled_truth: back.compiled_truth,
              timeline: back.timeline,
              frontmatter: back.frontmatter,
            }
          : null,
      });
    }
    for (let i = 1; i < softReturns.length; i++) {
      expect(softReturns[i]).toEqual(softReturns[0]);
    }

    // 3. Baseline deletePage case (pages.test.ts:92-100)
    const deleteReturns: unknown[] = [];
    for (const arm of arms()) {
      await resetArm(arm);
      const engine = withSharedFaultEngine(arm.engine, fault);
      await engine.putPage('people/alice-example', ALICE);
      await engine.putPage('companies/acme-example', ACME);
      await engine.deletePage('people/alice-example');
      const gone = await engine.getPage('people/alice-example', { includeDeleted: true });
      expect(gone).toBeNull();
      const slugs = [...(await engine.getAllSlugs())].sort();
      expect(slugs).toEqual(['companies/acme-example']);
      deleteReturns.push({ slugs });
    }
    for (let i = 1; i < deleteReturns.length; i++) {
      expect(deleteReturns[i]).toEqual(deleteReturns[0]);
    }

    return { caught: false, detail: 'baseline assertions and cross-arm equality all passed' };
  } catch (error) {
    return {
      caught: true,
      detail: error instanceof Error ? error.message.split('\n')[0] ?? 'failed' : String(error),
    };
  }
}

describe('engine parity: independent page-history checker (PR1)', () => {
  test('pure reducer module has zero production imports and pre-computes expected transcript', () => {
    const modelText = readFileSync(join(import.meta.dir, 'page-history-model.ts'), 'utf8');
    expect(modelText).not.toMatch(/\bimport\b/);
    expect(modelText).not.toMatch(/\brequire\s*\(/);
    expect(EXPECTED_PR1_TRANSCRIPT.steps).toHaveLength(8);
    expect(EXPECTED_PR1_TRANSCRIPT.steps[2]?.revisionConstraint).toEqual({
      kind: 'present',
      bindRef: 'r2',
      mustEqualRefs: [],
      mustDifferFromRefs: ['r1'],
    });
    expect(EXPECTED_PR1_TRANSCRIPT.steps[3]?.outcome).toEqual({ kind: 'error', code: 'revision_conflict' });
    expect(EXPECTED_PR1_TRANSCRIPT.steps[3]?.revisionConstraint).toEqual({
      kind: 'present',
      mustEqualRefs: ['r2'],
      mustDifferFromRefs: ['r1'],
    });
    // Hide/restore leaves version changes unspecified until contracted.
    expect(EXPECTED_PR1_TRANSCRIPT.steps[5]?.revisionConstraint).toEqual({
      kind: 'present',
      mustEqualRefs: [],
      mustDifferFromRefs: [],
    });
  });

  parityTest(
    'composed page-history trace matches pre-computed independent transcript on every step and arm',
    {
      methods: ['putPage', 'readPageSnapshot', 'getPage', 'listPages', 'softDeletePage', 'restorePage', 'deletePage'],
    },
    async (engine, backend) => {
      const observed = await runScenarioOnArm(engine, backend);
      const report = verifyObservedTranscript(EXPECTED_PR1_TRANSCRIPT, observed);

      // Per-step independent verification (including failure step 3).
      expect({
        backend,
        ok: report.ok,
        matchedSteps: report.matchedSteps,
        totalSteps: report.totalSteps,
        mismatches: report.mismatches,
      }).toEqual({
        backend,
        ok: true,
        matchedSteps: EXPECTED_PR1_TRANSCRIPT.steps.length,
        totalSteps: EXPECTED_PR1_TRANSCRIPT.steps.length,
        mismatches: [],
      });

      expect(typeof report.boundRevisions.r1).toBe('string');
      expect(typeof report.boundRevisions.r2).toBe('string');
      expect(report.boundRevisions.r2).not.toBe(report.boundRevisions.r1);

      return {
        matchedSteps: report.matchedSteps,
        totalSteps: report.totalSteps,
        comparableSteps: report.comparableSteps,
      };
    },
  );

  test('fail-on-demand mutant (a): substitute A after stale rejection on ALL arms then restore B — agreement misses, independent checker catches exact first wrong field', async () => {
    const activeArms = arms();
    expect(activeArms.length).toBeGreaterThan(0);

    const adapter: ObservationAdapter = ({ step }) => {
      if (step.stepId !== 'step3_put_c_stale_r1') return step;
      return {
        ...step,
        observations: {
          ...step.observations,
          target: {
            normalGet: step.observations.target.normalGet
              ? { ...step.observations.target.normalGet, body: PR1_BODY_A }
              : null,
            includeDeletedGet: step.observations.target.includeDeletedGet
              ? { ...step.observations.target.includeDeletedGet, body: PR1_BODY_A }
              : null,
            snapshotNormal: step.observations.target.snapshotNormal
              ? { ...step.observations.target.snapshotNormal, body: PR1_BODY_A }
              : null,
          },
          scopedList: step.observations.scopedList.map((entry) =>
            entry.slug === PR1_TARGET_KEY.slug ? { ...entry, body: PR1_BODY_A } : entry,
          ),
          scopedListIncludeDeleted: step.observations.scopedListIncludeDeleted.map((entry) =>
            entry.slug === PR1_TARGET_KEY.slug ? { ...entry, body: PR1_BODY_A } : entry,
          ),
        },
      };
    };

    const armTranscripts = [];
    for (let i = 0; i < activeArms.length; i++) {
      const arm = activeArms[i]!;
      await resetArm(arm);
      const observed = await runScenarioOnArm(arm.engine, arm.backend, {
        armIndex: i,
        armCount: activeArms.length,
        adapter,
      });
      const check = verifyObservedTranscript(EXPECTED_PR1_TRANSCRIPT, observed);
      expect(check.ok).toBe(false);
      expect(check.mismatches[0]?.stepId).toBe('step3_put_c_stale_r1');
      expect(check.mismatches[0]?.field).toBe('steps[3].observations.target.normalGet.body.title');
      expect(check.mismatches[0]?.expected).toBe(PR1_BODY_B.title);
      expect(check.mismatches[0]?.actual).toBe(PR1_BODY_A.title);
      // Confirm step 4 restored B on the tombstone (so final-state-only checks would miss it too).
      expect(observed[4]?.observations.target.includeDeletedGet?.body).toEqual(PR1_BODY_B);
      armTranscripts.push({ backend: arm.backend, comparableSteps: check.comparableSteps });
    }

    // Pure cross-arm agreement misses mutant (a) because every arm returned the same wrong body A.
    const agreement = checkCrossArmAgreement(armTranscripts);
    expect(agreement.ok).toBe(true);
    expect(agreement.firstDisagreement).toBeNull();
  });

  test('fail-on-demand mutant (b): leak k only in the hidden listing — caught at step 4 scopedList', async () => {
    const activeArms = arms();
    const adapter: ObservationAdapter = ({ step }) => {
      if (step.stepId !== 'step4_soft_delete_k') return step;
      const leakedEntry: ListEntryView = {
        sourceId: PR1_TARGET_KEY.sourceId,
        slug: PR1_TARGET_KEY.slug,
        deleted: false,
        body: PR1_BODY_B,
      };
      return {
        ...step,
        observations: {
          ...step.observations,
          scopedList: [...step.observations.scopedList, leakedEntry],
        },
      };
    };

    for (const arm of activeArms) {
      await resetArm(arm);
      const observed = await runScenarioOnArm(arm.engine, arm.backend, { adapter });
      const check = verifyObservedTranscript(EXPECTED_PR1_TRANSCRIPT, observed);
      expect(check.ok).toBe(false);
      expect(check.mismatches[0]?.stepId).toBe('step4_soft_delete_k');
      expect(check.mismatches[0]?.field).toBe('steps[4].observations.scopedList');
      expect(check.mismatches[0]?.reason).toBe('expected array length 1, got 2');
    }
  });

  test('fail-on-demand mutant (c): return true on second restore — caught at step 5b outcome.value', async () => {
    const activeArms = arms();
    const adapter: ObservationAdapter = ({ step }) => {
      if (step.stepId !== 'step5b_restore_k_repeat') return step;
      return {
        ...step,
        outcome: { kind: 'ok', value: true },
      };
    };

    for (const arm of activeArms) {
      await resetArm(arm);
      const observed = await runScenarioOnArm(arm.engine, arm.backend, { adapter });
      const check = verifyObservedTranscript(EXPECTED_PR1_TRANSCRIPT, observed);
      expect(check.ok).toBe(false);
      expect(check.mismatches[0]?.stepId).toBe('step5b_restore_k_repeat');
      expect(check.mismatches[0]?.field).toBe('steps[6].outcome.value');
      expect(check.mismatches[0]?.expected).toBe(false);
      expect(check.mismatches[0]?.actual).toBe(true);
    }
  });

  test('fail-on-demand mutant (d): drop control from one arm — caught at step 4 control.normalGet', async () => {
    const activeArms = arms();
    const dropIndex = activeArms.length - 1;
    const adapter: ObservationAdapter = ({ armIndex, step }) => {
      if (armIndex !== dropIndex || step.stepId !== 'step4_soft_delete_k') return step;
      return {
        ...step,
        observations: {
          ...step.observations,
          control: { normalGet: null, includeDeletedGet: null, snapshotNormal: null },
          scopedList: step.observations.scopedList.filter((e) => e.slug !== PR1_CONTROL_KEY.slug),
          scopedListIncludeDeleted: step.observations.scopedListIncludeDeleted.filter(
            (e) => e.slug !== PR1_CONTROL_KEY.slug,
          ),
        },
      };
    };

    const armTranscripts = [];
    for (let i = 0; i < activeArms.length; i++) {
      const arm = activeArms[i]!;
      await resetArm(arm);
      const observed = await runScenarioOnArm(arm.engine, arm.backend, {
        armIndex: i,
        armCount: activeArms.length,
        adapter,
      });
      const check = verifyObservedTranscript(EXPECTED_PR1_TRANSCRIPT, observed);
      if (i === dropIndex) {
        expect(check.ok).toBe(false);
        expect(check.mismatches[0]?.stepId).toBe('step4_soft_delete_k');
        expect(check.mismatches[0]?.field).toBe('steps[4].observations.control.normalGet');
        expect(check.mismatches[0]?.actual).toBeNull();
      } else {
        expect(check.ok).toBe(true);
      }
      armTranscripts.push({ backend: arm.backend, comparableSteps: check.comparableSteps });
    }

    if (activeArms.length >= 2) {
      const agreement = checkCrossArmAgreement(armTranscripts);
      expect(agreement.ok).toBe(false);
      expect(agreement.firstDisagreement?.backend).toBe(activeArms[dropIndex]!.backend);
    }
  });

  test('harmless permutation of unordered list passes; duplicates, null-vs-absent, and source identity mismatches fail', async () => {
    const activeArms = arms();
    const permuteAdapter: ObservationAdapter = ({ step }) => ({
      ...step,
      observations: {
        ...step.observations,
        scopedList: [...step.observations.scopedList].reverse(),
        scopedListIncludeDeleted: [...step.observations.scopedListIncludeDeleted].reverse(),
      },
    });

    const armTranscripts = [];
    for (const arm of activeArms) {
      await resetArm(arm);
      const observed = await runScenarioOnArm(arm.engine, arm.backend, { adapter: permuteAdapter });
      const check = verifyObservedTranscript(EXPECTED_PR1_TRANSCRIPT, observed);
      expect(check.ok).toBe(true);
      expect(check.matchedSteps).toBe(EXPECTED_PR1_TRANSCRIPT.steps.length);
      armTranscripts.push({ backend: arm.backend, comparableSteps: check.comparableSteps });
    }
    expect(checkCrossArmAgreement(armTranscripts).ok).toBe(true);

    // Duplicates in unordered listing are preserved and fail (target k must appear once after restore).
    const dupCheck = verifyObservedTranscript(
      EXPECTED_PR1_TRANSCRIPT,
      (await (async () => {
        const arm = activeArms[0]!;
        await resetArm(arm);
        return runScenarioOnArm(arm.engine, arm.backend, {
          adapter: ({ step }) => {
            if (step.stepId !== 'step5a_restore_k_first') return step;
            const targetEntry = step.observations.scopedList.find((e) => e.slug === PR1_TARGET_KEY.slug)!;
            return {
              ...step,
              observations: {
                ...step.observations,
                scopedList: [...step.observations.scopedList, targetEntry],
              },
            };
          },
        });
      })()),
    );
    expect(dupCheck.ok).toBe(false);
    expect(dupCheck.mismatches[0]?.field).toBe('steps[5].observations.scopedList');
    expect(dupCheck.mismatches[0]?.reason).toBe('expected array length 2, got 3');

    // Null vs absent (missing property) fails strictly.
    const arm0 = activeArms[0]!;
    await resetArm(arm0);
    const missingPropObserved = await runScenarioOnArm(arm0.engine, arm0.backend, {
      adapter: ({ step }) => {
        if (step.stepId !== 'step4_soft_delete_k') return step;
        const targetCopy = { ...step.observations.target } as Record<string, unknown>;
        delete targetCopy.normalGet;
        return {
          ...step,
          observations: {
            ...step.observations,
            target: targetCopy as unknown as StepObservations['target'],
          },
        };
      },
    });
    const nullVsAbsent = verifyObservedTranscript(EXPECTED_PR1_TRANSCRIPT, missingPropObserved);
    expect(nullVsAbsent.ok).toBe(false);
    expect(nullVsAbsent.mismatches[0]?.field).toBe('steps[4].observations.target.normalGet');
    expect(nullVsAbsent.mismatches[0]?.actual).toBe('<missing property>');

    // Source identity mismatch fails strictly.
    await resetArm(arm0);
    const wrongSourceObserved = await runScenarioOnArm(arm0.engine, arm0.backend, {
      adapter: ({ step }) => {
        if (step.stepId !== 'step1_put_a' || !step.observations.target.normalGet) return step;
        return {
          ...step,
          observations: {
            ...step.observations,
            target: {
              ...step.observations.target,
              normalGet: { ...step.observations.target.normalGet, sourceId: 'default' },
            },
          },
        };
      },
    });
    const wrongSource = verifyObservedTranscript(EXPECTED_PR1_TRANSCRIPT, wrongSourceObserved);
    expect(wrongSource.ok).toBe(false);
    expect(wrongSource.mismatches[0]?.field).toBe('steps[1].observations.target.normalGet.sourceId');
    expect(wrongSource.mismatches[0]?.expected).toBe(PR1_SOURCE_ID);
    expect(wrongSource.mismatches[0]?.actual).toBe('default');
  });

  test('missing-arm completeness check marks any missing backend incomplete', () => {
    expect(assessArmCompleteness(['pglite', 'postgres', 'rust'], REQUIRED_THREE_BACKENDS)).toEqual({
      status: 'complete',
      required: ['pglite', 'postgres', 'rust'],
      executed: ['pglite', 'postgres', 'rust'],
      missing: [],
    });
    expect(assessArmCompleteness(['pglite', 'postgres'], REQUIRED_THREE_BACKENDS)).toEqual({
      status: 'incomplete',
      required: ['pglite', 'postgres', 'rust'],
      executed: ['pglite', 'postgres'],
      missing: ['rust'],
    });
    expect(assessArmCompleteness(['pglite', 'rust'], REQUIRED_THREE_BACKENDS)).toEqual({
      status: 'incomplete',
      required: ['pglite', 'postgres', 'rust'],
      executed: ['pglite', 'rust'],
      missing: ['postgres'],
    });
    expect(assessArmCompleteness(['postgres', 'rust'], REQUIRED_THREE_BACKENDS)).toEqual({
      status: 'incomplete',
      required: ['pglite', 'postgres', 'rust'],
      executed: ['postgres', 'rust'],
      missing: ['pglite'],
    });
  });

  test('shared-fault comparison: unchanged pages.test.ts baseline vs new independent checker on identical slug-agnostic engine faults across all active arms', async () => {
    const activeArms = arms();
    const cases: Array<{
      fault: SharedEngineFault;
      expectBaselineCaught: boolean;
      expectNewField: string;
    }> = [
      {
        fault: 'stale_body_revert_to_a',
        expectBaselineCaught: true,
        expectNewField: 'steps[3].observations.target.normalGet.body.title',
      },
      {
        fault: 'hidden_list_leak',
        expectBaselineCaught: false,
        expectNewField: 'steps[4].observations.scopedList',
      },
      {
        fault: 'stale_rejection_mutates_revision',
        expectBaselineCaught: false,
        expectNewField: 'steps[3].targetSnapshotRevision',
      },
      {
        fault: 'restore_corrupts_body',
        expectBaselineCaught: false,
        expectNewField: 'steps[5].observations.target.normalGet.body.title',
      },
      {
        fault: 'soft_delete_drops_sibling',
        expectBaselineCaught: false,
        expectNewField: 'steps[4].observations.control.normalGet',
      },
      {
        fault: 'second_restore_returns_true',
        expectBaselineCaught: true,
        expectNewField: 'steps[6].outcome.value',
      },
    ];

    for (const entry of cases) {
      const baseline = await runBaselinePagesAssertions(entry.fault);
      expect({ fault: entry.fault, baselineCaught: baseline.caught }).toEqual({
        fault: entry.fault,
        baselineCaught: entry.expectBaselineCaught,
      });

      const newArmTranscripts = [];
      for (const arm of activeArms) {
        await resetArm(arm);
        const wrapped = withSharedFaultEngine(arm.engine, entry.fault);
        const observed = await runScenarioOnArm(wrapped, arm.backend);
        const check = verifyObservedTranscript(EXPECTED_PR1_TRANSCRIPT, observed);
        expect({
          fault: entry.fault,
          backend: arm.backend,
          caught: !check.ok,
          firstField: check.mismatches[0]?.field,
        }).toEqual({
          fault: entry.fault,
          backend: arm.backend,
          caught: true,
          firstField: entry.expectNewField,
        });
        newArmTranscripts.push({ backend: arm.backend, comparableSteps: check.comparableSteps });
      }
      // Every shared fault produces identical wrong observables across arms, so pure agreement alone misses all six.
      expect({ fault: entry.fault, pureAgreementMissed: checkCrossArmAgreement(newArmTranscripts).ok }).toEqual({
        fault: entry.fault,
        pureAgreementMissed: true,
      });
    }
  });

  test('confirms executed backends, zero Rust refusals/divergences, and strict completeness when required', () => {
    const active = arms().map((a) => a.backend);
    expect(active.length).toBeGreaterThan(0);
    expect(PR1_METHODS).toHaveLength(7);
    if (rustArmRequested()) {
      expect(rustArmTally('test/engine-parity/page-history.test.ts')).toEqual({
        compared: 1,
        refused: 0,
        diverged: 0,
      });
    }
    const report = assessArmCompleteness(active, REQUIRED_THREE_BACKENDS);
    if (process.env.GBRAIN_TEST_PAGE_HISTORY_REQUIRE_ALL_ARMS === '1') {
      expect(report).toEqual({
        status: 'complete',
        required: ['pglite', 'postgres', 'rust'],
        executed: ['pglite', 'postgres', 'rust'],
        missing: [],
      });
    }
  });
});
