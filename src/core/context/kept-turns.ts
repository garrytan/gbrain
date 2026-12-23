/**
 * Per-turn context that stays where the model first saw it (OpenClaw with Claude).
 *
 * Claude's thinking is bound to everything before it: when the system prompt or an
 * earlier message changes, the thinking after it is lost. So what gbrain adds for a
 * turn goes in once, as its own message just before that turn's question, and is put
 * back byte for byte in the same place on every later request. Newer facts are added
 * later; earlier text is taken out only when gbrain would no longer show it (a page
 * purged, made private or withdrawn), together with the thinking that followed it.
 *
 * Memory only, one store per gateway process. The host keeps the transcript without
 * these messages, so a restart starts a session again without its earlier ones.
 */
import { createHash } from 'node:crypto';
import { formatEphemeralTurnTail } from './model-request-tail.ts';
import { extractMessageText } from './prior-context.ts';

export interface KeptMessage { role: string; content: string | unknown; [key: string]: unknown }

/** A page named in a turn's context, with what a later check compares. */
export interface ShownPage { slug: string; source_id: string; display: string; matchedNorm?: string; synopsis: string; trust_tier?: string }

export interface KeptParts {
  liveContext?: string;
  /** Core memory after an edit; the system prompt keeps the first version. */
  core?: string;
  notices?: string[];
  atRisk?: string;
  checkpoint?: string;
  reflex?: string;
  boundedMemory?: string;
}
export type PartName = keyof KeptParts;
export interface KeptTurn {
  /** Index in the host's own history this turn's text goes in front of. */
  at: number;
  /** Digest of the history before `at`; another one means the history was rewritten. */
  before: string;
  /** Digest through the question at `at`, once it has been seen. */
  through?: string;
  prompt: string;
  createdAt: number;
  parts: KeptParts;
  pages: ShownPage[];
  /** Trust identity of the brain when the parts were built; null when it could not be read. */
  identity: string | null;
  boundedMemoryResponse?: unknown;
}

export interface KeptSession {
  turns: KeptTurn[];
  /** Core memory in the system prompt, and the trust identity it was last confirmed under. */
  core: { text: string; identity: string | null } | null;
  /** History ranges whose thinking followed text that was taken out. */
  dead: Array<{ from: number; to: number; through: string }>;
  /** Parts of earlier turns the brain could not confirm this turn: left out of the request, not forgotten. */
  unconfirmed: readonly PartName[];
  systemText: string;
  withdrawalVersion: number;
  sent: Set<string>;
}

/**
 * OpenClaw's embedded runner sends the messages assemble() returns, and Claude loses its
 * thinking when earlier ones change. CLI hosts ignore returned messages, and other models
 * have no such binding, so both keep the older delivery.
 */
export function sendsReturnedMessagesToClaude(p: { model?: string; runtimeSettings?: { executionHost?: { id?: string }; model?: { resolved?: string | null } } }): boolean {
  return p.runtimeSettings?.executionHost?.id === 'openclaw-embedded' && /claude/i.test(p.runtimeSettings.model?.resolved || p.model || '');
}

const SESSION_CAP = 64;
const SENT_CAP = 512;
/** A question sent again this long after its turn began is a new turn. */
const SAME_TURN_MS = 6 * 60 * 60 * 1000;
export const REMOVED_REASONING_TEXT = '[assistant reasoning omitted]';

const hash = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 32);

export class KeptTurnStore {
  private readonly sessions = new Map<string, KeptSession>();

  get(key: string): KeptSession {
    const found = this.sessions.get(key) ?? { turns: [], core: null, dead: [], unconfirmed: [], systemText: '', withdrawalVersion: 0, sent: new Set<string>() };
    this.sessions.delete(key);
    this.sessions.set(key, found);
    if (this.sessions.size > SESSION_CAP) this.sessions.delete(this.sessions.keys().next().value!);
    return found;
  }

  delete(key: string): void { this.sessions.delete(key); }
}

const CORE_UPDATE_LINE = 'Core memory was edited during this conversation. This is how it reads now; it replaces the earlier version:';
const PART_ORDER: readonly PartName[] = ['liveContext', 'core', 'notices', 'atRisk', 'checkpoint', 'reflex', 'boundedMemory'];

/** One turn's text as sent now; the newest turn was built from fresh reads, so nothing of it is left out. */
function renderKeptTurn(session: KeptSession, turn: KeptTurn): string {
  const newest = turn === session.turns[session.turns.length - 1];
  const shown = PART_ORDER.filter((name) => newest || !session.unconfirmed.includes(name));
  return formatEphemeralTurnTail(shown.flatMap((name) => (name === 'core' && turn.parts.core ? `${CORE_UPDATE_LINE}\n\n${turn.parts.core}` : turn.parts[name] ?? [])).filter(Boolean).join('\n\n'));
}

