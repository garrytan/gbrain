/**
 * Contract: the two calibration-profile members a caller reaches on a Rust brain answer as PGLite and Postgres do.
 * `getLatestCalibrationProfile` (behind `gbrain calibration` and the brainstorm orchestrator) picks the newest profile
 * for a holder and source filter, ties on one instant by the higher id, and reads an empty `sourceIds` as "no source".
 * `purgeCalibrationProfilesByWave` (behind `gbrain calibration --undo-wave`) counts a wave on a dry run, deletes only
 * that wave, and counts what it deleted. Both are served on every arm: a typed refusal fails the case.
 *
 * Seeding: `insertCalibrationProfile` has no caller on this tree and the Rust engine does not serve it, so the Rust arm
 * writes its rows through the open store (the pattern of belief-tombstones-direct.test.ts); the SQL arms use the member.
 * The wider insert/refusal/purge scenarios stay in calibration-profiles.test.ts.
 *
 * Text order: no case sorts text; rows are chosen by `generated_at` then `id`, so every arm agrees byte for byte.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { CalibrationProfileInsert, CalibrationProfileRow } from '../../src/core/engine-sql/calibration-profiles.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const DAY = 24 * 60 * 60 * 1000;
const T = (n: number) => new Date(Date.UTC(2026, 2, 1) + n * DAY);

function profile(extra: Partial<CalibrationProfileInsert> = {}): CalibrationProfileInsert {
  return {
    sourceId: 'default', holder: 'self', totalResolved: 12, brier: 0.3, accuracy: 0.7, partialRate: 0.1, gradeCompletion: 0.9,
    domainScorecards: { people: { n: 4, brier: 0.2 } }, patternStatements: ['You are over-confident on timing.', 'Naïve 日本語 stays intact.'],
    voiceGatePassed: true, voiceGateAttempts: 1, activeBiasTags: ['overconfident', 'anchoring'], modelId: 'model-a',
    generatedAt: T(0), ...extra,
  };
}

async function put(engine: BrainEngine, backend: string, row: CalibrationProfileInsert): Promise<void> {
  if (backend !== 'rust') return engine.insertCalibrationProfile(row);
  const generatedAt = row.generatedAt instanceof Date ? row.generatedAt.toISOString() : row.generatedAt;
  await (engine as RustEngine).openStore('insertCalibrationProfile').brain.insertCalibrationProfile({ ...row, generatedAt });
}

/** A row as a case compares it: ids differ per engine, so only that `id` is digits is compared. */
function shown(row: CalibrationProfileRow | null) {
  if (!row) return null;
  expect(row.id).toMatch(/^[0-9]+$/);
  expect(typeof row.id).toBe('string');
  expect(row.generated_at).toBeInstanceOf(Date);
  const { id: _id, generated_at, ...rest } = row;
  return { ...rest, generated_at: generated_at.toISOString() };
}

/** A typed refusal fails the case: every arm serves these members. */
async function served<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); } catch (error) {
    if ((error as { code?: string }).code === 'engine_capability_missing') throw new Error(`expected the member to be served: ${(error as Error).message}`);
    throw error;
  }
}

async function seed(engine: BrainEngine, backend: Parameters<typeof createSource>[1]) {
  await createSource(engine, backend, 'src-a');
  await createSource(engine, backend, 'src-b');
}

