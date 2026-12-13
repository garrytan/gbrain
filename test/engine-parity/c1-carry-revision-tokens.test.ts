/** Revision identities compare by a consistent mapping, never independent field masks. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const strict = async <T>(fn: () => Promise<T>): Promise<T> => fn().catch(error => { throw new Error(error.message, { cause: error }); });

parityTest('revision tokens preserve equality, stable reads, canonical transitions and stale-write refusal', {
  methods: ['putPage', 'readPageSnapshot', 'sealChunks'],
}, async engine => {
  const slug = 'notes/revision-example';
  const input = { type: 'note', title: 'Revision example', compiled_truth: 'First canonical body.', timeline: '', frontmatter: {} };
  await engine.putPage(slug, input);
  const read = () => strict(() => engine.readPageSnapshot(slug, { sourceId: 'default' }));
  const first = (await read())!;
  await engine.sealChunks(slug, [], { sourceId: 'default', expectedRevision: first.revision });
  const sealed = (await read())!;
  const tokens = (snap: typeof sealed) => [snap.page.knowledge_revision, snap.page.text_projection_revision, snap.revision];
  const initial = tokens(sealed);
  for (const token of initial) expect(token).toMatch(UUID4);
  expect(initial[1]).toBe(initial[0]); expect(initial[2]).toBe(initial[0]);
  expect(tokens((await read())!)).toEqual(initial);
  await engine.putPage(slug, { ...input, compiled_truth: 'Second canonical body.' }, { expectedRevision: sealed.revision });
  const edited = (await read())!;
  expect(edited.page.knowledge_revision).toMatch(UUID4);
  expect(edited.revision).toMatch(UUID4);
  expect(edited.revision).not.toBe(sealed.revision);
  expect(edited.page.text_projection_revision).toBeNull();
  expect(edited.revision).toBe(edited.page.knowledge_revision!);
  await engine.sealChunks(slug, [], { sourceId: 'default', expectedRevision: edited.revision });
  const final = tokens((await read())!);
  for (const token of final) expect(token).toMatch(UUID4);
  const mapping = new Map<string | null | undefined, string>([[initial[0], 'initial'], [final[0], 'edited']]);
  const normalized = (values: typeof final) => values.map(value => mapping.get(value) ?? 'unmapped');
  expect(normalized(initial)).toEqual(['initial', 'initial', 'initial']);
  expect(normalized(final)).toEqual(['edited', 'edited', 'edited']);
  expect(normalized([final[0], initial[0], final[2]])).not.toEqual(normalized(final));
  let code: string | undefined;
  try { await engine.putPage(slug, { ...input, compiled_truth: 'Stale body.' }, { expectedRevision: sealed.revision }); }
  catch (error) { code = (error as { code?: string }).code; }
  expect(code).toBe('revision_conflict');
  expect(tokens((await read())!)).toEqual(final);
  return { initial: normalized(initial), unsealed: [edited.revision === edited.page.knowledge_revision, edited.page.text_projection_revision], final: normalized(final), code };
});
