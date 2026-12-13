// Temporary timing probe for the round 2 CHECKPOINT. Not committed; the gates script copies it in
// and deletes it after the run.
import { describe } from 'bun:test';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());

describe('tmp getPage timing', () => {
  parityTest('getPage timing on float-heavy frontmatter', { methods: ['putPage', 'getPage'] }, async (engine, backend) => {
    const frontmatter = {
      price: 1.5, wide: 29149138723805094000, fraction: 123456789.12345679,
      nested: [0.1, 2.75, 1e21], max: Number.MAX_VALUE, note: 'frontmatter heavy café',
    };
    await engine.putPage('notes/timing', { type: 'note', title: 'Timing', compiled_truth: 't', timeline: '', frontmatter });
    for (let i = 0; i < 300; i++) await engine.getPage('notes/timing');
    const samples: number[] = [];
    for (let s = 0; s < 7; s++) {
      const start = performance.now();
      for (let i = 0; i < 1000; i++) await engine.getPage('notes/timing');
      samples.push(+(performance.now() - start).toFixed(2));
    }
    const sorted = [...samples].sort((a, b) => a - b);
    console.log(`TIMING ${String(backend)} getPage x1000 samples_ms=${JSON.stringify(samples)} median_ms=${sorted[3]}`);
    return 'ok';
  });
});
