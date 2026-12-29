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
}

export interface KeptSession {
  turns: KeptTurn[];
  /** Core memory in the system prompt, and the trust identity it was last confirmed under. */
  core: { text: string; identity: string | null } | null;
  /** History ranges whose thinking followed text that was taken out. */
  dead: Array<{ from: number; to: number; through: string }>;
  /** The current call belongs to a question that is already being answered. */
  running: boolean;
  /** Text was taken out before its question's answer was in the history: that answer's thinking goes too, at the next question. */
  deadFrom?: number;
  /** Parts of earlier turns the brain could not confirm this turn: left out of the request, not forgotten. */
  unconfirmed: readonly PartName[];
  systemText: string;
  withdrawalVersion: number;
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
const SENT_CAP = 16_384;
export const REMOVED_REASONING_TEXT = '[assistant reasoning omitted]';

const hash = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 32);

export class KeptTurnStore {
  private readonly sessions = new Map<string, KeptSession>();
  /** Digests of the texts this process added to any chat. */
  private readonly sent = new Set<string>();

  get(key: string): KeptSession {
    const found = this.sessions.get(key) ?? { turns: [], core: null, dead: [], running: false, unconfirmed: [], systemText: '', withdrawalVersion: 0 };
    this.sessions.delete(key);
    this.sessions.set(key, found);
    if (this.sessions.size > SESSION_CAP) this.sessions.delete(this.sessions.keys().next().value!);
    return found;
  }

  /** The messages without any this process added: OpenClaw hands them back while a question is running, whatever model or session key it then asks with. */
  strip<T extends KeptMessage>(messages: T[]): T[] {
    const out = messages.filter((m) => { const text = ownText(m); return text === null || !this.sent.has(hash(text)); });
    return out.length === messages.length ? messages : out;
  }

  remember(text: string): void {
    const digest = hash(text);
    this.sent.delete(digest);
    this.sent.add(digest);
    if (this.sent.size > SENT_CAP) this.sent.delete(this.sent.values().next().value!);
  }

  /** The chat is not the owner's now: forget what was added and return its messages without the thinking that followed it. */
  revoke<T extends KeptMessage>(key: string, messages: T[]): T[] {
    const session = this.sessions.get(key);
    if (!session) return messages;
    const digests = historyDigests(messages);
    session.running = false;
    dropRewritten(session, digests);
    killPending(session, digests);
    if (session.turns.length || session.core) forgetAll(session, digests);
    return placeKept(this, session, messages);
  }
}

const CORE_UPDATE_LINE = 'Core memory was edited during this conversation. This is how it reads now; it replaces the earlier version:';
const PART_ORDER: readonly PartName[] = ['liveContext', 'core', 'notices', 'atRisk', 'checkpoint', 'reflex'];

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
  if (bad >= 0) {
    session.turns.splice(bad);
    if (session.deadFrom !== undefined) session.deadFrom = 0;
  }
  for (const t of session.turns) t.through ??= digests[t.at + 1];
  // The range no longer says which thinking repeats removed text, and a rewritten history has lost its thinking anyway.
  if (session.dead.some((d) => digests[d.to] !== d.through)) killThinking(session, 0, digests, true);
}

export const promptDigest = (prompt: string | null): string => hash((prompt ?? '').replace(/\r\n/g, '\n').trim());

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

export function killThinking(session: KeptSession, from: number, digests: readonly string[], replace = false): void {
  const to = digests.length - 1;
  if (session.running || from >= to) session.deadFrom = Math.min(session.deadFrom ?? from, from);
  const kept = replace ? [] : session.dead.filter((d) => d.from < from);
  session.dead = from < to ? [...kept, { from, to, through: digests[to]! }] : kept;
}

/** At a new question: the thinking of an answer whose text was taken out before it was in the history. */
export function killPending(session: KeptSession, digests: readonly string[]): void {
  const from = session.deadFrom;
  session.deadFrom = undefined;
  if (from !== undefined) killThinking(session, from, digests);
}

/** Take out everything gbrain added, with all thinking so far. */
export function forgetAll(session: KeptSession, digests: readonly string[]): void {
  killThinking(session, 0, digests);
  session.turns = [];
  session.core = null;
  session.systemText = '';
}

const isThinking = (block: unknown) => /^(redacted_)?thinking$/.test(String((block as { type?: unknown } | null)?.type));

/** The history with every kept text back in its place. `messages` must line up with the history the digests were made from. */
export function placeKept<T extends KeptMessage>(store: KeptTurnStore, session: KeptSession, messages: T[]): T[] {
  const byIndex = new Map(session.turns.map((t) => [t.at, t]));
  const out: T[] = [];
  for (let i = 0; i <= messages.length; i++) {
    const turn = byIndex.get(i);
    const text = turn ? renderKeptTurn(session, turn) : '';
    if (text) {
      store.remember(text);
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
