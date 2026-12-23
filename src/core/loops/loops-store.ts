/**
 * loops-store — SQL accessors for the open_loops + loop_suppressions tables.
 *
 * Three accessors (`upsertOpenLoop`, `listOpenLoops`, `closeOpenLoop`) call the
 * engine's typed open-loop members (SQL once in engine-sql/open-loops.ts for
 * PGLite and Postgres, native in the Rust store; the fourth member,
 * `readEntityOpenLoops`, serves the entity card). The rest (dedup and thread
 * lookups, staleness, suppressions) is shared SQL over engine.executeRaw with
 * IDENTICAL text on both engines (a Rust brain does not serve raw SQL).
 *
 * JSONB discipline: evidence binds through `$N::text::jsonb` (the sanctioned
 * positional pattern) — never a bare `::jsonb` cast over JSON.stringify.
 *
 * Loops CLOSE by state transition, never delete: reply-driven auto-close
 * flips status to 'done' and stamps closed_by, keeping the audit trail.
 */

import type { BrainEngine } from '../engine.ts';
import { throwIfRequestAborted } from '../request-signal.ts';

export type LoopType =
  | 'commitment_owed_by_me'
  | 'commitment_owed_to_me'
  | 'unanswered_inbound'
  | 'unanswered_outbound'
  | 'decision_pending';

export type LoopStatus = 'open' | 'done' | 'dropped' | 'stale';
export type LoopDetector = 'deterministic_thread' | 'llm_extract' | 'manual';

export interface LoopEvidence {
  message_id?: string;
  page_slug?: string;
  quote?: string;
  /** The other person's name as the mail gave it, kept when the loop has neither a page nor an address. */
  name?: string;
  /** Its own last element, set by `setLoopOwnerOnly`: remote readers don't get the loop. A new extraction writes the evidence anew. */
  owner_only?: true;
}

const OWNER_ONLY_EVIDENCE = JSON.stringify([{ owner_only: true } satisfies LoopEvidence]);

/** Loop `alias` is shown to the owner only. */
export const ownerOnlyLoopSql = (alias: string): string => `COALESCE(${alias}.evidence @> '${OWNER_ONLY_EVIDENCE}'::jsonb, false)`;

export const isOwnerOnlyLoop = (loop: Pick<OpenLoopRow, 'evidence'>): boolean => loop.evidence.some(entry => entry.owner_only === true);

/** What loop `alias` says and rests on; another extraction or a hide changes it. */
export const loopRevisionSql = (alias: string): string => `md5(${alias}.summary||${alias}.evidence::text)`;

/** Hides a loop from remote readers, or shows it to them again; null when there is no such loop (at `revision`, when given), else whether it changed. */
export async function setLoopOwnerOnly(engine: BrainEngine, id: number, ownerOnly: boolean, revision: string | null = null): Promise<boolean | null> {
  const [row] = await engine.executeRaw<{ changed: boolean }>(
    `WITH prior AS (SELECT id, ${ownerOnlyLoopSql('l')} AS hidden FROM open_loops l WHERE id = $1 AND ($4::text IS NULL OR ${loopRevisionSql('l')} = $4) FOR UPDATE)
     UPDATE open_loops l SET evidence = CASE
         WHEN prior.hidden = $2 THEN l.evidence
         WHEN $2 THEN (CASE WHEN jsonb_typeof(l.evidence) = 'array' THEN l.evidence ELSE '[]'::jsonb END) || $3::text::jsonb
         ELSE (SELECT COALESCE(jsonb_agg(e.entry ORDER BY e.n), '[]'::jsonb) FROM jsonb_array_elements(l.evidence) WITH ORDINALITY AS e(entry, n)
                WHERE NOT e.entry @> '{"owner_only": true}'::jsonb) END,
       updated_at = now()
      FROM prior WHERE l.id = prior.id RETURNING prior.hidden <> $2 AS changed`, [id, ownerOnly, OWNER_ONLY_EVIDENCE, revision]);
  return row ? row.changed : null;
}

