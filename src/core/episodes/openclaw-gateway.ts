import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import {
  cliGatewayTransport,
  GatewayTransportError,
  type GatewayCallOptions,
  type GatewayTransport,
} from '../transcripts/openclaw-gateway.ts';
import { extractExplicitVoiceIdentity } from '../voice-ref/identity.ts';
import { eventBase, opaqueId } from './identity.ts';
import type { EpisodeEvent, EpisodeKind, EpisodeRead, EpisodeSlice, EpisodeStatus } from './types.ts';
import {
  OPENCLAW_DEFAULT_MAX_BYTES,
  OPENCLAW_DEFAULT_MAX_EVENTS,
  OPENCLAW_GATEWAY_HARD_DEADLINE_MS,
  OPENCLAW_GATEWAY_MAX_DESCENDANT_DEPTH,
  OPENCLAW_GATEWAY_MAX_PAGE_LIMIT,
  OPENCLAW_GATEWAY_MIN_LAUNCH_BUDGET_MS,
  OPENCLAW_GATEWAY_OVERLAP_MS,
  OPENCLAW_GATEWAY_RETENTION_MS,
  OPENCLAW_GATEWAY_RPC_TIMEOUT_MS,
  addGap,
  asRecord,
  buildDictionarySet,
  firstString,
  mapDictionaryToken,
  mapErrorCode,
  nonEmptyString,
  normalizeUtcTimestamp,
  parseIsoMs,
  pushUnknown,
  resolveCallId,
  resolveRootRunId,
  resolveRootSessionId,
  resolveRootWorkerId,
  sha256Hex,
} from './openclaw-shared.ts';

export interface OpenClawGatewayOptions {
  transport?: GatewayTransport;
  gateway?: {
    bin?: string;
    url?: string;
    token?: string;
    timeoutMs?: number;
    hardDeadlineMs?: number;
    termGraceMs?: number;
    maxOutputBytes?: number;
    spawn?: NonNullable<Parameters<typeof cliGatewayTransport>[0]>['spawn'];
  };
  now?: () => number;
  includeChatHistoryRefs?: boolean;
  minLaunchBudgetMs?: number;
  maxDescendantDepth?: number;
}

type SweepPhase = 'audit_run' | 'audit_tool' | 'discover' | 'history';

interface PendingChildRef {
  h: string;
  d: number;
  t?: string;
}

interface GatewaySweepState {
  afterMs: number;
  beforeMs: number;
  fingerprint: string;
  phase: SweepPhase;
  activeKeyHash: string;
  activeDepth: number;
  activeToken?: string;
  pageCursor?: string;
  pagesInPhase: number;
  pageLimit: number;
  listOffset: number;
  pendingChildren: PendingChildRef[];
  visitedHashes: string[];
  discovered: boolean;
  retentionGapLogged?: boolean;
  historyOffset?: number;
  historyLastEventId?: string;
  historyLastEventOccurrence?: number;
  historyPageSlices?: number;
  historyNoMaxBytes?: boolean;
}

interface OpenClawGatewayCursor {
  v: 1;
  rootKeyHash: string;
  watermarkMs?: number;
  sweep?: GatewaySweepState;
}

interface GatewaySliceContext {
  req: EpisodeRead;
  cursor: OpenClawGatewayCursor;
  sweep: GatewaySweepState;
  rootSessionKey: string;
  rootKeyHash: string;
  dict: ReadonlySet<string>;
  sinceMs: number | null;
  untilMs: number | null;
  maxBytes: number;
  maxEvents: number;
  maxDepth: number;
  includeHistory: boolean;
  transport: GatewayTransport;
  callOpts: GatewayCallOptions;
  gaps: Record<string, number>;
}

const MAX_PENDING_CHILDREN = 32;
const MAX_VISITED_HASHES = 64;
const MAX_AUDIT_PAGES_PER_PHASE = 200;
const MAX_LIST_PAGES = 10;
const MAX_HISTORY_PAGES = 10;
const MAX_HISTORY_SLICES_PER_PAGE = 200;
const MAX_SEALED_KEY_BYTES = 512;
const SEAL_IV_BYTES = 12;
const SEAL_TAG_BYTES = 16;
const SAFE_GATEWAY_CURSOR_RE = /^[A-Za-z0-9_.:=+-]{1,512}$/;
const SAFE_SEALED_TOKEN_RE = /^[A-Za-z0-9_-]{38,720}$/;
const VALID_AUDIT_STATUSES = new Set(['started', 'succeeded', 'failed', 'cancelled', 'timed_out', 'blocked', 'unknown']);

let ephemeralSealKey: Buffer = randomBytes(32);

function sessionKeyHash(key: string): string {
  return sha256Hex('gw-key:' + key, 24);
}

function buildChildAad(req: EpisodeRead, rootKeyHash: string, childHash: string, depth: number): Buffer {
  const { source_id, tenant, project, room } = req.scope;
  return Buffer.from(JSON.stringify([source_id, tenant, project, room, req.input.producer, rootKeyHash, childHash, depth]), 'utf8');
}

function sealChildKey(req: EpisodeRead, rootKeyHash: string, childKey: string, childHash: string, depth: number): string | undefined {
  const plain = Buffer.from(childKey, 'utf8');
  if (plain.length === 0 || plain.length > MAX_SEALED_KEY_BYTES) return undefined;
  const iv = randomBytes(SEAL_IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', req.cursorKey ?? ephemeralSealKey, iv, { authTagLength: SEAL_TAG_BYTES });
  cipher.setAAD(buildChildAad(req, rootKeyHash, childHash, depth));
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ct]).toString('base64url');
}

function unsealChildKey(req: EpisodeRead, rootKeyHash: string, token: string | undefined, childHash: string, depth: number): string | null {
  if (!token || !SAFE_SEALED_TOKEN_RE.test(token)) return null;
  try {
    const raw = Buffer.from(token, 'base64url');
    if (raw.length <= SEAL_IV_BYTES + SEAL_TAG_BYTES) return null;
    const iv = raw.subarray(0, SEAL_IV_BYTES);
    const tag = raw.subarray(SEAL_IV_BYTES, SEAL_IV_BYTES + SEAL_TAG_BYTES);
    const ct = raw.subarray(SEAL_IV_BYTES + SEAL_TAG_BYTES);
    const decipher = createDecipheriv('aes-256-gcm', req.cursorKey ?? ephemeralSealKey, iv, { authTagLength: SEAL_TAG_BYTES });
    decipher.setAAD(buildChildAad(req, rootKeyHash, childHash, depth));
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
    return sessionKeyHash(plain) === childHash ? plain : null;
  } catch {
    return null;
  }
}

export function clearGatewayKeyCacheForTest(): void {
  ephemeralSealKey = randomBytes(32);
}

function parsePendingChildren(raw: unknown): PendingChildRef[] {
  const pendingRaw = Array.isArray(raw) ? raw : [];
  const pendingChildren: PendingChildRef[] = [];
  for (const item of pendingRaw.slice(0, MAX_PENDING_CHILDREN)) {
    const rec = asRecord(item);
    if (
      rec &&
      typeof rec.h === 'string' &&
      /^[0-9a-f]{24}$/.test(rec.h) &&
      typeof rec.d === 'number' &&
      Number.isInteger(rec.d) &&
      rec.d >= 1 &&
      rec.d <= OPENCLAW_GATEWAY_MAX_DESCENDANT_DEPTH
    ) {
      const tRaw = nonEmptyString(rec.t);
      const t = tRaw && SAFE_SEALED_TOKEN_RE.test(tRaw) ? tRaw : undefined;
      pendingChildren.push({ h: rec.h, d: rec.d, ...(t ? { t } : {}) });
    }
  }
  return pendingChildren;
}