parityTest('getLatestCalibrationProfile is served and returns the newest profile for a holder and source filter, ties by id, REAL columns as the shortest number',
  { methods: ['getLatestCalibrationProfile'] }, async (engine, backend) => {
    await seed(engine, backend);
    await put(engine, backend, profile({ generatedAt: T(1), brier: 0.25, modelId: 'default-old' }));
    await put(engine, backend, profile({ generatedAt: T(3), brier: 0.1, accuracy: 0.85, partialRate: 0.05, modelId: 'default-new' }));
    await put(engine, backend, profile({ sourceId: 'src-a', generatedAt: T(4), modelId: 'a-newest-self' }));
    await put(engine, backend, profile({ sourceId: 'src-b', generatedAt: T(2), modelId: 'b-self' }));
    await put(engine, backend, profile({ holder: 'alice', generatedAt: T(5), modelId: 'alice' }));
    // Two rows of one instant: the later insert (higher id) wins.
    await put(engine, backend, profile({ holder: 'tied', sourceId: 'src-b', generatedAt: T(6), modelId: 'tie-first' }));
    await put(engine, backend, profile({ holder: 'tied', sourceId: 'src-b', generatedAt: T(6), modelId: 'tie-second' }));
    // NULL metrics, an empty tag list and a published flag read back as they were written.
    await put(engine, backend, profile({
      holder: 'sparse', generatedAt: T(7), brier: null, accuracy: null, partialRate: null, gradeCompletion: 1, patternStatements: [],
      activeBiasTags: [], voiceGatePassed: false, voiceGateAttempts: 3, published: true, waveVersion: 'v9.9', modelId: 'sparse',
    }));
    const get = async (spec: Parameters<BrainEngine['getLatestCalibrationProfile']>[0]) =>
      shown(await served(() => engine.getLatestCalibrationProfile(spec)));
    const out = {
      selfAny: await get({ holder: 'self' }),
      selfDefault: await get({ holder: 'self', sourceId: 'default' }),
      selfIds: await get({ holder: 'self', sourceIds: ['default', 'src-b'] }),
      selfNoIds: await get({ holder: 'self', sourceIds: [] }),
      idsBeatSourceId: await get({ holder: 'self', sourceId: 'src-a', sourceIds: ['src-b'] }),
      emptySourceId: await get({ holder: 'self', sourceId: '' }),
      anyHolderIds: await get({ sourceIds: ['default'] }),
      anyHolderOne: await get({ sourceId: 'src-b' }),
      anyHolderAny: await get({}),
      unknownHolder: await get({ holder: 'nobody' }),
      unknownSource: await get({ holder: 'self', sourceId: 'nowhere' }),
      tied: await get({ holder: 'tied' }),
      sparse: await get({ holder: 'sparse' }),
    };
    expect(out.selfAny?.model_id).toBe('a-newest-self');
    expect(out.selfDefault?.model_id).toBe('default-new');
    expect(out.selfNoIds).toBeNull();
    expect(out.idsBeatSourceId?.model_id).toBe('b-self');
    expect(out.tied?.model_id).toBe('tie-second');
    expect(out.selfDefault).toMatchObject({ brier: 0.1, accuracy: 0.85, partial_rate: 0.05, grade_completion: 0.9 });
    expect(out.sparse).toMatchObject({ brier: null, accuracy: null, partial_rate: null, published: true, wave_version: 'v9.9', voice_gate_passed: false });
    return out;
  });

parityTest('getLatestCalibrationProfile reads an empty brain as no profile',
  { methods: ['getLatestCalibrationProfile'] }, async (engine) => {
    const none = await served(() => engine.getLatestCalibrationProfile({ holder: 'garry' }));
    expect(none).toBeNull();
    return none;
  });

parityTest('purgeCalibrationProfilesByWave counts a wave on a dry run and deletes only that wave, leaving the latest read on the others',
  { methods: ['getLatestCalibrationProfile', 'purgeCalibrationProfilesByWave'] }, async (engine, backend) => {
    await seed(engine, backend);
    await put(engine, backend, profile({ generatedAt: T(1), modelId: 'default-wave' }));
    await put(engine, backend, profile({ generatedAt: T(2), waveVersion: 'v-doomed', modelId: 'doomed-1' }));
    await put(engine, backend, profile({ sourceId: 'src-a', generatedAt: T(3), waveVersion: 'v-doomed', modelId: 'doomed-2' }));
    await put(engine, backend, profile({ holder: 'alice', generatedAt: T(4), waveVersion: 'v-doomed', modelId: 'doomed-3' }));
    await put(engine, backend, profile({ sourceId: 'src-b', generatedAt: T(5), waveVersion: 'v-kept', modelId: 'kept' }));
    const purge = (waveVersion: string, dryRun: boolean) => served(() => engine.purgeCalibrationProfilesByWave({ waveVersion, dryRun }));
    const dry = await purge('v-doomed', true);
    const afterDry = shown(await engine.getLatestCalibrationProfile({ holder: 'self', sourceId: 'src-a' }));
    const unknownDry = await purge('v-none', true);
    const unknownReal = await purge('v-none', false);
    const purged = await purge('v-doomed', false);
    const again = await purge('v-doomed', false);
    const after = {
      selfDefault: shown(await engine.getLatestCalibrationProfile({ holder: 'self', sourceId: 'default' })),
      selfSrcA: shown(await engine.getLatestCalibrationProfile({ holder: 'self', sourceId: 'src-a' })),
      selfSrcB: shown(await engine.getLatestCalibrationProfile({ holder: 'self', sourceId: 'src-b' })),
      alice: shown(await engine.getLatestCalibrationProfile({ holder: 'alice' })),
    };
    expect({ dry, unknownDry, unknownReal, purged, again }).toEqual({ dry: 3, unknownDry: 0, unknownReal: 0, purged: 3, again: 0 });
    expect(afterDry?.model_id).toBe('doomed-2');
    expect(after.selfDefault?.model_id).toBe('default-wave');
    expect(after.selfSrcA).toBeNull();
    expect(after.selfSrcB?.model_id).toBe('kept');
    expect(after.alice).toBeNull();
    return { dry, unknownDry, unknownReal, purged, again, after };
  });