export interface OpenLoopUpsert {
  sourceId: string;
  dedupKey: string;
  loopType: LoopType;
  counterpartySlug?: string | null;
  /**
   * Source of the page `counterpartySlug` names (#5504). Omitted or null
   * means the loop's own source, which is how every reader treats a NULL
   * column (rows written before v236).
   */
  counterpartySourceId?: string | null;
  counterpartyEmail?: string | null;
  summary: string;
  evidence: LoopEvidence[];
  threadId?: string | null;
  pageSlug?: string | null;
  dueAt?: string | null;
  detector: LoopDetector;
  confidence?: number;
  factId?: number | null;
  /** Loop activity time (newest evidence message), ISO. Defaults to now(). */
  lastActivityAt?: string | null;
  /**
   * When the obligation began (the oldest unanswered message), ISO. Defaults
   * to now(). An open row keeps the earlier of its stored and the incoming
   * value; a reopened row takes the incoming one.
   */
  openedAt?: string | null;
}

export interface OpenLoopRow {
  id: number;
  source_id: string;
  dedup_key: string;
  loop_type: LoopType;
  counterparty_slug: string | null;
  /** Source of the counterparty page; NULL on pre-v236 rows (read as `source_id`). */
  counterparty_source_id: string | null;
  counterparty_email: string | null;
  summary: string;
  evidence: LoopEvidence[];
  thread_id: string | null;
  page_slug: string | null;
  due_at: string | null;
  status: LoopStatus;
  detector: LoopDetector;
  confidence: number;
  fact_id: number | null;
  opened_at: string;
  last_activity_at: string;
  closed_at: string | null;
  closed_by: string | null;
}

/** Engines return timestamptz as a JS Date (PGLite, postgres.js default) —
 *  normalize to the ISO strings OpenLoopRow declares, or every downstream
 *  `.slice(0, 10)` on due_at/last_activity_at crashes at runtime. */
function toIsoOrNull(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'string') return v;
  return String(v);
}

function normalizeRow(r: Record<string, unknown>): OpenLoopRow {
  const ev = r.evidence;
  return {
    ...(r as unknown as OpenLoopRow),
    // postgres.js returns BIGSERIAL/BIGINT as STRINGS ("1") while PGLite
    // returns numbers — without coercion, id equality (`loops show <id>`,
    // close-by-id checks) silently fails on real Postgres only.
    id: Number(r.id),
    counterparty_source_id: typeof r.counterparty_source_id === 'string' ? r.counterparty_source_id : null,
    fact_id: r.fact_id === null || r.fact_id === undefined ? null : Number(r.fact_id),
    confidence: Number(r.confidence ?? 1),
    evidence:
      typeof ev === 'string'
        ? (JSON.parse(ev) as LoopEvidence[])
        : Array.isArray(ev)
          ? (ev as LoopEvidence[])
          : [],
    due_at: toIsoOrNull(r.due_at),
    opened_at: toIsoOrNull(r.opened_at) ?? new Date(0).toISOString(),
    last_activity_at: toIsoOrNull(r.last_activity_at) ?? new Date(0).toISOString(),
    closed_at: toIsoOrNull(r.closed_at),
  };
}

type LoopPerson = Pick<OpenLoopRow, 'counterparty_slug' | 'counterparty_source_id' | 'counterparty_email'>;

/**
 * The upsert keeps an old page or address when none is given, so a mail that names someone else by only one of them, or
 * by a bare name, would leave two people on one loop. Here the person is replaced as a whole (#13293).
 */
async function upsertForPerson(tx: BrainEngine, loop: OpenLoopUpsert): Promise<{ id: number; created: boolean; applied: boolean }> {
  const [before] = await tx.executeRaw<LoopPerson>(
    `SELECT counterparty_slug, counterparty_source_id, counterparty_email FROM open_loops WHERE source_id = $1 AND dedup_key = $2 FOR UPDATE`, [loop.sourceId, loop.dedupKey]);
  const result = await tx.upsertOpenLoop(loop);
  if (!before || !result.applied) return result;
  const { counterpartyEmail: email = null, counterpartySlug: slug = null, counterpartySourceId = null } = loop;
  const same = email ? before.counterparty_email?.toLowerCase() === email.toLowerCase()
    : slug !== null && before.counterparty_slug === slug && (before.counterparty_source_id ?? loop.sourceId) === (counterpartySourceId ?? loop.sourceId);
  if (!same) {
    await tx.executeRaw(`UPDATE open_loops SET counterparty_slug = $3, counterparty_source_id = $4, counterparty_email = $5 WHERE source_id = $1 AND dedup_key = $2`,
      [loop.sourceId, loop.dedupKey, slug, slug ? counterpartySourceId : null, email]);
  }
  return result;
}