function parseGatewayCursor(raw: Record<string, unknown>, expectedRootKeyHash: string): { cursor: OpenClawGatewayCursor; rootChanged: boolean } {
  const c = asRecord(raw);
  if (!c || c.v !== 1) {
    return { cursor: { v: 1, rootKeyHash: expectedRootKeyHash }, rootChanged: false };
  }
  const storedRoot = nonEmptyString(c.rootKeyHash);
  if (storedRoot && storedRoot !== expectedRootKeyHash) {
    return { cursor: { v: 1, rootKeyHash: expectedRootKeyHash }, rootChanged: true };
  }
  const watermarkMs = typeof c.watermarkMs === 'number' && Number.isFinite(c.watermarkMs) && c.watermarkMs >= 0
    ? Math.floor(c.watermarkMs)
    : undefined;

  let sweep: GatewaySweepState | undefined;
  const sw = asRecord(c.sweep);
  if (sw) {
    const phase = sw.phase;
    const validPhase = phase === 'audit_run' || phase === 'audit_tool' || phase === 'discover' || phase === 'history';
    const afterMs = typeof sw.afterMs === 'number' && Number.isFinite(sw.afterMs) && sw.afterMs >= 0 ? Math.floor(sw.afterMs) : null;
    const beforeMs = typeof sw.beforeMs === 'number' && Number.isFinite(sw.beforeMs) && sw.beforeMs >= 0 ? Math.floor(sw.beforeMs) : null;
    const fp = typeof sw.fingerprint === 'string' && /^[0-9a-f]{16,32}$/.test(sw.fingerprint) ? sw.fingerprint : null;
    if (validPhase && afterMs !== null && beforeMs !== null && fp) {
      const visitedRaw = Array.isArray(sw.visitedHashes) ? sw.visitedHashes : [];
      const visitedHashes = visitedRaw
        .filter((v): v is string => typeof v === 'string' && /^[0-9a-f]{24}$/.test(v))
        .slice(0, MAX_VISITED_HASHES);
      const activeKeyHash = typeof sw.activeKeyHash === 'string' && (sw.activeKeyHash === '' || /^[0-9a-f]{24}$/.test(sw.activeKeyHash))
        ? sw.activeKeyHash
        : '';
      const activeDepth = typeof sw.activeDepth === 'number' && Number.isInteger(sw.activeDepth) && sw.activeDepth >= 0
        ? Math.min(sw.activeDepth, OPENCLAW_GATEWAY_MAX_DESCENDANT_DEPTH)
        : 0;
      const activeTokenRaw = nonEmptyString(sw.activeToken);
      const activeToken = activeTokenRaw && SAFE_SEALED_TOKEN_RE.test(activeTokenRaw) ? activeTokenRaw : undefined;
      const pageCursorRaw = nonEmptyString(sw.pageCursor);
      const pageCursor = pageCursorRaw ?? undefined;
      const pagesInPhase = typeof sw.pagesInPhase === 'number' && Number.isInteger(sw.pagesInPhase) && sw.pagesInPhase >= 0 ? sw.pagesInPhase : 0;
      const pageLimit = typeof sw.pageLimit === 'number' && Number.isInteger(sw.pageLimit) && sw.pageLimit >= 1
        ? Math.min(sw.pageLimit, OPENCLAW_GATEWAY_MAX_PAGE_LIMIT)
        : OPENCLAW_DEFAULT_MAX_EVENTS;
      const listOffset = typeof sw.listOffset === 'number' && Number.isInteger(sw.listOffset) && sw.listOffset >= 0 ? sw.listOffset : 0;
      const historyOffset = typeof sw.historyOffset === 'number' && Number.isInteger(sw.historyOffset) && sw.historyOffset >= 0 ? sw.historyOffset : undefined;
      const historyLastEventId =
        phase === 'history' && typeof sw.historyLastEventId === 'string' && sw.historyLastEventId.length > 0 && sw.historyLastEventId.length <= 256
          ? sw.historyLastEventId
          : undefined;
      const historyLastEventOccurrence =
        historyLastEventId !== undefined &&
        typeof sw.historyLastEventOccurrence === 'number' &&
        Number.isInteger(sw.historyLastEventOccurrence) &&
        sw.historyLastEventOccurrence >= 1 &&
        sw.historyLastEventOccurrence <= 10_000
          ? sw.historyLastEventOccurrence
          : undefined;
      const historyPageSlices =
        phase === 'history' &&
        typeof sw.historyPageSlices === 'number' &&
        Number.isInteger(sw.historyPageSlices) &&
        sw.historyPageSlices >= 1
          ? Math.min(sw.historyPageSlices, MAX_HISTORY_SLICES_PER_PAGE)
          : undefined;

      sweep = {
        afterMs,
        beforeMs,
        fingerprint: fp,
        phase,
        activeKeyHash,
        activeDepth,
        activeToken,
        pageCursor,
        pagesInPhase,
        pageLimit,
        listOffset,
        pendingChildren: parsePendingChildren(sw.pendingChildren),
        visitedHashes,
        discovered: sw.discovered === true,
        retentionGapLogged: sw.retentionGapLogged === true ? true : undefined,
        historyOffset,
        historyLastEventId,
        historyLastEventOccurrence,
        historyPageSlices,
        historyNoMaxBytes: sw.historyNoMaxBytes === true ? true : undefined,
      };
    }
  }

  return {
    cursor: {
      v: 1,
      rootKeyHash: expectedRootKeyHash,
      ...(watermarkMs !== undefined ? { watermarkMs } : {}),
      ...(sweep ? { sweep } : {}),
    },
    rootChanged: false,
  };
}

function serializeGatewayCursor(c: OpenClawGatewayCursor): Record<string, unknown> {
  const out: Record<string, unknown> = { v: 1, rootKeyHash: c.rootKeyHash };
  if (c.watermarkMs !== undefined) out.watermarkMs = c.watermarkMs;
  if (c.sweep) {
    const sw: Record<string, unknown> = {
      afterMs: c.sweep.afterMs,
      beforeMs: c.sweep.beforeMs,
      fingerprint: c.sweep.fingerprint,
      phase: c.sweep.phase,
      activeKeyHash: c.sweep.activeKeyHash,
      activeDepth: c.sweep.activeDepth,
      pagesInPhase: c.sweep.pagesInPhase,
      pageLimit: c.sweep.pageLimit,
      listOffset: c.sweep.listOffset,
      pendingChildren: c.sweep.pendingChildren.slice(0, MAX_PENDING_CHILDREN),
      visitedHashes: c.sweep.visitedHashes.slice(0, MAX_VISITED_HASHES),
      discovered: c.sweep.discovered,
    };
    if (c.sweep.activeToken) sw.activeToken = c.sweep.activeToken;
    if (c.sweep.pageCursor) sw.pageCursor = c.sweep.pageCursor;
    if (c.sweep.retentionGapLogged) sw.retentionGapLogged = true;
    if (c.sweep.historyOffset !== undefined) sw.historyOffset = c.sweep.historyOffset;
    if (c.sweep.historyLastEventId) {
      sw.historyLastEventId = c.sweep.historyLastEventId;
      if (c.sweep.historyLastEventOccurrence !== undefined && c.sweep.historyLastEventOccurrence >= 1) {
        sw.historyLastEventOccurrence = c.sweep.historyLastEventOccurrence;
      }
    }
    if (c.sweep.historyPageSlices !== undefined && c.sweep.historyPageSlices >= 1) {
      sw.historyPageSlices = c.sweep.historyPageSlices;
    }
    if (c.sweep.historyNoMaxBytes) sw.historyNoMaxBytes = true;
    out.sweep = sw;
  }
  return out;
}

