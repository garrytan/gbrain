/**
 * Part 8 (8.6): the Rust store adapters for the members in engine-members/part8-86.ts. The take proposal queue is in
 * take-proposals.ts; the takes reads, the grade cache, a calibration wave's undo writes and the nudge log are here
 * (rust/docs/store/takes-reads.md). `countMcpResolvedTakes` reads the caller's source and holder scope; under
 * `excludePrivate` the store applies the page policy of the caller in context (`storePagePolicy`).
 *
 * A page, take, row or proposal id that is not an integer refuses, as the SQL's integer casts refuse it.
 */
import { checkTakePreimageRead } from '../../engine-sql/takes-reads.ts';
import type {
  McpResolvedSpec, TakeGrade, TakeGradeFilter, TakeGradeKey, TakeGradeRow, TakeNudgeFilter, TakeNudgeInput, TakeNudgeRow, TakePreimage,
  TakePreimageRead,
} from '../../engine-sql/takes-reads.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';
import { refuseUnmodelledLineage, storePagePolicy } from './private-provenance.ts';

export * from './take-proposals.ts';

function ints(member: string, values: readonly number[]): number[] {
  if (!values.every(Number.isSafeInteger)) refuseMember(member, 'an id or row number that is not an integer');
  return [...values];
}

export const countMcpResolvedTakes: StoreMember<[spec: McpResolvedSpec], number> = async (brain, spec) => {
  const excludePrivate = await storePagePolicy(brain, 'countMcpResolvedTakes', spec.excludePrivate, { callerReaders: true });
  await refuseUnmodelledLineage(brain, 'countMcpResolvedTakes', excludePrivate);
  return storeCall({ member: 'countMcpResolvedTakes' }, () => brain.countMcpResolvedTakes({
    sourceIds: spec.sourceIds ? [...spec.sourceIds] : null,
    holders: spec.holders ? [...spec.holders] : null,
    excludePrivate: excludePrivate ?? null,
  }));
};

/** The store reads the page's takes by row number and joins the incoming rows as the SQL does; the arguments are checked first. */
export const readTakePreimages: StoreMember<[read: TakePreimageRead], Array<{ preimage: TakePreimage; gone: boolean }>> = async (brain, read) => {
  checkTakePreimageRead(read);
  if (!read.gone.length && !read.incoming.length) return [];
  return storeCall({ member: 'readTakePreimages' }, () => brain.readTakePreimages({
    pageId: read.pageId, by: read.by, gone: [...read.gone], incoming: read.incoming.map(take => ({ row_num: take.row_num, claim: take.claim, kind: take.kind, holder: take.holder })),
  }));
};

export const listTakePreimages: StoreMember<[pageId: number, ids: readonly number[], incoming: ReadonlyArray<{ row_num: number; claim: string; kind: string; holder: string }>], Array<{ preimage: TakePreimage; gone: boolean }>> =
  async (brain, pageId, ids, incoming) => {
    const member = 'listTakePreimages';
    ints(member, [pageId, ...incoming.map(t => t.row_num)]);
    const rows = await storeCall({ member }, () => brain.listTakePreimages(pageId, ints(member, ids),
      incoming.map(t => ({ row_num: t.row_num, claim: t.claim, kind: t.kind, holder: t.holder })))) as Array<{ preimage: TakePreimage; gone: boolean }>;
    return rows.map(r => ({ preimage: r.preimage, gone: r.gone === true }));
  };

export const findTakeId: StoreMember<[pageId: number, rowNum: number], number | null> = async (brain, pageId, rowNum) => {
  ints('findTakeId', [pageId, rowNum]);
  const id = await storeCall({ member: 'findTakeId' }, () => brain.findTakeId(pageId, rowNum)) as number | null;
  return id === null || id === undefined ? null : Number(id);
};

export const findLiveTakeId: StoreMember<[sourceId: string, slug: string, rowNum: number], number | null> = async (brain, sourceId, slug, rowNum) => {
  ints('findLiveTakeId', [rowNum]);
  const id = await storeCall({ member: 'findLiveTakeId' }, () => brain.findLiveTakeId(sourceId, slug, rowNum)) as number | null;
  return id === null || id === undefined ? null : Number(id);
};

export const readLivePageIdBySlug: StoreMember<[slug: string, sourceId: string], number | null> = async (brain, slug, sourceId) => {
  const id = await storeCall({ member: 'readLivePageIdBySlug', slug, sourceId }, () => brain.readLivePageIdBySlug(slug, sourceId)) as number | null;
  return id === null || id === undefined ? null : Number(id);
};

// The grade_takes verdict cache (take_grade_cache) and `gbrain takes grades`. A take id that is not an integer is
// refused, as the SQL's bigint cast refuses it.
const gradeKey = (member: string, key: TakeGradeKey): TakeGradeKey => {
  ints(member, [key.takeId]);
  return { takeId: key.takeId, promptVersion: key.promptVersion, judgeModelId: key.judgeModelId, evidenceSignature: key.evidenceSignature };
};

export const readTakeGrade: StoreMember<[key: TakeGradeKey], TakeGrade | null> = async (brain, key) => {
  const row = await storeCall({ member: 'readTakeGrade' }, () => brain.readTakeGrade(gradeKey('readTakeGrade', key))) as TakeGrade | null;
  return row ? { verdict: row.verdict, confidence: Number(row.confidence), applied: row.applied } : null;
};

