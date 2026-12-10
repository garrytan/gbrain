/**
 * Lossless indexed view: "compact" event projection and synthetic
 * message.in_progress item_id upsert reconstruction for Agent Relay v2
 * (Sections 3 & 4.3).
 *
 * Uses relay_v2_events_item_idx + rolling_snapshot_json.in_progress_items via
 * RelayV2Store.prepareStatement() so all prepared statements finalize on close().
 */
import { relayV2Sanitize, type RelayV2SanitizeOpts } from './sanitize.ts';
import type { RelayV2Store } from './store.ts';
import type {
  RelayV2EventKind,
  RelayV2EventRecord,
  RelayV2RollingSnapshot,
  RelayV2SessionRecord,
} from './types.ts';

export type RelayV2CompactEventKind = RelayV2EventKind | 'message.in_progress';

export interface RelayV2WireEvent {
  seq: number;
  event_id: string;
  lease_epoch: number;
  ts: string;
  kind: RelayV2CompactEventKind;
  turn_id: string | null;
  item_id: string | null;
  redacted: boolean;
  payload: Record<string, unknown> | null;
  synthetic?: boolean;
  upsert?: boolean;
}

function parsePayloadSafe(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch { // silent-read-ok: malformed JSON payload fails closed to null
    return null;
  }
}

function extractDeltaText(payload: Record<string, unknown> | null): string {
  if (!payload) return '';
  if (typeof payload.delta === 'string') return payload.delta;
  if (typeof payload.text === 'string') return payload.text;
  if (typeof payload.chunk === 'string') return payload.chunk;
  return '';
}

export function sanitizeEventForWire(
  ev: RelayV2EventRecord,
  sanitizeOpts: RelayV2SanitizeOpts,
): RelayV2WireEvent {
  if (ev.redacted || ev.payload_json === null) {
    return {
      seq: ev.seq,
      event_id: ev.event_id,
      lease_epoch: ev.lease_epoch,
      ts: ev.ts,
      kind: ev.kind,
      turn_id: ev.turn_id,
      item_id: ev.item_id,
      redacted: ev.redacted,
      payload: null,
    };
  }
  const parsed = parsePayloadSafe(ev.payload_json);
  if (parsed === null) {
    return {
      seq: ev.seq,
      event_id: ev.event_id,
      lease_epoch: ev.lease_epoch,
      ts: ev.ts,
      kind: ev.kind,
      turn_id: ev.turn_id,
      item_id: ev.item_id,
      redacted: true,
      payload: null,
    };
  }
  const san = relayV2Sanitize(parsed, sanitizeOpts);
  if (!san.ok) {
    return {
      seq: ev.seq,
      event_id: ev.event_id,
      lease_epoch: ev.lease_epoch,
      ts: ev.ts,
      kind: ev.kind,
      turn_id: ev.turn_id,
      item_id: ev.item_id,
      redacted: true,
      payload: null,
    };
  }
  return {
    seq: ev.seq,
    event_id: ev.event_id,
    lease_epoch: ev.lease_epoch,
    ts: ev.ts,
    kind: ev.kind,
    turn_id: ev.turn_id,
    item_id: ev.item_id,
    redacted: false,
    payload: san.value as Record<string, unknown>,
  };
}