function mapAuditStatus(eventType: 'agent_run' | 'tool_action', status: string): { kind: EpisodeKind; status: EpisodeStatus; toolExitOk?: boolean } {
  if (eventType === 'agent_run') {
    switch (status) {
      case 'started': return { kind: 'run', status: 'running' };
      case 'succeeded': return { kind: 'run', status: 'completed' };
      case 'failed': return { kind: 'run', status: 'failed' };
      case 'cancelled': return { kind: 'run', status: 'cancelled' };
      case 'timed_out': return { kind: 'run', status: 'timeout' };
      case 'blocked': return { kind: 'run', status: 'blocked' };
      default: return { kind: 'run', status: 'unknown' };
    }
  }
  switch (status) {
    case 'started': return { kind: 'tool_call', status: 'running' };
    case 'succeeded': return { kind: 'tool_result', status: 'ok', toolExitOk: true };
    case 'failed': return { kind: 'tool_result', status: 'error', toolExitOk: false };
    case 'cancelled': return { kind: 'tool_result', status: 'cancelled', toolExitOk: false };
    case 'timed_out': return { kind: 'tool_result', status: 'timeout', toolExitOk: false };
    case 'blocked': return { kind: 'tool_result', status: 'blocked', toolExitOk: false };
    default: return { kind: 'tool_result', status: 'unknown' };
  }
}

function classifyCaughtError(err: unknown): { kind: 'unreachable' | 'auth' | 'failed' | 'audit_unavailable' | 'oversized' | 'invalid_response' } {
  if (err instanceof GatewayTransportError) return { kind: err.kind };
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
  if (code === 'archive_gateway_auth') return { kind: 'auth' };
  if (code === 'archive_gateway_unreachable') return { kind: 'unreachable' };
  return { kind: 'failed' };
}

function advanceAfterAuditTool(cursor: OpenClawGatewayCursor, includeHistory: boolean): boolean {
  const sw = cursor.sweep;
  if (!sw) return false;
  sw.pageCursor = undefined;
  sw.pagesInPhase = 0;

  if (!sw.discovered) {
    sw.phase = 'discover';
    sw.listOffset = 0;
    sw.activeToken = undefined;
    return true;
  }
  if (sw.pendingChildren.length > 0) {
    const next = sw.pendingChildren.shift()!;
    sw.activeKeyHash = next.h;
    sw.activeDepth = next.d;
    sw.activeToken = next.t;
    sw.phase = 'audit_run';
    return true;
  }
  if (includeHistory) {
    sw.activeKeyHash = '';
    sw.activeDepth = 0;
    sw.activeToken = undefined;
    sw.phase = 'history';
    sw.historyOffset = 0;
    sw.historyLastEventId = undefined;
    sw.historyLastEventOccurrence = undefined;
    sw.historyPageSlices = undefined;
    return true;
  }
  cursor.watermarkMs = Math.max(cursor.watermarkMs ?? 0, sw.beforeMs);
  cursor.sweep = undefined;
  return false;
}

function finishSweep(cursor: OpenClawGatewayCursor): void {
  if (cursor.sweep) {
    cursor.watermarkMs = Math.max(cursor.watermarkMs ?? 0, cursor.sweep.beforeMs);
    cursor.sweep = undefined;
  }
}

function extractLineageRows(
  sessions: unknown[],
  ctx: GatewaySliceContext,
  maxDiscover: number,
): { discovered: Array<{ row: Record<string, unknown>; key: string; depth: number; parentKey: string }>; truncatedByBudget: boolean } {
  const { req, rootSessionKey, rootKeyHash, sweep, maxDepth, gaps } = ctx;
  const byParent = new Map<string, Array<{ row: Record<string, unknown>; key: string }>>();
  for (const item of sessions) {
    const row = asRecord(item);
    if (!row) continue;
    const key = nonEmptyString(row.key);
    if (!key) continue;
    const parentKey = firstString(row.parentSessionKey, row.spawnedBy);
    if (!parentKey) continue;
    const list = byParent.get(parentKey);
    if (list) list.push({ row, key });
    else byParent.set(parentKey, [{ row, key }]);
  }

  const visited = new Set<string>(sweep.visitedHashes);
  const rootHash = sessionKeyHash(rootSessionKey);
  const priorDiscovered = new Set<string>(sweep.visitedHashes);
  priorDiscovered.delete(rootHash);
  visited.add(rootHash);

  const queue: Array<{ key: string; depth: number }> = [{ key: rootSessionKey, depth: 0 }];
  for (const p of sweep.pendingChildren) {
    const unsealed = unsealChildKey(req, rootKeyHash, p.t, p.h, p.d);
    if (unsealed) queue.push({ key: unsealed, depth: p.d });
  }

  const discovered: Array<{ row: Record<string, unknown>; key: string; depth: number; parentKey: string }> = [];
  const bfsSeenParents = new Set<string>();
  const seenInPass = new Set<string>([rootHash]);
  let truncatedByBudget = false;

  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (bfsSeenParents.has(cur.key)) continue;
    bfsSeenParents.add(cur.key);
    seenInPass.add(sessionKeyHash(cur.key));

    for (const child of byParent.get(cur.key) ?? []) {
      const childHash = sessionKeyHash(child.key);
      if (seenInPass.has(childHash)) {
        addGap(gaps, 'lineage_cycle');
        continue;
      }
      if (priorDiscovered.has(childHash)) {
        seenInPass.add(childHash);
        continue;
      }
      if (visited.has(childHash)) {
        addGap(gaps, 'lineage_cycle');
        continue;
      }
      const nextDepth = cur.depth + 1;
      if (nextDepth > maxDepth) {
        addGap(gaps, 'descendant_depth_cap');
        continue;
      }
      if (sweep.pendingChildren.length + discovered.length >= MAX_PENDING_CHILDREN) {
        addGap(gaps, 'descendant_count_cap');
        continue;
      }
      if (discovered.length >= maxDiscover) {
        truncatedByBudget = true;
        break;
      }
      seenInPass.add(childHash);
      visited.add(childHash);
      discovered.push({ row: child.row, key: child.key, depth: nextDepth, parentKey: cur.key });
      queue.push({ key: child.key, depth: nextDepth });
    }
    if (truncatedByBudget) break;
  }

  sweep.visitedHashes = [...visited].slice(0, MAX_VISITED_HASHES);
  return { discovered, truncatedByBudget };
}

function resolveVerifiedLineageMap(
  sessions: unknown[],
  rootSessionKey: string,
  maxDepth: number,
): Map<string, { key: string; depth: number }> {
  const byParent = new Map<string, string[]>();
  for (const item of sessions) {
    const row = asRecord(item);
    if (!row) continue;
    const key = nonEmptyString(row.key);
    const parentKey = firstString(row.parentSessionKey, row.spawnedBy);
    if (!key || !parentKey) continue;
    const list = byParent.get(parentKey);
    if (list) list.push(key);
    else byParent.set(parentKey, [key]);
  }
  const verified = new Map<string, { key: string; depth: number }>();
  const seen = new Set<string>([rootSessionKey]);
  const queue: Array<{ key: string; depth: number }> = [{ key: rootSessionKey, depth: 0 }];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (cur.depth >= maxDepth) continue;
    for (const childKey of byParent.get(cur.key) ?? []) {
      if (seen.has(childKey)) continue;
      seen.add(childKey);
      const nextDepth = cur.depth + 1;
      verified.set(sessionKeyHash(childKey), { key: childKey, depth: nextDepth });
      queue.push({ key: childKey, depth: nextDepth });
    }
  }
  return verified;
}

