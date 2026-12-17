/**
 * Subagent transcript + tool-execution persistence (peeled from subagent.ts).
 *
 * One module owns every read/write of `subagent_messages` and
 * `subagent_tool_executions` used by the subagent handler's loops and the
 * crash-replay reconciliation. JSONB discipline throughout: values are
 * pre-serialized to a JSON string and bound through `$N::text::jsonb` — never
 * JSON.stringify into a bare `::jsonb` cast (#2339 class; PGLite hides it).
 */

import type { BrainEngine } from '../../engine.ts';
import type { ContentBlock, SubagentResult } from '../types.ts';
import { UnrecoverableError } from '../types.ts';
import { putPageRejection } from '../tools/put-page-result.ts';

export interface PersistedMessage {
  message_idx: number;
  role: 'user' | 'assistant';
  content_blocks: ContentBlock[];
  tokens_in: number | null;
  tokens_out: number | null;
  tokens_cache_read: number | null;
  tokens_cache_create: number | null;
  model: string | null;
}

export interface PersistedToolExec {
  message_idx: number;
  /** D11 stable ordinal (per-turn tool-call position). NULL on legacy rows. */
  ordinal: number | null;
  tool_use_id: string;
  tool_name: string;
  input: unknown;
  status: 'pending' | 'complete' | 'failed';
  output: unknown;
  error: string | null;
}

export interface PersistToolExecPendingResult {
  /** True iff this call atomically inserted the pending row and owns the claim. */
  claimed: boolean;
  /** When `claimed` is false, the row currently occupying this slot (if visible). */
  existing?: PersistedToolExec;
}

export interface PersistToolExecFailedResult {
  /** True iff this call recorded or updated the failure row. */
  applied: boolean;
  /** Authoritative status of the row in the ledger after this call. */
  status: 'pending' | 'complete' | 'failed';
  /** Committed output when the row had already settled complete (`applied === false`). */
  output: unknown;
  /** Recorded error when `status === 'failed'`. */
  error: string | null;
  /** `tool_use_id` owning the authoritative row. */
  tool_use_id: string;
}

export interface PriorToolV2Row {
  stableKey: string;
  message_idx: number;
  ordinal: number | null;
  tool_name: string;
  status: 'pending' | 'complete' | 'failed';
  output: unknown;
  error: string | null;
}

