/** Source chunker stamps must persist independently on populated sources on every engine. */
import { expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

parityTest('source chunker stamps replace a value without changing another source or creating a missing source', {
  methods: ['readSourceChunkerVersion', 'setSourceChunkerVersion'],
}, async (engine, backend) => {
  await createSource(engine, backend, 'chunk-a');
  await createSource(engine, backend, 'chunk-b');
  expect(await engine.readSourceChunkerVersion('chunk-a')).toBeNull();
  await engine.setSourceChunkerVersion('chunk-a', 'chunker-one');
  await engine.setSourceChunkerVersion('chunk-b', 'chunker-other');
  expect(await engine.readSourceChunkerVersion('chunk-a')).toBe('chunker-one');
  await engine.setSourceChunkerVersion('chunk-a', 'chunker-two');
  await engine.setSourceChunkerVersion('missing-source', 'must-not-create');
  const result = {
    a: await engine.readSourceChunkerVersion('chunk-a'),
    b: await engine.readSourceChunkerVersion('chunk-b'),
    missing: await engine.readSourceChunkerVersion('missing-source'),
    default: await engine.readSourceChunkerVersion('default'),
  };
  expect(result).toEqual({ a: 'chunker-two', b: 'chunker-other', missing: null, default: null });
  return result;
});
