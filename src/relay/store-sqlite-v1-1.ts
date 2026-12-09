/**
 * Additive v1.1 companion storage layer for the standalone SQLite `RelayStore`.
 *
 * Holds video permission audits & monotonic parent overrides, detailed activity
 * digests, sanitized per-child homework snapshots/check-ins, and karma state.
 * Sits between `SqliteRelayMessages` and `SqliteRelayStore` so all v1.0.0 store
 * behavior stays unchanged and `store-sqlite.ts` stays compact.
 */
import { relaySanitize, sanitizePlainText } from './sanitize.ts';
import { validateIntentPayload } from './schema.ts';
import { SqliteRelayMessages, isoAt } from './store-sqlite-messages.ts';
import { RelayStoreSecurityError } from './store-sqlite-open.ts';
import type {
  ActivityDetailedDigestRequest,
  CreateRelayMessageInput,
  HomeworkAssignment,
  HomeworkCheckinInput,
  HomeworkSyncEnvelope,
  KarmaSyncRequest,
  KarmaSyncResponse,
  RelayMessageStatus,
  RelayStoredActivityDigest,
  RelayStoredKarmaState,
  RelayVideoPermissionAuditInput,
  RelayVideoPermissionAuditRecord,
  VideoPermissionOverrideReason,
} from './types.ts';

const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function requireId(value: unknown, name: string): string {
  if (typeof value !== 'string' || !ID_RE.test(value)) throw new RangeError(`relay ${name} must match ${ID_RE.source}`);
  return value;
}

export class SqliteRelayV11 extends SqliteRelayMessages {
  // ---- Additive v1.1 atomic create hook & companion storage ----------------

  private sanitizeDigestPayload(digest: ActivityDetailedDigestRequest): ActivityDetailedDigestRequest {
    const cleanNonEmpty = (s: string, max: number, fallback: string): string => sanitizePlainText(s, max) || fallback;
    return {
      digest_id: digest.digest_id,
      window_start_iso: digest.window_start_iso,
      window_end_iso: digest.window_end_iso,
      child_age_band: digest.child_age_band,
      total_watch_minutes: digest.total_watch_minutes,
      watched_items: digest.watched_items.map((w) => ({
        video_id: w.video_id,
        title: cleanNonEmpty(w.title, 160, 'Untitled'),
        channel_title: cleanNonEmpty(w.channel_title, 100, 'Channel'),
        watched_seconds: w.watched_seconds,
        duration_seconds: w.duration_seconds,
        completion_ratio: w.completion_ratio,
        topics: w.topics.map((t) => sanitizePlainText(t, 48)).filter(Boolean),
      })),
      interactions: {
        searches: digest.interactions.searches.map((s) => sanitizePlainText(s, 120)).filter(Boolean),
        likes_count: digest.interactions.likes_count,
        not_interested_count: digest.interactions.not_interested_count,
        permission_requests_count: digest.interactions.permission_requests_count,
        ask_bobo_topics: digest.interactions.ask_bobo_topics.map((t) => sanitizePlainText(t, 80)).filter(Boolean),
        games_played: digest.interactions.games_played.map((g) => ({
          id: cleanNonEmpty(g.id, 64, 'game'),
          title: cleanNonEmpty(g.title, 80, 'Game'),
          minutes: g.minutes,
        })),
        chores_completed: digest.interactions.chores_completed,
      },
      emerging_interests: digest.emerging_interests.map((e) => ({
        topic: cleanNonEmpty(e.topic, 80, 'Topic'),
        summary: cleanNonEmpty(e.summary, 240, 'Interest'),
        confidence: e.confidence,
      })),
      blocked_moderation_summary: {
        total_blocked: digest.blocked_moderation_summary.total_blocked,
        by_reason: { ...digest.blocked_moderation_summary.by_reason },
        sample_blocked_titles: digest.blocked_moderation_summary.sample_blocked_titles
          .map((t) => sanitizePlainText(t, 160))
          .filter(Boolean),
      },
    };
  }

  protected override isImmediateIntent(input: CreateRelayMessageInput): boolean {
    return (
      input.intent === 'bobochang.homework.sync.v1' ||
      (input.intent === 'bobochang.karma.sync.v1' && input.payload !== null)
    );
  }

