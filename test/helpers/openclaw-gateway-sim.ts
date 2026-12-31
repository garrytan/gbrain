/**
 * An OpenClaw Gateway in memory, answering the five calls the archive's reader makes the way OpenClaw 2026.10.9,
 * 2026.11.3 and 2026.12.17 do (checked against real Gateways): chat.history cuts each text at maxChars (8,000 unless
 * asked, 500,000 at most), only names a message over 128 KiB, and starts at the newest reset; around a messageId from
 * an earlier stretch it returns that stretch and the reset that ended it. Every value is synthetic.
 */
import { parseGatewayCliOutput, type GatewayTransport } from '../../src/core/transcripts/openclaw-gateway.ts';

export interface SimMessage { id: string; at: number; role: 'user' | 'assistant' | 'reset' | 'toolCall' | 'toolResult'; text: string; tool?: { name: string; call: string } }
export interface SimSession { key: string; sessionId: string; rows: SimMessage[]; archived?: boolean }

const CUT = '\n...(truncated)...';
const OMITTED = '[chat.history omitted: message too large]';
const KNOWN: Record<string, { params: string[]; max?: Record<string, number> }> = {
  'sessions.list': { params: ['limit', 'offset', 'archived'] },
  'chat.history': { params: ['sessionKey', 'limit', 'offset', 'maxBytes', 'maxChars', 'messageId'], max: { maxChars: 500_000, limit: 1000 } },
  'chat.message.get': { params: ['sessionKey', 'messageId', 'maxChars'], max: { maxChars: 8_000_000 } },
  'sessions.usage.logs': { params: ['key', 'limit'], max: { limit: 1000 } },
  'sessions.search': { params: ['query', 'sessionKeys', 'limit'], max: { limit: 25 } },
};

const refuse = (message: string): unknown =>
  parseGatewayCliOutput(JSON.stringify({ ok: false, error: { type: 'gateway_request_error', code: 'INVALID_REQUEST', message } }), 1);

export class OpenClawSim implements GatewayTransport {
  sessions: SimSession[] = [];
  calls: Array<[string, Record<string, unknown>]> = [];
  /** Methods this Gateway does not have. */
  unknown = new Set<string>();
  /** Parameters it refuses, as method.param. */
  refuses = new Set<string>();
  /** Message ids it never returns whole, or around which it returns nothing. */
  unreadable = new Set<string>();
  /** Message ids it lists and finds, and never shows in a chat. */
  hidden = new Set<string>();
  /** The most rows one answer around a message holds. */
  window = 1000;
  private next = 1;

  session(key = 'agent:main:main', sessionId = 'sim-' + (this.sessions.length + 1)): SimSession {
    const s: SimSession = { key, sessionId, rows: [] };
    this.sessions.push(s);
    return s;
  }

  say(s: SimSession, at: string, role: SimMessage['role'], text = ''): string {
    const id = 'm' + this.next++;
    s.rows.push({ id, at: Date.parse(at), role, text });
    return id;
  }

  /** A tool call and what it returned. */
  tool(s: SimSession, at: string, tool: string, result: string): void {
    const call = 'call-' + this.say(s, at, 'toolCall');
    this.say(s, at, 'toolResult', result);
    for (const r of s.rows.slice(-2)) r.tool = { name: tool, call };
  }

  private find(key: unknown): SimSession { return this.sessions.find(s => s.key === key) ?? { key: String(key), sessionId: 'none', rows: [] }; }

  private show(m: SimMessage, seq: number, maxChars: number, whole = false): Record<string, unknown> {
    const mark = { id: m.id, seq };
    if (m.role === 'reset') return { role: 'system', content: [{ type: 'text', text: 'Session reset' }], timestamp: m.at, __openclaw: { ...mark, kind: 'reset' } };
    if (m.role === 'toolCall') return { role: 'assistant', content: [{ type: 'toolCall', id: m.tool!.call, name: m.tool!.name, arguments: {} }], timestamp: m.at, __openclaw: mark };
    if (m.role === 'toolResult') return { role: 'toolResult', toolCallId: m.tool!.call, toolName: m.tool!.name, content: [{ type: 'text', text: m.text }], timestamp: m.at, __openclaw: mark };
    if (!whole && Buffer.byteLength(m.text) > 128 * 1024) return { role: m.role, content: [{ type: 'text', text: OMITTED }], timestamp: m.at, __openclaw: { ...mark, truncated: true, reason: 'oversized' } };
    const cut = m.text.length > maxChars;
    return { role: m.role, content: [{ type: 'text', text: cut ? m.text.slice(0, maxChars) + CUT : m.text }], timestamp: m.at, __openclaw: { ...mark, ...(cut ? { truncated: true, reason: 'display-cap' } : {}) } };
  }