export async function upsertOpenLoop(
  engine: BrainEngine,
  loop: OpenLoopUpsert,
): Promise<{ id: number; created: boolean; applied: boolean }> {
  // The statement and its manual-close guard live in engine-sql/open-loops.ts. Master ran it through executeRaw, which
  // refuses a request that was already cancelled; the member does not, so the check stays here.
  throwIfRequestAborted();
  const namesSomeone = loop.counterpartyEmail || loop.counterpartySlug || loop.evidence.some((e) => e.name);
  if (namesSomeone && !(loop.counterpartyEmail && loop.counterpartySlug)) return engine.transaction((tx) => upsertForPerson(tx, loop));
  return engine.upsertOpenLoop(loop);
}

/** Close one loop by id (scoped to its source). Returns the row, or null. */
export async function closeOpenLoop(
  engine: BrainEngine,
  sourceId: string | null,
  id: number,
  status: Exclude<LoopStatus, 'open'>,
  closedBy: string,
): Promise<OpenLoopRow | null> {
  throwIfRequestAborted();
  const row = await engine.closeOpenLoop(sourceId, id, status, closedBy);
  return row ? normalizeRow(row) : null;
}

/**
 * Close every open thread-detector loop for a thread (reply auto-close). A
 * loop an unmute queued for re-check closes the same way: the thread's turn
 * flipped, so the owner answered it.
 */
async function runThreadLoopSql<T extends Record<string, unknown>>(
  engine: BrainEngine,
  sql: string,
  params: unknown[],
): Promise<T[]> {
  return engine.executeRaw<T>(sql, params);
}

async function runThreadLoopUpdate(
  engine: BrainEngine,
  sql: string,
  params: unknown[],
): Promise<number> {
  const rows = await runThreadLoopSql<{ id: number }>(engine, sql, params);
  return rows.length;
}

export async function closeThreadLoops(
  engine: BrainEngine,
  sourceId: string,
  threadId: string,
  closedBy: string,
  only?: LoopType[],
  opts?: {
    status?: 'done' | 'dropped';
    includeMuteRecheck?: boolean;
    rewindActivityForReopen?: boolean;
    detectors?: Array<'deterministic_thread' | 'llm_extract'>;
  },
): Promise<number> {
  const status = opts?.status ?? 'done';
  const includeMuteRecheck = opts?.includeMuteRecheck ?? true;
  const rewind = opts?.rewindActivityForReopen ?? false;
  const detectors = (opts?.detectors && opts.detectors.length > 0 ? opts.detectors : ['deterministic_thread']).join(',');
  const statusPredicate = includeMuteRecheck
    ? `(status = 'open' OR closed_by = '${MUTE_RECHECK}')`
    : `status = 'open'`;
  return runThreadLoopUpdate(
    engine,
    `UPDATE open_loops
       SET status = $5,
           closed_at = now(),
           closed_by = $1,
           last_activity_at = CASE WHEN $6::boolean THEN last_activity_at - interval '1 millisecond' ELSE last_activity_at END,
           updated_at = now()
     WHERE source_id = $2 AND thread_id = $3
       AND ${statusPredicate}
       AND detector = ANY(string_to_array($7, ','))
       AND ($4::text IS NULL OR loop_type = ANY(string_to_array($4, ',')))
     RETURNING id`,
    [
      closedBy,
      sourceId,
      threadId,
      only && only.length > 0 ? only.join(',') : null,
      status,
      rewind,
      detectors,
    ],
  );
}