function initializeSweep(
  req: EpisodeRead,
  cursor: OpenClawGatewayCursor,
  rootSessionKey: string,
  rootKeyHash: string,
  sinceMs: number | null,
  untilMs: number | null,
  nowMs: number,
  maxEvents: number,
  gaps: Record<string, number>,
): GatewaySweepState {
  const effectiveBeforeMs = untilMs ?? nowMs;
  let effectiveAfterMs: number;
  if (cursor.watermarkMs !== undefined) {
    effectiveAfterMs = Math.max(sinceMs ?? 0, cursor.watermarkMs - OPENCLAW_GATEWAY_OVERLAP_MS);
    if (req.live && Math.floor(cursor.watermarkMs / 86400000) < Math.floor(effectiveBeforeMs / 86400000)) {
      effectiveAfterMs = Math.max(sinceMs ?? 0, effectiveBeforeMs - OPENCLAW_GATEWAY_RETENTION_MS);
    }
  } else {
    effectiveAfterMs = sinceMs ?? Math.max(0, effectiveBeforeMs - OPENCLAW_GATEWAY_RETENTION_MS);
  }
  if (effectiveAfterMs > effectiveBeforeMs) effectiveAfterMs = effectiveBeforeMs;

  const retentionCutoff = nowMs - OPENCLAW_GATEWAY_RETENTION_MS;
  let retentionGapLogged = false;
  if (effectiveAfterMs < retentionCutoff) {
    addGap(gaps, 'producer_retention_exceeded');
    retentionGapLogged = true;
  }

  const rootHash24 = sessionKeyHash(rootSessionKey);
  const initialLimit = Math.max(1, Math.min(maxEvents, OPENCLAW_GATEWAY_MAX_PAGE_LIMIT));
  const sweep: GatewaySweepState = {
    afterMs: effectiveAfterMs,
    beforeMs: effectiveBeforeMs,
    fingerprint: sha256Hex(rootKeyHash + '|' + effectiveAfterMs + '|' + effectiveBeforeMs, 24),
    phase: 'audit_run',
    activeKeyHash: '',
    activeDepth: 0,
    pagesInPhase: 0,
    pageLimit: initialLimit,
    listOffset: 0,
    pendingChildren: [],
    visitedHashes: [rootHash24],
    discovered: false,
    retentionGapLogged: retentionGapLogged || undefined,
  };
  cursor.sweep = sweep;
  return sweep;
}

async function runColdResumeSlice(ctx: GatewaySliceContext): Promise<EpisodeSlice> {
  const { req, cursor, sweep, rootSessionKey, rootKeyHash, maxDepth, includeHistory, transport, callOpts, gaps } = ctx;
  let rawDoc: unknown;
  try {
    rawDoc = await transport.call('sessions.list', { limit: 100, ...(sweep.listOffset ? { offset: sweep.listOffset } : {}) }, callOpts);
  } catch (err) {
    if (classifyCaughtError(err).kind === 'oversized') {
      addGap(gaps, 'sessions_list_oversized');
      sweep.listOffset = 0;
      sweep.activeToken = undefined;
      const more = advanceAfterAuditTool(cursor, includeHistory);
      return { events: [], cursor: serializeGatewayCursor(cursor), gaps, bytes: 0, more };
    }
    return handleTransportFailure(err, cursor, gaps, 'discover', includeHistory);
  }
  const bytes = safeJsonByteLength(rawDoc);
  if (bytes > ctx.maxBytes) {
    addGap(gaps, 'sessions_list_oversized');
    sweep.listOffset = 0;
    sweep.activeToken = undefined;
    const more = advanceAfterAuditTool(cursor, includeHistory);
    return { events: [], cursor: serializeGatewayCursor(cursor), gaps, bytes: 0, more };
  }
  const doc = asRecord(rawDoc);
  if (!doc || !Array.isArray(doc.sessions)) {
    addGap(gaps, 'invalid_gateway_response');
    return { events: [], cursor: serializeGatewayCursor(cursor), gaps, bytes, more: false, retry: 'failed' };
  }

  const verified = resolveVerifiedLineageMap(doc.sessions, rootSessionKey, maxDepth);
  for (const child of sweep.pendingChildren) {
    const match = verified.get(child.h);
    if (match) child.t = sealChildKey(req, rootKeyHash, match.key, child.h, child.d);
  }
  const activeMatch = verified.get(sweep.activeKeyHash);
  if (activeMatch) {
    sweep.activeToken = sealChildKey(req, rootKeyHash, activeMatch.key, sweep.activeKeyHash, sweep.activeDepth);
    if (sweep.activeToken) {
      sweep.listOffset = 0;
      return { events: [], cursor: serializeGatewayCursor(cursor), gaps, bytes, more: true };
    }
  }
  if (doc.hasMore === true && typeof doc.nextOffset === 'number' && doc.nextOffset > sweep.listOffset && sweep.listOffset < 100 * MAX_LIST_PAGES) {
    sweep.listOffset = doc.nextOffset;
    return { events: [], cursor: serializeGatewayCursor(cursor), gaps, bytes, more: true };
  }

  sweep.listOffset = 0;
  sweep.activeToken = undefined;
  addGap(gaps, 'descendant_vanished');
  const more = advanceAfterAuditTool(cursor, includeHistory);
  return { events: [], cursor: serializeGatewayCursor(cursor), gaps, bytes, more };
}

