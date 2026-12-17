/**
 * listAwaitingMemoryProposals returns the oldest `limit` proposals; proposals that share a
 * created_at are taken in primary-key order.
 * Fails when: the query orders by created_at alone and LIMIT keeps whichever tied proposals
 * the scan reaches first.
 * Seams: none (production entry points). PGLite always, Postgres when DATABASE_URL
 * is set (test/postgres-unit-arms.txt lane).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';

import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const WHO = Array.from({ length: 40 }, (_, i) => `agent-${String((i * 17) % 40).padStart(2, '0')}`);
const SORTED = [...WHO].sort();

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`${backend}: awaiting memory proposals over tied created_at`, () => {
    let engine: BrainEngine; let close: () => Promise<void>;
    const listed = async (limit: number) => (await engine.listAwaitingMemoryProposals(limit)).map(row => String(row.principal_id));
    beforeAll(async () => {
      ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl));
      for (const who of WHO) {
        await engine.executeRaw(`INSERT INTO memory_proposals (principal_kind, principal_id, request_id, system, external_id, member_id, source_id, source_incarnation, kind, operation, slug, payload_digest, authority, created_at, expires_at)
          VALUES ('oauth', $1, '00000000-0000-4000-8000-000000000001', 'example', $1, 'member', 'default', '00000000-0000-4000-8000-000000000002', 'timeline', 'add_timeline_entry', 'notes/a', 'digest', '{}'::jsonb, '2026-01-15T12:00:00Z', '2099-01-01T00:00:00Z')`, [who]);
      }
    }, 120_000);
    afterAll(async () => { await close(); });

    test('every limit is the head of the same order', async () => {
      for (const limit of [1, 7, 15, 40]) expect(await listed(limit)).toEqual(SORTED.slice(0, limit));
    });

    test('rows rewritten between two calls do not change the list', async () => {
      await engine.executeRaw(`UPDATE memory_proposals SET system = system WHERE principal_id = ANY($1::text[])`, [SORTED.slice(0, 8)]);
      expect(await listed(7)).toEqual(SORTED.slice(0, 7));
    });
  });
}
