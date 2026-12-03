/**
 * GST-3216 owner-flip detection reads through typed BrainEngine members, never executeRaw.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: listSourceOwnerRecords, activeDerivedOwnerEntities and sourceSpeakerOwnerStamp take their rows from
 *    listSourceOwnerRecordRows, listActiveDerivedOwnerEntities and listSourceBoundMemberIds, so an engine without
 *    executeRaw (the Rust engine refuses it) answers like one with it.
 *  - Regression: the three reads were executeRaw statements, so the owner_identity check warned "health is unknown" on a Rust brain.
 *  - Why existing coverage misses it: test/doctor-owner-identity.test.ts runs on the SQL engines, where executeRaw works.
 *  - Seam: the three functions with a mock engine whose executeRaw throws.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { activeDerivedOwnerEntities, listSourceOwnerRecords, OWNER_ENTITY_RECORD_OP } from '../src/core/identity/owner-entity-record.ts';
import { sourceSpeakerOwnerStamp } from '../src/core/identity/speaker-owner.ts';

function mock(members: Record<string, unknown>): BrainEngine {
  const engine = {
    async executeRaw() { throw new Error('executeRaw is not available on this engine'); },
    async readAccessMembers() { return []; },
    async getConfig() { return null; },
    ...members,
  };
  return engine as unknown as BrainEngine;
}

describe('owner-flip reads through typed members', () => {
  test('listSourceOwnerRecords parses the rows the engine lists for the owner-entity op', async () => {
    const asked: unknown[][] = [];
    const entry = { source_id: 'alpha', source_incarnation: '7', member: 'owner-example', entity_slug: 'people/alice-example', basis: 'member_page' as const, recorded_at: 'x' };
    const engine = mock({
      async listSourceOwnerRecordRows(...args: unknown[]) {
        asked.push(args);
        return [
          { source_id: 'alpha', source_incarnation: '7', completed_keys: [entry, { ...entry, source_incarnation: '6' }, 'junk'] },
          { source_id: 'beta', source_incarnation: '1', completed_keys: null },
        ];
      },
    });
    const all = await listSourceOwnerRecords(engine);
    await listSourceOwnerRecords(engine, 'alpha');
    expect(asked).toEqual([[OWNER_ENTITY_RECORD_OP, null], [OWNER_ENTITY_RECORD_OP, 'alpha']]);
    expect(all).toEqual([
      { source_id: 'alpha', source_incarnation: '7', entries: [entry] },
      { source_id: 'beta', source_incarnation: '1', entries: [] },
    ]);
  });

  test('activeDerivedOwnerEntities asks for the slugs, and for none when none are given', async () => {
    const asked: unknown[][] = [];
    const engine = mock({ async listActiveDerivedOwnerEntities(...args: unknown[]) { asked.push(args); return ['people/a']; } });
    expect(await activeDerivedOwnerEntities(engine, 'alpha', ['people/a', 'people/b'])).toEqual(['people/a']);
    expect(await activeDerivedOwnerEntities(engine, 'alpha', [])).toEqual([]);
    expect(asked).toEqual([['alpha', ['people/a', 'people/b']]]);
  });

  test('sourceSpeakerOwnerStamp reads the bound members through the engine', async () => {
    expect(await sourceSpeakerOwnerStamp(mock({ async listSourceBoundMemberIds() { return ['m1']; } }), 'alpha')).toEqual({ member: 'm1' });
    expect(await sourceSpeakerOwnerStamp(mock({ async listSourceBoundMemberIds() { return ['m1', 'm2']; } }), 'alpha')).toBeNull();
  });
});