function mapAuditEventRecord(
  item: unknown,
  ctx: GatewaySliceContext,
  activeSessionKey: string,
  isRoot: boolean,
): EpisodeEvent | null {
  const { req, sweep, dict, sinceMs, untilMs, gaps } = ctx;
  const rec = asRecord(item);
  if (!rec) {
    addGap(gaps, 'invalid_event_shape');
    return null;
  }
  if (rec.schemaVersion !== 1) {
    addGap(gaps, 'unsupported_schema_version');
    return null;
  }
  const eventType = nonEmptyString(rec.eventType);
  if (eventType === 'inbound_message' || eventType === 'outbound_message' || rec.kind === 'message') {
    addGap(gaps, 'message_event_ignored');
    return null;
  }
  if (eventType !== 'agent_run' && eventType !== 'tool_action') {
    addGap(gaps, 'unsupported_event_type');
    return null;
  }
  if (rec.kind !== eventType) {
    addGap(gaps, 'invalid_event_shape');
    return null;
  }

  const eventId = nonEmptyString(rec.eventId);
  const action = nonEmptyString(rec.action);
  const statusRaw = nonEmptyString(rec.status);
  const agentId = nonEmptyString(rec.agentId);
  const runIdRaw = nonEmptyString(rec.runId);
  const seq = typeof rec.sequence === 'number' && Number.isInteger(rec.sequence) ? rec.sequence : null;
  const srcSeq = typeof rec.sourceSequence === 'number' && Number.isInteger(rec.sourceSequence) ? rec.sourceSequence : null;
  const occurredIso = normalizeUtcTimestamp(rec.occurredAt);
  const hasActor = rec.actor !== undefined && rec.actor !== null;
  const hasRedaction = rec.redaction !== undefined && rec.redaction !== null;

  if (!eventId || !action || !statusRaw || !VALID_AUDIT_STATUSES.has(statusRaw) || !agentId || !runIdRaw || seq === null || srcSeq === null || !occurredIso || !hasActor || !hasRedaction) {
    addGap(gaps, 'invalid_event_shape');
    return null;
  }

  const evSessionKey = nonEmptyString(rec.sessionKey);
  if (evSessionKey && evSessionKey !== activeSessionKey) {
    addGap(gaps, 'session_key_mismatch');
    return null;
  }

  const occurredMs = Date.parse(occurredIso);
  if (occurredMs < sweep.afterMs || occurredMs > sweep.beforeMs) return null;
  if (sinceMs !== null && occurredMs < sinceMs) return null;
  if (untilMs !== null && occurredMs > untilMs) return null;

  const producer = req.input.producer;
  const mapped = mapAuditStatus(eventType, statusRaw);
  const ev = eventBase(req, mapped.kind, 'oc-gw:audit:' + eventId);
  ev.seq = seq;
  const auditVoice = extractExplicitVoiceIdentity(rec);
  if (auditVoice.status === 'ok') ev.voice_ref = auditVoice.value.voiceRef;
  else if (auditVoice.status === 'conflict') {
    addGap(gaps, 'conflicting_voice_ref');
    pushUnknown(ev, 'voice_ref');
  }
  ev.occurred_at = occurredIso;
  ev.status = mapped.status;
  if (mapped.toolExitOk !== undefined) ev.tool_exit_ok = mapped.toolExitOk;
  ev.runtime = 'openclaw';

  ev.run_id = isRoot ? resolveRootRunId(req, runIdRaw) : opaqueId('run', producer, runIdRaw);
  ev.parent_run_id = !isRoot && sweep.activeDepth === 1 ? (req.input.run_id ?? null) : null;

  const rawSessionId = nonEmptyString(rec.sessionId);
  ev.session_id = isRoot
    ? resolveRootSessionId(req, rawSessionId, false)
    : (rawSessionId ? opaqueId('session', producer, rawSessionId) : null);
  if (!ev.session_id) pushUnknown(ev, 'session_id');

  ev.worker_id = isRoot
    ? resolveRootWorkerId(req, agentId)
    : opaqueId('worker', producer, activeSessionKey);

  if (eventType === 'tool_action') {
    const rawCallId = nonEmptyString(rec.toolCallId);
    ev.call_id = resolveCallId(req, rawCallId, 'audit');
    if (!ev.call_id) pushUnknown(ev, 'call_id');

    const rawToolName = nonEmptyString(rec.toolName);
    if (rawToolName) {
      const mappedTool = mapDictionaryToken(rawToolName, dict);
      if (mappedTool) ev.tool = mappedTool;
      else {
        pushUnknown(ev, 'tool');
        addGap(gaps, 'unmapped_tool');
      }
    } else {
      pushUnknown(ev, 'tool');
    }

    if (mapped.kind === 'tool_call') pushUnknown(ev, 'args');
    else pushUnknown(ev, 'result');
  }

  const rawErrorCode = nonEmptyString(rec.errorCode);
  if (rawErrorCode) {
    const mappedErr = mapErrorCode(rawErrorCode, dict);
    if (mappedErr) ev.error_code = mappedErr;
    else {
      pushUnknown(ev, 'error_code');
      addGap(gaps, 'unmapped_error_code');
    }
  }
  if (mapped.status === 'failed' || mapped.status === 'error' || mapped.status === 'timeout') {
    pushUnknown(ev, 'reason');
  }

  return ev;
}

async function runAuditPhaseSlice(ctx: GatewaySliceContext, activeSessionKey: string, isRoot: boolean): Promise<EpisodeSlice> {
  const { cursor, sweep, maxBytes, maxEvents, includeHistory, transport, callOpts, gaps } = ctx;
  const auditKind = sweep.phase === 'audit_run' ? 'agent_run' : 'tool_action';
  const limit = Math.max(1, Math.min(sweep.pageLimit, maxEvents, OPENCLAW_GATEWAY_MAX_PAGE_LIMIT));
  const binding = `${ctx.rootKeyHash}:${sweep.fingerprint}:${sweep.activeKeyHash}:${auditKind}`;
  const [fingerprint, sealed] = (sweep.pageCursor ?? '').split('.');
  const page = sweep.pageCursor ? unsealChildKey(ctx.req, binding, sealed, fingerprint, -1) : null;
  if (sweep.pageCursor && !page) {
    addGap(gaps, 'invalid_gateway_cursor');
    return { events: [], cursor: ctx.req.cursor, gaps, bytes: 0, more: false, retry: 'generation_changed' };
  }

  const params: Record<string, unknown> = {
    sessionKey: activeSessionKey,
    kind: auditKind,
    after: sweep.afterMs,
    before: sweep.beforeMs,
    limit,
    ...(page ? { cursor: page } : {}),
  };

  let rawDoc: unknown;
  try {
    rawDoc = await transport.call('audit.activity.list', params, callOpts);
  } catch (err) {
    return handleTransportFailure(err, cursor, gaps, sweep.phase, includeHistory);
  }

  const bytes = safeJsonByteLength(rawDoc);
  if (bytes > maxBytes) return handleOversizedPage(cursor, gaps);

  const doc = asRecord(rawDoc);
  if (!doc || !Array.isArray(doc.events)) {
    addGap(gaps, 'invalid_gateway_response');
    return { events: [], cursor: serializeGatewayCursor(cursor), gaps, bytes, more: false, retry: 'failed' };
  }
  if (doc.nextCursor !== undefined && doc.nextCursor !== null && typeof doc.nextCursor !== 'string') {
    addGap(gaps, 'invalid_gateway_response');
    return { events: [], cursor: serializeGatewayCursor(cursor), gaps, bytes, more: false, retry: 'failed' };
  }

  const rawItems = doc.events;
  if (rawItems.length > limit) {
    addGap(gaps, 'gateway_limit_exceeded');
    return { events: [], cursor: serializeGatewayCursor(cursor), gaps, bytes, more: false, retry: 'failed' };
  }

  const events: EpisodeEvent[] = [];
  for (const item of rawItems.slice(0, maxEvents)) {
    const mapped = mapAuditEventRecord(item, ctx, activeSessionKey, isRoot);
    if (mapped) events.push(mapped);
  }

  const nextCursor = nonEmptyString(doc.nextCursor);
  if (nextCursor) {
    if (!SAFE_GATEWAY_CURSOR_RE.test(nextCursor) || nextCursor === page) {
      addGap(gaps, 'unsafe_gateway_cursor');
      return { events: [], cursor: ctx.req.cursor, gaps, bytes, more: false, retry: 'invalid_input' };
    } else if (sweep.pagesInPhase + 1 >= MAX_AUDIT_PAGES_PER_PHASE) {
      addGap(gaps, 'gateway_page_cap');
      return { events: [], cursor: ctx.req.cursor, gaps, bytes, more: false, retry: 'invalid_input' };
    } else {
      const hash = sessionKeyHash(nextCursor);
      sweep.pageCursor = hash + '.' + sealChildKey(ctx.req, binding, nextCursor, hash, -1);
      sweep.pagesInPhase += 1;
      return { events, cursor: serializeGatewayCursor(cursor), gaps, bytes, more: true };
    }
  }

  if (sweep.phase === 'audit_run') {
    sweep.phase = 'audit_tool';
    sweep.pageCursor = undefined;
    sweep.pagesInPhase = 0;
    return { events, cursor: serializeGatewayCursor(cursor), gaps, bytes, more: true };
  }

  const more = advanceAfterAuditTool(cursor, includeHistory);
  return { events, cursor: serializeGatewayCursor(cursor), gaps, bytes, more };
}

