/**
 * What `gbrain hook` gets from a running `gbrain serve` on the opt-in Rust engine: the brief at the start of a session, and the pages that a
 * prompt names. A hook has no time to start an engine, so it asks over the same socket as on the other engines.
 */
import type { GBrainConfig } from '../../core/config.ts';
import { extractCandidatesFromWindow, type WindowEntityCandidate, type WindowTurn } from '../../core/context/entity-salience.ts';
import { markPrivate } from '../../core/context/own-notes.ts';
import { ownSessionNote, type OwnSessionClaim } from '../../core/context/own-session.ts';
import { ensureIpcSecretForConfig, resolveSocketPathForConfig, startResolveIpcServer, type ContextPackRequest, type IpcPathConfig, type TurnContextRequest } from '../../core/context/resolve-ipc.ts';
import { DEFAULT_MAX_POINTERS, renderPointerLine, type ReflexPointer } from '../../core/context/retrieval-reflex.ts';
import { PACK_DEFAULT_MAX_ENTITIES, renderPack, TURN_CONTEXT_ENVELOPE, type TurnContextResult } from '../../core/context/turn-context.ts';
import { privateNotes } from '../../core/rust-next/search-settings.ts';
import { normalizeAlias } from '../../core/search/alias-normalize.ts';
import { ask, rustNextConfig } from './client.ts';
import type { Brief, Miss } from './cards.ts';
import { runRustNextLinks, type Told } from './links.ts';
import { checkKnown, type Caller } from './query.ts';
import type { Fact } from './recall.ts';
import { forText, NEWEST } from './session.ts';

/** While another serve answers the hooks, this one looks so often whether it still does. */
const AGAIN_MS = 30_000;
const SESSIONS_KEPT = 200;
/** Types whose name counts without a capital letter, or with one that only a sentence gave it. */
const NAMED = ['person', 'company', 'organization'];

const NOTHING: TurnContextResult = { text: '', pointers: [], factsCount: 0 };

/** Whom the hook's session belongs to, as its harness's own connection says. Only somebody with this account's files can ask here. */
const callerOf = (claim: OwnSessionClaim | undefined): { member?: string } => (claim?.member === undefined ? {} : { member: claim.member });

/** As in a brief: the owner's private notes only for him, and only if he wants them there. */
const briefed = (config: GBrainConfig, caller: Caller): Caller => ({ ...caller, open: true, ...(privateNotes(config) ? { but_the_owner: true } : {}) });

/** What everybody gets. What a session is shown beyond that makes it private: GBrain then keeps its chat as a private page. */
const EVERYBODY: Caller = { open: true };

/** Whether a page is what was meant, and not one that has a common word for its name. */
function isMeant(c: WindowEntityCandidate, page: Brief): boolean {
  const name = normalizeAlias(c.query);
  if (!c.weak && !c.sentenceStart || page.aka.some(a => normalizeAlias(a) === name)) return true;
  if (!NAMED.includes(page.type ?? '') || c.weak && !c.multiToken) return false;
  return normalizeAlias(page.title) === name && page.others.length === 0;
}

async function named(config: GBrainConfig, as: Caller, first: string | undefined, turns: WindowTurn[], prior: string): Promise<ReflexPointer[]> {
  const candidates = extractCandidatesFromWindow(turns);
  if (candidates.length === 0) return [];
  const reply = await ask(rustNextConfig(config), { op: 'links', caller: as, ask: { cards: { names: candidates.map(c => c.query), brief: true, exact: true, ...(first ? { first } : {}) } } });
  checkKnown(as, reply);
  const pointers = new Map<string, ReflexPointer>();
  for (const [i, page] of ((reply.told as Told).rows as Array<Brief | Miss>).entries()) {
    if (!page.found || !isMeant(candidates[i]!, page) || prior.includes(`\`${page.slug}\``)) continue;
    const { slug, source_id, title, lead, trust_tier } = page;
    pointers.set(`${source_id}\n${slug}`, { display: title, slug, source_id, synopsis: lead, arm: 'title', confidence: 1, trust_tier, origin: 'unrecorded' });
    if (pointers.size === DEFAULT_MAX_POINTERS) break;
  }
  return [...pointers.values()];
}

async function turn(config: GBrainConfig, req: TurnContextRequest): Promise<TurnContextResult> {
  const caller = callerOf(req.ownSession);
  const of = (as: Caller) => named(config, as, req.sourceId, req.window ?? [], req.priorContextText ?? '');
  const [pointers, open] = await Promise.all([of(briefed(config, caller)), caller.member === undefined ? null : of(EVERYBODY).catch(() => [])]);
  if (pointers.length === 0) return NOTHING;
  const lines = pointers.map(p => renderPointerLine(p));
  const everybodys = open && new Set(open.map(p => renderPointerLine(p)));
  const text = [TURN_CONTEXT_ENVELOPE, '', '## Brain pages mentioned this turn', ...lines].join('\n');
  return { text: everybodys && !lines.every(l => everybodys.has(l)) ? markPrivate(text) : text, pointers, factsCount: 0 };
}