export const insertTakeGrade: StoreMember<[row: TakeGradeKey & TakeGrade & { gradedAt?: string; waveVersion?: string }], void> = async (brain, row) => {
  const input = {
    ...gradeKey('insertTakeGrade', row), verdict: row.verdict, confidence: row.confidence, applied: row.applied,
    ...(row.gradedAt === undefined ? {} : { gradedAt: row.gradedAt }),
    ...(row.waveVersion === undefined ? {} : { waveVersion: row.waveVersion }),
  };
  await storeCall({ member: 'insertTakeGrade' }, () => brain.insertTakeGrade(input));
};

export const deleteTakeGrade: StoreMember<[key: TakeGradeKey], void> = async (brain, key) => {
  await storeCall({ member: 'deleteTakeGrade' }, () => brain.deleteTakeGrade(gradeKey('deleteTakeGrade', key)));
};

export const listLatestTakeGrades: StoreMember<[filter: TakeGradeFilter], TakeGradeRow[]> = async (brain, f) => {
  ints('listLatestTakeGrades', [f.limit]);
  const rows = await storeCall({ member: 'listLatestTakeGrades' }, () =>
    brain.listLatestTakeGrades({ verdict: f.verdict, minConfidence: f.minConfidence, applied: f.applied, limit: f.limit })) as TakeGradeRow[];
  return rows.map((r) => ({
    take_id: Number(r.take_id), source_id: r.source_id, page_slug: r.page_slug, row_num: Number(r.row_num), claim: r.claim,
    holder: r.holder, since_date: r.since_date, verdict: r.verdict, confidence: Number(r.confidence), applied: r.applied,
    judge_model_id: r.judge_model_id, prompt_version: r.prompt_version, graded_at: new Date(r.graded_at).toISOString(),
  }));
};

// grade_takes' managed resolve: a page or row id that is not an integer is refused, as the SQL's casts refuse it.
export const readLiveTakePage: StoreMember<[at: { pageId: number; rowNum: number; claim: string }], { slug: string; source_id: string } | null> =
  async (brain, at) => {
    ints('readLiveTakePage', [at.pageId, at.rowNum]);
    const page = await storeCall({ member: 'readLiveTakePage' }, () =>
      brain.readLiveTakePage({ pageId: at.pageId, rowNum: at.rowNum, claim: at.claim })) as { slug: string; source_id: string } | null;
    return page ? { slug: page.slug, source_id: page.source_id } : null;
  };

// `gbrain calibration --undo-wave`: a wave's verdicts (A 0x05), resolutions (A 0x01) and nudges (A 0x07, takes/nudges.rs).
export const listWaveAppliedTakeIds: StoreMember<[waveVersion: string], number[]> = async (brain, waveVersion) => {
  const ids = await storeCall({ member: 'listWaveAppliedTakeIds' }, () => brain.listWaveAppliedTakeIds(waveVersion)) as number[];
  return ids.map(Number);
};

export const revertWaveTakeResolutions: StoreMember<[spec: { takeIds: readonly number[]; resolvedBy: string; dryRun: boolean }], number> =
  async (brain, spec) => {
    const takeIds = ints('revertWaveTakeResolutions', spec.takeIds);
    return Number(await storeCall({ member: 'revertWaveTakeResolutions' }, () =>
      brain.revertWaveTakeResolutions({ takeIds, resolvedBy: spec.resolvedBy, dryRun: spec.dryRun })));
  };

export const unapplyWaveTakeGrades: StoreMember<[spec: { waveVersion: string; dryRun: boolean }], number> = async (brain, spec) =>
  Number(await storeCall({ member: 'unapplyWaveTakeGrades' }, () =>
    brain.unapplyWaveTakeGrades({ waveVersion: spec.waveVersion, dryRun: spec.dryRun })));

export const purgeTakeNudgesByWave: StoreMember<[spec: { waveVersion: string; dryRun: boolean }], number> = async (brain, spec) =>
  Number(await storeCall({ member: 'purgeTakeNudgesByWave' }, () =>
    brain.purgeTakeNudgesByWave({ waveVersion: spec.waveVersion, dryRun: spec.dryRun })));

export const insertTakeNudge: StoreMember<[n: TakeNudgeInput], number> = async (brain, n) => {
  ints('insertTakeNudge', [n.takeId, n.proposalId].filter((v): v is number => v !== null && v !== undefined));
  const input: Record<string, unknown> = { sourceId: n.sourceId, takeId: n.takeId ?? null, proposalId: n.proposalId ?? null, nudgePattern: n.nudgePattern };
  if (n.channel !== undefined) input.channel = n.channel;
  if (n.waveVersion !== undefined) input.waveVersion = n.waveVersion;
  if (n.firedAt !== undefined) input.firedAt = n.firedAt;
  return Number(await storeCall({ member: 'insertTakeNudge' }, () => brain.insertTakeNudge(input)));
};

export const listTakeNudges: StoreMember<[f: TakeNudgeFilter], TakeNudgeRow[]> = async (brain, f) => {
  // An absent source becomes SQL NULL, which cannot match a populated row.
  if (f.sourceId == null) return [];
  ints('listTakeNudges', [f.takeId, f.proposalId].filter((v): v is number => v !== null && v !== undefined));
  const rows = await storeCall({ member: 'listTakeNudges' }, () => brain.listTakeNudges({
    sourceId: f.sourceId, takeId: f.takeId ?? null, proposalId: f.proposalId ?? null, nudgePattern: f.nudgePattern ?? null, waveVersion: f.waveVersion ?? null,
  })) as TakeNudgeRow[];
  return rows.map(r => ({
    id: Number(r.id), source_id: r.source_id, take_id: r.take_id === null ? null : Number(r.take_id),
    proposal_id: r.proposal_id === null ? null : Number(r.proposal_id), nudge_pattern: r.nudge_pattern,
    fired_at: new Date(r.fired_at).toISOString(), channel: r.channel, wave_version: r.wave_version,
  }));
};
