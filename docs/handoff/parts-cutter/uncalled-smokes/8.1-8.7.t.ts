// smoke-format: verbatim
// smoke: hasChunkImageVectors
  hasChunkImageVectors: async () => {
    // False while no chunk holds an image vector (the text-only seed), true once one chunk does, false again after it is cleared.
    await engine.putPage('smoke/haschunkimagevectors/p', { type: 'note', title: 'P', compiled_truth: 'photos of the beach' });
    await engine.upsertChunks('smoke/haschunkimagevectors/p', [{ chunk_index: 0, chunk_text: 'photos of the beach', chunk_source: 'compiled_truth', token_count: 4 }]);
    expect(await engine.hasChunkImageVectors()).toBe(false);
    const set = (vec: string) => engine.executeRaw(
      `UPDATE content_chunks SET embedding_image = ${vec} WHERE page_id = (SELECT id FROM pages WHERE slug = 'smoke/haschunkimagevectors/p' AND source_id = 'default')`);
    try {
      await set("array_fill(0.1::real, ARRAY[1024])::vector");
      expect(await engine.hasChunkImageVectors()).toBe(true);
    } finally {
      await set('NULL');
    }
    expect(await engine.hasChunkImageVectors()).toBe(false);
  },
// end smoke: hasChunkImageVectors
// smoke: listLatestTakeGrades
  listLatestTakeGrades: async () => {
    // The newest cached verdict of each take on a live page, filtered by verdict/confidence/applied, newest first; a soft-deleted page's take is left out.
    const mk = async (n: string, claim: string) => {
      const page = await engine.putPage(`smoke/listlatesttakegrades/${n}`, { type: 'note', title: n, compiled_truth: 'body' });
      await engine.addTakesBatch([{ page_id: Number(page.id), row_num: 1, claim, kind: 'bet', holder: 'alice-example', weight: 0.7, since_date: '2023-02-01' }]);
      return (await engine.findTakeId(Number(page.id), 1))!;
    };
    const acme = await mk('acme', 'Smoke grades acme by 2024');
    const blue = await mk('blue', 'Smoke grades blue by 2025');
    const gone = await mk('gone', 'Smoke grades gone by 2025');
    const grade = (takeId: number, verdict: 'correct' | 'incorrect' | 'partial' | 'unresolvable', confidence: number, gradedAt: string, applied = false) =>
      engine.insertTakeGrade({ takeId, promptVersion: 'p1', judgeModelId: 'j1', evidenceSignature: `sig-${takeId}-${gradedAt}`, verdict, confidence, applied, gradedAt });
    await grade(acme, 'unresolvable', 0.4, '2026-01-01T00:00:00Z');
    await grade(acme, 'correct', 0.97, '2026-03-01T00:00:00Z', true);
    await grade(blue, 'incorrect', 0.8, '2026-02-01T00:00:00.123Z');
    await grade(gone, 'correct', 0.99, '2026-02-15T00:00:00Z');
    await engine.softDeletePage('smoke/listlatesttakegrades/gone');
    const mine = async (f: { verdict: string | null; minConfidence: number | null; applied: boolean | null; limit: number }) =>
      (await engine.listLatestTakeGrades(f)).filter((r) => [acme, blue, gone].includes(r.take_id));
    const all = await mine({ verdict: null, minConfidence: null, applied: null, limit: 1000 });
    expect(all.map((r) => [r.take_id, r.page_slug, r.verdict, r.confidence, r.applied, r.graded_at])).toEqual([
      [acme, 'smoke/listlatesttakegrades/acme', 'correct', 0.97, true, '2026-03-01T00:00:00.000Z'],
      [blue, 'smoke/listlatesttakegrades/blue', 'incorrect', 0.8, false, '2026-02-01T00:00:00.123Z'],
    ]);
    expect(all[0]).toMatchObject({ source_id: 'default', row_num: 1, claim: 'Smoke grades acme by 2024', holder: 'alice-example', since_date: '2023-02-01', judge_model_id: 'j1', prompt_version: 'p1' });
    expect((await mine({ verdict: 'incorrect', minConfidence: null, applied: null, limit: 1000 })).map((r) => r.take_id)).toEqual([blue]);
    expect((await mine({ verdict: null, minConfidence: 0.9, applied: null, limit: 1000 })).map((r) => r.take_id)).toEqual([acme]);
    expect((await mine({ verdict: null, minConfidence: null, applied: false, limit: 1000 })).map((r) => r.take_id)).toEqual([blue]);
    expect(await engine.listLatestTakeGrades({ verdict: null, minConfidence: null, applied: null, limit: 0 })).toEqual([]);
  },