/**
 * Drop open automatic thread loops (`deterministic_thread` and `llm_extract`,
 * leaving `manual` rows untouched) and settle any pending mute re-check when a
 * fetched Gmail thread no longer renders or holds only excluded messages.
 */
export async function dropExcludedThreadLoops(
  engine: BrainEngine,
  sourceId: string,
  threadId: string,
  opts?: { settleMuteRecheck?: boolean },
): Promise<number> {
  const dropped = await closeThreadLoops(engine, sourceId, threadId, 'excluded_thread', undefined, {
    status: 'dropped',
    includeMuteRecheck: false,
    rewindActivityForReopen: true,
    detectors: ['deterministic_thread', 'llm_extract'],
  });
  if (opts?.settleMuteRecheck ?? true) {
    await settleMuteRecheck(engine, sourceId, threadId);
  }
  return dropped;
}

/**
 * Rewind `last_activity_at` on a `reply_detected` auto-closed deterministic loop
 * via the unique `(source_id, dedup_key)` index so `upsertOpenLoop` can reopen
 * an invalidated auto-closure (e.g. a discarded draft or trashed reply) without
 * touching manual closes or mutes.
 */
export async function rewindReplyClosedThreadLoop(
  engine: BrainEngine,
  sourceId: string,
  threadId: string,
  loopType: LoopType,
  incomingActivityIso: string,
): Promise<number> {
  return runThreadLoopUpdate(
    engine,
    `UPDATE open_loops
       SET last_activity_at = LEAST(last_activity_at, $3::timestamptz) - interval '1 millisecond',
           updated_at = now()
     WHERE source_id = $1
       AND dedup_key = $2
       AND (
         (status = 'done' AND closed_by = 'reply_detected')
         OR (status = 'dropped' AND closed_by = 'excluded_thread')
         OR (status = 'open' AND last_activity_at > $3::timestamptz)
       )
       AND detector = 'deterministic_thread'
     RETURNING id`,
    [sourceId, `thread:${threadId}:${loopType}`, incomingActivityIso],
  );
}

/**
 * Drop open deterministic thread loops whose sole evidence message is no longer
 * among the thread's visible messages (e.g. a pre-fix unsent DRAFT or a trashed/
 * discarded follow-up on a multi-message thread where remaining messages are
 * FYI/non-substantive). Preserves loops whose type is still desired/held or
 * whose evidence message remains visible, and rewinds `last_activity_at` by 1ms
 * so untrash/restore still reopens cleanly.
 */
export async function dropOrphanedEvidenceThreadLoops(
  engine: BrainEngine,
  sourceId: string,
  threadId: string,
  visibleMessageIds: string[],
  keepLoopTypes: LoopType[],
): Promise<number> {
  return runThreadLoopUpdate(
    engine,
    `UPDATE open_loops
        SET status = 'dropped',
            closed_at = now(),
            closed_by = 'excluded_thread',
            last_activity_at = last_activity_at - interval '1 millisecond',
            updated_at = now()
      WHERE source_id = $1
        AND thread_id = $2
        AND status = 'open'
        AND detector = 'deterministic_thread'
        AND ($3::text IS NULL OR NOT (loop_type = ANY(string_to_array($3, ','))))
        AND jsonb_typeof(evidence) = 'array'
        AND evidence->0->>'message_id' IS NOT NULL
        AND NOT (evidence->0->>'message_id' = ANY($4::text[]))
      RETURNING id`,
    [sourceId, threadId, keepLoopTypes.length > 0 ? keepLoopTypes.join(',') : null, visibleMessageIds],
  );
}

function normalizeQuoteForMatch(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Reconcile open `llm_extract` loops whose `last_activity_at` exceeds the
 * thread's newest visible message timestamp (proving a newer message was
 * excluded or discarded): drops loops whose non-empty quote no longer appears
 * in the visible bodies (as `excluded_thread`) and clamps surviving loops'
 * `last_activity_at` to `newestVisibleIso` so future revision commits can
 * supersede them cleanly. Hits `open_loops_thread_idx` in O(log N).
 */