async function runDiscoverPhaseSlice(ctx: GatewaySliceContext): Promise<EpisodeSlice> {
  const { req, cursor, sweep, rootKeyHash, maxBytes, includeHistory, sinceMs, untilMs, transport, callOpts, gaps } = ctx;
  let rawDoc: unknown;
  try {
    rawDoc = await transport.call('sessions.list', { limit: 100, ...(sweep.listOffset ? { offset: sweep.listOffset } : {}) }, callOpts);
  } catch (err) {
    return handleTransportFailure(err, cursor, gaps, 'discover', includeHistory);
  }

  const bytes = safeJsonByteLength(rawDoc);
  if (bytes > maxBytes) {
    addGap(gaps, 'sessions_list_oversized');
    sweep.discovered = true;
    const more = advanceAfterAuditTool(cursor, includeHistory);
    return { events: [], cursor: serializeGatewayCursor(cursor), gaps, bytes: 0, more };
  }

  const doc = asRecord(rawDoc);
  if (!doc || !Array.isArray(doc.sessions)) {
    addGap(gaps, 'invalid_gateway_response');
    return { events: [], cursor: serializeGatewayCursor(cursor), gaps, bytes, more: false, retry: 'failed' };
  }

  const { discovered: newlyFound, truncatedByBudget } = extractLineageRows(doc.sessions, ctx, Math.max(0, ctx.maxEvents));
  const events: EpisodeEvent[] = [];
  for (const item of newlyFound) {
    const childHash = sessionKeyHash(item.key);
    const sealed = sealChildKey(req, rootKeyHash, item.key, childHash, item.depth);
    sweep.pendingChildren.push({ h: childHash, d: item.depth, ...(sealed ? { t: sealed } : {}) });

    const createdAtIso = normalizeUtcTimestamp(item.row.createdAt);
    const createdMs = createdAtIso ? Date.parse(createdAtIso) : null;
    const withinWindow = createdMs !== null
      ? createdMs >= sweep.afterMs
        && createdMs <= sweep.beforeMs
        && (sinceMs === null || createdMs >= sinceMs)
        && (untilMs === null || createdMs <= untilMs)
      : !(req.live && sinceMs !== null) && untilMs === null;
    if (!withinWindow) continue;

    const childSessionId = nonEmptyString(item.row.sessionId);
    const del = eventBase(
      req,
      'delegation',
      'oc-gw:spawn:' + sessionKeyHash(item.parentKey) + ':' + childHash + ':' + (childSessionId ? sha256Hex(childSessionId, 12) : 'nosid'),
    );
    del.occurred_at = createdAtIso;
    if (!del.occurred_at) pushUnknown(del, 'occurred_at');
    del.status = 'ok';
    del.parent_run_id = item.depth === 1 ? (req.input.run_id ?? null) : null;
    del.run_id = null;
    del.session_id = childSessionId ? opaqueId('session', req.input.producer, childSessionId) : null;
    if (!del.session_id) pushUnknown(del, 'session_id');
    del.worker_id = opaqueId('worker', req.input.producer, item.key);
    del.runtime = 'openclaw';
    events.push(del);
  }

  if (truncatedByBudget) {
    return { events, cursor: serializeGatewayCursor(cursor), gaps, bytes, more: true };
  }

  if (doc.hasMore === true && typeof doc.nextOffset === 'number' && doc.nextOffset > sweep.listOffset && sweep.pagesInPhase + 1 < MAX_LIST_PAGES) {
    sweep.listOffset = doc.nextOffset;
    sweep.pagesInPhase += 1;
    return { events, cursor: serializeGatewayCursor(cursor), gaps, bytes, more: true };
  }

  sweep.discovered = true;
  sweep.listOffset = 0;
  sweep.pagesInPhase = 0;
  const more = advanceAfterAuditTool(cursor, includeHistory);
  return { events, cursor: serializeGatewayCursor(cursor), gaps, bytes, more };
}

function mapHistoryMessageEvents(
  rawMsg: unknown,
  ctx: GatewaySliceContext,
  sessionHandle: string | null,
  runHandle: string | null,
  workerHandle: string | undefined,
  room: number,
  unmappedFlags: boolean[],
): EpisodeEvent[] {
  const { req, sweep, rootKeyHash, dict, sinceMs, untilMs } = ctx;
  const msg = asRecord(rawMsg);
  if (!msg || room <= 0) return [];
  const oc = asRecord(msg.__openclaw);
  let fallbackMsgId: string | undefined;
  const ocId = nonEmptyString(oc?.id);
  if (!ocId) {
    try {
      fallbackMsgId = 'hist-' + sha256Hex(JSON.stringify(msg)).slice(0, 16);
    } catch {
      fallbackMsgId = 'hist-' + String(sweep.historyOffset ?? 0);
    }
  }
  const msgId = ocId ?? fallbackMsgId!;
  const occurredAt = normalizeUtcTimestamp(msg.timestamp ?? oc?.recordTimestampMs);
  const ms = occurredAt ? Date.parse(occurredAt) : null;
  if (ms !== null) {
    if (ms < sweep.afterMs || ms > sweep.beforeMs) return [];
    if (sinceMs !== null && ms < sinceMs) return [];
    if (untilMs !== null && ms > untilMs) return [];
  } else if (sinceMs !== null || untilMs !== null) {
    return [];
  }

  const histVoice = extractExplicitVoiceIdentity(msg);
  let histVoiceConflictRecorded = false;
  const attachHistVoice = (ev: EpisodeEvent) => {
    if (histVoice.status === 'ok') ev.voice_ref = histVoice.value.voiceRef;
    else if (histVoice.status === 'conflict') {
      pushUnknown(ev, 'voice_ref');
      if (!histVoiceConflictRecorded) {
        addGap(ctx.gaps, 'conflicting_voice_ref');
        histVoiceConflictRecorded = true;
      }
    }
  };
  const role = nonEmptyString(msg.role);
  if (role === 'system' && oc?.kind === 'reset') {
    const ev = eventBase(req, 'restart', 'oc-gw:hist:' + rootKeyHash + ':' + msgId + ':reset');
    ev.occurred_at = occurredAt;
    if (!occurredAt) pushUnknown(ev, 'occurred_at');
    ev.status = 'ok';
    ev.run_id = runHandle;
    ev.session_id = sessionHandle;
    if (workerHandle) ev.worker_id = workerHandle;
    ev.runtime = 'openclaw';
    attachHistVoice(ev);
    unmappedFlags.push(false);
    return [ev];
  }

  if (role === 'custom' && nonEmptyString(msg.customType) === 'run-failed-before-reply') {
    const ev = eventBase(req, 'run', 'oc-gw:hist:' + rootKeyHash + ':' + msgId + ':fail');
    ev.occurred_at = occurredAt;
    if (!occurredAt) pushUnknown(ev, 'occurred_at');
    ev.status = 'failed';
    ev.run_id = runHandle;
    ev.session_id = sessionHandle;
    if (workerHandle) ev.worker_id = workerHandle;
    ev.runtime = 'openclaw';
    pushUnknown(ev, 'reason');
    attachHistVoice(ev);
    unmappedFlags.push(false);
    return [ev];
  }

  if (role !== 'assistant' || !Array.isArray(msg.content)) return [];

  const events: EpisodeEvent[] = [];
  for (let b = 0; b < msg.content.length && events.length < room; b++) {
    const block = asRecord(msg.content[b]);
    if (!block) continue;
    if (block.type !== 'toolCall' && block.type !== 'tool_use') continue;
    const rawCallId = firstString(block.id, block.callId, block.toolCallId);
    const rawTool = nonEmptyString(block.name);
    const ev = eventBase(req, 'tool_call', 'oc-gw:hist:' + rootKeyHash + ':' + msgId + ':call:' + (rawCallId ?? String(b)));
    ev.occurred_at = occurredAt;
    if (!occurredAt) pushUnknown(ev, 'occurred_at');
    ev.status = 'pending';
    ev.run_id = runHandle;
    ev.session_id = sessionHandle;
    if (workerHandle) ev.worker_id = workerHandle;
    ev.call_id = resolveCallId(req, rawCallId);
    if (!ev.call_id) pushUnknown(ev, 'call_id');
    let unmapped = false;
    if (rawTool) {
      const mappedTool = mapDictionaryToken(rawTool, dict);
      if (mappedTool) ev.tool = mappedTool;
      else {
        pushUnknown(ev, 'tool');
        unmapped = true;
      }
    } else {
      pushUnknown(ev, 'tool');
    }
    pushUnknown(ev, 'args');
    ev.runtime = 'openclaw';
    attachHistVoice(ev);
    events.push(ev);
    unmappedFlags.push(unmapped);
  }
  return events;
}