// end smoke: listLatestTakeGrades
// smoke: listWaveAppliedTakeIds
  listWaveAppliedTakeIds: async () => {
    // The takes a calibration wave applied a verdict to, distinct and ascending; unapplied verdicts and other waves are left out.
    const wave = 'v-smoke-listWaveAppliedTakeIds';
    const page = await engine.putPage('smoke/listwaveappliedtakeids/p', { type: 'note', title: 'P', compiled_truth: 'body' });
    await engine.addTakesBatch([1, 2, 3, 4].map((n) => ({ page_id: Number(page.id), row_num: n, claim: `Smoke wave ${n}`, kind: 'bet' as const, holder: 'alice-example', weight: 0.5 })));
    const ids: number[] = [];
    for (const n of [1, 2, 3, 4]) ids.push((await engine.findTakeId(Number(page.id), n))!);
    const grade = (n: number, waveVersion: string, applied: boolean, sig: string) => engine.insertTakeGrade({
      takeId: ids[n - 1], promptVersion: 'p1', judgeModelId: 'j1', evidenceSignature: sig, verdict: 'correct', confidence: 0.9, applied, waveVersion,
    });
    await grade(3, wave, true, 's1');
    await grade(1, wave, true, 's1');
    await grade(1, wave, true, 's2');
    await grade(2, wave, false, 's1');
    await grade(4, 'v-smoke-other-wave', true, 's1');
    expect(await engine.listWaveAppliedTakeIds(wave)).toEqual([ids[0], ids[2]]);
    expect(await engine.listWaveAppliedTakeIds('v-smoke-no-such-wave')).toEqual([]);
  },
// end smoke: listWaveAppliedTakeIds
// smoke: readLiveTakePage
  readLiveTakePage: async () => {
    // The slug and source of the live page whose take at a row still holds the claim; a changed claim, missing row, deleted page or missing page reads as null.
    const live = await engine.putPage('smoke/readlivetakepage/live', { type: 'note', title: 'L', compiled_truth: 'body' });
    const dead = await engine.putPage('smoke/readlivetakepage/dead', { type: 'note', title: 'D', compiled_truth: 'body' });
    await engine.addTakesBatch([
      { page_id: Number(live.id), row_num: 1, claim: 'smoke one', kind: 'take', holder: 'world', weight: 0.5 },
      { page_id: Number(live.id), row_num: 2, claim: 'smoke two', kind: 'take', holder: 'world', weight: 0.5 },
      { page_id: Number(dead.id), row_num: 1, claim: 'smoke one', kind: 'take', holder: 'world', weight: 0.5 },
    ]);
    await engine.softDeletePage('smoke/readlivetakepage/dead');
    const at = (pageId: number, rowNum: number, claim: string) => engine.readLiveTakePage({ pageId, rowNum, claim });
    expect(await at(Number(live.id), 2, 'smoke two')).toEqual({ slug: 'smoke/readlivetakepage/live', source_id: 'default' });
    expect(await at(Number(live.id), 1, 'smoke two')).toBeNull();
    expect(await at(Number(live.id), 3, 'smoke two')).toBeNull();
    expect(await at(Number(dead.id), 1, 'smoke one')).toBeNull();
    expect(await at(Number(dead.id) + 30000, 1, 'smoke one')).toBeNull();
  },