export async function reconcileStaleLlmThreadLoops(
  engine: BrainEngine,
  sourceId: string,
  threadId: string,
  newestVisibleIso: string,
  visibleBodies: string[] | (() => string[]),
): Promise<{ dropped: number; clamped: number }> {
  const rows = await runThreadLoopSql<{ id: number; quote: string | null; needs_clamp: boolean }>(
    engine,
    `SELECT id, evidence->0->>'quote' AS quote, (last_activity_at > $3::timestamptz) AS needs_clamp
      FROM open_loops
      WHERE source_id = $1 AND thread_id = $2 AND status = 'open'
        AND detector = 'llm_extract'`,
    [sourceId, threadId, newestVisibleIso],
  );
  if (rows.length === 0) return { dropped: 0, clamped: 0 };
  const bodies = typeof visibleBodies === 'function' ? visibleBodies() : visibleBodies;
  const haystack = normalizeQuoteForMatch(bodies.join('\n'));
  const toDrop: number[] = [];
  const toClamp: number[] = [];
  for (const r of rows) {
    const q = typeof r.quote === 'string' ? normalizeQuoteForMatch(r.quote) : '';
    if (q.length > 0 && !haystack.includes(q)) toDrop.push(Number(r.id));
    else if (r.needs_clamp) toClamp.push(Number(r.id));
  }
  let dropped = 0;
  let clamped = 0;
  if (toDrop.length > 0) {
    dropped = await runThreadLoopUpdate(
      engine,
      `UPDATE open_loops
          SET status = 'dropped',
              closed_at = now(),
              closed_by = 'excluded_thread',
              last_activity_at = last_activity_at - interval '1 millisecond',
              updated_at = now()
        WHERE source_id = $1 AND id = ANY($2::bigint[]) AND status = 'open'
        RETURNING id`,
      [sourceId, toDrop],
    );
  }
  if (toClamp.length > 0) {
    clamped = await runThreadLoopUpdate(
      engine,
      `UPDATE open_loops
          SET last_activity_at = LEAST(last_activity_at, $3::timestamptz),
              updated_at = now()
        WHERE source_id = $1 AND id = ANY($2::bigint[]) AND status = 'open'
        RETURNING id`,
      [sourceId, toClamp, newestVisibleIso],
    );
  }
  return { dropped, clamped };
}

/**
 * Reopen `excluded_thread`-dropped `llm_extract` loops when a previously
 * trashed/spammed thread is restored and the loop's verbatim quote reappears
 * in visible bodies (zero LLM cost, bypassing idempotency-key coalescing).
 */
/**
 * Repoint (or detach with `newSlug = null`) `open_loops.page_slug` before
 * deleting old/excluded email pages so `scrubPurgedSlugStores` never hard-
 * deletes manual loops, user-closed audit rows, or `excluded_thread`-dropped
 * `llm_extract` rows on unmanaged immediate deletes or managed 72h purges.
 */
export async function repointThreadLoopPageSlugs(
  engine: BrainEngine,
  sourceId: string,
  oldSlugs: string[],
  newSlug: string | null,
): Promise<number> {
  if (oldSlugs.length === 0) return 0;
  return runThreadLoopUpdate(
    engine,
    `UPDATE open_loops
        SET page_slug = $2,
            updated_at = now()
      WHERE source_id = $1
        AND page_slug = ANY($3::text[])
      RETURNING id`,
    [sourceId, newSlug, oldSlugs],
  );
}

