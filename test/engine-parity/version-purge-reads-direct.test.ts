/** Contract: versions retain reason stamps above an id fence and purge body reads retain source and cursor fences. */
import { expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { settleRejectionExact } from '../helpers/parity-rejections.ts';
const { parityTest } = parityArms(testBackends());
parityTest('version reason stamps affect only versions above the named page fence', {
  methods: ['readLatestVersionId', 'stampVersionChangeReason', 'createVersion', 'getVersions', 'putPage', 'getPage'],
}, async engine => {
  expect(await engine.readLatestVersionId(999999)).toBeNull();
  await engine.putPage('notes/version', { type: 'note', title: 'Fixture', compiled_truth: 'claim fixture', frontmatter: {} });
  const page = (await engine.getPage('notes/version'))!;
  const a = await engine.createVersion('notes/version');
  const b = await engine.createVersion('notes/version');
  expect(await engine.readLatestVersionId(page.id)).toBe(b.id);
  expect(await engine.stampVersionChangeReason({ pageId: page.id, afterVersionId: a.id, reason: 'fixture reason' })).toBe(1);
  expect(await engine.stampVersionChangeReason({ pageId: 999999, afterVersionId: 0, reason: 'missing' })).toBe(0);
  const versions = await engine.getVersions('notes/version');
  expect(versions[0].replaced_because).toBe('fixture reason');
  expect(versions[1].replaced_because).toBeNull();
  return versions.map(v => ({ reason: v.replaced_because }));
});
parityTest('purge body reads select page ids or claim matches while retaining source and cursor fences', {
  methods: ['listPurgeVersionBodies', 'createVersion', 'putPage', 'getPage'],
}, async (engine, backend) => {
  await createSource(engine, backend, 'other');
  for (const sourceId of ['default','other']) {
    await engine.putPage('notes/version', { type: 'note', title: 'Fixture', compiled_truth: 'claim fixture', timeline: '', frontmatter: {} }, { sourceId });
    await engine.createVersion('notes/version', { sourceId });
  }
  const page = (await engine.getPage('notes/version'))!;
  const query = { sourceId: 'default', pageIds: [] as number[], after: 0, needle: 'claim fixture', escaped: 'claim fixture' };
  const rows = await engine.listPurgeVersionBodies(query);
  expect(rows.length).toBe(1); expect(rows[0].compiled_truth).toBe('claim fixture');
  expect(await engine.listPurgeVersionBodies({ ...query, after: rows[0].id })).toEqual([]);
  expect(await engine.listPurgeVersionBodies({ ...query, sourceId: 'missing' })).toEqual([]);
  expect((await engine.listPurgeVersionBodies({ ...query, needle: 'absent', escaped: 'absent', pageIds: [page.id] })).length).toBe(1);
  return rows.map(({ id, ...body }) => body);
});

// A NUL byte in a bound text parameter: Postgres refuses it with 22021 and its own message (no member name), before it reads a
// row, so a source no page belongs to is refused too, and the source, the needle and the escaped claim are bound in that order.
const NUL_REFUSAL = { code: '22021', message: 'invalid byte sequence for encoding "UTF8": 0x00' };
const nulOutcome = async (run: () => Promise<unknown>) => {
  const out = await settleRejectionExact(run);
  return 'value' in out ? { value: out.value } : { code: out.code, message: out.message };
};
parityTest('purge body reads refuse a NUL in the source, the needle or the escaped claim with 22021, also for a source no page belongs to', {
  methods: ['listPurgeVersionBodies', 'createVersion', 'putPage'],
}, async engine => {
  await engine.putPage('notes/version', { type: 'note', title: 'Fixture', compiled_truth: 'claim fixture', timeline: '', frontmatter: {} });
  await engine.createVersion('notes/version');
  const query = { sourceId: 'default', pageIds: [] as number[], after: 0, needle: 'claim fixture', escaped: 'claim fixture' };
  const N = '\u0000';
  const view = {
    source: await nulOutcome(() => engine.listPurgeVersionBodies({ ...query, sourceId: 'def' + N })),
    sourceNoPage: await nulOutcome(() => engine.listPurgeVersionBodies({ ...query, sourceId: 'missing' + N })),
    needle: await nulOutcome(() => engine.listPurgeVersionBodies({ ...query, needle: 'claim' + N })),
    needleMissingSource: await nulOutcome(() => engine.listPurgeVersionBodies({ ...query, sourceId: 'missing', needle: 'claim' + N })),
    escaped: await nulOutcome(() => engine.listPurgeVersionBodies({ ...query, escaped: 'claim' + N })),
    escapedMissingSource: await nulOutcome(() => engine.listPurgeVersionBodies({ ...query, sourceId: 'missing', escaped: N })),
    all: await nulOutcome(() => engine.listPurgeVersionBodies({ ...query, sourceId: N, needle: N, escaped: N })),
  };
  expect(view).toEqual({
    source: NUL_REFUSAL, sourceNoPage: NUL_REFUSAL, needle: NUL_REFUSAL, needleMissingSource: NUL_REFUSAL,
    escaped: NUL_REFUSAL, escapedMissingSource: NUL_REFUSAL, all: NUL_REFUSAL,
  });
  return view;
});
