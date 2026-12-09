import { describe, expect } from 'bun:test';
import type { PageInput } from '../../src/core/types.ts';
import { coverageRelevance } from '../../src/core/search/retrieval-coverage.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';

const { parityTest } = parityArms(testBackends());
const ALL = { all: true, types: [], patterns: [], pageIds: [], exactTopPageId: null, imageArm: false };
const page = (title: string): PageInput => ({ type: 'note', title, compiled_truth: `${title} body`, timeline: '' });

describe('engine parity: retrieval coverage', () => {
  parityTest(
    'countPendingProjectionPages reports a pending page in scope',
    { methods: ['putPage', 'countPendingProjectionPages'] },
    async engine => {
      await engine.putPage('notes/widget', page('Widget'));
      const pending = await engine.countPendingProjectionPages({}, ALL);
      expect(pending).toEqual({ total: 1, could_affect: 1, capped: false, could_affect_images: 0 });
      return pending;
    },
  );

  parityTest(
    'countEmbeddingHeldPages reports no held embedding budget on a fresh page',
    { methods: ['putPage', 'countEmbeddingHeldPages'] },
    async engine => {
      await engine.putPage('notes/widget', page('Widget'));
      const held = await engine.countEmbeddingHeldPages({}, ALL);
      expect(held).toEqual({ total: 0, could_affect: 0, capped: false });
      return held;
    },
  );

  parityTest(
    'projectionRebuildProgress is null without an activation rebuild',
    { methods: ['putPage', 'projectionRebuildProgress'] },
    async engine => {
      await engine.putPage('notes/widget', page('Widget'));
      const progress = await engine.projectionRebuildProgress({});
      expect(progress).toBeNull();
      return progress;
    },
  );

  parityTest(
    'readProjectionReadiness marks a page awaiting its text projection',
    { methods: ['putPage', 'readProjectionReadiness'] },
    async engine => {
      await engine.putPage('notes/widget', page('Widget'));
      const readiness = await engine.readProjectionReadiness({});
      expect(readiness).toEqual({ pending: true, by_design: false });
      return readiness;
    },
  );

  parityTest(
    'readProjectionReadinessGeneration advances after a page write',
    { methods: ['putPage', 'readProjectionReadinessGeneration'] },
    async engine => withEnv({ GBRAIN_PROJECTION_READINESS_CACHE: undefined }, async () => {
      const before = await engine.readProjectionReadinessGeneration();
      await engine.putPage('notes/widget', page('Widget'));
      const after = await engine.readProjectionReadinessGeneration();
      expect({ before: typeof before, changed: before !== after }).toEqual({ before: 'string', changed: true });
      return { before: typeof before, changed: before !== after };
    }),
  );

  parityTest(
    'coverage relevance keeps whole query words',
    { methods: ['putPage', 'countPendingProjectionPages'] },
    async engine => {
      await engine.putPage('notes/widget-plan', page('Widget plan'));
      const relevance = coverageRelevance([{ type: 'note' }], 'widget', undefined, new Set());
      const pending = await engine.countPendingProjectionPages({}, relevance);
      expect(pending?.could_affect).toBe(1);
      return pending;
    },
  );
});