export async function reopenExcludedLlmThreadLoops(
  engine: BrainEngine,
  sourceId: string,
  threadId: string,
  newestVisibleIso: string,
  visibleBodies: string[] | (() => string[]),
  suppressedSenders?: Set<string>,
  pageSlug?: string | null,
): Promise<{ reopened: number; remaining: number }> {
  const rows = await runThreadLoopSql<{ id: number; quote: string | null; counterparty_email: string | null }>(
    engine,
    `SELECT id, evidence->0->>'quote' AS quote, counterparty_email FROM open_loops
      WHERE source_id = $1 AND thread_id = $2
        AND status = 'dropped' AND closed_by = 'excluded_thread'
        AND detector = 'llm_extract'`,
    [sourceId, threadId],
  );
  if (rows.length === 0) return { reopened: 0, remaining: 0 };
  const bodies = typeof visibleBodies === 'function' ? visibleBodies() : visibleBodies;
  const haystack = normalizeQuoteForMatch(bodies.join('\n'));
  const toReopen: number[] = [];
  for (const r of rows) {
    if (r.counterparty_email && suppressedSenders?.has(r.counterparty_email.toLowerCase())) continue;
    const q = typeof r.quote === 'string' ? normalizeQuoteForMatch(r.quote) : '';
    if (q.length > 0 && haystack.includes(q)) toReopen.push(Number(r.id));
  }
  if (toReopen.length === 0) return { reopened: 0, remaining: rows.length };
  const reopened = await runThreadLoopUpdate(
    engine,
    `UPDATE open_loops
        SET status = 'open',
            closed_at = NULL,
            closed_by = NULL,
            page_slug = COALESCE($4, page_slug),
            last_activity_at = $3::timestamptz,
            updated_at = now()
      WHERE source_id = $1 AND id = ANY($2::bigint[])
        AND status = 'dropped' AND closed_by = 'excluded_thread'
      RETURNING id`,
    [sourceId, toReopen, newestVisibleIso, pageSlug ?? null],
  );
  return { reopened, remaining: Math.max(0, rows.length - reopened) };
}

export interface ListLoopsOpts {
  sourceIds?: string[];
  status?: LoopStatus;
  loopType?: LoopType;
  counterparty?: string;
  /**
   * With `counterparty`, the source the counterparty page lives in (#5504):
   * a slug match counts only when the loop's counterparty source (its own
   * source for a pre-v236 row) is this one. An email match is unaffected.
   */
  counterpartySourceId?: string;
  /**
   * Restrict the read to the loop with this primary key. It is ANDed with
   * every other filter, so the source scope above still bounds the result.
   */
  loopId?: number;
  limit?: number;
}

export async function listOpenLoops(
  engine: BrainEngine,
  opts: ListLoopsOpts = {},
): Promise<OpenLoopRow[]> {
  throwIfRequestAborted();
  const rows = await engine.listOpenLoops(opts);
  return rows.map(normalizeRow);
}

/**
 * Staleness pass (v1 close semantics for commitment loops): overdue by >14d,
 * or >90 days without activity — aligned with HALFLIFE_DAYS.commitment.
 */
export async function markStaleLoops(engine: BrainEngine, sourceId: string): Promise<number> {
  const rows = await engine.executeRaw<{ id: number }>(
    `UPDATE open_loops
       SET status = 'stale', closed_at = now(), closed_by = 'staleness', updated_at = now()
     WHERE source_id = $1 AND status = 'open' AND detector = 'llm_extract'
       AND (
         -- Overdue alone isn't stale: an actively-discussed commitment
         -- (fresh last_activity_at) must not ping-pong stale->open->stale
         -- against the upsert's reopen on every sweep.
         (due_at IS NOT NULL AND due_at < now() - interval '14 days'
            AND last_activity_at < now() - interval '14 days')
         OR last_activity_at < now() - interval '90 days'
       )
     RETURNING id`,
    [sourceId],
  );
  return rows.length;
}

// ── Suppressions (`gbrain loops mute`) ───────────────────────────────────────

/** #5012: `closed_by` of a reply-owed loop a mute closed (status `dropped`). */
export const MUTED = 'muted';
/** #5012: `closed_by` of a muted loop an unmute queued for re-check on the next Gmail sweep. */
export const MUTE_RECHECK = 'mute_recheck';
/** #5012: `closed_by` of a muted loop whose re-check found nothing owed, or that has no thread to re-check. */
export const UNMUTED = 'unmuted';

function suppressionMatch(kind: 'sender' | 'thread', param: string, alias = ''): string {
  return kind === 'sender' ? `${alias}counterparty_email = ${param}` : `lower(${alias}thread_id) = ${param}`;
}