  protected override onMessageCreatedInTx(
    input: CreateRelayMessageInput,
    nowMs: number,
  ): { status?: RelayMessageStatus; response?: Record<string, unknown> | null } | null {
    const child = input.principal.child_id;
    if (input.intent === 'bobochang.activity.detailed_digest.v1' && input.payload) {
      this.putActivityDigestInTx(child, input.payload as unknown as ActivityDetailedDigestRequest, nowMs);
      return null;
    }
    if (input.intent === 'bobochang.homework.sync.v1') {
      const checkins = Array.isArray(input.payload?.checkins)
        ? (input.payload.checkins as HomeworkCheckinInput[])
        : [];
      const envelope = this.syncHomeworkInTx(child, checkins, nowMs);
      return { status: 'answered', response: envelope as unknown as Record<string, unknown> };
    }
    if (input.intent === 'bobochang.karma.sync.v1' && input.payload) {
      const stored = this.upsertKarmaInTx(child, input.payload as unknown as KarmaSyncRequest, nowMs);
      const response: KarmaSyncResponse = {
        recorded: true,
        child_id: stored.child_id,
        total_karma: stored.total_karma,
        level_title: stored.level_title,
        pillar_scores: stored.pillar_scores,
        bedtime_9pm_streak: stored.bedtime_9pm_streak,
        tomorrow_bonus_watch_minutes: stored.tomorrow_bonus_watch_minutes,
        meals_completed_today: stored.meals_completed_today,
        synced_at_iso: stored.synced_at_iso,
      };
      return { status: 'answered', response: response as unknown as Record<string, unknown> };
    }
    return null;
  }

  // ---- Video permission audit (v1.1) --------------------------------------

