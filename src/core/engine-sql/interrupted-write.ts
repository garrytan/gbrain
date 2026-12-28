/**
 * Which writes may go ahead of a write that waits to be tried again.
 *
 * A write whose statement the database keeps ending (a statement timeout) is tried up to six times with a growing pause in
 * between (persistence/transient-retry.ts). Without this rule every later save on its root waited for all of that, the pauses
 * included. During a pause, a save of one other page goes ahead; afterwards the write is first again, so it is never starved.
 *
 * Only writes whose whole effect is one page that the request names take part, and the paused one must change a page that
 * already exists: a save that links to a page still being created keeps its place behind it. Sync rows, grouped writes and
 * writes that can change other pages keep the order they were accepted in.
 */
const ONE_PAGE_WRITES = "('put_page','edit_page','append_page','capture','add_timeline_entry','delete_page','restore_page','revert_version')";
const onePageWrite = (row: string) => `${row}.operation IN ${ONE_PAGE_WRITES} AND ${row}.slug IS NOT NULL
  AND NOT COALESCE(${row}.intent->>'kind','') LIKE 'managed_%' AND NOT ${row}.intent ?| ARRAY['group','lane','page_batch','renameFrom']`;

/** Queued request `r` may be claimed while `earlier`, accepted before it on the same root, waits out its pause. */
export const passesInterruptedWriteSql = (earlier: string, r: string) => `(${earlier}.state='queued' AND ${earlier}.transient_interruptions>0 AND COALESCE(${earlier}.next_attempt_at>now(),false)
  AND ${earlier}.page_id IS NOT NULL AND ${onePageWrite(earlier)} AND ${onePageWrite(r)}
  AND ${earlier}.recovery IS NULL AND ${r}.recovery IS NULL
  AND NOT (${earlier}.source_id=${r}.source_id AND (${earlier}.slug=${r}.slug OR COALESCE(${earlier}.page_id=${r}.page_id,false))))`;

/** Save `passing` was accepted after `r`, went ahead of it during its pause and still runs on their root. */
export const passingWriteSql = (passing: string, r: string) => `(${r}.transient_interruptions>0 AND ${onePageWrite(r)}
        AND ${passing}.sequence>${r}.sequence AND ${passing}.state IN ('running','recovering') AND ${onePageWrite(passing)}
        AND ((${r}.worktree_id IS NOT NULL AND ${passing}.worktree_id=${r}.worktree_id)
          OR (${r}.worktree_id IS NULL AND ${passing}.worktree_id IS NULL AND ${passing}.source_incarnation=${r}.source_incarnation)))`;

/** `r` waits for a save that went ahead of it, so a root still has one write at a time. */
export const waitsForPassingWriteSql = (r: string) => `(${r}.transient_interruptions>0 AND EXISTS (SELECT 1 FROM persistence_requests passing WHERE ${passingWriteSql('passing', r)}))`;