function parseJsonbColumn(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function parseToolExecRow(r: Record<string, unknown>): PersistedToolExec {
  return {
    message_idx: r.message_idx as number,
    ordinal: (r.ordinal as number | null) ?? null,
    tool_use_id: r.tool_use_id as string,
    tool_name: r.tool_name as string,
    input: parseJsonbColumn(r.input),
    status: r.status as 'pending' | 'complete' | 'failed',
    output: r.output == null ? null : parseJsonbColumn(r.output),
    error: (r.error as string) ?? null,
  };
}

async function readToolExecSlot(
  engine: BrainEngine,
  jobId: number,
  messageIdx: number,
  ordinal: number,
  toolUseId: string,
): Promise<PersistedToolExec | undefined> {
  const rows = await loadPriorTools(engine, jobId);
  const stamped = rows.find(r => r.message_idx === messageIdx && r.ordinal === ordinal);
  if (stamped) return stamped;
  return rows.find(r => r.message_idx === messageIdx && r.ordinal === null && r.tool_use_id === toolUseId);
}

/**
 * Load prior tool executions keyed by a stable key.
 *
 *   - v2 rows: gbrain_tool_use_id is the stable key (set at first observation
 *     by onToolCallStart).
 *   - v1 legacy rows: D5 shim synthesizes a stable key from
 *     (job_id, message_idx, ordinal-position-by-array-index, tool_name).
 *
 * Both forms resolve to the same Map<stableKey, outcome> the gateway loop
 * consults during replay.
 */
export async function loadPriorToolsV2(engine: BrainEngine, jobId: number): Promise<PriorToolV2Row[]> {
  const rows = await engine.executeRaw<Record<string, unknown>>(
    `SELECT message_idx, tool_use_id, tool_name, ordinal, gbrain_tool_use_id::text AS gbrain_tool_use_id,
            status, output, error
       FROM subagent_tool_executions
      WHERE job_id = $1
      ORDER BY message_idx, COALESCE(ordinal, 0), id`,
    [jobId],
  );
  return rows.map(r => {
    const gbrainId = r.gbrain_tool_use_id as string | null;
    const stableKey = gbrainId
      ? gbrainId
      // D5 legacy shim: derive a stable key from (job, msg_idx, tool_name, tool_use_id).
      // Pre-v81 rows don't have ordinal; the provider tool_use_id is stable
      // within a single Anthropic turn so it's safe as a fallback hash input.
      : `legacy:${jobId}:${r.message_idx}:${r.tool_use_id}:${r.tool_name}`;
    return {
      stableKey,
      message_idx: r.message_idx as number,
      ordinal: (r.ordinal as number | null) ?? null,
      tool_name: r.tool_name as string,
      status: r.status as 'pending' | 'complete' | 'failed',
      output: r.output == null ? null : parseJsonbColumn(r.output),
      error: (r.error as string | null) ?? null,
    };
  });
}

export async function loadPriorMessages(engine: BrainEngine, jobId: number): Promise<PersistedMessage[]> {
  const rows = await engine.executeRaw<Record<string, unknown>>(
    `SELECT message_idx, role, content_blocks, tokens_in, tokens_out,
            tokens_cache_read, tokens_cache_create, model
       FROM subagent_messages
      WHERE job_id = $1
      ORDER BY message_idx ASC`,
    [jobId],
  );
  return rows.map(r => ({
    message_idx: r.message_idx as number,
    role: r.role as 'user' | 'assistant',
    content_blocks: (typeof r.content_blocks === 'string'
      ? JSON.parse(r.content_blocks as string)
      : r.content_blocks) as ContentBlock[],
    tokens_in: (r.tokens_in as number) ?? null,
    tokens_out: (r.tokens_out as number) ?? null,
    tokens_cache_read: (r.tokens_cache_read as number) ?? null,
    tokens_cache_create: (r.tokens_cache_create as number) ?? null,
    model: (r.model as string) ?? null,
  }));
}

export async function loadPriorTools(engine: BrainEngine, jobId: number): Promise<PersistedToolExec[]> {
  const rows = await engine.executeRaw<Record<string, unknown>>(
    `SELECT message_idx, ordinal, tool_use_id, tool_name, input, status, output, error
       FROM subagent_tool_executions
      WHERE job_id = $1
      ORDER BY message_idx, COALESCE(ordinal, 0), id`,
    [jobId],
  );
  return rows.map(parseToolExecRow);
}

export async function persistMessage(engine: BrainEngine, jobId: number, msg: PersistedMessage): Promise<void> {
  await engine.executeRaw(
    `INSERT INTO subagent_messages (job_id, message_idx, role, content_blocks,
        tokens_in, tokens_out, tokens_cache_read, tokens_cache_create, model)
     VALUES ($1, $2, $3, $4::text::jsonb, $5, $6, $7, $8, $9)
     ON CONFLICT (job_id, message_idx) DO NOTHING`,
    [
      jobId,
      msg.message_idx,
      msg.role,
      JSON.stringify(msg.content_blocks),
      msg.tokens_in,
      msg.tokens_out,
      msg.tokens_cache_read,
      msg.tokens_cache_create,
      msg.model,
    ],
  );
}

export async function persistToolExecPending(
  engine: BrainEngine,
  jobId: number,
  messageIdx: number,
  /** 0-based tool_use block position within the turn — the D11 ordinal. */
  ordinal: number,
  toolUseId: string,
  toolName: string,
  input: unknown,
): Promise<PersistToolExecPendingResult> {
  // Serialize to a JSON string, then bind through $5::text::jsonb. The value is
  // ALWAYS a string here (pre-serialized input, or JSON.stringify) — binding a
  // string to a bare $5::jsonb double-encodes it into a jsonb scalar string under
  // postgres.js .unsafe() (#2339 class; PGLite hides it). The ::text cast makes
  // the text→jsonb parse produce a real jsonb object.
  const jsonStr = typeof input === 'string' ? input : JSON.stringify(input);
  // Two guards replace the former job-wide ON CONFLICT (job_id, tool_use_id)
  // DO NOTHING (that constraint was dropped in migration v131, #4155 — raw
  // provider ids may repeat across turns):
  //   1. NOT EXISTS, restricted to LEGACY ordinal=NULL rows, preserves the
  //      DO NOTHING semantics against rows that predate ordinal stamping
  //      (they never trip a conflict target). Stamped rows are governed by
  //      guard 2 alone, so two distinct same-turn calls that share a raw id
  //      each keep their own row.
  //   2. ON CONFLICT on the stable-id constraint (job_id, message_idx,
  //      ordinal) is the constraint-backed backstop for the residual race —
  //      a lease bounds honest workers to one owner per job, but an expired
  //      job can be reclaimed while a partitioned old worker still writes.
  // RETURNING id exposes atomic ownership (#12092): only the caller whose
  // insert landed owns the fresh pending claim.
  const inserted = await engine.executeRaw<{ id: number }>(
    `INSERT INTO subagent_tool_executions (job_id, message_idx, tool_use_id, tool_name, input, status, ordinal)
     SELECT $1, $2, $3, $4, $5::text::jsonb, 'pending', $6
      WHERE NOT EXISTS (
        SELECT 1 FROM subagent_tool_executions
         WHERE job_id = $1 AND message_idx = $2 AND tool_use_id = $3
           AND ordinal IS NULL
      )
     ON CONFLICT (job_id, message_idx, ordinal) DO NOTHING
     RETURNING id`,
    [jobId, messageIdx, toolUseId, toolName, jsonStr, ordinal],
  );
  if (inserted.length > 0) {
    return { claimed: true };
  }
  const existing = await readToolExecSlot(engine, jobId, messageIdx, ordinal, toolUseId);
  return { claimed: false, ...(existing ? { existing } : {}) };
}

export async function persistToolExecComplete(
  engine: BrainEngine,
  jobId: number,
  messageIdx: number,
  /** 0-based tool_use block position within the turn — the D11 ordinal. */
  ordinal: number,
  toolUseId: string,
  output: unknown,
): Promise<void> {
  // Scoped by message_idx: raw provider tool_use_ids may repeat across turns
  // (#4155), so (job_id, tool_use_id) alone could also update a sibling
  // turn's row. Targets exactly ONE row: the call's own ordinal first, then a
  // legacy ordinal=NULL row — never an already-COMPLETE row (the ordinal IS
  // NULL disjunct would otherwise let a legacy settled sibling's output be
  // silently overwritten), and never a same-id SIBLING at another ordinal: a
  // call's own row is always reachable via its ordinal (persistToolExecPending
  // stamps the same value) or via the legacy NULL, so a broader status-based
  // disjunct could only ever capture a sibling's row. Outer status <> 'complete'
  // guarantees Postgres Read Committed EPQ rechecks after a concurrent lock wait.
  await engine.executeRaw(
    `UPDATE subagent_tool_executions
        SET status = 'complete', output = $4::text::jsonb, ended_at = now()
      WHERE id = (
        SELECT id FROM subagent_tool_executions
         WHERE job_id = $1 AND message_idx = $2 AND tool_use_id = $3
           AND (ordinal = $5 OR ordinal IS NULL)
           AND status <> 'complete'
         ORDER BY CASE WHEN ordinal = $5 THEN 0 ELSE 1 END, id
         LIMIT 1
      )
        AND status <> 'complete'`,
    [jobId, messageIdx, toolUseId, typeof output === 'string' ? output : JSON.stringify(output), ordinal],
  );
}

/**
 * #4217 — structural write accounting. A subagent job's status used to reflect
 * only "the agent turn finished"; 22 consecutive jobs once reported
 * `completed` while every put_page failed (embedding-dimension mismatch) and
 * the dream cycle silently produced nothing for 9 hours.
 *
 * Counts are derived from the job's own tool-execution ledger and merged into
 * the result for EVERY subagent job. Predicate discipline (OV-2): `attempted`
 * counts settled rows only — complete + failed; pending rows (crash-orphaned
 * dispatches that never settled) count toward NEITHER side.
 *
 * When the submitter set `require_writes` (dream synthesize / patterns
 * fan-out — jobs whose entire purpose is writing pages), zero successes
 * throws UnrecoverableError: retrying is provably futile (the
 * replay path short-circuits to the persisted terminal turn and can never
 * re-run the failed tools), so the job routes straight to dead and the
 * idempotency key releases for the next cycle. The one exception is a
 * legitimate zero-write answer (`isLegitimateZeroWrite`): dead-lettering it
 * released the key and withheld the cooldown, so every cycle re-paid for the
 * same input (#5590, #5540).
 *
 * `scopeToolUseIdPrefix` narrows the ledger scan (the oneshot runner scopes to
 * its own invocation's rows so a prior invocation's outcome can't distort the
 * verdict); agentic jobs scan job-wide.
 */
export async function finalizeWriteAccounting(
  engine: BrainEngine,
  jobId: number,
  result: SubagentResult,
  opts: { requireWrites: boolean; allowCleanZeroWrites?: boolean; scopeToolUseIdPrefix?: string },
): Promise<SubagentResult> {
  let rows: Array<{ status: string; error: string | null; output: unknown }>;
  try {
    rows = await engine.executeRaw<{ status: string; error: string | null; output: unknown }>(
      opts.scopeToolUseIdPrefix
        ? `SELECT status, error, output FROM subagent_tool_executions
            WHERE job_id = $1 AND tool_name = 'brain_put_page' AND tool_use_id LIKE $2`
        : `SELECT status, error, output FROM subagent_tool_executions
            WHERE job_id = $1 AND tool_name = 'brain_put_page'`,
      opts.scopeToolUseIdPrefix ? [jobId, `${opts.scopeToolUseIdPrefix}%`] : [jobId],
    );
  } catch (e) {
    if (opts.requireWrites) {
      // Fail CLOSED for write-required jobs: returning the result unchanged
      // here would complete an all-writes-failed job on the exact pool
      // failure this accounting exists to survive. The rethrow is retryable
      // — replay short-circuits the model call and re-runs this read on a
      // healthy pool; exhausted attempts dead-letter, which releases the
      // idempotency key so the next nightly re-synthesizes.
      throw e instanceof Error ? e : new Error(String(e));
    }
    // Open-ended agent jobs keep fail-open: accounting is supplemental
    // there, and a transient read error must not crash a finished job.
    process.stderr.write(`[subagent] write accounting read failed for job ${jobId}: ${e instanceof Error ? e.message : String(e)}\n`);
    return result;
  }
  const settled = rows.filter(r => r.status === 'complete' || r.status === 'failed').map(row => {
    const rejection = row.status === 'complete' ? putPageRejection(row.output) : null;
    return rejection ? { ...row, status: 'failed', error: rejection } : row;
  });
  const written = settled.filter(r => r.status === 'complete').length;
  const failed = settled.filter(r => r.status === 'failed').length;
  const attempted = written + failed;
  const accounted: SubagentResult = {
    ...result,
    pages_attempted: attempted,
    pages_written: written,
    pages_failed: failed,
  };
  if (opts.requireWrites && attempted > 0 && written === 0) {
    const firstError = settled.find(r => r.status === 'failed' && r.error)?.error ?? 'unknown write error';
    throw new UnrecoverableError(
      `all ${failed} put_page write(s) failed — job produced zero pages (first error: ${firstError})`,
    );
  }
  if (opts.requireWrites && attempted === 0 && !(await isLegitimateZeroWrite(engine, jobId, result, opts))) {
    throw new UnrecoverableError(
      result.stop_reason === 'end_turn'
        ? 'job produced zero required put_page writes — a clean model finish does not satisfy require_writes'
        : `job produced zero put_page writes and did not finish cleanly (stop_reason: ${result.stop_reason}) — not a legitimate skip`,
    );
  }
  return accounted;
}

/**
 * A zero-attempt, clean (`end_turn`) finish is a legitimate answer in exactly
 * two shapes: the oneshot model's explicit skip contract
 * (`{"pages":[],"skipped":true}`), or — when the submitter opted in with
 * `allow_clean_zero_writes` — a run whose ledger holds at least one completed
 * tool execution, proving the child examined evidence before naming nothing.
 * A prose-only finish, a dirty stop, or a run whose only tools failed stays a
 * real failure. The ledger read throws on error, failing the job closed.
 */
async function isLegitimateZeroWrite(
  engine: BrainEngine,
  jobId: number,
  result: SubagentResult,
  opts: { allowCleanZeroWrites?: boolean; scopeToolUseIdPrefix?: string },
): Promise<boolean> {
  if (result.stop_reason !== 'end_turn') return false;
  if (result.synth_mode_used === 'oneshot' && result.oneshot_skipped === true) return true;
  if (!opts.allowCleanZeroWrites) return false;
  const completed = await engine.executeRaw<{ id: number }>(
    opts.scopeToolUseIdPrefix
      ? `SELECT id FROM subagent_tool_executions
          WHERE job_id = $1 AND status = 'complete' AND tool_use_id LIKE $2 LIMIT 1`
      : `SELECT id FROM subagent_tool_executions
          WHERE job_id = $1 AND status = 'complete' LIMIT 1`,
    opts.scopeToolUseIdPrefix ? [jobId, `${opts.scopeToolUseIdPrefix}%`] : [jobId],
  );
  return completed.length > 0;
}

export async function persistToolExecFailed(
  engine: BrainEngine,
  jobId: number,
  messageIdx: number,
  /** 0-based tool_use block position within the turn — the D11 ordinal. */
  ordinal: number,
  toolUseId: string,
  toolName: string,
  input: unknown,
  error: string,
): Promise<PersistToolExecFailedResult> {
  // INSERT-or-UPDATE to failed — covers both "no pending row yet" (tool
  // rejected upfront) and "pending row exists" (tool threw mid-execute).
  // UPDATE-then-INSERT replaces the former ON CONFLICT (job_id, tool_use_id)
  // upsert (that job-wide unique was dropped in migration v131, #4155).
  // The UPDATE targets exactly ONE row (own ordinal first, then legacy
  // ordinal=NULL) and NEVER a row that already settled complete — outer
  // status <> 'complete' ensures Postgres Read Committed EPQ rechecks after
  // waiting on a concurrent completion lock. The INSERT leg carries the
  // stable-id ON CONFLICT backstop predicated on the same tool_use_id and a
  // non-complete row. Returning the authoritative row status (#12094) prevents
  // stale callers from publishing a contradictory error into subagent_messages
  // or written_refs after another worker already settled complete.
  const updated = await engine.executeRaw<{ id: number }>(
    `UPDATE subagent_tool_executions
        SET status = 'failed', error = $4, ended_at = now()
      WHERE id = (
        SELECT id FROM subagent_tool_executions
         WHERE job_id = $1 AND message_idx = $2 AND tool_use_id = $3
           AND (ordinal = $5 OR ordinal IS NULL)
           AND status <> 'complete'
         ORDER BY CASE WHEN ordinal = $5 THEN 0 ELSE 1 END, id
         LIMIT 1
      )
        AND status <> 'complete'
      RETURNING id`,
    [jobId, messageIdx, toolUseId, error, ordinal],
  );
  if (updated.length > 0) {
    return { applied: true, status: 'failed', output: null, error, tool_use_id: toolUseId };
  }
  const upserted = await engine.executeRaw<{ id: number }>(
    `INSERT INTO subagent_tool_executions (job_id, message_idx, tool_use_id, tool_name, input, status, error, ended_at, ordinal)
     VALUES ($1, $2, $3, $4, $5::text::jsonb, 'failed', $6, now(), $7)
     ON CONFLICT (job_id, message_idx, ordinal) DO UPDATE
       SET status = 'failed', error = EXCLUDED.error, ended_at = now()
       WHERE subagent_tool_executions.tool_use_id = EXCLUDED.tool_use_id
         AND subagent_tool_executions.status <> 'complete'
     RETURNING id`,
    [jobId, messageIdx, toolUseId, toolName, typeof input === 'string' ? input : JSON.stringify(input), error, ordinal],
  );
  if (upserted.length > 0) {
    return { applied: true, status: 'failed', output: null, error, tool_use_id: toolUseId };
  }
  const existing = await readToolExecSlot(engine, jobId, messageIdx, ordinal, toolUseId);
  if (existing) {
    return {
      applied: false,
      status: existing.status,
      output: existing.output,
      error: existing.error,
      tool_use_id: existing.tool_use_id,
    };
  }
  return { applied: false, status: 'failed', output: null, error, tool_use_id: toolUseId };
}