async function runHistoryPhaseSlice(ctx: GatewaySliceContext): Promise<EpisodeSlice> {
  const { req, cursor, sweep, rootSessionKey, maxBytes, maxEvents, includeHistory, transport, callOpts, gaps } = ctx;
  const histLimit = Math.max(1, Math.min(sweep.pageLimit, 100));
  const params: Record<string, unknown> = {
    sessionKey: rootSessionKey,
    limit: histLimit,
    ...(sweep.historyOffset ? { offset: sweep.historyOffset } : {}),
    ...(sweep.historyNoMaxBytes ? {} : { maxBytes: Math.min(maxBytes, 512 * 1024) }),
  };

  let rawDoc: unknown;
  try {
    rawDoc = await transport.call('chat.history', params, callOpts);
  } catch (err) {
    const classified = classifyCaughtError(err);
    if (classified.kind === 'failed' && !sweep.historyNoMaxBytes) {
      sweep.historyNoMaxBytes = true;
      return { events: [], cursor: serializeGatewayCursor(cursor), gaps, bytes: 0, more: true };
    }
    if (classified.kind === 'audit_unavailable' || classified.kind === 'failed' || classified.kind === 'invalid_response') {
      addGap(gaps, 'chat_history_unavailable');
      finishSweep(cursor);
      return { events: [], cursor: serializeGatewayCursor(cursor), gaps, bytes: 0, more: false };
    }
    return handleTransportFailure(err, cursor, gaps, 'history', includeHistory);
  }

  const bytes = safeJsonByteLength(rawDoc);
  if (bytes > ctx.maxBytes) {
    addGap(gaps, 'chat_history_oversized');
    finishSweep(cursor);
    return { events: [], cursor: serializeGatewayCursor(cursor), gaps, bytes: 0, more: false };
  }
  const doc = asRecord(rawDoc);
  if (!doc || !Array.isArray(doc.messages)) {
    addGap(gaps, 'chat_history_unavailable');
    finishSweep(cursor);
    return { events: [], cursor: serializeGatewayCursor(cursor), gaps, bytes, more: false };
  }

  const rawSessionId = nonEmptyString(doc.sessionId);
  const sessionHandle = resolveRootSessionId(req, rawSessionId, false);
  const runHandle = resolveRootRunId(req, undefined);
  const workerHandle = resolveRootWorkerId(req, undefined);
  const pageEvents: EpisodeEvent[] = [];
  const pageUnmapped: boolean[] = [];

  for (let idx = 0; idx < doc.messages.length; idx++) {
    pageEvents.push(...mapHistoryMessageEvents(doc.messages[idx], ctx, sessionHandle, runHandle, workerHandle, Number.MAX_SAFE_INTEGER, pageUnmapped));
  }

  let startIdx = 0;
  let drifted = false;
  if (sweep.historyLastEventId !== undefined) {
    const targetOcc = sweep.historyLastEventOccurrence ?? 1;
    let matchIdx = -1;
    let seen = 0;
    for (let i = 0; i < pageEvents.length; i++) {
      if (pageEvents[i]!.event_id === sweep.historyLastEventId) {
        seen++;
        if (seen === targetOcc) {
          matchIdx = i;
          break;
        }
      }
    }
    if (matchIdx >= 0) {
      startIdx = matchIdx + 1;
    } else {
      startIdx = 0;
      drifted = true;
    }
  }

  const events = pageEvents.slice(startIdx, startIdx + maxEvents);
  for (let i = startIdx; i < startIdx + events.length; i++) {
    if (pageUnmapped[i]) addGap(gaps, 'unmapped_tool');
  }

  const exhaustedPage = startIdx + events.length >= pageEvents.length;
  if (!exhaustedPage && events.length > 0) {
    const nextSlices = (sweep.historyPageSlices ?? 0) + 1;
    if (drifted) sweep.pagesInPhase += 1;
    if (nextSlices >= MAX_HISTORY_SLICES_PER_PAGE || (drifted && sweep.pagesInPhase >= MAX_HISTORY_PAGES)) {
      sweep.historyLastEventId = undefined;
      sweep.historyLastEventOccurrence = undefined;
      sweep.historyPageSlices = undefined;
      addGap(gaps, 'chat_history_truncated');
      finishSweep(cursor);
      return { events, cursor: serializeGatewayCursor(cursor), gaps, bytes, more: false };
    }
    const lastEmittedIdx = startIdx + events.length - 1;
    const lastId = events[events.length - 1]!.event_id;
    let occ = 0;
    for (let i = 0; i <= lastEmittedIdx; i++) {
      if (pageEvents[i]!.event_id === lastId) occ++;
    }
    sweep.historyLastEventId = lastId;
    sweep.historyLastEventOccurrence = occ;
    sweep.historyPageSlices = nextSlices;
    return { events, cursor: serializeGatewayCursor(cursor), gaps, bytes, more: true };
  }
  sweep.historyLastEventId = undefined;
  sweep.historyLastEventOccurrence = undefined;
  sweep.historyPageSlices = undefined;

  if (doc.hasMore === true && typeof doc.nextOffset === 'number' && doc.nextOffset > (sweep.historyOffset ?? 0) && sweep.pagesInPhase + 1 < MAX_HISTORY_PAGES) {
    sweep.historyOffset = doc.nextOffset;
    sweep.pagesInPhase += 1;
    return { events, cursor: serializeGatewayCursor(cursor), gaps, bytes, more: true };
  }

  finishSweep(cursor);
  return { events, cursor: serializeGatewayCursor(cursor), gaps, bytes, more: false };
}

