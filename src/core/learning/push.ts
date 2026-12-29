/**
 * Nightly learning PR 2: the one line the owner's agent gets at session start when the learned note holds items it
 * has not shown yet: through the serve's context pack (Claude Code and Codex session start) and OpenClaw's core lane.
 * Count only, never item text, so the line says nothing about what was learned. It counts the items `learned` would
 * list: a withdrawn fact, a closed promise and a deleted page leave the count. learning.note.push false turns it off.
 * The agent then asks the owner and calls learned, which reads at the caller's own scope.
 */
import { readSwitch } from '../config-switches.ts';
import type { BrainEngine } from '../engine.ts';
import { hasCapability } from '../engine-capabilities.ts';
import { projectionEligibleSql } from '../eligibility/sql.ts';
import { QUESTION_KINDS, learningTablePresent } from './kinds.ts';
import { LEARNED_WINDOW_DAYS } from './read.ts';

export const LEARNING_PUSH_KEY = 'learning.note.push';

export interface LearnedPush { text: string; run_id: string; count: number; questions: number }

const list = (values: readonly string[]) => values.map(v => `'${v}'`).join(', ');
const liveFact = (alias: string) => `${alias}.expired_at IS NULL AND (${alias}.valid_until IS NULL OR ${alias}.valid_until > now())
  AND ${projectionEligibleSql('facts', alias, undefined)}`;

/** Unseen pending items of the last seven days in one source whose target is still live, with the newest run that recorded one; null when there are none or the line is off. */
export async function learnedPushLine(engine: BrainEngine, sourceId: string, now: Date = new Date()): Promise<LearnedPush | null> {
  if (!hasCapability(engine, 'raw_sql')) return null;
  if (!await readSwitch(engine, LEARNING_PUSH_KEY, true)) return null;
  if (!await learningTablePresent(engine)) return null;
  const params = [sourceId, new Date(now.getTime() - LEARNED_WINDOW_DAYS * 86_400_000).toISOString()];
  const [waiting] = await engine.executeRaw(
    `SELECT 1 FROM learning_items WHERE source_id = $1 AND state = 'pending' AND shown_at IS NULL AND created_at >= $2::timestamptz LIMIT 1`, params);
  if (!waiting) return null;
  const [row] = await engine.executeRaw<{ n: number | string; q: number | string; run_id: string | null }>(
    `WITH li AS MATERIALIZED (SELECT * FROM learning_items li WHERE li.source_id = $1 AND li.state = 'pending'
        AND li.shown_at IS NULL AND li.created_at >= $2::timestamptz)
     SELECT count(*)::int AS n, count(*) FILTER (WHERE li.kind IN (${list(QUESTION_KINDS)}))::int AS q,
            (array_agg(li.run_id::text ORDER BY li.created_at DESC, li.id DESC))[1] AS run_id
       FROM li
      WHERE CASE li.kind
        WHEN 'fact_added' THEN EXISTS (SELECT 1 FROM facts f WHERE f.id = li.target_id AND ${liveFact('f')})
        WHEN 'you_wrote' THEN EXISTS (SELECT 1 FROM facts f WHERE f.id = li.target_id AND ${liveFact('f')})
        WHEN 'conflict_found' THEN EXISTS (SELECT 1 FROM decide_proposals d
          JOIN facts n ON n.id = d.new_fact_id AND n.source_id = d.source_id
          JOIN facts o ON o.id = d.old_fact_id AND o.source_id = d.source_id
          WHERE d.id = li.target_id AND d.status = 'pending' AND ${liveFact('n')} AND ${liveFact('o')})
        WHEN 'promise_found' THEN EXISTS (SELECT 1 FROM open_loops l WHERE l.id = li.target_id AND l.status = 'open'
          AND (l.page_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages lp WHERE lp.source_id = l.source_id AND lp.slug = l.page_slug AND lp.deleted_at IS NOT NULL)))
        WHEN 'page_filled' THEN EXISTS (SELECT 1 FROM page_versions v JOIN pages p ON p.id = v.page_id WHERE v.id = li.target_id AND p.deleted_at IS NULL)
        WHEN 'duplicate_to_confirm' THEN TRUE
        ELSE FALSE END`,
    params, { jitOff: true });
  const count = Number(row?.n ?? 0);
  if (!count || !row?.run_id) return null;
  const questions = Number(row.q ?? 0);
  const things = count === 1 ? '1 thing' : `${count} things`;
  return {
    count, questions, run_id: row.run_id,
    text: `[gbrain] Nightly learning: the brain has ${things} to show the user${questions ? ` (${questions} need a yes or no)` : ''}. ` +
      `Say "I learned ${things} since we last talked; want them?" and, if they say yes, call the learned tool.`,
  };
}