  protected override writeVideoPermissionAuditInTx(
    record: RelayVideoPermissionAuditInput,
    op_id: string,
    child_id: string,
    nowMs: number,
  ): void {
    if (record.op_id !== op_id || record.queue_id !== `bobochang:${op_id}` || record.child_id !== child_id) {
      throw new RangeError('video_permission_audit identity mismatch');
    }
    const childId = requireId(record.child_id, 'child_id');
    const msgRow = this.stmt(
      'SELECT child_id, intent, payload_json FROM relay_messages WHERE op_id = ?',
    ).get(record.op_id) as { child_id: string; intent: string; payload_json: string } | null;
    if (!msgRow || msgRow.child_id !== childId || msgRow.intent !== 'bobochang.youtube.video_permission.v1') {
      throw new RangeError('video_permission_audit message mismatch');
    }
    let parsedPayload: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(msgRow.payload_json) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        parsedPayload = parsed as Record<string, unknown>;
      }
    } catch {
      parsedPayload = null;
    }
    if (
      !parsedPayload ||
      parsedPayload.request_id !== record.request_id ||
      parsedPayload.video_id !== record.video_id
    ) {
      throw new RangeError('video_permission_audit message mismatch');
    }
    const cleanReply = record.reply_message ? sanitizePlainText(record.reply_message, 300) || null : null;
    if (cleanReply !== null && !relaySanitize(cleanReply, 'outbound').ok) {
      throw new RelayStoreSecurityError('Refusing secret- or path-bearing reply_message in video permission audit');
    }
    const nowIso = isoAt(nowMs);
    this.stmt(
      `INSERT INTO relay_video_permission_audit (
         op_id, queue_id, request_id, child_id, video_id, decision, decided_by, reply_message,
         risk_level, intelligibility_score, requires_parent_pin, undoable_until, override_decision,
         override_reply_message, overridden_at, override_op_id, override_resolved_at,
         undone_override_op_ids_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, '[]', ?, ?)
       ON CONFLICT (op_id) DO UPDATE SET
         decision = excluded.decision,
         decided_by = excluded.decided_by,
         reply_message = excluded.reply_message,
         requires_parent_pin = excluded.requires_parent_pin,
         undoable_until = excluded.undoable_until,
         updated_at = excluded.updated_at`,
    ).run(
      record.op_id,
      record.queue_id,
      record.request_id,
      childId,
      record.video_id,
      record.decision,
      record.decided_by,
      cleanReply,
      record.risk_level,
      record.intelligibility_score,
      record.requires_parent_pin ? 1 : 0,
      record.undoable_until,
      nowIso,
      nowIso,
    );
  }

  recordVideoPermissionAudit(
    record: RelayVideoPermissionAuditInput,
    nowMs: number = Date.now(),
  ): RelayVideoPermissionAuditRecord {
    return this.tx(() => {
      this.writeVideoPermissionAuditInTx(record, record.op_id, record.child_id, nowMs);
      return this.getVideoPermissionAudit(record.op_id)!;
    });
  }

  private mapVideoPermissionAuditRow(
    row: Omit<RelayVideoPermissionAuditRecord, 'requires_parent_pin' | 'undone_override_op_ids'> & {
      requires_parent_pin: number | boolean;
      undone_override_op_ids_json: string | null;
    },
  ): RelayVideoPermissionAuditRecord {
    let undoneIds: string[] = [];
    if (row.undone_override_op_ids_json) {
      try {
        const parsed = JSON.parse(row.undone_override_op_ids_json) as unknown;
        if (Array.isArray(parsed)) {
          undoneIds = parsed.filter((x): x is string => typeof x === 'string' && x.length > 0);
        }
      } catch {
        undoneIds = [];
      }
    }
    const { undone_override_op_ids_json: _raw, ...rest } = row;
    return {
      ...rest,
      requires_parent_pin: Boolean(row.requires_parent_pin),
      undone_override_op_ids: undoneIds,
    };
  }

  getVideoPermissionAudit(op_id: string): RelayVideoPermissionAuditRecord | null {
    const row = this.stmt(
      `SELECT op_id, queue_id, request_id, child_id, video_id, decision, decided_by, reply_message,
              risk_level, intelligibility_score, requires_parent_pin, undoable_until, override_decision,
              override_reply_message, overridden_at, override_op_id, override_resolved_at,
              undone_override_op_ids_json, created_at, updated_at
       FROM relay_video_permission_audit WHERE op_id = ?`,
    ).get(op_id) as
      | (Omit<RelayVideoPermissionAuditRecord, 'requires_parent_pin' | 'undone_override_op_ids'> & {
          requires_parent_pin: number;
          undone_override_op_ids_json: string | null;
        })
      | null;
    return row ? this.mapVideoPermissionAuditRow(row) : null;
  }

  listVideoPermissionAudits(child_id: string, limit: number = 50): RelayVideoPermissionAuditRecord[] {
    const childId = requireId(child_id, 'child_id');
    const capped = Math.min(200, Math.max(1, Math.floor(limit)));
    const rows = this.stmt(
      `SELECT op_id, queue_id, request_id, child_id, video_id, decision, decided_by, reply_message,
              risk_level, intelligibility_score, requires_parent_pin, undoable_until, override_decision,
              override_reply_message, overridden_at, override_op_id, override_resolved_at,
              undone_override_op_ids_json, created_at, updated_at
       FROM relay_video_permission_audit WHERE child_id = ? ORDER BY created_at DESC LIMIT ?`,
    ).all(childId, capped) as Array<
      Omit<RelayVideoPermissionAuditRecord, 'requires_parent_pin' | 'undone_override_op_ids'> & {
        requires_parent_pin: number;
        undone_override_op_ids_json: string | null;
      }
    >;
    return rows.map((row) => this.mapVideoPermissionAuditRow(row));
  }

  overrideVideoPermissionAudit(input: {
    op_id: string;
    decision: 'approved_by_dad' | 'declined_by_dad' | 'undo';
    reply_message: string | null;
    pin_verified?: boolean;
    override_op_id?: string | null;
    override_resolved_at?: string | null;
    nowMs?: number;
  }): {
    applied: boolean;
    reason?: VideoPermissionOverrideReason;
    audit?: RelayVideoPermissionAuditRecord;
  } {
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = isoAt(nowMs);
    const cleanReply = input.reply_message ? sanitizePlainText(input.reply_message, 300) || null : null;
    if (cleanReply !== null && !relaySanitize(cleanReply, 'outbound').ok) {
      throw new RelayStoreSecurityError('Refusing secret- or path-bearing reply_message in video permission override');
    }
    const cleanOpId = input.override_op_id ? sanitizePlainText(input.override_op_id, 128) || null : null;
    let resolvedAtIso: string | null = null;
    let resolvedAtMs: number | null = null;
    if (input.override_resolved_at !== undefined && input.override_resolved_at !== null) {
      const parsed = Date.parse(input.override_resolved_at);
      if (!Number.isFinite(parsed)) {
        throw new RangeError('Invalid override_resolved_at timestamp');
      }
      resolvedAtMs = parsed;
      resolvedAtIso = isoAt(parsed);
    }
    const appendBoundedOpIds = (existingIds: string[], ...extras: Array<string | null | undefined>): string[] => {
      const seen = new Set(existingIds);
      for (const id of extras) {
        if (id && id.length > 0) seen.add(id);
      }
      return [...seen].slice(-64);
    };
    const maxIsoTs = (a: string | null, b: string | null): string | null => {
      const aMs = a ? Date.parse(a) : NaN;
      const bMs = b ? Date.parse(b) : NaN;
      if (Number.isFinite(aMs) && Number.isFinite(bMs)) return aMs >= bMs ? isoAt(aMs) : isoAt(bMs);
      if (Number.isFinite(aMs)) return isoAt(aMs);
      if (Number.isFinite(bMs)) return isoAt(bMs);
      return null;
    };
    return this.tx(() => {
      const existing = this.getVideoPermissionAudit(input.op_id);
      if (!existing) return { applied: false, reason: 'not_found' as const };
      if (existing.decided_by !== 'ai_policy') return { applied: false, reason: 'not_ai_decision' as const };
      const msgRow = this.stmt('SELECT status, child_id, intent FROM relay_messages WHERE op_id = ?').get(input.op_id) as {
        status: string;
        child_id: string;
        intent: string;
      } | null;
      if (
        !msgRow ||
        msgRow.status !== 'answered' ||
        msgRow.child_id !== existing.child_id ||
        msgRow.intent !== 'bobochang.youtube.video_permission.v1'
      ) {
        return { applied: false, reason: 'message_not_answered' as const };
      }
      const deadlineMs = existing.undoable_until ? Date.parse(existing.undoable_until) : NaN;
      if (!Number.isFinite(deadlineMs) || nowMs > deadlineMs) {
        return { applied: false, reason: 'window_expired' as const };
      }
      const existingResolvedMs =
        existing.override_resolved_at && Number.isFinite(Date.parse(existing.override_resolved_at))
          ? Date.parse(existing.override_resolved_at)
          : null;

      if (input.decision === 'undo') {
        if (existing.override_decision === null) {
          if (resolvedAtMs !== null && existingResolvedMs !== null && resolvedAtMs < existingResolvedMs) {
            return { applied: false, reason: 'stale_override' as const };
          }
          const nextUndoneIds = appendBoundedOpIds(existing.undone_override_op_ids, cleanOpId);
          const nextResolvedAt = maxIsoTs(existing.override_resolved_at, resolvedAtIso);
          if (
            nextUndoneIds.length !== existing.undone_override_op_ids.length ||
            nextResolvedAt !== existing.override_resolved_at
          ) {
            this.stmt(
              `UPDATE relay_video_permission_audit
               SET override_resolved_at = ?, undone_override_op_ids_json = ?, updated_at = ?
               WHERE op_id = ?`,
            ).run(nextResolvedAt, JSON.stringify(nextUndoneIds), nowIso, input.op_id);
          }
          return { applied: false, reason: 'not_overridden' as const, audit: this.getVideoPermissionAudit(input.op_id)! };
        }
        if (cleanOpId !== null && existing.override_op_id !== null && cleanOpId !== existing.override_op_id) {
          return { applied: false, reason: 'stale_override' as const };
        }
        if (resolvedAtMs !== null && existingResolvedMs !== null && resolvedAtMs < existingResolvedMs) {
          return { applied: false, reason: 'stale_override' as const };
        }
        if (
          existing.override_op_id !== null &&
          cleanOpId === null &&
          (resolvedAtMs === null || existingResolvedMs === null || resolvedAtMs <= existingResolvedMs)
        ) {
          return { applied: false, reason: 'stale_override' as const };
        }
        const nextUndoneIds = appendBoundedOpIds(existing.undone_override_op_ids, existing.override_op_id, cleanOpId);
        const nextResolvedAt = maxIsoTs(existing.override_resolved_at, resolvedAtIso);
        this.stmt(
          `UPDATE relay_video_permission_audit
           SET override_decision = NULL, override_reply_message = NULL, overridden_at = NULL,
               override_op_id = NULL, override_resolved_at = ?, undone_override_op_ids_json = ?, updated_at = ?
           WHERE op_id = ?`,
        ).run(nextResolvedAt, JSON.stringify(nextUndoneIds), nowIso, input.op_id);
        this.appendFollowupAnsweredEventInTx(
          input.op_id,
          {
            decision: existing.decision,
            decided_by: 'ai_policy',
            reply_message: existing.reply_message,
            undoable_until: existing.undoable_until,
            video_id: existing.video_id,
          },
          nowIso,
        );
        return { applied: true, audit: this.getVideoPermissionAudit(input.op_id)! };
      }

      if (
        existing.override_decision !== null &&
        existing.override_op_id === cleanOpId &&
        existing.override_decision === input.decision &&
        existing.override_reply_message === cleanReply
      ) {
        return { applied: false, reason: 'already_overridden' as const };
      }

      if (cleanOpId !== null && existing.undone_override_op_ids.includes(cleanOpId)) {
        return { applied: false, reason: 'stale_override' as const };
      }

      if (existingResolvedMs !== null && (resolvedAtMs === null || resolvedAtMs <= existingResolvedMs)) {
        return { applied: false, reason: 'stale_override' as const };
      }

      if (existing.override_decision !== null) {
        const isDistinctNewer =
          cleanOpId !== null &&
          existing.override_op_id !== cleanOpId &&
          resolvedAtMs !== null &&
          (existingResolvedMs === null || resolvedAtMs > existingResolvedMs) &&
          (existing.override_decision !== input.decision || existing.override_reply_message !== cleanReply);
        if (!isDistinctNewer) {
          return {
            applied: false,
            reason:
              cleanOpId !== null && existing.override_op_id !== cleanOpId && resolvedAtMs === null
                ? ('stale_override' as const)
                : ('already_overridden' as const),
          };
        }
      }

      if (existing.requires_parent_pin && input.decision === 'approved_by_dad' && input.pin_verified !== true) {
        return { applied: false, reason: 'parent_pin_required' as const };
      }

      const nextUndoneIds =
        existing.override_op_id && existing.override_op_id !== cleanOpId
          ? appendBoundedOpIds(existing.undone_override_op_ids, existing.override_op_id)
          : existing.undone_override_op_ids;
      const nextResolvedAt = maxIsoTs(existing.override_resolved_at, resolvedAtIso);

      this.stmt(
        `UPDATE relay_video_permission_audit
         SET override_decision = ?, override_reply_message = ?, overridden_at = ?, override_op_id = ?,
             override_resolved_at = ?, undone_override_op_ids_json = ?, updated_at = ?
         WHERE op_id = ?`,
      ).run(
        input.decision,
        cleanReply,
        nowIso,
        cleanOpId,
        nextResolvedAt,
        JSON.stringify(nextUndoneIds),
        nowIso,
        input.op_id,
      );

      this.appendFollowupAnsweredEventInTx(
        input.op_id,
        {
          decision: input.decision,
          decided_by: 'parent',
          reply_message: cleanReply,
          undoable_until: existing.undoable_until,
          video_id: existing.video_id,
        },
        nowIso,
      );

      return { applied: true, audit: this.getVideoPermissionAudit(input.op_id)! };
    });
  }

  // ---- Detailed activity digests (v1.1) -----------------------------------

  private putActivityDigestInTx(
    child_id: string,
    digest: ActivityDetailedDigestRequest,
    nowMs: number,
  ): RelayStoredActivityDigest {
    const childId = requireId(child_id, 'child_id');
    const valid = validateIntentPayload('bobochang.activity.detailed_digest.v1', 'request', digest);
    if (!valid.ok) throw new RangeError(valid.message);
    if (!relaySanitize(digest, 'inbound').ok) {
      throw new RelayStoreSecurityError('Refusing secret- or path-bearing detailed activity digest');
    }
    const sanitized = this.sanitizeDigestPayload(digest);
    const startMs = Date.parse(sanitized.window_start_iso);
    const endMs = Date.parse(sanitized.window_end_iso);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
      throw new RangeError('Invalid detailed activity digest window timestamps');
    }
    const normalized: ActivityDetailedDigestRequest = {
      ...sanitized,
      window_start_iso: isoAt(startMs),
      window_end_iso: isoAt(endMs),
    };
    const postValid = validateIntentPayload('bobochang.activity.detailed_digest.v1', 'request', normalized);
    if (!postValid.ok) throw new RangeError(postValid.message);
    if (!relaySanitize(normalized, 'outbound').ok) {
      throw new RelayStoreSecurityError('Refusing secret- or path-bearing detailed activity digest');
    }
    const payloadJson = JSON.stringify(normalized);
    const existing = this.stmt(
      'SELECT payload_json FROM relay_activity_digests WHERE child_id = ? AND digest_id = ?',
    ).get(childId, normalized.digest_id) as { payload_json: string } | null;
    if (existing) {
      if (existing.payload_json !== payloadJson) {
        throw new RangeError(`Conflicting payload for existing digest_id "${normalized.digest_id}"`);
      }
      return this.getActivityDigest(childId, normalized.digest_id)!;
    }
    const nowIso = isoAt(nowMs);
    this.stmt(
      `INSERT INTO relay_activity_digests (
         child_id, digest_id, window_start_iso, window_end_iso, child_age_band,
         total_watch_minutes, payload_json, recorded_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      childId,
      normalized.digest_id,
      normalized.window_start_iso,
      normalized.window_end_iso,
      normalized.child_age_band,
      normalized.total_watch_minutes,
      payloadJson,
      nowIso,
    );
    return this.getActivityDigest(childId, normalized.digest_id)!;
  }

  putActivityDigest(
    child_id: string,
    digest: ActivityDetailedDigestRequest,
    nowMs: number = Date.now(),
  ): RelayStoredActivityDigest {
    return this.tx(() => this.putActivityDigestInTx(child_id, digest, nowMs));
  }

  getActivityDigest(child_id: string, digest_id: string): RelayStoredActivityDigest | null {
    const childId = requireId(child_id, 'child_id');
    const row = this.stmt(
      `SELECT child_id, digest_id, window_start_iso, window_end_iso, child_age_band,
              total_watch_minutes, payload_json, recorded_at
       FROM relay_activity_digests WHERE child_id = ? AND digest_id = ?`,
    ).get(childId, digest_id) as {
      child_id: string;
      digest_id: string;
      window_start_iso: string;
      window_end_iso: string;
      child_age_band: 'age_6_8' | 'age_9_12';
      total_watch_minutes: number;
      payload_json: string;
      recorded_at: string;
    } | null;
    if (!row) return null;
    return {
      child_id: row.child_id,
      digest_id: row.digest_id,
      window_start_iso: row.window_start_iso,
      window_end_iso: row.window_end_iso,
      child_age_band: row.child_age_band,
      total_watch_minutes: row.total_watch_minutes,
      payload: JSON.parse(row.payload_json) as ActivityDetailedDigestRequest,
      recorded_at: row.recorded_at,
    };
  }

  listActivityDigests(opts: {
    child_id: string;
    since_iso?: string;
    until_iso?: string;
    limit?: number;
  }): RelayStoredActivityDigest[] {
    const childId = requireId(opts.child_id, 'child_id');
    const capped = Math.min(100, Math.max(1, Math.floor(opts.limit ?? 20)));
    const params: Array<string | number> = [childId];
    let sql = `SELECT child_id, digest_id, window_start_iso, window_end_iso, child_age_band,
                      total_watch_minutes, payload_json, recorded_at
               FROM relay_activity_digests WHERE child_id = ?`;
    if (opts.since_iso) {
      const sinceMs = Date.parse(opts.since_iso);
      if (!Number.isFinite(sinceMs)) throw new RangeError('Invalid since_iso timestamp');
      sql += ' AND window_end_iso >= ?';
      params.push(isoAt(sinceMs));
    }
    if (opts.until_iso) {
      const untilMs = Date.parse(opts.until_iso);
      if (!Number.isFinite(untilMs)) throw new RangeError('Invalid until_iso timestamp');
      sql += ' AND window_start_iso <= ?';
      params.push(isoAt(untilMs));
    }
    sql += ' ORDER BY window_end_iso DESC, digest_id DESC LIMIT ?';
    params.push(capped);
    const rows = this.stmt(sql).all(...params) as Array<{
      child_id: string;
      digest_id: string;
      window_start_iso: string;
      window_end_iso: string;
      child_age_band: 'age_6_8' | 'age_9_12';
      total_watch_minutes: number;
      payload_json: string;
      recorded_at: string;
    }>;
    return rows.map((row) => ({
      child_id: row.child_id,
      digest_id: row.digest_id,
      window_start_iso: row.window_start_iso,
      window_end_iso: row.window_end_iso,
      child_age_band: row.child_age_band,
      total_watch_minutes: row.total_watch_minutes,
      payload: JSON.parse(row.payload_json) as ActivityDetailedDigestRequest,
      recorded_at: row.recorded_at,
    }));
  }

  // ---- Sanitized per-child homework snapshots & check-ins (v1.1) ----------

  putHomeworkSnapshot(snapshot: HomeworkSyncEnvelope, nowMs: number = Date.now()): HomeworkSyncEnvelope {
    const preValid = validateIntentPayload('bobochang.homework.sync.v1', 'response', snapshot);
    if (!preValid.ok) throw new RangeError(preValid.message);
    const childId = requireId(snapshot.child_id, 'child_id');
    const syncedMs = Date.parse(snapshot.synced_at_iso);
    if (!Number.isFinite(syncedMs)) throw new RangeError('Invalid homework snapshot synced_at_iso');
    const syncedAtUtc = isoAt(syncedMs);
    const sanitizedAssignments: HomeworkAssignment[] = snapshot.assignments.map((a) => ({
      assignment_id: a.assignment_id,
      source: a.source,
      course_name: sanitizePlainText(a.course_name, 100) || 'Course',
      title: sanitizePlainText(a.title, 160) || 'Assignment',
      due_at_iso: a.due_at_iso,
      status: a.status,
      estimated_minutes: a.estimated_minutes,
      reward_karma_points: a.reward_karma_points,
      reward_bonus_watch_minutes: a.reward_bonus_watch_minutes,
      url_redacted: true,
    }));
    const normalizedEnvelope: HomeworkSyncEnvelope = {
      child_id: childId,
      synced_at_iso: syncedAtUtc,
      assignments: sanitizedAssignments,
    };
    const postValid = validateIntentPayload('bobochang.homework.sync.v1', 'response', normalizedEnvelope);
    if (!postValid.ok) throw new RangeError(postValid.message);
    if (!relaySanitize(normalizedEnvelope, 'outbound').ok) {
      throw new RelayStoreSecurityError('Refusing secret- or path-bearing homework snapshot');
    }
    const nowIso = isoAt(nowMs);
    const incomingIds = new Set(sanitizedAssignments.map((a) => a.assignment_id));
    return this.tx(() => {
      const existing = this.stmt(
        'SELECT synced_at_iso FROM relay_homework_snapshots WHERE child_id = ?',
      ).get(childId) as { synced_at_iso: string } | null;
      if (existing) {
        const existingMs = Date.parse(existing.synced_at_iso);
        if (Number.isFinite(existingMs) && syncedMs < existingMs) {
          throw new RangeError('Stale homework snapshot rejected: synced_at_iso is older than stored snapshot');
        }
      }
      this.stmt(
        `INSERT INTO relay_homework_snapshots (child_id, synced_at_iso, assignments_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (child_id) DO UPDATE SET
           synced_at_iso = excluded.synced_at_iso,
           assignments_json = excluded.assignments_json,
           updated_at = excluded.updated_at`,
      ).run(childId, syncedAtUtc, JSON.stringify(sanitizedAssignments), nowIso);

      const verifiedIds = new Set(
        sanitizedAssignments.filter((a) => a.status === 'verified_done').map((a) => a.assignment_id),
      );
      const existingCheckins = this.stmt(
        'SELECT assignment_id FROM relay_homework_checkins WHERE child_id = ?',
      ).all(childId) as Array<{ assignment_id: string }>;
      for (const row of existingCheckins) {
        if (!incomingIds.has(row.assignment_id) || verifiedIds.has(row.assignment_id)) {
          this.stmt('DELETE FROM relay_homework_checkins WHERE child_id = ? AND assignment_id = ?').run(
            childId,
            row.assignment_id,
          );
        }
      }
      return this.buildHomeworkEnvelopeInTx(childId, nowMs)!;
    });
  }

  private buildHomeworkEnvelopeInTx(childId: string, nowMs: number): HomeworkSyncEnvelope | null {
    const snap = this.stmt(
      'SELECT synced_at_iso, assignments_json FROM relay_homework_snapshots WHERE child_id = ?',
    ).get(childId) as { synced_at_iso: string; assignments_json: string } | null;
    if (!snap) return null;
    const rawAssignments = JSON.parse(snap.assignments_json) as HomeworkAssignment[];
    const checkinRows = this.stmt(
      'SELECT assignment_id FROM relay_homework_checkins WHERE child_id = ?',
    ).all(childId) as Array<{ assignment_id: string }>;
    const checkedIds = new Set(checkinRows.map((r) => r.assignment_id));
    const merged: HomeworkAssignment[] = rawAssignments.map((a) => {
      if (a.status === 'verified_done') return a;
      if (checkedIds.has(a.assignment_id)) return { ...a, status: 'submitted_by_kid' };
      return a;
    });
    return {
      child_id: childId,
      synced_at_iso: snap.synced_at_iso || isoAt(nowMs),
      assignments: merged,
    };
  }

  getHomeworkSnapshot(child_id: string): HomeworkSyncEnvelope | null {
    const childId = requireId(child_id, 'child_id');
    return this.buildHomeworkEnvelopeInTx(childId, Date.now());
  }

  private syncHomeworkInTx(
    child_id: string,
    checkins: HomeworkCheckinInput[],
    nowMs: number,
  ): HomeworkSyncEnvelope {
    const childId = requireId(child_id, 'child_id');
    const nowIso = isoAt(nowMs);
    const snap = this.stmt(
      'SELECT assignments_json FROM relay_homework_snapshots WHERE child_id = ?',
    ).get(childId) as { assignments_json: string } | null;
    if (snap && checkins.length > 0) {
      const known = new Map<string, HomeworkAssignment>();
      for (const a of JSON.parse(snap.assignments_json) as HomeworkAssignment[]) {
        known.set(a.assignment_id, a);
      }
      for (const ci of checkins) {
        const match = known.get(ci.assignment_id);
        if (!match || match.status === 'verified_done') continue;
        this.stmt(
          `INSERT INTO relay_homework_checkins (child_id, assignment_id, completed_at, self_checked, needs_parent_review, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (child_id, assignment_id) DO UPDATE SET
             completed_at = excluded.completed_at,
             self_checked = excluded.self_checked,
             needs_parent_review = excluded.needs_parent_review,
             updated_at = excluded.updated_at`,
        ).run(
          childId,
          ci.assignment_id,
          ci.completed_at,
          ci.self_checked ? 1 : 0,
          ci.needs_parent_review ? 1 : 0,
          nowIso,
        );
      }
    }
    return this.buildHomeworkEnvelopeInTx(childId, nowMs) ?? {
      child_id: childId,
      synced_at_iso: nowIso,
      assignments: [],
    };
  }

  syncHomeworkForChild(
    child_id: string,
    checkins: HomeworkCheckinInput[],
    nowMs: number = Date.now(),
  ): HomeworkSyncEnvelope {
    return this.tx(() => this.syncHomeworkInTx(child_id, checkins, nowMs));
  }

  // ---- Conscientious-citizen karma & bedtime bonus state (v1.1) -----------

  private upsertKarmaInTx(
    child_id: string,
    payload: KarmaSyncRequest,
    nowMs: number,
  ): RelayStoredKarmaState {
    const childId = requireId(child_id, 'child_id');
    const valid = validateIntentPayload('bobochang.karma.sync.v1', 'request', payload);
    if (!valid.ok) throw new RangeError(valid.message);
    if (payload.child_id !== undefined && payload.child_id !== childId) {
      throw new RelayStoreSecurityError('Karma payload child_id does not match authenticated child');
    }
    if (!relaySanitize(payload, 'inbound').ok) {
      throw new RelayStoreSecurityError('Refusing secret- or path-bearing karma payload');
    }
    const nowIso = isoAt(nowMs);
    const levelTitle = sanitizePlainText(payload.level_title, 80) || 'Citizen';
    const recentEvents = payload.recent_events.map((e) => ({
      event_id: e.event_id,
      pillar: e.pillar,
      title: sanitizePlainText(e.title, 120) || 'Good deed',
      points: e.points,
      occurred_at_iso: e.occurred_at_iso,
    }));
    const state: RelayStoredKarmaState = {
      child_id: childId,
      total_karma: payload.total_karma,
      level_title: levelTitle,
      pillar_scores: { ...payload.pillar_scores },
      bedtime_9pm_streak: payload.bedtime_9pm_streak,
      tomorrow_bonus_watch_minutes: payload.tomorrow_bonus_watch_minutes,
      meals_completed_today: payload.meals_completed_today,
      recent_events: recentEvents,
      synced_at_iso: nowIso,
      updated_at: nowIso,
    };
    this.stmt(
      `INSERT INTO relay_karma_state (
         child_id, total_karma, level_title, bedtime_9pm_streak,
         tomorrow_bonus_watch_minutes, meals_completed_today, state_json, synced_at_iso, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (child_id) DO UPDATE SET
         total_karma = excluded.total_karma,
         level_title = excluded.level_title,
         bedtime_9pm_streak = excluded.bedtime_9pm_streak,
         tomorrow_bonus_watch_minutes = excluded.tomorrow_bonus_watch_minutes,
         meals_completed_today = excluded.meals_completed_today,
         state_json = excluded.state_json,
         synced_at_iso = excluded.synced_at_iso,
         updated_at = excluded.updated_at`,
    ).run(
      childId,
      state.total_karma,
      state.level_title,
      state.bedtime_9pm_streak,
      state.tomorrow_bonus_watch_minutes,
      state.meals_completed_today,
      JSON.stringify(state),
      nowIso,
      nowIso,
    );
    return state;
  }

  upsertKarmaState(
    child_id: string,
    payload: KarmaSyncRequest,
    nowMs: number = Date.now(),
  ): RelayStoredKarmaState {
    return this.tx(() => this.upsertKarmaInTx(child_id, payload, nowMs));
  }

  getKarmaState(child_id: string): RelayStoredKarmaState | null {
    const childId = requireId(child_id, 'child_id');
    const row = this.stmt('SELECT state_json FROM relay_karma_state WHERE child_id = ?').get(childId) as { state_json: string } | null;
    return row ? (JSON.parse(row.state_json) as RelayStoredKarmaState) : null;
  }
}