/**
 * #5012: the reply-owed loops a sender or thread mute covers: open
 * `unanswered_inbound` loops (and ones still queued from an earlier unmute).
 * `apply` closes them as `dropped` / `muted`; otherwise they are only listed.
 */
export async function closeMutedLoops(
  engine: BrainEngine,
  sourceId: string,
  kind: 'sender' | 'thread',
  value: string,
  apply: boolean,
): Promise<number[]> {
  const where = `source_id = $1 AND loop_type = 'unanswered_inbound' AND ${suppressionMatch(kind, '$2')}
       AND (status = 'open' OR closed_by = '${MUTE_RECHECK}')`;
  const rows = apply
    ? await engine.executeRaw<{ id: number }>(
      `UPDATE open_loops SET status = 'dropped', closed_at = now(), closed_by = '${MUTED}', updated_at = now()
        WHERE ${where} RETURNING id`, [sourceId, value.toLowerCase()])
    : await engine.executeRaw<{ id: number }>(`SELECT id FROM open_loops WHERE ${where} ORDER BY id`, [sourceId, value.toLowerCase()]);
  return rows.map((r) => Number(r.id)).sort((a, b) => a - b);
}

/**
 * #5012: the loops an unmute hands back to detection: those this mute closed
 * that no remaining suppression still covers. Loops on a thread are queued
 * for re-check (`mute_recheck`): the next Gmail sweep re-fetches the thread
 * and reopens a loop only when nothing answered it since. A loop without a
 * thread cannot be re-checked and stays closed (`unmuted`). Manual closes are
 * never touched. Without `apply` the loops are only listed.
 */
export async function requeueMutedLoops(
  engine: BrainEngine,
  sourceId: string,
  kind: 'sender' | 'thread',
  value: string,
  apply: boolean,
): Promise<{ requeued: number[]; unverifiable: number[] }> {
  const rows = await engine.executeRaw<{ id: number; thread_id: string | null }>(
    `${apply ? `UPDATE open_loops l SET closed_by = CASE WHEN l.thread_id IS NULL THEN '${UNMUTED}' ELSE '${MUTE_RECHECK}' END, updated_at = now()`
      : 'SELECT l.id, l.thread_id FROM open_loops l'}
      WHERE l.source_id = $1 AND l.closed_by = '${MUTED}' AND ${suppressionMatch(kind, '$3', 'l.')}
        AND NOT EXISTS (SELECT 1 FROM loop_suppressions s
                         WHERE s.source_id = l.source_id AND NOT (s.kind = $2 AND s.value = $3)
                           AND ((s.kind = 'thread' AND s.value = lower(l.thread_id))
                             OR (s.kind = 'sender' AND s.value = l.counterparty_email)))
      ${apply ? 'RETURNING l.id, l.thread_id' : ''}`,
    [sourceId, kind, value.toLowerCase()],
  );
  const ids = (pick: (r: { thread_id: string | null }) => boolean) =>
    rows.filter(pick).map((r) => Number(r.id)).sort((a, b) => a - b);
  return { requeued: ids((r) => r.thread_id !== null), unverifiable: ids((r) => r.thread_id === null) };
}

/** #5012: every open reply-owed loop from one sender (`gbrain loops drop sender`), oldest id first. */
export async function listSenderInboundLoops(
  engine: BrainEngine,
  email: string,
  sourceIds: string[] | null,
): Promise<Array<{ id: number; source_id: string }>> {
  const rows = await engine.executeRaw<{ id: number; source_id: string }>(
    `SELECT id, source_id FROM open_loops
      WHERE status = 'open' AND loop_type = 'unanswered_inbound' AND counterparty_email = $1
        AND ($2::text IS NULL OR source_id = ANY(string_to_array($2, ',')))
      ORDER BY id`,
    [email.toLowerCase(), sourceIds && sourceIds.length > 0 ? sourceIds.join(',') : null],
  );
  return rows.map((r) => ({ id: Number(r.id), source_id: r.source_id }));
}