// end smoke: readLiveTakePage
// smoke: revertWaveTakeResolutions
  revertWaveTakeResolutions: async () => {
    // Clears the resolution of each listed take that `resolvedBy` resolved (a later manual resolve is kept); a dry run counts and writes nothing.
    const by = 'smoke:revertWaveTakeResolutions';
    const page = await engine.putPage('smoke/revertwavetakeresolutions/p', { type: 'note', title: 'P', compiled_truth: 'body' });
    const pageId = Number(page.id);
    await engine.addTakesBatch([1, 2, 3].map((n) => ({ page_id: pageId, row_num: n, claim: `Smoke revert ${n}`, kind: 'bet' as const, holder: 'alice-example', weight: 0.5 })));
    const ids: number[] = [];
    for (const n of [1, 2, 3]) ids.push((await engine.findTakeId(pageId, n))!);
    await engine.resolveTake(pageId, 1, { quality: 'correct', resolvedBy: by });
    await engine.resolveTake(pageId, 2, { quality: 'incorrect', resolvedBy: 'cli:alice-example' });
    const state = async () => (await engine.listTakes({ page_id: pageId })).sort((a, b) => a.row_num - b.row_num).map((t) => [t.row_num, t.resolved_quality, t.resolved_by]);
    expect(await engine.revertWaveTakeResolutions({ takeIds: ids, resolvedBy: by, dryRun: true })).toBe(1);
    expect(await state()).toEqual([[1, 'correct', by], [2, 'incorrect', 'cli:alice-example'], [3, null, null]]);
    expect(await engine.revertWaveTakeResolutions({ takeIds: ids, resolvedBy: by, dryRun: false })).toBe(1);
    expect(await state()).toEqual([[1, null, null], [2, 'incorrect', 'cli:alice-example'], [3, null, null]]);
    expect(await engine.revertWaveTakeResolutions({ takeIds: ids, resolvedBy: by, dryRun: false })).toBe(0);
    expect(await engine.revertWaveTakeResolutions({ takeIds: [], resolvedBy: by, dryRun: false })).toBe(0);
  },
// end smoke: revertWaveTakeResolutions
// smoke: unapplyWaveTakeGrades
  unapplyWaveTakeGrades: async () => {
    // Marks a wave's applied verdicts unapplied (the rows stay) and returns their count; a dry run counts only, other waves are untouched.
    const wave = 'v-smoke-unapplyWaveTakeGrades';
    const page = await engine.putPage('smoke/unapplywavetakegrades/p', { type: 'note', title: 'P', compiled_truth: 'body' });
    await engine.addTakesBatch([1, 2, 3].map((n) => ({ page_id: Number(page.id), row_num: n, claim: `Smoke unapply ${n}`, kind: 'bet' as const, holder: 'alice-example', weight: 0.5 })));
    const ids: number[] = [];
    for (const n of [1, 2, 3]) ids.push((await engine.findTakeId(Number(page.id), n))!);
    const grade = (n: number, waveVersion: string, applied: boolean) => engine.insertTakeGrade({
      takeId: ids[n - 1], promptVersion: 'p1', judgeModelId: 'j1', evidenceSignature: `sig-${waveVersion}`, verdict: 'correct', confidence: 0.9, applied, waveVersion,
    });
    await grade(1, wave, true);
    await grade(2, wave, true);
    await grade(3, 'v-smoke-unapply-other-wave', true);
    expect(await engine.unapplyWaveTakeGrades({ waveVersion: wave, dryRun: true })).toBe(2);
    expect(await engine.listWaveAppliedTakeIds(wave)).toEqual([ids[0], ids[1]]);
    expect(await engine.unapplyWaveTakeGrades({ waveVersion: wave, dryRun: false })).toBe(2);
    expect(await engine.listWaveAppliedTakeIds(wave)).toEqual([]);
    expect(await engine.unapplyWaveTakeGrades({ waveVersion: wave, dryRun: false })).toBe(0);
    expect(await engine.listWaveAppliedTakeIds('v-smoke-unapply-other-wave')).toEqual([ids[2]]);
  },
// end smoke: unapplyWaveTakeGrades