/** What a session was about before its text was shortened, for the brief after that. */
const about = new Map<string, string[]>();

async function brief(config: GBrainConfig, req: ContextPackRequest): Promise<TurnContextResult> {
  const session = req.sessionId?.trim();
  if (req.bankOnly) {
    const names = extractCandidatesFromWindow(req.window ?? []).filter(c => !c.weak && !c.sentenceStart).map(c => c.query);
    if (session && names.length) {
      about.delete(session);
      about.set(session, names.slice(0, PACK_DEFAULT_MAX_ENTITIES));
      if (about.size > SESSIONS_KEPT) about.delete(about.keys().next().value!);
    }
    return NOTHING;
  }
  if (!req.trigger?.startsWith('session-start')) return NOTHING;
  const caller = callerOf(req.ownSession);
  type Answer = { text: string; since: string; pages: Array<{ source_id: string; slug: string }>; facts: Array<{ fact_id: string }> };
  const call = async (name: 'context_pack' | 'delta', params: object, who: Caller = caller) => (await runRustNextLinks(config, who, name, { ...params }, 'stdio')).answer as Answer;
  const everybodys = async (name: 'context_pack' | 'delta', params: object) => (caller.member === undefined ? null : call(name, { ...params, include_private: false }, {}).catch(() => 'unknown' as const));
  const names = (session && about.get(session)) || [];
  let isPrivate = false;
  const topics = { entities: names, ...(req.sourceId ? { prefer_source_id: req.sourceId } : {}) };
  /** The newest facts that everybody gets: one that is private would make every session of its day private. */
  const newest = async () => {
    const [mine, all] = await Promise.all([{ ...caller, ...EVERYBODY }, EVERYBODY].map(async as => {
      const reply = await ask(rustNextConfig(config), { op: 'recall', caller: as, ask: { limit: as === EVERYBODY ? NEWEST * 5 : NEWEST } });
      checkKnown(as, reply);
      return (reply.recalled as { facts: Fact[] }).facts;
    }));
    const open = new Set(all!.map(f => f.fact_id));
    return renderPack([], [], mine!.filter(f => open.has(f.fact_id)).map(forText), undefined, undefined, [], true);
  };
  const packed = async () => {
    const [mine, open] = await Promise.all([call('context_pack', topics), everybodys('context_pack', topics)]);
    if (open && (open === 'unknown' || open.text !== mine.text)) isPrivate = true;
    return mine.text;
  };
  // The first time it only notes where the session starts. When it goes on, it says what came meanwhile.
  const sinceThen = async () => {
    const mine = await call('delta', { session_id: `hook:${session}` });
    if (mine.pages.length + mine.facts.length === 0) return mine.text;
    const open = await everybodys('delta', { since: mine.since });
    if (open === 'unknown') isPrivate = true;
    else if (open) {
      const has = new Set([...open.pages.map(p => `${p.source_id}\n${p.slug}`), ...open.facts.map(f => f.fact_id)]);
      if (![...mine.pages.map(p => `${p.source_id}\n${p.slug}`), ...mine.facts.map(f => f.fact_id)].every(k => has.has(k))) isPrivate = true;
    }
    return mine.text;
  };
  const [start, news] = await Promise.all([names.length ? packed() : newest(), session ? sinceThen() : '']);
  const isUnsure = privateNotes(config) && (req.ownSessionUnsure === true || (req.ownSession !== undefined && req.ownSession.member === undefined));
  return { ...NOTHING, text: [start, news].filter(Boolean).join('\n\n'), mode: 'pack', ...(isPrivate ? { privateNotes: true } : {}), ...(isUnsure ? { ownSessionNote: ownSessionNote(req.harness, req.ownSessionUnsure !== true) } : {}) };
}

/** Answers hooks as long as this serve runs. One serve does it for all; when that one ends, another takes over. */
export function answerHooks(config: () => GBrainConfig, ready: () => Promise<void>): { close: () => void } {
  let isOpen = true;
  let close = () => {};
  const start = async () => {
    try {
      const now = config() as unknown as IpcPathConfig;
      const path = resolveSocketPathForConfig(now);
      const secret = ensureIpcSecretForConfig(now);
      const server = path && secret ? await startResolveIpcServer(path, {
        // The OpenClaw plugin's own way to ask, which it takes only on the other engines.
        resolve: async () => null,
        turn_context: async req => { await ready(); return turn(config(), req); },
        context_pack: async req => { await ready(); return brief(config(), req); },
      }, { secret }) : null;
      if (server) {
        close = () => { server.close(); };
        if (!isOpen) close();
        return;
      }
    } catch (e) { process.stderr.write(`[gbrain serve] Hooks get nothing from this brain for now: ${(e as Error).message}\n`); }
    if (!isOpen) return;
    const again = setTimeout(() => { void start(); }, AGAIN_MS);
    again.unref();
    close = () => clearTimeout(again);
  };
  void start();
  return { close: () => { isOpen = false; close(); } };
}