parityTest('getLatestCalibrationProfile reads the newest profile of any owner-holder alias when holders has two or more names, and ignores holder then',
  { methods: ['getLatestCalibrationProfile'] }, async (engine, backend) => {
    await seed(engine, backend);
    // Default source: two alias holders and a non-alias holder whose profile is the newest of all.
    await put(engine, backend, profile({ holder: 'garry', generatedAt: T(1), modelId: 'alias-a-old' }));
    await put(engine, backend, profile({ holder: 'garry-tan', generatedAt: T(3), modelId: 'alias-b-newest' }));
    await put(engine, backend, profile({ holder: 'stranger', generatedAt: T(5), modelId: 'stranger-newest' }));
    // src-a: the aliases tie on one instant, so the later insert (higher id) wins; the non-alias row is older.
    await put(engine, backend, profile({ sourceId: 'src-a', holder: 'garry', generatedAt: T(6), modelId: 'tie-first' }));
    await put(engine, backend, profile({ sourceId: 'src-a', holder: 'garry-tan', generatedAt: T(6), modelId: 'tie-second' }));
    await put(engine, backend, profile({ sourceId: 'src-a', holder: 'stranger', generatedAt: T(2), modelId: 'src-a-stranger' }));
    // src-b: only the first alias has a profile.
    await put(engine, backend, profile({ sourceId: 'src-b', holder: 'garry', generatedAt: T(4), modelId: 'src-b-alias-a' }));
    const get = async (spec: Parameters<BrainEngine['getLatestCalibrationProfile']>[0]) =>
      shown(await served(() => engine.getLatestCalibrationProfile(spec)));
    const aliases = ['garry', 'garry-tan'];
    const out = {
      anySource: await get({ holder: 'garry', holders: aliases }),
      holderIgnored: await get({ holder: 'stranger', holders: aliases }),
      noHolder: await get({ holders: aliases }),
      reversed: await get({ holder: 'garry', holders: ['garry-tan', 'garry'] }),
      duplicated: await get({ holder: 'garry', holders: ['garry', 'garry', 'garry-tan'] }),
      defaultSource: await get({ holder: 'garry', holders: aliases, sourceId: 'default' }),
      tie: await get({ holder: 'garry', holders: aliases, sourceId: 'src-a' }),
      oneHolderAlias: await get({ holder: 'garry', holders: aliases, sourceId: 'src-b' }),
      sourceIds: await get({ holder: 'garry', holders: aliases, sourceIds: ['default', 'src-b'] }),
      noSourceIds: await get({ holder: 'garry', holders: aliases, sourceIds: [] }),
      oneNameUsesHolder: await get({ holder: 'garry', holders: ['garry-tan'] }),
      emptyListUsesHolder: await get({ holder: 'stranger', holders: [] }),
      unknownAliases: await get({ holder: 'garry', holders: ['nobody', 'nobody-else'] }),
    };
    expect(out.anySource?.model_id).toBe('tie-second');
    expect(out.holderIgnored?.model_id).toBe('tie-second');
    expect(out.noHolder?.model_id).toBe('tie-second');
    expect(out.reversed?.model_id).toBe('tie-second');
    expect(out.duplicated?.model_id).toBe('tie-second');
    expect(out.defaultSource?.model_id).toBe('alias-b-newest');
    expect(out.tie?.model_id).toBe('tie-second');
    expect(out.oneHolderAlias?.model_id).toBe('src-b-alias-a');
    expect(out.sourceIds?.model_id).toBe('src-b-alias-a');
    expect(out.noSourceIds).toBeNull();
    expect(out.oneNameUsesHolder?.model_id).toBe('tie-first');
    expect(out.emptyListUsesHolder?.model_id).toBe('stranger-newest');
    expect(out.unknownAliases).toBeNull();
    return out;
  });
