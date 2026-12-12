/**
 * The head-blocker probe in src/core/engine-sql/head-blocker.ts is written out in full, so the engines do not load the
 * write journal (its imports reach most of the codebase). It copies text the journal builds from shared fragments.
 *
 * 1. Protects: the probe the engines run names the same claimable test, earlier-head list, released-deferred probe,
 *    sync-kind test and backoff test the journal's claim uses.
 * 2. Fails when: someone changes one of those fragments and the probe keeps running the old text, so it names a
 *    different blocker than the claim actually hits.
 * 3. Existing coverage: the head-blocker tests check behaviour on today's text; none compares the written-out copy
 *    with the fragments, and a changed fragment can keep those tests green.
 * 4. Production seam: none.
 */
import { describe, expect, test } from 'bun:test';
import { foregroundPriorityText } from '../src/core/engine-sql/persistence-claims.ts';
import { renderFragment } from '../src/core/engine-sql/fragment.ts';
import { headBlockerRowsFragment, recoveringHeadFragment } from '../src/core/engine-sql/head-blocker.ts';
import { BACKOFF_ELAPSED } from '../src/core/persistence/transient-retry.ts';
import { claimableWriteSql, EARLIER_DEFERRED, EARLIER_HEAD, SYNC_KIND } from '../src/core/persistence/journal.ts';

describe('written-out write-journal statements', () => {
  test('the head-blocker probe copies the journal\'s claimable test, earlier-head, sync-kind and backoff fragments', () => {
    const recovery = (a: string) => `jsonb_build_object('request_id',${a}.request_id::text,'state',${a}.state,'blocked_reason',${a}.blocked_reason,
  'slug',${a}.slug,'version',${a}.recovery->>'version','path',${a}.recovery->>'path','before',${a}.recovery->>'beforeHash','after',${a}.recovery->>'afterHash',
  'files',(SELECT jsonb_agg(jsonb_build_object('path',f->>'path','before',f->>'beforeHash','after',f->>'afterHash'))
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${a}.recovery->'files')='array' THEN ${a}.recovery->'files' ELSE '[]'::jsonb END) f))`;
    const ref = (a: string) => `jsonb_build_object('request_id',${a}.request_id::text,'state',${a}.state,'claim_phase',${a}.claim_phase,
  'execution_token',${a}.execution_token::text,'claim_lapsed',COALESCE(${a}.claim_expires_at<now(),false),'publication_started',COALESCE(${a}.publication_started,false),
  'recovery',${a}.recovery IS NOT NULL,'principal_kind',${a}.principal_kind,'principal_id',${a}.principal_id)`;
    for (const value of [true, false, null]) {
      const priority = foregroundPriorityText(value);
      const rendered = renderFragment(headBlockerRowsFragment(value, 'host', ['id']));
      expect(rendered.text).toBe(`SELECT r.id::text AS id, r.request_id::text AS request_id, r.worktree_id::text AS worktree_id, w.owner_host_id::text AS owner_host_id, w.state AS worktree_state,
      CASE WHEN NOT ${BACKOFF_ELAPSED('r')} THEN r.next_attempt_at END AS backoff_until,
      (${claimableWriteSql(priority)}) AS claimable,
      (SELECT jsonb_build_object('id',f.id::text,'state',f.state) FROM persistence_worktree_refreshes f
        WHERE f.worktree_id=r.worktree_id AND f.state IN ('fenced','merged','recovery_required') LIMIT 1) AS fence,
      (SELECT jsonb_agg(jsonb_build_object('id',e.id::text,'request_id',(SELECT q.request_id::text FROM persistence_requests q WHERE q.id=e.request_id),'error_code',e.error_code,'slug',e.recovery->>'slug','path',e.recovery->>'path',
        'before',e.recovery->>'beforeHash','after',e.recovery->>'afterHash','version',e.recovery->'version') ORDER BY e.id) FROM persistence_effects e WHERE e.worktree_id=r.worktree_id AND e.recovery IS NOT NULL) AS effect_recovery,
      (SELECT array_agg(m.id::text) FROM persistence_effects m WHERE m.worktree_id=r.worktree_id AND m.kind='withdrawal-mirror' AND m.state IN ('queued','running')
        AND (NOT (m.data ? 'targets') OR m.data->'targets' @> jsonb_build_array(jsonb_build_object('slug',r.slug)))) AS mirrors,
      (SELECT jsonb_agg(${recovery('b')} ORDER BY b.sequence) FROM persistence_requests b WHERE b.worktree_id=r.worktree_id AND b.recovery IS NOT NULL) AS request_recovery,
      (SELECT jsonb_agg(${ref('e')} ORDER BY e.sequence) FROM persistence_requests e
        WHERE ((r.worktree_id IS NOT NULL AND e.worktree_id=r.worktree_id) OR (r.worktree_id IS NULL AND e.worktree_id IS NULL AND e.source_incarnation=r.source_incarnation))
        AND (${EARLIER_HEAD('e', 'r', priority, "'{}'::text[]")} OR ${EARLIER_DEFERRED('e', 'r')})) AS earlier,
      (SELECT jsonb_agg(${ref('a')} ORDER BY a.sequence) FROM persistence_requests a WHERE (${priority}) AND ${SYNC_KIND('r')}
        AND a.worktree_id=r.worktree_id AND a.sequence>r.sequence AND a.state IN ('running','recovering') AND NOT ${SYNC_KIND('a')}) AS ahead
    FROM persistence_requests r LEFT JOIN persistence_worktrees w ON w.id=r.worktree_id
    WHERE r.id=ANY($3::uuid[]) AND r.state='queued'`);
      expect(rendered.params).toEqual(['host', [], ['id']]);
    }
    const head = renderFragment(recoveringHeadFragment('id'));
    expect(head.text).toBe(`SELECT ${recovery('r')} AS ref, w.owner_host_id::text AS owner_host_id
    FROM persistence_requests r JOIN persistence_worktrees w ON w.id=r.worktree_id WHERE r.id=$1::uuid AND r.recovery IS NOT NULL`);
    expect(head.params).toEqual(['id']);
  });
});