  async call(method: string, params: Record<string, unknown>): Promise<unknown> {
    this.calls.push([method, params]);
    const known = KNOWN[method];
    if (!known || this.unknown.has(method)) return refuse('unknown method: ' + method);
    for (const [k, v] of Object.entries(params)) {
      if (!known.params.includes(k) || this.refuses.has(method + '.' + k)) return refuse(`invalid ${method} params: at root: unexpected property '${k}'`);
      if (known.max?.[k] !== undefined && Number(v) > known.max[k]!) return refuse(`invalid ${method} params: at /${k}: must be <= ${known.max[k]}`);
    }
    if (method === 'sessions.list') {
      const rows = this.sessions.filter(s => !!s.archived === (params.archived === true));
      return { sessions: rows.map(s => ({ key: s.key, sessionId: s.sessionId, chatType: 'direct', updatedAt: Math.max(...s.rows.map(r => r.at)) })), hasMore: false };
    }
    if (method === 'sessions.usage.logs') {
      const rows = this.find(params.key).rows.filter(r => r.role !== 'reset').slice(-Number(params.limit));
      return { logs: rows.map(r => ({ timestamp: r.at, role: r.role === 'toolCall' ? 'assistant' : r.role, content: r.role === 'toolCall' ? '[Tool: ' + r.tool!.name + ']' : r.role === 'toolResult' ? '[Tool Result]' : r.text.length > 2000 ? r.text.slice(0, 2000) + '…' : r.text })) };
    }
    if (method === 'sessions.search') {
      const words = String(params.query).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
      const rows = (params.sessionKeys as string[]).flatMap(k => this.find(k).rows).filter(r => (r.role === 'user' || r.role === 'assistant') && words.length && words.every(w => r.text.toLowerCase().includes(w)));
      return { results: rows.reverse().slice(0, Number(params.limit)).map(r => ({ messageId: r.id, role: r.role, timestamp: r.at + 100 })) };
    }
    const s = this.find(params.sessionKey);
    if (method === 'chat.message.get') {
      const m = s.rows.find(r => r.id === params.messageId);
      if (!m) return { ok: false, unavailableReason: 'not_found' };
      if (this.unreadable.has(m.id)) return { ok: false, unavailableReason: 'oversized' };
      return { ok: true, message: this.show(m, 1, Number(params.maxChars ?? 1_000_000), true) };
    }
    const resets = s.rows.flatMap((r, i) => (r.role === 'reset' ? [i] : []));
    const newest = resets.length ? resets[resets.length - 1]! : 0;
    const maxChars = Number(params.maxChars ?? 8000);
    const at = params.messageId ? s.rows.findIndex(r => r.id === params.messageId) : -1;
    if (params.messageId && at >= 0 && at < newest && s.rows[at]!.role !== 'reset') {
      if (this.unreadable.has(String(params.messageId))) return { sessionKey: s.key, sessionId: s.sessionId, messages: [] };
      const from = Math.max(-1, ...resets.filter(i => i < at)) + 1;
      const to = resets.find(i => i > at)!;
      const stretch = s.rows.slice(from, to + 1).map((r, i) => ({ r, seq: i + 1 })).filter(({ r }) => !this.hidden.has(r.id)).map(({ r, seq }) => this.show(r, seq, maxChars));
      const limit = Math.min(Number(params.limit ?? 200), this.window);
      const first = Math.max(0, Math.min(at - from - Math.floor(limit / 2), stretch.length - limit));
      return { sessionKey: s.key, sessionId: s.sessionId, messages: stretch.slice(first, first + limit), ...(first > 0 ? { olderCursor: 'older' } : {}) };
    }
    const view = s.rows.slice(newest).map((r, i) => ({ r, seq: i + 1 })).filter(({ r }) => !this.hidden.has(r.id)).map(({ r, seq }) => this.show(r, seq, maxChars));
    const end = view.length - Number(params.offset ?? 0);
    const start = Math.max(0, end - Number(params.limit ?? 200));
    return { sessionKey: s.key, sessionId: s.sessionId, messages: view.slice(start, end), hasMore: start > 0, ...(start > 0 ? { nextOffset: view.length - start } : {}) };
  }
}