/** #5012: a re-checked thread whose verdict neither reopened nor answered its queued loops: they stay closed. */
export async function settleMuteRecheck(engine: BrainEngine, sourceId: string, threadId: string): Promise<number> {
  const rows = await engine.executeRaw<{ id: number }>(
    `UPDATE open_loops SET closed_by = '${UNMUTED}', updated_at = now()
      WHERE source_id = $1 AND thread_id = $2 AND closed_by = '${MUTE_RECHECK}' RETURNING id`,
    [sourceId, threadId],
  );
  return rows.length;
}

/** #5012: threads with loops an unmute queued for re-check (the sweep re-fetches each). */
export async function muteRecheckThreads(engine: BrainEngine, sourceId: string): Promise<Array<{ thread_id: string; page_slug: string | null }>> {
  return engine.executeRaw<{ thread_id: string; page_slug: string | null }>(
    `SELECT thread_id, max(page_slug) AS page_slug FROM open_loops
      WHERE source_id = $1 AND closed_by = '${MUTE_RECHECK}' AND thread_id IS NOT NULL
      GROUP BY thread_id ORDER BY thread_id`,
    [sourceId],
  );
}

export async function addSuppression(
  engine: BrainEngine,
  sourceId: string,
  kind: 'sender' | 'thread',
  value: string,
): Promise<void> {
  await engine.executeRaw(
    `INSERT INTO loop_suppressions (source_id, kind, value)
     VALUES ($1, $2, $3)
     ON CONFLICT (source_id, kind, value) DO NOTHING`,
    [sourceId, kind, value.toLowerCase()],
  );
}

/**
 * Remove one exact suppression row (`gbrain loops unmute`).
 *
 * The symmetric counterpart to addSuppression, and deliberately narrow: it
 * matches the SAME (source_id, kind, value) triple the insert wrote, with the
 * same lower-casing, so an unmute can never remove a sibling source's row or a
 * different kind. Returns the number of rows removed — 0 is the ordinary
 * "already not muted" answer, not an error, which keeps a repeated unmute
 * idempotent for callers that retry.
 *
 * Suppressions only gate NEW loop creation (see loop-detect), so removing one
 * changes future detection only; it never reopens or mutates existing loops.
 */
export async function removeSuppression(
  engine: BrainEngine,
  sourceId: string,
  kind: 'sender' | 'thread',
  value: string,
): Promise<number> {
  const rows = await engine.executeRaw<{ value: string }>(
    `DELETE FROM loop_suppressions
      WHERE source_id = $1 AND kind = $2 AND value = $3
      RETURNING value`,
    [sourceId, kind, value.toLowerCase()],
  );
  return rows.length;
}

export interface SuppressionSet {
  senders: Set<string>;
  threads: Set<string>;
  /** #5012: threads with loops an unmute queued for re-check. */
  recheckThreads?: Set<string>;
  /** Threads carrying `excluded_thread`-dropped `llm_extract` loops eligible for zero-cost restore reopen. */
  excludedLlmThreads?: Set<string>;
}

export async function loadSuppressions(
  engine: BrainEngine,
  sourceId: string,
): Promise<SuppressionSet> {
  const rows = await engine.executeRaw<{ kind: string; value: string }>(
    `SELECT kind, value FROM loop_suppressions WHERE source_id = $1`,
    [sourceId],
  );
  const senders = new Set<string>();
  const threads = new Set<string>();
  for (const r of rows) {
    if (r.kind === 'sender') senders.add(r.value);
    else threads.add(r.value);
  }
  const recheckThreads = new Set((await muteRecheckThreads(engine, sourceId)).map((r) => r.thread_id));
  const excludedLlmRows = await runThreadLoopSql<{ thread_id: string }>(
    engine,
    `SELECT DISTINCT thread_id FROM open_loops
      WHERE source_id = $1 AND status = 'dropped' AND closed_by = 'excluded_thread'
        AND detector = 'llm_extract' AND thread_id IS NOT NULL`,
    [sourceId],
  );
  const excludedLlmThreads = new Set(excludedLlmRows.map((r) => r.thread_id));
  return { senders, threads, recheckThreads, excludedLlmThreads };
}