export function reconstructInProgressItem(
  store: RelayV2Store,
  session: RelayV2SessionRecord,
  itemId: string,
  upToSeq: number,
  sanitizeOpts: RelayV2SanitizeOpts,
): RelayV2WireEvent | null {
  const snapItem = session.rolling_snapshot.in_progress_items[itemId];
  const rows = store
    .prepareStatement(
      'SELECT seq, event_id, lease_epoch, ts, kind, turn_id, item_id, redacted, payload_json FROM relay_v2_session_events WHERE session_id = ? AND item_id = ? AND seq <= ? ORDER BY seq ASC',
    )
    .all(session.session_id, itemId, upToSeq) as Array<{
    seq: number;
    event_id: string;
    lease_epoch: number;
    ts: string;
    kind: RelayV2EventKind;
    turn_id: string | null;
    item_id: string | null;
    redacted: number;
    payload_json: string | null;
  }>;

  let text = snapItem && snapItem.redacted !== true ? snapItem.text : '';
  let redacted = snapItem?.redacted === true;
  let highestSeq = snapItem?.last_seq ?? 0;
  let lastTurnId: string | null = snapItem?.turn_id ?? null;
  let lastTs = session.updated_at;
  let lastEpoch = session.lease_epoch;
  let sawDelta = Boolean(snapItem);

  for (const r of rows) {
    if (r.kind === 'message.complete') return null;
    if (r.kind !== 'message.delta') continue;
    sawDelta = true;
    highestSeq = Math.max(highestSeq, r.seq);
    if (r.turn_id) lastTurnId = r.turn_id;
    lastTs = r.ts;
    lastEpoch = r.lease_epoch;
    if (r.redacted !== 0 || !r.payload_json) {
      redacted = true;
      text = '';
      continue;
    }
    if (!redacted) text += extractDeltaText(parsePayloadSafe(r.payload_json));
  }

  if (!sawDelta || highestSeq <= 0) return null;
  if (!redacted) {
    const san = relayV2Sanitize(text, sanitizeOpts);
    if (!san.ok) {
      redacted = true;
      text = '';
    } else {
      text = String(san.value);
    }
  }

  return {
    seq: highestSeq,
    event_id: 'synthetic:in_progress:' + itemId + ':' + highestSeq,
    lease_epoch: lastEpoch,
    ts: lastTs,
    kind: 'message.in_progress',
    turn_id: lastTurnId,
    item_id: itemId,
    redacted,
    payload: redacted ? null : { text, item_id: itemId, ...(lastTurnId ? { turn_id: lastTurnId } : {}) },
    synthetic: true,
    upsert: true,
  };
}

export interface ProjectEventsOpts {
  view: 'events' | 'compact';
  kinds?: readonly string[];
  upToSeq: number;
  snapshot?: RelayV2RollingSnapshot | null;
}

export function projectEventsForTail(
  store: RelayV2Store,
  session: RelayV2SessionRecord,
  rawEvents: readonly RelayV2EventRecord[],
  opts: ProjectEventsOpts,
): RelayV2WireEvent[] {
  const sanitizeOpts = store.getSanitizeOptsForSession(session.session_id);
  const kindsFilter = opts.kinds && opts.kinds.length > 0 ? new Set(opts.kinds) : null;

  if (opts.view === 'events') {
    const out: RelayV2WireEvent[] = [];
    for (const ev of rawEvents) {
      if (kindsFilter && !kindsFilter.has(ev.kind)) continue;
      out.push(sanitizeEventForWire(ev, sanitizeOpts));
    }
    return out;
  }

  const completedItems = new Set<string>();
  const openDeltaItems = new Set<string>();
  const kept: RelayV2WireEvent[] = [];

  for (const ev of rawEvents) {
    if (ev.kind === 'message.complete' && ev.item_id) {
      completedItems.add(ev.item_id);
      openDeltaItems.delete(ev.item_id);
    }
    if (ev.kind === 'message.delta') {
      if (ev.item_id && !completedItems.has(ev.item_id)) openDeltaItems.add(ev.item_id);
      continue;
    }
    if (ev.kind === 'tool.update') {
      const p = parsePayloadSafe(ev.payload_json);
      if (p?.spinner === true || p?.progress_only === true) continue;
    }
    if (kindsFilter && !kindsFilter.has(ev.kind)) continue;
    kept.push(sanitizeEventForWire(ev, sanitizeOpts));
  }

  const allowInProgress =
    !kindsFilter || kindsFilter.has('message.complete') || kindsFilter.has('message.in_progress');
  if (allowInProgress && openDeltaItems.size > 0) {
    for (const itemId of openDeltaItems) {
      const synthetic = reconstructInProgressItem(store, session, itemId, opts.upToSeq, sanitizeOpts);
      if (synthetic) kept.push(synthetic);
    }
    kept.sort((a, b) => a.seq - b.seq);
  }
  return kept;
}

export function buildSseCompactInterruptedFlushes(
  store: RelayV2Store,
  session: RelayV2SessionRecord,
  openItemIds: ReadonlySet<string>,
  terminalEventSeq: number,
  sanitizeOpts: RelayV2SanitizeOpts,
): RelayV2WireEvent[] {
  const flushes: RelayV2WireEvent[] = [];
  for (const itemId of openItemIds) {
    const synthetic = reconstructInProgressItem(
      store,
      session,
      itemId,
      Math.max(0, terminalEventSeq - 1),
      sanitizeOpts,
    );
    if (synthetic && synthetic.seq < terminalEventSeq) flushes.push(synthetic);
  }
  flushes.sort((a, b) => a.seq - b.seq);
  return flushes;
}