export async function readOpenClawGateway(req: EpisodeRead, opts: OpenClawGatewayOptions = {}): Promise<EpisodeSlice> {
  const gaps: Record<string, number> = {};
  const rootSessionKey = nonEmptyString(req.input.session_key?.trim());
  if (!rootSessionKey) {
    addGap(gaps, 'missing_session_key');
    return { events: [], cursor: {}, gaps, bytes: 0, more: false, retry: 'invalid_input' };
  }

  const rootKeyHash = opaqueId('gw-root', rootSessionKey);
  const { cursor, rootChanged } = parseGatewayCursor(req.cursor, rootKeyHash);
  if (rootChanged) {
    addGap(gaps, 'session_key_changed');
    return { events: [], cursor: serializeGatewayCursor(cursor), gaps, bytes: 0, more: false, retry: 'generation_changed' };
  }

  const nowMs = (opts.now ?? Date.now)();
  const minLaunchBudgetMs = opts.minLaunchBudgetMs ?? OPENCLAW_GATEWAY_MIN_LAUNCH_BUDGET_MS;
  let effectiveHardDeadlineMs = opts.gateway?.hardDeadlineMs ?? OPENCLAW_GATEWAY_HARD_DEADLINE_MS;
  if (req.deadline > 0) {
    const remainingMs = req.deadline - nowMs;
    if (remainingMs < minLaunchBudgetMs) {
      return { events: [], cursor: serializeGatewayCursor(cursor), gaps, bytes: 0, more: true };
    }
    effectiveHardDeadlineMs = Math.min(effectiveHardDeadlineMs, remainingMs);
  }

  const maxBytes = req.maxBytes > 0 ? Math.min(req.maxBytes, OPENCLAW_DEFAULT_MAX_BYTES) : OPENCLAW_DEFAULT_MAX_BYTES;
  const maxEvents = req.maxEvents > 0 ? Math.max(1, Math.floor(req.maxEvents)) : OPENCLAW_DEFAULT_MAX_EVENTS;
  const sinceMs = parseIsoMs(req.since);
  const untilMs = parseIsoMs(req.until);
  const sweep = cursor.sweep ?? initializeSweep(req, cursor, rootSessionKey, rootKeyHash, sinceMs, untilMs, nowMs, maxEvents, gaps);

  const transport = opts.transport ?? cliGatewayTransport({
    ...opts.gateway,
    structuredErrors: true,
    timeoutMs: opts.gateway?.timeoutMs ?? OPENCLAW_GATEWAY_RPC_TIMEOUT_MS,
    hardDeadlineMs: effectiveHardDeadlineMs,
    maxOutputBytes: opts.gateway?.maxOutputBytes ?? maxBytes,
  });

  const ctx: GatewaySliceContext = {
    req,
    cursor,
    sweep,
    rootSessionKey,
    rootKeyHash,
    dict: buildDictionarySet(req.dictionary),
    sinceMs,
    untilMs,
    maxBytes,
    maxEvents,
    maxDepth: Math.max(1, Math.min(opts.maxDescendantDepth ?? OPENCLAW_GATEWAY_MAX_DESCENDANT_DEPTH, OPENCLAW_GATEWAY_MAX_DESCENDANT_DEPTH)),
    includeHistory: opts.includeChatHistoryRefs === true || req.input.format === 'gateway+history',
    transport,
    callOpts: {
      timeoutMs: opts.gateway?.timeoutMs ?? OPENCLAW_GATEWAY_RPC_TIMEOUT_MS,
      hardDeadlineMs: effectiveHardDeadlineMs,
      termGraceMs: opts.gateway?.termGraceMs,
      maxOutputBytes: opts.gateway?.maxOutputBytes ?? maxBytes,
    },
    gaps,
  };

  if (sweep.phase === 'audit_run' || sweep.phase === 'audit_tool') {
    const isRoot = sweep.activeKeyHash === '';
    const activeKey = isRoot
      ? rootSessionKey
      : unsealChildKey(req, rootKeyHash, sweep.activeToken, sweep.activeKeyHash, sweep.activeDepth);
    if (!activeKey) return runColdResumeSlice(ctx);
    return runAuditPhaseSlice(ctx, activeKey, isRoot);
  }
  if (sweep.phase === 'discover') return runDiscoverPhaseSlice(ctx);
  if (sweep.phase === 'history') return runHistoryPhaseSlice(ctx);

  finishSweep(cursor);
  return { events: [], cursor: serializeGatewayCursor(cursor), gaps, bytes: 0, more: false };
}

function handleOversizedPage(cursor: OpenClawGatewayCursor, gaps: Record<string, number>): EpisodeSlice {
  const sw = cursor.sweep;
  if (sw && sw.pageLimit > 1) {
    sw.pageLimit = Math.max(1, Math.floor(sw.pageLimit / 2));
    sw.historyLastEventId = undefined;
    sw.historyLastEventOccurrence = undefined;
    sw.historyPageSlices = undefined;
    addGap(gaps, 'page_shrunk');
    return { events: [], cursor: serializeGatewayCursor(cursor), gaps, bytes: 0, more: true };
  }
  addGap(gaps, 'unpageable_oversized_response');
  return { events: [], cursor: serializeGatewayCursor(cursor), gaps, bytes: 0, more: false, retry: 'failed' };
}

function handleTransportFailure(
  err: unknown,
  cursor: OpenClawGatewayCursor,
  gaps: Record<string, number>,
  phase: SweepPhase,
  includeHistory: boolean,
): EpisodeSlice {
  const { kind } = classifyCaughtError(err);
  if (kind === 'oversized') {
    if (phase === 'discover') {
      addGap(gaps, 'sessions_list_oversized');
      if (cursor.sweep) cursor.sweep.discovered = true;
      const more = advanceAfterAuditTool(cursor, includeHistory);
      return { events: [], cursor: serializeGatewayCursor(cursor), gaps, bytes: 0, more };
    }
    if (phase === 'history' && cursor.sweep && cursor.sweep.pageLimit <= 1) {
      addGap(gaps, 'chat_history_oversized');
      finishSweep(cursor);
      return { events: [], cursor: serializeGatewayCursor(cursor), gaps, bytes: 0, more: false };
    }
    return handleOversizedPage(cursor, gaps);
  }
  if (kind === 'audit_unavailable') {
    if (phase === 'discover') {
      addGap(gaps, 'sessions_list_unavailable');
      if (cursor.sweep) cursor.sweep.discovered = true;
      const more = advanceAfterAuditTool(cursor, includeHistory);
      return { events: [], cursor: serializeGatewayCursor(cursor), gaps, bytes: 0, more };
    }
    if (phase === 'history') {
      addGap(gaps, 'chat_history_unavailable');
      finishSweep(cursor);
      return { events: [], cursor: serializeGatewayCursor(cursor), gaps, bytes: 0, more: false };
    }
    addGap(gaps, 'audit_unavailable');
    return { events: [], cursor: serializeGatewayCursor(cursor), gaps, bytes: 0, more: false, retry: 'audit_unavailable' };
  }
  if (kind === 'auth') {
    addGap(gaps, 'gateway_auth');
    return { events: [], cursor: serializeGatewayCursor(cursor), gaps, bytes: 0, more: false, retry: 'auth' };
  }
  if (kind === 'unreachable') {
    addGap(gaps, 'gateway_unreachable');
    return { events: [], cursor: serializeGatewayCursor(cursor), gaps, bytes: 0, more: false, retry: 'unreachable' };
  }
  if (kind === 'invalid_response') {
    addGap(gaps, 'invalid_gateway_response');
    return { events: [], cursor: serializeGatewayCursor(cursor), gaps, bytes: 0, more: false, retry: 'failed' };
  }
  addGap(gaps, 'gateway_failed');
  return { events: [], cursor: serializeGatewayCursor(cursor), gaps, bytes: 0, more: false, retry: 'failed' };
}

function safeJsonByteLength(doc: unknown): number {
  try {
    const s = JSON.stringify(doc);
    return s ? Buffer.byteLength(s, 'utf8') : 0;
  } catch {
    return 0;
  }
}
