/**
 * Effect statements that moved into engine-sql and still carry text the persistence layer builds.
 *
 * 1. Protects: the claim read (CLAIMABLE_EFFECT_SQL), the no-op embedding settle's candidate read and the effect settle
 *    statements are written out in engine-sql, so each must stay equal to what the persistence builders produce: the dead
 *    owner term (`DEAD_OWNER_EFFECT_SQL`), the refresh fence term (`refreshFenceClear`) and the protocol predicate.
 * 2. Fails when: one of those builders changes and the engine-sql text does not follow, so the Postgres, PGLite and Rust
 *    claim paths would stop agreeing on which effect is claimable or settleable.
 * 3. Existing coverage: test/engine-parity/effect-settle-direct.test.ts runs the statements; it cannot see a builder
 *    that changed in a way no fixture row exercises.
 * 4. Seam: none. The statements are compared as text.
 */
import { describe, expect, test } from 'bun:test';
import { CLAIMABLE_EFFECT_SQL } from '../src/core/engine-sql/persistence-effect-scans.ts';
import { ADVANCE_EFFECT_SQL, PARK_EFFECT_SQL, REQUEUE_EFFECT_SQL, RETRY_BUSY_EFFECT_SQL, RETRY_EFFECT_SQL } from '../src/core/engine-sql/persistence-effect-worker.ts';
import { readNoopEmbeddingCandidates } from '../src/core/engine-sql/persistence-embedding-noop-settle.ts';
import { DEAD_OWNER_EFFECT_SQL } from '../src/core/persistence/effect-journal.ts';
import { PERSISTENCE_PROTOCOL_PREDICATE } from '../src/core/persistence/protocol.ts';
import { refreshFenceClear } from '../src/core/persistence/worktree-refresh-schema.ts';

describe('effect statements keep the text the persistence builders produce', () => {
  test('the claim read is the builders text with the host and dead owners as $1 and $2', () => {
    expect(CLAIMABLE_EFFECT_SQL).toContain(`e.state='queued' OR e.state='running' AND e.claim_expires_at<now() OR ${DEAD_OWNER_EFFECT_SQL('e', '$2')}) AND e.next_attempt_at<=now()`);
    expect(CLAIMABLE_EFFECT_SQL).toContain(`(e.worktree_id IS NULL OR ${refreshFenceClear('e')})`);
  });

  test('the no-op settle candidate read carries the refresh fence term of its alias', async () => {
    let text = '';
    await readNoopEmbeddingCandidates({ executeRaw: async (sql: string) => { text = sql; return []; } } as never,
      { hostId: '00000000-0000-4000-8000-000000000001', signature: 'sig', expectedModel: null, column: 'embedding', window: ['1'], pageIds: [1] });
    expect(text).toContain(refreshFenceClear('e'));
  });

  test('every effect settle statement runs under the protocol predicate', () => {
    for (const sql of [ADVANCE_EFFECT_SQL, RETRY_EFFECT_SQL, RETRY_BUSY_EFFECT_SQL, REQUEUE_EFFECT_SQL, PARK_EFFECT_SQL]) expect(sql).toContain(PERSISTENCE_PROTOCOL_PREDICATE);
  });
});
