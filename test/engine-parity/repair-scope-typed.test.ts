/** The common repair scope reads the brain identity and active source ids through typed members on every engine. */
import { expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { resolveRepairScope } from '../../src/core/repair/core.ts';

const { parityTest } = parityArms(testBackends());

parityTest('repair scope uses the brain identity and active source members, excludes archived sources, and rejects an archived --source', {
  methods: ['readPersistenceBrainId', 'listActiveSourceIds', 'archiveSource'],
}, async (engine, backend) => {
  await createSource(engine, backend, 'z-work');
  await createSource(engine, backend, 'a-work');
  await createSource(engine, backend, 'archived');
  await engine.archiveSource('archived', 24);

  const scope = await resolveRepairScope(engine);
  expect(scope.brain_id).toMatch(/^[0-9a-f-]{36}$/);
  expect(scope.source_ids).toEqual(['a-work', 'default', 'z-work']);
  expect(await resolveRepairScope(engine, 'a-work')).toMatchObject({ source_ids: ['a-work'] });
  await expect(resolveRepairScope(engine, 'archived')).rejects.toMatchObject({ code: 'invalid_params' });

  return { brain_id: 'uuid', source_ids: scope.source_ids };
});