function ownText(message: KeptMessage): string | null {
  const c = message?.content;
  if (message?.role !== 'user' || !Array.isArray(c) || c.length !== 1) return null;
  const text = (c[0] as { text?: unknown } | null)?.text;
  return typeof text === 'string' ? text : null;
}

/** The host's history without the messages this session added: OpenClaw hands them back while a turn is running. */
export function withoutKept<T extends KeptMessage>(session: KeptSession, messages: T[]): T[] {
  if (session.sent.size === 0) return messages;
  const out = messages.filter((m) => { const text = ownText(m); return text === null || !session.sent.has(hash(text)); });
  return out.length === messages.length ? messages : out;
}

/**
 * Running digests: entry i covers the first i messages. Thinking and tool-result bodies
 * don't count, because the host and folding shorten those without starting a new history.
 */
export function historyDigests(messages: readonly KeptMessage[]): string[] {
  const out = [''];
  for (const m of messages) {
    const callId = m?.toolCallId ?? m?.tool_call_id;
    const body = callId !== undefined ? String(callId) : extractMessageText(m?.content);
    out.push(hash(`${out[out.length - 1]}\0${m?.role}\0${body}`));
  }
  return out;
}

/** Forget turns and ranges that belong to a history the host has since rewritten. */
export function dropRewritten(session: KeptSession, digests: readonly string[]): void {
  const bad = session.turns.findIndex((t) => digests[t.at] !== t.before || (t.through !== undefined && digests[t.at + 1] !== t.through));
  if (bad >= 0) session.turns.splice(bad);
  for (const t of session.turns) t.through ??= digests[t.at + 1];
  session.dead = session.dead.filter((d) => digests[d.to] === d.through);
}

export const promptDigest = (prompt: string | null): string => hash((prompt ?? '').replace(/\r\n/g, '\n').trim());

/** The turn already built for this question, or null when the question is new. */
export function currentTurn(session: KeptSession, at: number, prompt: string, now: number): KeptTurn | null {
  const last = session.turns[session.turns.length - 1];
  return last && last.at === at && last.prompt === prompt && now - last.createdAt < SAME_TURN_MS ? last : null;
}

/** The last value of a part the model can still see. */
export function standing<K extends PartName>(session: KeptSession, name: K): KeptParts[K] | undefined {
  for (let i = session.turns.length - 1; i >= 0; i--) if (session.turns[i]!.parts[name]) return session.turns[i]!.parts[name];
  return undefined;
}

/** Take one part out of a turn; the thinking after it goes too, since it may repeat what was taken out. */
export function takeOut(session: KeptSession, turn: KeptTurn, name: PartName, digests: readonly string[]): void {
  delete turn.parts[name];
  if (name === 'reflex') turn.pages = [];
  killThinking(session, turn.at, digests);
}

export function killThinking(session: KeptSession, from: number, digests: readonly string[]): void {
  const to = digests.length - 1;
  if (from >= to) return;
  session.dead = [...session.dead.filter((d) => d.from < from), { from, to, through: digests[to]! }];
}

const isThinking = (block: unknown) => /^(redacted_)?thinking$/.test(String((block as { type?: unknown } | null)?.type));

/** The history with every kept text back in its place. `messages` must line up with the history the digests were made from. */
export function placeKept<T extends KeptMessage>(session: KeptSession, messages: T[]): T[] {
  const byIndex = new Map(session.turns.map((t) => [t.at, t]));
  const out: T[] = [];
  for (let i = 0; i <= messages.length; i++) {
    const turn = byIndex.get(i);
    const text = turn ? renderKeptTurn(session, turn) : '';
    if (text) {
      session.sent.add(hash(text));
      if (session.sent.size > SENT_CAP) session.sent.delete(session.sent.values().next().value!);
      out.push({ role: 'user', content: [{ type: 'text', text }], timestamp: turn!.createdAt } as unknown as T);
    }
    const m = messages[i];
    if (m === undefined) continue;
    if (m.role === 'assistant' && Array.isArray(m.content) && m.content.some(isThinking) && session.dead.some((d) => i >= d.from && i < d.to)) {
      const rest = m.content.filter((b) => !isThinking(b));
      out.push({ ...m, content: rest.length ? rest : [{ type: 'text', text: REMOVED_REASONING_TEXT }] });
    } else out.push(m);
  }
  return out;
}

/** Tokens the kept texts add (chars / 4, like the engine's other estimates). */
export function keptTokens(session: KeptSession): number {
  return session.turns.reduce((sum, t) => sum + Math.ceil(renderKeptTurn(session, t).length / 4), 0);
}
