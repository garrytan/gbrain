import { describe, expect } from 'bun:test';
import type { TakeNudgeFilter } from '../../src/core/engine-sql/takes-reads.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

describe('engine parity: populated take nudges', () => {
  parityTest(
    'listTakeNudges preserves populated source, filter, row and insertion-order semantics',
    { methods: ['insertTakeNudge', 'listTakeNudges'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'nudge-side');
      const inputs = [
        { sourceId: 'default', takeId: 41, nudgePattern: 'first', firedAt: '2026-12-03T00:00:00.000Z', channel: 'stderr', waveVersion: 'wave-a' },
        { sourceId: 'default', takeId: 42, nudgePattern: 'second', firedAt: '2026-12-02T00:00:00.000Z', channel: 'stdout', waveVersion: 'wave-b' },
        { sourceId: 'nudge-side', takeId: 41, nudgePattern: 'other', firedAt: '2026-12-01T00:00:00.000Z', channel: 'stderr', waveVersion: 'wave-a' },
      ];
      const ids: number[] = [];
      for (const input of inputs) ids.push(await engine.insertTakeNudge(input));
      const rows = await engine.listTakeNudges({ sourceId: 'default' });
      expect(rows.map(r => r.id)).toEqual(ids.slice(0, 2));
      const values = rows.map(({ id, ...r }) => r);
      expect(values).toEqual(inputs.slice(0, 2).map(n => ({
        source_id: n.sourceId, take_id: n.takeId, proposal_id: null, nudge_pattern: n.nudgePattern,
        fired_at: n.firedAt, channel: n.channel, wave_version: n.waveVersion,
      })));
      const filters = [
        { takeId: 41 }, { nudgePattern: 'second' }, { waveVersion: 'wave-a' },
        { takeId: 42, nudgePattern: 'second', waveVersion: 'wave-b' },
      ];
      const filtered: string[][] = [];
      for (const filter of filters) {
        filtered.push((await engine.listTakeNudges({ sourceId: 'default', ...filter })).map(r => r.nudge_pattern));
      }
      expect(filtered).toEqual([['first'], ['second'], ['first'], ['second']]);
      const side = await engine.listTakeNudges({ sourceId: 'nudge-side' });
      expect(side.map(r => r.id)).toEqual([ids[2]!]);
      expect(side.map(r => r.nudge_pattern)).toEqual(['other']);
      expect(await engine.listTakeNudges({ sourceId: 'not-stored' })).toEqual([]);
      return { values, filtered, side: side.map(({ id, ...r }) => r) };
    },
  );

  parityTest(
    'listTakeNudges explicit null source cannot match rows in a populated store',
    { methods: ['insertTakeNudge', 'listTakeNudges'] },
    async (engine) => {
      const id = await engine.insertTakeNudge({
        sourceId: 'default', takeId: 91, nudgePattern: 'positive-control',
        firedAt: '2026-12-01T00:00:00.000Z',
      });
      expect((await engine.listTakeNudges({ sourceId: 'default' })).map(r => r.id)).toEqual([id]);
      // Deliberate runtime-invalid input: SQL equality against NULL matches no row.
      const result = await engine.listTakeNudges({ sourceId: null } as unknown as TakeNudgeFilter);
      expect(result).toEqual([]);
      expect(await engine.listTakeNudges({} as TakeNudgeFilter)).toEqual([]);
      expect(await engine.listTakeNudges({ sourceId: undefined } as unknown as TakeNudgeFilter)).toEqual([]);
      expect((await engine.listTakeNudges({ sourceId: 'default' })).map(r => r.id)).toEqual([id]);
      return result;
    },
  );
});
