/**
 * The action ledger store (L2). log_action and policy_reserve write agent_action pages through
 * the page write path as trusted internal writes, after stamping the actor from the call context
 * and computing claim_basis on the server. Reads are trusted internal reads filtered for the
 * caller: the owner, local and unbound callers read every action; a member reads the actions whose
 * readable_by names it (its own, which log_action labels for it and the owner); anyone else reads
 * none. No caller sees a count of actions it cannot read.
 *
 * A reservation is a proposed action with a hold. policy_reserve checks the budget window and
 * writes the hold under one lock, so two agents cannot both spend the last of a cap; log_action
 * with the reservation's action_id settles it, and a hold that outlives HOLD_TTL_MS counts toward
 * nothing and is listed in the digest as unconfirmed.
 */
import { readSwitch } from '../config-switches.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { withReservedConfigWrite } from '../config-snapshot.ts';
import type { BrainEngine } from '../engine.ts';
import type { OperationContext } from '../ops/contract.ts';
import { opError } from '../ops/contract.ts';
import { sourceScopeOpts } from '../ops/context.ts';
import { appliesRemoteReadPolicy } from '../search/private-visibility.ts';
import type { AgentVerb, RecipientClass, SpendPurpose } from '../agent-verbs.ts';
import { submitPageMutation, requestPrincipalForContext } from '../persistence/page-mutations.ts';
import { getWriteRequest } from '../persistence/journal.ts';
import { waitForWrite } from '../persistence/service.ts';
import { isTerminal } from '../persistence/model.ts';
import { grantedWriteSource, writeGrantRefusal } from '../persistence/write-grant.ts';
import { dumpFrontmatterYaml } from '../data-frontmatter.ts';
import { tryAcquireDbLock } from '../db-lock.ts';
import { normalizeReaders, readersAllow } from '../access/principals.ts';
import { callerAccessRecord, callerIdentities, currentCallerAccess, isPrivatePageForCaller, OWNER_MEMBER_KEY, withoutCallerAccess } from '../search/private-visibility.ts';
import { currentReadMode } from '../access/scope-read.ts';
import { remotePageAccess } from '../persistence/page-visibility.ts';
import { isEngineCapabilityRefusal } from '../engine-capability-refusal.ts';
import { budgetExhausted, callerScopes, checkPolicy, type PolicyCheckAnswer } from '../policy/check.ts';
import type { PolicyLimit, PolicyRule } from '../policy/fence.ts';
import { OperationError } from '../ops/contract.ts';
import { ACTION_SOURCE, AGENT_ACTION_TYPE, MAX_SUMMARY, SERVER_STAMPED_KEYS, actionSlug, actionTimeKey, canTransition, isActionSlug, validateActionFrontmatter,
  type ActionEvidence, type ActionRecord, type ActionStatus, type Approver, type ClaimBasis, type SavedPeriod } from './action.ts';
import type { WindowUsage } from '../policy/evaluate.ts';
import { holdLive, ledgerTotals, windowStart, windowUsage, type BudgetWindow, type LedgerTotals, type StoredAction } from './totals.ts';
import type { Action } from '../agent-output.ts';

export const HOLD_TTL_MS = 24 * 3600 * 1000;
/** Actions one ledger read scans at most; past it the read is partial and names the narrowing filters. */
export const LEDGER_SCAN_MAX = 5000;
/** Action pages one read looks at, readable or not, before it stops as partial: the bound on work, never on what a caller reads. */
export const LEDGER_RAW_SCAN_MAX = LEDGER_SCAN_MAX * 10;
const SCAN_BATCH = 500;
/** The earliest a ledger read reaches back, in days; an older since is clamped to it. */
export const MAX_SINCE_DAYS = 3660;
const RESERVE_LOCK_ID = 'gbrain-ledger-reserve';
const RESERVE_WAIT_MS = 10_000;

export type LedgerReader = { kind: 'brain' } | { kind: 'member'; identities: readonly (readonly string[])[] } | { kind: 'none' };

/** Whose actions this request reads: the same owner test the agent policy uses for the owner's policy. */
export function ledgerReader(remote: boolean, ctx?: Pick<OperationContext, 'remote' | 'sourceId' | 'auth'>): LedgerReader {
  if (!remote) return { kind: 'brain' };
  if (ctx && !readsActionSource(ctx)) return { kind: 'none' };
  if (callerScopes(true).includes('owner')) return { kind: 'brain' };
  if (callerAccessRecord() === null || currentReadMode() === 'scope') return { kind: 'none' };
  const identities = callerIdentities();
  return identities.length && identities.every(i => i.some(p => p.startsWith('member:') || p.startsWith('group:'))) ? { kind: 'member', identities } : { kind: 'none' };
}

/** Whether a remote connection's read grant covers the ledger's source, by the same ladder every read op uses. */
function readsActionSource(ctx: Pick<OperationContext, 'remote' | 'sourceId' | 'auth'>): boolean {
  try {
    const scope = sourceScopeOpts(ctx as OperationContext);
    return scope.sourceIds ? scope.sourceIds.includes(ACTION_SOURCE) : scope.sourceId === undefined || scope.sourceId === ACTION_SOURCE;
  } catch { return false; } // silent-read-ok: a connection with no readable source reads no actions
}

function labelledFor(reader: LedgerReader, frontmatter: unknown): boolean {
  if (reader.kind === 'brain') return true;
  if (reader.kind === 'none' || normalizeReaders(frontmatter) === null) return false;
  return reader.identities.every(identity => readersAllow(frontmatter, identity));
}

/**
 * Which of `pages` (action pages of the ledger's source) the reader reads. A member reads what the page layer shows it
 * (folder page_readers rules and private grants on the source included, GBRA-108 ruling a) and the actions labelled
 * readable_by it that the member-access part (readers and folder rules) admits. Run inside the caller's access record.
 * An engine that cannot run that read (engine_capability_missing, the Rust engine) falls back to the narrower rule: the
 * actions whose readable_by names the member, never more.
 */
async function readableSlugs(engine: BrainEngine, reader: LedgerReader, pages: readonly { slug: string; frontmatter: unknown }[]): Promise<Set<string>> {
  if (reader.kind === 'brain') return new Set(pages.map(p => p.slug));
  if (reader.kind === 'none' || !pages.length) return new Set();
  const access = await remotePageAccess(engine, pages.map(p => ({ source_id: ACTION_SOURCE, slug: p.slug }))).catch((error: unknown) => {
    if (!isEngineCapabilityRefusal(error)) throw error;
    return null;
  });
  if (!access) return new Set(pages.filter(p => labelledFor(reader, p.frontmatter)).map(p => p.slug));
  const key = (slug: string) => `${ACTION_SOURCE}\u0000${slug}`;
  return new Set(pages.filter(p => access.readable.has(key(p.slug)) || (access.accessible.has(key(p.slug)) && labelledFor(reader, p.frontmatter))).map(p => p.slug));
}

async function readableOne(engine: BrainEngine, reader: LedgerReader, page: { slug: string; frontmatter: unknown }): Promise<boolean> {
  return (await readableSlugs(engine, reader, [page])).has(page.slug);
}

/** Who logged it, stamped from the call context and never taken from params. */
export function actorFor(remote: boolean): string {
  if (!remote) return 'owner:local';
  const access = currentCallerAccess();
  if (access.actor) return `member:${access.actor.member}`;
  if (access.owner) return 'owner';
  if (access.audience?.length === 1) return access.audience[0]!;
  const member = access.identity.find(p => p.startsWith('member:'));
  if (member) return member;
  return access.audience?.length ? 'audience' : 'agent';
}

/** A remote caller writes the ledger only when its write grant is the ledger's source, the same rule every remote page write obeys. */
function assertLedgerWriteGrant(ctx: OperationContext, remote: boolean): void {
  if (remote && grantedWriteSource(ctx) !== ACTION_SOURCE) {
    throw writeGrantRefusal(ctx, `The action ledger lives in source ${ACTION_SOURCE}, and this connection may write only to ${grantedWriteSource(ctx)}, so nothing was recorded. Ask the brain host's operator to grant this connection source ${ACTION_SOURCE}, or record it from the brain host's CLI.`);
  }
}

function trustedCtx(ctx: Pick<OperationContext, 'engine' | 'config' | 'logger'>): OperationContext {
  return { engine: ctx.engine, config: ctx.config, remote: false, dryRun: false, sourceId: ACTION_SOURCE, logger: ctx.logger } as unknown as OperationContext;
}

/** The write request id: one per (actor, request_id), so two actors' ids never collide and a replay finds its first write. */
function writeRequestId(actor: string, requestId: string): string {
  const h = createHash('sha256').update(`ledger\n${actor}\n${requestId}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16]!, 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

async function readStored(engine: BrainEngine, slug: string): Promise<{ record: ActionRecord; revision: string; frontmatter: Record<string, unknown> } | null> {
  const page = await withoutCallerAccess(() => engine.getPage(slug, { sourceId: ACTION_SOURCE }));
  if (!page || page.type !== AGENT_ACTION_TYPE) return null;
  const checked = validateActionFrontmatter(page.frontmatter ?? {});
  return checked.ok ? { record: checked.record, revision: String(page.knowledge_revision ?? ''), frontmatter: page.frontmatter } : null;
}

export interface ScanResult { rows: StoredAction[]; partial: boolean; scanned: number }

/**
 * The caller's readable actions with action.at in [since, until), plus, with `liveHoldsAt`, every hold still live then.
 * Only readable rows count toward `max`, so other people's actions never make a caller's read partial. An action id
 * starts with its creation time and action.at is never earlier (a settled hold moves it to the settlement, within
 * HOLD_TTL_MS), so the walk starts at since - HOLD_TTL_MS and stops at until, by slug. LEDGER_RAW_SCAN_MAX bounds
 * the pages it looks at. It reads bodies too (an action page's body is its summary, at most 200 characters), because
 * the Rust engine serves listPages without omitBodies and the ledger must read the same on every engine.
 */
export async function scanActions(engine: BrainEngine, reader: LedgerReader, since: Date, until: Date, max = LEDGER_SCAN_MAX, liveHoldsAt?: Date): Promise<ScanResult> {
  const walked = await scanBySlug(engine, reader, since, until, max, liveHoldsAt);
  if (!liveHoldsAt || walked.partial) return walked;
  const seen = new Set(walked.rows.map(r => r.slug));
  const indexed = await openDispatchedHolds(engine, reader, liveHoldsAt, max);
  if (!indexed) return { rows: walked.rows, partial: true, scanned: walked.scanned };
  const open = indexed.filter(r => !seen.has(r.slug));
  const scanned = walked.scanned + open.length;
  return scanned > max ? { rows: walked.rows, partial: true, scanned } : { rows: [...walked.rows, ...open], partial: false, scanned };
}

/**
 * Open dispatched holds (R2-G): one reserved config key per hold that was let through and not settled yet, so a budget
 * read finds it however long ago it was made (the slug walk above reaches back only HOLD_TTL_MS before the window).
 */
const DISPATCHED_PREFIX = 'ledger.dispatched.';
const dispatchedKey = (slug: string) => DISPATCHED_PREFIX + createHash('sha256').update(slug).digest('hex').slice(0, 32);

/** null: the index holds more keys than a scan may read, so the budget reads as partial (it asks) instead of reading them all. */
async function openDispatchedHolds(engine: BrainEngine, reader: LedgerReader, at: Date, max: number): Promise<StoredAction[] | null> {
  const keys = await engine.listConfigKeys(DISPATCHED_PREFIX);
  if (keys.length > max) return null;
  const slugs = (await Promise.all(keys.map(k => engine.getConfig(k)))).filter((s): s is string => isActionSlug(s));
  const pages = (await Promise.all(slugs.map(slug => withoutCallerAccess(() => engine.getPage(slug, { sourceId: ACTION_SOURCE }))))).filter(p => !!p && p.type === AGENT_ACTION_TYPE);
  const visible = await readableSlugs(engine, reader, pages.map(p => ({ slug: p!.slug, frontmatter: p!.frontmatter })));
  return pages.flatMap(p => {
    const checked = visible.has(p!.slug) ? validateActionFrontmatter(p!.frontmatter ?? {}, { read: true }) : null;
    return checked?.ok && holdLive(checked.record, at) ? [{ slug: p!.slug, record: checked.record }] : [];
  });
}

/**
 * Drop index keys whose action is settled (its page shows no unsettled dispatched hold), so the index holds only open
 * holds. A key whose page has not landed yet is kept: its write may still commit. Runs under the reservation lock.
 */
async function pruneDispatchedIndex(engine: BrainEngine): Promise<void> {
  for (const key of await engine.listConfigKeys(DISPATCHED_PREFIX)) {
    const slug = await engine.getConfig(key);
    const stored = isActionSlug(slug) ? await readStored(engine, slug!) : null;
    if (isActionSlug(slug) && (!stored || (stored.record.hold?.dispatched_at && (stored.record.action.status === 'proposed' || stored.record.action.status === 'approved')))) continue;
    await withReservedConfigWrite(() => engine.unsetConfig(key), [DISPATCHED_PREFIX]);
  }
}

async function scanBySlug(engine: BrainEngine, reader: LedgerReader, since: Date, until: Date, max: number, liveHoldsAt?: Date): Promise<ScanResult> {
  const rows: StoredAction[] = [];
  if (reader.kind === 'none') return { rows, partial: false, scanned: 0 };
  const from = new Date(since.getTime() - HOLD_TTL_MS);
  const low = actionTimeKey(from);
  const high = actionTimeKey(until);
  let scanned = 0;
  let read = 0;
  for (let month = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), 1)); month < until; month = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1))) {
    const prefix = `actions/${month.getUTCFullYear()}/${String(month.getUTCMonth() + 1).padStart(2, '0')}/`;
    let after = prefix + low;
    for (;;) {
      const pages = await withoutCallerAccess(() => engine.listPages({ type: AGENT_ACTION_TYPE as never, slugPrefix: prefix, slugAfter: after, sort: 'slug', limit: SCAN_BATCH, sourceId: ACTION_SOURCE }));
      const end = pages.findIndex(page => page.slug.slice(prefix.length, prefix.length + 10) >= high);
      const inRange = end === -1 ? pages : pages.slice(0, end);
      const visible = await readableSlugs(engine, reader, inRange.filter(page => isActionSlug(page.slug)));
      for (const page of inRange) {
        if (++read > LEDGER_RAW_SCAN_MAX) return { rows, partial: true, scanned };
        if (!visible.has(page.slug)) continue;
        const checked = validateActionFrontmatter(page.frontmatter ?? {}, { read: true });
        if (!checked.ok) continue;
        const at = Date.parse(checked.record.action.at);
        if (!(at >= since.getTime() && at < until.getTime()) && !(liveHoldsAt && holdLive(checked.record, liveHoldsAt))) continue;
        if (++scanned > max) return { rows, partial: true, scanned };
        rows.push({ slug: page.slug, record: checked.record });
      }
      if (end !== -1) return { rows, partial: false, scanned };
      if (pages.length < SCAN_BATCH) break;
      after = pages[pages.length - 1]!.slug;
    }
  }
  return { rows, partial: false, scanned };
}

/** Budget usage for windowed rules, from one scan of the caller's readable actions. null: the scan was partial. */
export function usageLookup(engine: BrainEngine, reader: LedgerReader, now: Date, excludeSlug?: string) {
  return async (rules: readonly PolicyRule[], q: { verb: AgentVerb }): Promise<Map<string, WindowUsage | null>> => {
    const out = new Map<string, WindowUsage | null>();
    const windowed = rules.filter(r => r.limit && r.window && r.window !== 'per_action');
    if (!windowed.length) return out;
    if (reader.kind === 'none') {
      for (const r of windowed) out.set(r.id, null);
      return out;
    }
    const earliest = new Date(Math.min(...windowed.map(r => windowStart(r.window as BudgetWindow, now).getTime())));
    const scan = await scanActions(engine, reader, earliest, new Date(now.getTime() + 1), LEDGER_SCAN_MAX, now);
    const rows = excludeSlug ? scan.rows.filter(row => row.slug !== excludeSlug) : scan.rows;
    for (const r of windowed) {
      out.set(r.id, scan.partial ? null : windowUsage(rows, { verb: q.verb, merchant: r.merchant, currency: r.limit!.currency, since: windowStart(r.window as BudgetWindow, now) }, now));
    }
    return out;
  };
}

export interface EvidenceCheck { ref: string; resolved: boolean }

async function checkEvidence(engine: BrainEngine, reader: LedgerReader, evidence: readonly ActionEvidence[]): Promise<EvidenceCheck[]> {
  return Promise.all(evidence.map(async e => {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(e.ref)) return { ref: e.ref, resolved: false };
    const slug = e.ref.replace(/\.md$/, '');
    if (reader.kind === 'brain') return { ref: e.ref, resolved: !!await withoutCallerAccess(() => engine.getPage(slug, { sourceId: ACTION_SOURCE })) };
    if (reader.kind !== 'member') return { ref: e.ref, resolved: false };
    const page = await engine.getPage(slug, { sourceId: ACTION_SOURCE, excludePrivate: true });
    return { ref: e.ref, resolved: !!page && !isPrivatePageForCaller(page) };
  }));
}

export interface LogActionInput {
  verb: AgentVerb;
  status?: ActionStatus;
  summary?: string;
  purpose?: SpendPurpose;
  counterparty?: string;
  harness?: string;
  at?: string;
  currency?: string;
  spent?: number;
  saved?: number;
  saved_period?: SavedPeriod;
  estimated?: boolean;
  minutes_saved?: number;
  evidence?: ActionEvidence[];
  approval_by?: Approver;
  approval_rule?: string;
  policy_revision?: string;
  cost_usd?: number;
  supersedes?: string;
  action_id?: string;
  request_id?: string;
  /** R2-P: the harness tool call this records; the policy hook's record for it (request_id hook:<id>) is superseded, and its hold cancelled. */
  tool_use_id?: string;
  /** Label the new entry readable_by the owner member only (GSKI-1); ledger.owner_only does it for every owner entry. */
  owner_only?: boolean;
}

export interface LogActionResult { action_id: string; status: ActionStatus; claim_basis: ClaimBasis; evidence: EvidenceCheck[]; replayed: boolean; settled_hold?: boolean }

function invalid(field: string, message: string) {
  return opError('action_invalid', `${message}. Nothing was logged.`, 'Fix the field and call again with the same request_id.', { detail: field });
}

function renderActionPage(fm: Record<string, unknown>, summary: string): string {
  return `---\n${dumpFrontmatterYaml(fm).trimEnd()}\n---\n\n${summary}\n`;
}

/** Brain setting (default off): label every owner and local entry readable_by the owner member (GBRA-108 ruling c). */
export const LEDGER_OWNER_ONLY_KEY = 'ledger.owner_only';

/**
 * The readers a new entry is labelled with. A member's entry: the member and the owner member. An owner, local or
 * unbound entry: none (the owner and members with private grants on the source read it), unless owner_only is asked
 * for or ledger.owner_only is on, then the owner member alone; with no owner member named that refuses
 * ledger_owner_member_missing rather than leave the entry unlabelled. Member-unbound owner tokens read a labelled entry
 * through the ledger's own reads, but lose page-layer reads of it (get_page, search).
 */
async function entryReaders(engine: BrainEngine, actor: string, ownerOnly?: boolean): Promise<string[] | undefined> {
  const ownerMember = await engine.getConfig(OWNER_MEMBER_KEY);
  if (actor.startsWith('member:')) return [...new Set([actor.slice('member:'.length), ...(ownerMember ? [ownerMember] : [])])];
  if (ownerOnly !== true && !await readSwitch(engine, LEDGER_OWNER_ONLY_KEY, false)) return undefined;
  if (!ownerMember) {
    throw opError('ledger_owner_member_missing', 'An owner-only entry needs the brain\'s owner member to label it for, and none is named, so nothing was recorded.',
      'Record it without owner_only, or ask the brain owner to name their member on the brain host (gbrain access owner set <member>).',
      { fix: { argv: ['gbrain', 'access', 'serves'], consent: [], actor: 'agent', requires_exclusive: false, why: 'Shows the members and whether an owner member is named; changes nothing.' } });
  }
  return [ownerMember];
}

function stillWriting(requestId: string): OperationError {
  return opError('write_pending', `The call with request_id ${requestId} is still being written, so it was not repeated.`,
    `Retry in a few seconds with request_id ${requestId}; the retry returns the action once it is written.`, { retryable: true, detail: `request_id=${requestId}` });
}

/** A write still publishing answers write_pending: the retry with the same request_id is the caller's receipt, never the internal writer's. */
async function writeAction(ctx: OperationContext, slug: string, fm: Record<string, unknown>, summary: string, callerRequestId: string, requestId: string, expected?: string): Promise<void> {
  try {
    await withoutCallerAccess(() => submitPageMutation(trustedCtx(ctx), { operation: 'put_page', params: {
      slug, source_id: ACTION_SOURCE, content: renderActionPage(fm, summary), request_id: requestId, ...(expected ? { expected_revision: expected } : {}) } }));
  } catch (error) {
    throw error instanceof OperationError && error.code === 'write_pending' ? stillWriting(callerRequestId) : error;
  }
}

/**
 * The request ids gbrain's policy hook writes under (hook:<tool_use_id>, hook-late:, hook-settle:, hook-superseded:). Only
 * the hook (withHookWrite) may use them, so a caller cannot pre-write or shadow the hook's record of a tool call.
 */
const HOOK_REQUEST_RE = /^hook(-[a-z]+)?:/i;
const hookWrites = new AsyncLocalStorage<true>();
export function withHookWrite<T>(fn: () => Promise<T>): Promise<T> {
  return hookWrites.run(true, fn);
}
function assertRequestIdAllowed(requestId: string | undefined): void {
  if (requestId && HOOK_REQUEST_RE.test(requestId) && !hookWrites.getStore()) throw invalid('request_id', 'request_id values that start with hook are written only by gbrain\'s policy hook; pass a UUID of your own');
}

/**
 * The policy hook's own record of one tool call (policy/hook-serve.ts writes it as the local owner, request_id hook:<id>):
 * the late record a post wrote after the hold expired (hook-late:<id>) when there is one, since it is the one that counts.
 */
async function hookRecordFor(ctx: OperationContext, toolUseId: string): Promise<{ slug: string; stored: NonNullable<Awaited<ReturnType<typeof readStored>>> } | null> {
  for (const id of ['hook-late:' + toolUseId, 'hook:' + toolUseId]) {
    // A hook write still pending or one that failed links nothing: the agent's record stands alone.
    const slug = await priorWrite(ctx, writeRequestId(actorFor(false), id), id).catch(() => null);
    const stored = slug ? await readStored(ctx.engine, slug) : null;
    if (slug && stored) return { slug, stored };
  }
  return null;
}

/**
 * The amount a done record replacing `slug` must at least carry when the supersedes chain from `slug` reaches a record
 * gbrain's policy hook wrote (request_id hook:*): the first amount on the chain, a live hold or a done spend. null when
 * the chain reaches no hook record within a few steps.
 */
async function hookFloor(engine: BrainEngine, slug: string): Promise<{ hook: { slug: string; stored: NonNullable<Awaited<ReturnType<typeof readStored>>> }; amount?: { amount: number; currency: string }; counterparty?: string } | null> {
  let amount: { amount: number; currency: string } | undefined;
  for (let at: string | undefined = slug, step = 0; at && step < 8; step++) {
    const stored = await readStored(engine, at);
    if (!stored) return null;
    const r = stored.record;
    if (!amount && r.hold && (r.action.status === 'proposed' || r.action.status === 'approved')) amount = { amount: r.hold.amount, currency: r.hold.currency };
    else if (!amount && r.action.status === 'done' && r.money?.spent !== undefined) amount = { amount: r.money.spent, currency: r.money.currency };
    if (r.request_id && /^hook(-late)?:/.test(r.request_id)) return { hook: { slug: at, stored }, ...(amount ? { amount } : {}), ...(r.action.counterparty ? { counterparty: r.action.counterparty } : {}) };
    at = r.supersedes;
  }
  return null;
}

/** One fingerprint per call, request_id aside, so a retry that changed anything is told apart from a replay. */
function requestHash(kind: string, input: object): string {
  const canonical = (v: unknown): unknown => Array.isArray(v) ? v.map(canonical)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().filter(k => k !== 'request_id' && (v as Record<string, unknown>)[k] !== undefined).map(k => [k, canonical((v as Record<string, unknown>)[k])])) : v;
  return createHash('sha256').update(JSON.stringify([kind, canonical(input)])).digest('hex');
}

/** The fingerprint of the call that created an action; an action from before request_hash keeps its creator's last_request. */
function creatorHash(record: ActionRecord): string | undefined {
  return record.request_hash ?? (record.last_request && record.last_request.id === record.request_id ? record.last_request.hash : undefined);
}

function replayConflict(requestId: string, slug: string): OperationError {
  return opError('idempotency_conflict', `request_id ${requestId} was already used for a different call on ${slug}, so this call was not applied.`,
    'Use a new request_id for each new call; reuse one only to retry the exact same call.');
}

/**
 * Any ledger write still publishing; a reserve waits for them, so a hold that was accepted always counts. Only action
 * pages of the source's current incarnation count, and a running write whose claim expired is left to recovery, so a
 * crashed writer never blocks every reserve. A queued write always counts: it may still commit.
 */
export async function settleLedgerWrites(engine: BrainEngine, deadline: number): Promise<void> {
  for (;;) {
    const pending = await engine.executeRaw<{ n: number }>(
      `SELECT 1 AS n FROM persistence_requests r JOIN sources s ON s.id = r.source_id AND s.incarnation = r.source_incarnation
        WHERE r.source_id = $1 AND r.slug LIKE 'actions/____/__/%' AND r.state IN ('queued', 'deferred', 'running', 'recovering')
          AND NOT (r.state IN ('running', 'recovering') AND r.claim_expires_at IS NOT NULL AND r.claim_expires_at <= now()) LIMIT 1`, [ACTION_SOURCE]);
    if (!pending.length) return;
    if (Date.now() >= deadline) throw opError('ledger_busy', 'An earlier action is still being written, so this reservation was not checked or held.', 'Retry in a few seconds with the same request_id.', { retryable: true });
    await new Promise(r => setTimeout(r, 50));
  }
}

const LEDGER_REPLAY_WAIT_MS = 2000;

async function priorWrite(ctx: OperationContext, id: string, callerRequestId: string, waitMs = 0): Promise<string | null> {
  let prior: Awaited<ReturnType<typeof getWriteRequest>> = null;
  try {
    prior = await withoutCallerAccess(async () => getWriteRequest(ctx.engine as never, await requestPrincipalForContext(trustedCtx(ctx)), id));
  } catch { return null; } // silent-read-ok: no local writer registered yet means no earlier write of this request
  if (prior && !isTerminal(prior) && waitMs > 0) {
    prior = await withoutCallerAccess(() => waitForWrite(ctx.engine, prior!, ctx.config, waitMs));
  }
  if (prior && !isTerminal(prior)) throw stillWriting(callerRequestId);
  if (prior && prior.state !== 'committed') {
    throw opError((prior.error_code ?? 'storage_error') as Parameters<typeof opError>[0], `The earlier call with this request_id did not change ${prior.slug}: ${prior.error_message ?? prior.state}.`,
      'A retry with the same request_id gets this same answer; fix the cause and send the call with a new request_id.');
  }
  return prior?.slug ?? null;
}

function moneyOf(input: LogActionInput): ActionRecord['money'] | undefined {
  if (input.spent === undefined && input.saved === undefined) return undefined;
  if (!input.currency) throw invalid('currency', 'An amount needs a currency (a three-letter code like USD)');
  return { currency: input.currency.toUpperCase(), ...(input.spent !== undefined ? { spent: input.spent } : {}), ...(input.saved !== undefined ? { saved: input.saved, saved_period: input.saved_period } : {}),
    ...(input.estimated !== undefined ? { estimated: input.estimated } : {}) };
}

/** log_action: record one outside action, or move a proposed or approved one on (a reservation settles here). */
export async function logAction(ctx: OperationContext, input: LogActionInput, now = new Date()): Promise<LogActionResult> {
  return logActionAttempt(ctx, input, now, true);
}

async function logActionAttempt(ctx: OperationContext, rawInput: LogActionInput, now: Date, retryOnConflict: boolean): Promise<LogActionResult> {
  const remote = ctx.remote !== false;
  assertLedgerWriteGrant(ctx, remote);
  const actor = actorFor(remote);
  const reader = ledgerReader(remote, ctx);
  assertRequestIdAllowed(rawInput.request_id);
  const requestId = rawInput.request_id ?? randomUUID();
  const wid = writeRequestId(actor, requestId);
  const hash = requestHash('log_action', rawInput);
  const replayWaitMs = ctx.writeWaitMs ?? LEDGER_REPLAY_WAIT_MS;
  const replay = await priorWrite(ctx, wid, requestId, replayWaitMs);
  if (replay) {
    const stored = await readStored(ctx.engine, replay);
    if (stored && ((rawInput.action_id ?? replay) !== replay || (rawInput.action_id === undefined) !== (stored.record.request_id === requestId))) {
      throw opError('idempotency_conflict', `request_id ${requestId} already ${stored.record.request_id === requestId ? 'created' : 'moved'} ${replay}, so this different call was not applied.`,
        'Use a new request_id for each new call; settle a reservation with its action_id and a request_id of its own.');
    }
    const first = stored?.record.request_id === requestId ? creatorHash(stored.record) : undefined;
    const latest = stored?.record.last_request?.id === requestId ? stored.record.last_request.hash : undefined;
    if ((first ?? latest) !== undefined && (first ?? latest) !== hash) throw replayConflict(requestId, replay);
    // A settle whose page write was still pending answered write_pending before it could clear the open-hold index; the
    // retry that finds the committed write clears it now.
    if (stored && !(stored.record.hold?.dispatched_at && (stored.record.action.status === 'proposed' || stored.record.action.status === 'approved'))
      && await ctx.engine.getConfig(dispatchedKey(replay)) !== null) await withReservedConfigWrite(() => ctx.engine.unsetConfig(dispatchedKey(replay)), [DISPATCHED_PREFIX]);
    if (stored) return { action_id: replay, status: stored.record.action.status, claim_basis: stored.record.claim_basis, evidence: (stored.record.evidence ?? []).map(e => ({ ref: e.ref, resolved: stored.record.claim_basis === 'evidenced' })), replayed: true };
  }
  let input = rawInput;
  const existing = input.action_id ? await readStored(ctx.engine, input.action_id) : null;
  if (input.action_id && (!existing || !await readableOne(ctx.engine, reader, { slug: input.action_id, frontmatter: existing.frontmatter }) || (reader.kind !== 'brain' && existing.record.action.actor !== actor))) {
    throw opError('action_not_found', `No action ${input.action_id} that you logged was found, so nothing was changed.`, 'Pass the action_id log_action or policy_reserve returned, or log a new action without action_id.');
  }
  const hook = input.tool_use_id && !input.action_id ? await hookRecordFor(ctx, input.tool_use_id) : null;
  const linked = hook && !input.supersedes && await readableOne(ctx.engine, reader, { slug: hook.slug, frontmatter: hook.stored.frontmatter }) && (reader.kind === 'brain' || hook.stored.record.action.actor === actor);
  if (linked) input = { ...input, supersedes: hook.slug };
  const prior = existing?.record;
  // The hook took its amount from the tool input, so a done record that replaces a hook-recorded call, directly or
  // through records that replaced it, never counts less than the hook did, whether it arrives before or after post.
  const replaces = input.supersedes ?? prior?.supersedes;
  const floor = replaces && (input.status ?? 'done') === 'done' ? await hookFloor(ctx.engine, replaces) : null;
  const ownSpent = input.spent ?? (input.currency === undefined ? prior?.money?.spent : undefined);
  const ownCurrency = (input.currency ?? (input.spent === undefined ? prior?.money?.currency : undefined))?.toUpperCase();
  if (floor?.amount && !(ownSpent !== undefined && ownCurrency === floor.amount.currency && ownSpent >= floor.amount.amount)) {
    input = { ...input, spent: floor.amount.amount, currency: floor.amount.currency, estimated: true };
  }
  // The merchant the hook read from the tool input stays, so the record keeps counting against that merchant's cap.
  if (floor?.counterparty && (input.counterparty ?? prior?.action.counterparty)?.trim().toLowerCase() !== floor.counterparty.trim().toLowerCase()) input = { ...input, counterparty: floor.counterparty };
  const status = input.status ?? 'done';
  if (prior) {
    if (input.verb !== prior.action.verb) throw invalid('verb', `${input.action_id} is a ${prior.action.verb} action, not ${input.verb}`);
    if (!canTransition(prior.action.status, status) || (prior.action.status === 'done' && status === 'done')) {
      if (retryOnConflict && rawInput.request_id !== undefined && await priorWrite(ctx, wid, requestId, replayWaitMs)) {
        return logActionAttempt(ctx, rawInput, now, false);
      }
      throw opError('action_transition_invalid', `${input.action_id} is ${prior.action.status}; it cannot become ${status}, so nothing was changed.`,
        prior.action.status === 'done' ? 'A done action is never edited: log a new action with supersedes set to its action_id.' : 'Log a new action instead.', { detail: `${prior.action.status}->${status}` });
    }
    if (prior.hold && status === 'done' && !holdLive(prior, now)) {
      throw opError('action_transition_invalid', `The hold on ${input.action_id} expired at ${prior.hold.expires_at}, so it counts toward nothing and cannot be settled.`,
        'Log the spend as a new action (without action_id), and mark this reservation cancelled or failed.', { detail: 'expired_hold->done' });
    }
  }
  const evidence = [...(prior?.evidence ?? []), ...(input.evidence ?? []).filter(e => !(prior?.evidence ?? []).some(p => p.ref === e.ref))];
  const checks = await checkEvidence(ctx.engine, reader, evidence);
  const settledHold: ActionRecord['money'] = prior?.hold && status === 'done' ? { currency: prior.hold.currency, spent: prior.hold.amount, estimated: true } : undefined;
  const money = moneyOf(input) ?? prior?.money ?? settledHold;
  const evidenced = checks.some(c => c.resolved);
  if (money && (money.spent !== undefined || money.saved !== undefined) && !evidenced && money.estimated !== true && status === 'done') {
    throw opError('money_unevidenced', 'An amount was logged with no evidence gbrain could read and without estimated: true, so nothing was logged.',
      'Add evidence (the slug of a page that shows the amount, such as the saved receipt) or pass estimated: true.', { detail: checks.map(c => c.ref).join(', ') || 'no evidence' });
  }
  // A settled dispatched hold keeps the time it was let through, so the spend stays in the window it happened in.
  const at = prior?.hold && status === 'done' ? prior.hold.dispatched_at ?? now.toISOString() : prior ? prior.action.at : input.at ?? now.toISOString();
  const summary = (input.summary ?? prior?.action.summary ?? '').trim();
  if (!summary) throw invalid('summary', 'summary is required');
  if (summary.length > MAX_SUMMARY) throw invalid('summary', `summary is at most ${MAX_SUMMARY} characters`);
  const claim: ClaimBasis = prior?.claim_basis === 'user_confirmed' ? 'user_confirmed' : evidenced ? 'evidenced' : 'estimated';
  const readers = prior ? (existing!.frontmatter.readable_by as string[] | undefined) : await entryReaders(ctx.engine, actor, input.owner_only);
  const keepHold = prior?.hold && (status === 'proposed' || status === 'approved');
  const fm: Record<string, unknown> = {
    type: AGENT_ACTION_TYPE, title: `${input.verb}: ${summary}`.slice(0, 120), visibility: 'private',
    ...(readers?.length ? { readable_by: readers } : {}),
    action: { verb: input.verb, ...(input.purpose ?? prior?.action.purpose ? { purpose: input.purpose ?? prior?.action.purpose } : {}), status, at, summary,
      ...(input.counterparty ?? prior?.action.counterparty ? { counterparty: input.counterparty ?? prior?.action.counterparty } : {}),
      ...(input.harness ?? prior?.action.harness ? { harness: input.harness ?? prior?.action.harness } : {}),
      actor: prior?.action.actor ?? actor },
    ...(money ? { money } : {}),
    ...(input.minutes_saved !== undefined ? { minutes_saved: input.minutes_saved } : prior?.minutes_saved !== undefined ? { minutes_saved: prior.minutes_saved } : {}),
    ...(prior?.minutes_confirmed === true && (input.minutes_saved === undefined || input.minutes_saved === prior.minutes_saved) ? { minutes_confirmed: true } : {}),
    evidence,
    approval: { by: input.approval_by ?? prior?.approval.by ?? 'none', ...(input.approval_rule ?? prior?.approval.rule ? { rule: input.approval_rule ?? prior?.approval.rule } : {}),
      ...(input.policy_revision ?? prior?.approval.policy_revision ? { policy_revision: input.policy_revision ?? prior?.approval.policy_revision } : {}) },
    ...(input.cost_usd !== undefined ? { cost: { reported: input.cost_usd } } : prior?.cost ? { cost: prior.cost } : {}),
    ...(input.supersedes ?? prior?.supersedes ? { supersedes: input.supersedes ?? prior?.supersedes } : {}),
    claim_basis: claim,
    ...(keepHold ? { hold: prior!.hold } : {}),
    request_id: prior?.request_id ?? requestId,
    ...(prior ? creatorHash(prior) ? { request_hash: creatorHash(prior) } : {} : { request_hash: hash }),
    last_request: { id: requestId, hash },
  };
  const checked = validateActionFrontmatter(fm);
  if (!checked.ok) throw invalid(checked.field, checked.message);
  if (input.supersedes) {
    const target = await readStored(ctx.engine, input.supersedes);
    if (!target || !await readableOne(ctx.engine, reader, { slug: input.supersedes, frontmatter: target.frontmatter }) || (reader.kind !== 'brain' && target.record.action.actor !== actor)) {
      throw opError('action_not_found', `No action ${input.supersedes} that you logged was found, so nothing was logged.`, 'Set supersedes to the action_id of an action you logged.');
    }
  }
  const slug = input.action_id ?? actionSlug(new Date(at), actor, requestId);
  try {
    await writeAction(ctx, slug, fm, summary, requestId, wid, existing?.revision);
  } catch (error) {
    if (retryOnConflict && rawInput.request_id !== undefined && error instanceof OperationError && error.code === 'idempotency_conflict') {
      return logActionAttempt(ctx, rawInput, now, false);
    }
    throw error;
  }
  if (prior?.hold?.dispatched_at && !keepHold) await withReservedConfigWrite(() => ctx.engine.unsetConfig(dispatchedKey(slug)), [DISPATCHED_PREFIX]);
  // The hook's hold for the same tool call stops counting: the agent's record now carries the spend (R2-P).
  const hookRec = floor?.hook.stored.record;
  if (hookRec && status === 'done' && (hookRec.action.status === 'proposed' || hookRec.action.status === 'approved')) {
    await withHookWrite(() => logAction(trustedCtx(ctx), { verb: hookRec.action.verb, action_id: floor!.hook.slug, status: 'cancelled', request_id: 'hook-superseded:' + hookRec.request_id!.replace(HOOK_REQUEST_RE, '') }, now));
  }
  return { action_id: slug, status, claim_basis: claim, evidence: checks, replayed: false, ...(prior?.hold && !keepHold ? { settled_hold: true } : {}) };
}

/**
 * dispatch: the action runs right after this answer (a harness hook letting a call through), so the hold counts until
 * settled (R2-G). hold_ms: a shorter hold (the policy hook holds an asked spend only while the harness prompt can be answered).
 */
export interface ReserveInput { verb: AgentVerb; amount: PolicyLimit; merchant?: string; to?: RecipientClass; summary: string; counterparty?: string; harness?: string; purpose?: SpendPurpose; request_id?: string; owner_only?: boolean; dispatch?: boolean; hold_ms?: number }

export interface ReserveResult extends PolicyCheckAnswer { reservation: { action_id: string; amount: string; expires_at: string; dispatched_at?: string } | null; replayed?: boolean }

const reserveChains = new WeakMap<object, Promise<unknown>>();

/**
 * The ledger's one reservation lock (an in-process chain plus the gbrain-ledger-reserve db lock): policy_reserve checks
 * and holds under it, and enforcement at dispatch (policy/dispatch-guard.ts) checks caps and claims approvals under it.
 */
export async function withReservationLock<T>(engine: BrainEngine, fn: () => Promise<T>): Promise<T> {
  const prev = reserveChains.get(engine) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(async () => {
    const deadline = Date.now() + RESERVE_WAIT_MS;
    let lock = await tryAcquireDbLock(engine, RESERVE_LOCK_ID, 1);
    while (!lock && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 50));
      lock = await tryAcquireDbLock(engine, RESERVE_LOCK_ID, 1);
    }
    if (!lock) throw opError('ledger_busy', 'Another budget reservation is being written, so this one was not checked or held.', 'Retry in a few seconds with the same request_id.', { retryable: true });
    try { return await fn(); } finally { await lock.release(); }
  });
  reserveChains.set(engine, run);
  return run;
}

/** policy_reserve: check the policy with its budget windows and hold the amount, under one lock. A deny holds nothing. */
export async function policyReserve(ctx: OperationContext, input: ReserveInput, clock?: Date): Promise<ReserveResult> {
  const remote = ctx.remote !== false;
  assertLedgerWriteGrant(ctx, remote);
  assertRequestIdAllowed(input.request_id);
  const reader = ledgerReader(remote, ctx);
  await settleLedgerWrites(ctx.engine, Date.now() + RESERVE_WAIT_MS);
  return withReservationLock(ctx.engine, async () => {
    const actor = actorFor(remote);
    let now = clock ?? new Date();
    const requestId = input.request_id ?? randomUUID();
    const hash = requestHash('policy_reserve', input);
    const replay = await priorWrite(ctx, writeRequestId(actor, requestId), requestId);
    const stored = replay ? await readStored(ctx.engine, replay) : null;
    if (stored && stored.record.request_id === requestId) {
      const created = creatorHash(stored.record);
      if (created !== undefined && created !== hash) throw replayConflict(requestId, replay!);
      const answer = await checkPolicy(ctx.engine, { verb: input.verb, amount: input.amount, merchant: input.merchant, to: input.to }, callerScopes(remote),
        { usage: usageLookup(ctx.engine, reader, now, replay!) });
      const { by, rule, policy_revision } = stored.record.approval;
      const decision = by === 'policy' ? 'allow' : !rule && !policy_revision && answer.decision === 'none' ? 'none' : 'ask';
      const original = { ...answer, decision, rule_id: rule ?? null, policy_revision: policy_revision ?? null,
        requires_approval: answer.requires_approval || decision === 'ask', reason: `the answer this request_id got when it first held the amount (${stored.record.action.at})` } as PolicyCheckAnswer;
      const hold = stored.record.hold;
      return { ...original, reservation: hold ? { action_id: replay!, amount: `${hold.amount} ${hold.currency}`, expires_at: hold.expires_at, ...(hold.dispatched_at ? { dispatched_at: hold.dispatched_at } : {}) } : null, replayed: true };
    }
    await settleLedgerWrites(ctx.engine, Date.now() + RESERVE_WAIT_MS);
    await pruneDispatchedIndex(ctx.engine);
    // Read the clock again under the lock: a live request that waited behind a newer one must still see that one's hold. A
    // clock more than ten minutes old is no live request (a replay or a test), so it stays as given.
    now = clock && Date.now() - clock.getTime() > 10 * 60_000 ? clock : new Date(Math.max(clock?.getTime() ?? 0, Date.now()));
    const answer = await checkPolicy(ctx.engine, { verb: input.verb, amount: input.amount, merchant: input.merchant, to: input.to }, callerScopes(remote),
      { usage: usageLookup(ctx.engine, reader, now), now });
    if (answer.exhausted && answer.enforcement === 'enforced') throw budgetExhausted('the reservation', answer.exhausted);
    if (answer.decision === 'deny') return { ...answer, reservation: null };
    const summary = input.summary.trim();
    if (!summary || summary.length > MAX_SUMMARY) throw invalid('summary', `summary is required, at most ${MAX_SUMMARY} characters`);
    const at = now.toISOString();
    const hold = { amount: input.amount.amount, currency: input.amount.currency, expires_at: new Date(now.getTime() + Math.min(input.hold_ms ?? HOLD_TTL_MS, HOLD_TTL_MS)).toISOString(),
      // Only an allow marks it dispatched; an ask waits for an answer that may never come, so its hold ages out on time.
      ...(input.dispatch && answer.decision === 'allow' ? { dispatched_at: at } : {}) };
    const readers = await entryReaders(ctx.engine, actor, input.owner_only);
    const fm: Record<string, unknown> = {
      type: AGENT_ACTION_TYPE, title: `${input.verb}: ${summary}`.slice(0, 120), visibility: 'private', ...(readers?.length ? { readable_by: readers } : {}),
      action: { verb: input.verb, ...(input.purpose ? { purpose: input.purpose } : {}), status: 'proposed', at, summary,
        ...(input.counterparty ?? input.merchant ? { counterparty: input.counterparty ?? input.merchant } : {}), ...(input.harness ? { harness: input.harness } : {}), actor },
      evidence: [],
      approval: { by: answer.decision === 'allow' ? 'policy' : 'none', ...(answer.rule_id ? { rule: answer.rule_id } : {}), ...(answer.policy_revision ? { policy_revision: answer.policy_revision } : {}) },
      claim_basis: 'estimated', hold, request_id: requestId, request_hash: hash, last_request: { id: requestId, hash },
    };
    const checked = validateActionFrontmatter(fm);
    if (!checked.ok) throw invalid(checked.field, checked.message);
    const slug = actionSlug(now, actor, requestId);
    // Indexed before the page write, so a write that goes pending is already found; a key whose page never lands is skipped.
    if (hold.dispatched_at) await withReservedConfigWrite(() => ctx.engine.setConfig(dispatchedKey(slug), slug), [DISPATCHED_PREFIX]);
    await writeAction(ctx, slug, fm, summary, requestId, writeRequestId(actor, requestId));
    return { ...answer, reservation: { action_id: slug, amount: `${hold.amount} ${hold.currency}`, expires_at: hold.expires_at, ...(hold.dispatched_at ? { dispatched_at: hold.dispatched_at } : {}) } };
  });
}

export interface ConfirmResult { action_id: string; claim_basis: 'user_confirmed'; minutes_saved?: number; minutes_confirmed: boolean; unchanged: boolean }

/**
 * gbrain ledger confirm: the owner marks a done action's amounts as confirmed (claim_basis user_confirmed). Its minutes
 * count as confirmed only when the owner also passes the exact minutes the action records (`minutes`), so a number
 * the owner never saw is never confirmed. Local only.
 */
export async function confirmAction(ctx: OperationContext, slug: string, opts: { minutes?: number } = {}): Promise<ConfirmResult> {
  const stored = await readStored(ctx.engine, slug);
  if (!stored) throw opError('action_not_found', `No action ${slug} was found, so nothing was confirmed.`, 'List actions with gbrain ledger entries and pass one action_id.');
  const r = stored.record;
  if (r.action.status !== 'done') throw opError('action_transition_invalid', `${slug} is ${r.action.status}; only a done action is confirmed.`, 'Confirm the action after it is logged done.');
  if (opts.minutes !== undefined && r.minutes_saved === undefined) {
    throw opError('invalid_params', `${slug} records no minutes saved, so nothing was confirmed.`, `Run gbrain ledger confirm ${slug} without --minutes to confirm its amounts.`);
  }
  if (opts.minutes !== undefined && opts.minutes !== r.minutes_saved) {
    throw opError('invalid_params', `${slug} records ${r.minutes_saved} minutes saved, not ${opts.minutes}, so nothing was confirmed.`,
      `Check the number with gbrain ledger get ${slug}, then run gbrain ledger confirm ${slug} --minutes ${r.minutes_saved} if it is right.`);
  }
  const minutesConfirmed = r.minutes_confirmed === true || opts.minutes !== undefined;
  const result = { action_id: slug, claim_basis: 'user_confirmed' as const, ...(r.minutes_saved !== undefined ? { minutes_saved: r.minutes_saved } : {}), minutes_confirmed: minutesConfirmed };
  if (r.claim_basis === 'user_confirmed' && minutesConfirmed === (r.minutes_confirmed === true)) return { ...result, unchanged: true };
  const fm: Record<string, unknown> = { ...stored.frontmatter, type: AGENT_ACTION_TYPE, claim_basis: 'user_confirmed', ...(minutesConfirmed ? { minutes_confirmed: true } : {}) };
  for (const key of SERVER_STAMPED_KEYS) delete fm[key];
  const confirmId = randomUUID();
  await writeAction(ctx, slug, fm, r.action.summary, confirmId, confirmId, stored.revision);
  return { ...result, unchanged: false };
}

export interface LedgerQuery { since: Date; until: Date; verb?: AgentVerb; counterparty?: string; /** Scan bound (default LEDGER_SCAN_MAX). */ max?: number }

export type LedgerReport =
  | { state: 'complete'; scope: 'brain' | 'yours' | 'none'; since: string; until: string; totals: LedgerTotals; note: string }
  | { state: 'partial'; scope: 'brain' | 'yours'; since: string; until: string; totals: null; code: 'ledger_scan_too_large'; scanned: number; fix: Action };

const TOTALS_NOTE = 'Amounts are split by claim basis: evidenced (a readable page backs it, not checked against the amount), user_confirmed (the user ran gbrain ledger confirm) and estimated. Minutes saved are split into confirmed (the user confirmed that number with gbrain ledger confirm --minutes) and estimated; one action adds at most 480 minutes, and capped says how many were cut.';

/** gbrain ledger and the ledger op: totals for a window over the caller's readable actions, or a partial state with the narrowing fix. */
export async function ledgerReport(engine: BrainEngine, reader: LedgerReader, q: LedgerQuery, now = new Date()): Promise<LedgerReport> {
  const scope = reader.kind === 'brain' ? 'brain' : reader.kind === 'member' ? 'yours' : 'none';
  const window = { since: q.since.toISOString(), until: q.until.toISOString() };
  const max = q.max ?? LEDGER_SCAN_MAX;
  const scan = await scanActions(engine, reader, q.since, q.until, max);
  if (scan.partial) {
    const days = Math.max(1, Math.floor((q.until.getTime() - q.since.getTime()) / 86_400_000 / 2));
    return { state: 'partial', scope: scope as 'brain' | 'yours', ...window, totals: null, code: 'ledger_scan_too_large', scanned: scan.scanned,
      fix: { argv: ['gbrain', 'ledger', '--since', `${days}d`, '--json'], mcp: { tool: 'ledger', arguments: { since: `${days}d` } }, consent: [], actor: 'agent', requires_exclusive: false,
        why: `More than ${max} actions fall in this window; a shorter since window fits in one read.` } };
  }
  const party = q.counterparty?.trim().toLowerCase();
  const keep = (r: StoredAction) => (!q.verb || r.record.action.verb === q.verb) && (!party || r.record.action.counterparty?.trim().toLowerCase() === party);
  return { state: 'complete', scope, ...window, totals: ledgerTotals(scan.rows, now, keep), note: TOTALS_NOTE };
}

/** One action as get_action and ledger_entries return it: the action's fields, never its page body or the writer's call fingerprints. */
export interface LedgerEntry {
  action_id: string;
  verb: AgentVerb;
  purpose?: SpendPurpose;
  status: ActionStatus;
  at: string;
  summary: string;
  counterparty?: string;
  harness?: string;
  actor: string;
  money?: ActionRecord['money'];
  minutes_saved?: number;
  minutes_confirmed: boolean;
  claim_basis: ClaimBasis;
  approval: ActionRecord['approval'];
  evidence: string[];
  supersedes?: string;
  hold?: ActionRecord['hold'];
  request_id?: string;
  /** The page's normalized readable_by, or null when it names none. */
  readers: string[] | null;
  /** Who reads it at the page layer: the owner and the listed readers, or (no readers) the owner and any member key with private-page grants on the source. */
  visible_to: 'owner_and_listed' | 'owner_and_private_grant_members';
}

export function ledgerEntry(slug: string, r: ActionRecord): LedgerEntry {
  const a = r.action;
  const readers = r.readable_by === undefined ? null : normalizeReaders({ readable_by: r.readable_by });
  return {
    action_id: slug, verb: a.verb, ...(a.purpose ? { purpose: a.purpose } : {}), status: a.status, at: a.at, summary: a.summary,
    ...(a.counterparty ? { counterparty: a.counterparty } : {}), ...(a.harness ? { harness: a.harness } : {}), actor: a.actor,
    ...(r.money ? { money: r.money } : {}), ...(r.minutes_saved !== undefined ? { minutes_saved: r.minutes_saved } : {}), minutes_confirmed: r.minutes_confirmed === true,
    claim_basis: r.claim_basis, approval: r.approval, evidence: (r.evidence ?? []).map(e => e.ref), ...(r.supersedes ? { supersedes: r.supersedes } : {}),
    ...(r.hold ? { hold: r.hold } : {}), ...(r.request_id ? { request_id: r.request_id } : {}),
    readers, visible_to: readers ? 'owner_and_listed' : 'owner_and_private_grant_members',
  };
}

function actionNotFound(what: string): OperationError {
  return opError('ledger_action_not_found', `No action ${what} that you can read was found.`,
    'Pass the action_id log_action or policy_reserve returned, or the request_id you sent with that call; list what you can read with ledger_entries.',
    { fix: { argv: ['gbrain', 'ledger', 'entries', '--json'], mcp: { tool: 'ledger_entries', arguments: { since: '30d' } }, consent: [], actor: 'agent', requires_exclusive: false,
      why: 'ledger_entries lists the actions you can read, with their action_id.' } });
}

/**
 * get_action: one action the caller can read, by action_id or by the request_id the caller sent to log_action or
 * policy_reserve. Missing and unreadable answer the same ledger_action_not_found, so no caller learns another's
 * action exists. A call still being written answers write_pending: retry the read, never the outside action.
 */
export async function getLedgerAction(ctx: OperationContext, q: { action_id?: string; request_id?: string }): Promise<LedgerEntry> {
  const remote = appliesRemoteReadPolicy(ctx.remote);
  const reader = ledgerReader(remote, ctx);
  let slug = q.action_id;
  if (!slug && q.request_id) {
    if (reader.kind === 'none') throw actionNotFound(`for request_id ${q.request_id}`);
    const id = writeRequestId(actorFor(remote), q.request_id);
    const prior = await withoutCallerAccess(async () => { const principal = await requestPrincipalForContext(trustedCtx(ctx)); return ctx.engine.readWriteRequest(principal.kind, principal.id, id); })
      .catch((error: unknown) => { if (error instanceof OperationError && error.code === 'writer_registration_required') return null; throw error; }); // silent-read-ok: only "no local writer registered yet" means no write of this request; a storage error propagates
    if (prior && !isTerminal(prior)) throw stillWriting(q.request_id);
    if (!prior || prior.state !== 'committed') throw actionNotFound(`for request_id ${q.request_id}`);
    slug = prior.slug;
  }
  if (!slug || !isActionSlug(slug)) throw actionNotFound(slug ?? '');
  const page = reader.kind === 'none' ? null : await withoutCallerAccess(() => ctx.engine.getPage(slug!, { sourceId: ACTION_SOURCE }));
  if (!page || page.type !== AGENT_ACTION_TYPE || !await readableOne(ctx.engine, reader, page)) throw actionNotFound(slug);
  const checked = validateActionFrontmatter(page.frontmatter ?? {}, { read: true });
  if (!checked.ok) throw actionNotFound(slug);
  return ledgerEntry(page.slug, checked.record);
}

export interface EntriesQuery { since: Date; until: Date; verb?: AgentVerb; counterparty?: string; harness?: string; status?: ActionStatus; limit: number; cursor?: string; max?: number }

export type EntriesReport =
  | { state: 'complete'; scope: 'brain' | 'yours' | 'none'; since: string; until: string; matched: number; entries: LedgerEntry[]; next_cursor: string | null }
  | { state: 'partial'; scope: 'brain' | 'yours'; since: string; until: string; entries: null; code: 'ledger_scan_too_large'; scanned: number; fix: Action };

const filterArgs = (q: EntriesQuery) => Object.fromEntries(Object.entries({ verb: q.verb, status: q.status, counterparty: q.counterparty, harness: q.harness, limit: q.limit }).filter(([, v]) => v !== undefined));
const filterArgv = (q: EntriesQuery) => Object.entries(filterArgs(q)).flatMap(([k, v]) => [`--${k}`, String(v)]);

/** The filters a cursor belongs to, so a next_cursor sent back with different filters is refused instead of paging another list. */
function filterKey(q: Pick<EntriesQuery, 'verb' | 'status' | 'counterparty' | 'harness'>): string {
  const norm = (v?: string) => v?.trim().toLowerCase() ?? '';
  return createHash('sha256').update(JSON.stringify([q.verb ?? '', q.status ?? '', norm(q.counterparty), norm(q.harness)])).digest('hex').slice(0, 16);
}

const encodeCursor = (e: { at: string; action_id: string }, key: string, since: Date) => Buffer.from(JSON.stringify([e.at, e.action_id, key, since.toISOString()])).toString('base64url');

/** A next_cursor: the last entry returned, the filters it belongs to, and the window start of the first page, so later pages read the same window. */
export function decodeEntriesCursor(raw: string): { at: string; action_id: string; key: string; since: string } | null {
  try {
    const v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    return Array.isArray(v) && v.length === 4 && v.every(x => typeof x === 'string') && !Number.isNaN(Date.parse(v[3])) ? { at: v[0], action_id: v[1], key: v[2], since: v[3] } : null;
  } catch { return null; } // silent-read-ok: a cursor that does not decode is refused by the caller as invalid
}

/** ledger_entries: the caller's readable actions in a window, newest first, filtered, a page at a time. */
export async function listLedgerEntries(engine: BrainEngine, reader: LedgerReader, query: EntriesQuery): Promise<EntriesReport> {
  const pinned = query.cursor ? decodeEntriesCursor(query.cursor) : null;
  const key = filterKey(query);
  if (query.cursor && pinned?.key !== key) {
    throw opError('invalid_params', 'This cursor belongs to a list with other filters (verb, status, counterparty or harness), so no page was read.', 'Send the cursor with the same filters as the call that returned it, or call again without a cursor.');
  }
  if (pinned && Date.parse(pinned.since) > query.until.getTime()) {
    throw opError('invalid_params', 'This cursor\'s window starts after its end, so no page was read.', 'Send the next_cursor a previous ledger_entries call returned, or call again without a cursor.');
  }
  const q = pinned ? { ...query, since: new Date(Math.max(Date.parse(pinned.since), Date.now() - MAX_SINCE_DAYS * 86_400_000)) } : query;
  const scope = reader.kind === 'brain' ? 'brain' : reader.kind === 'member' ? 'yours' : 'none';
  const window = { since: q.since.toISOString(), until: q.until.toISOString() };
  const max = q.max ?? LEDGER_SCAN_MAX;
  const scan = await scanActions(engine, reader, q.since, q.until, max);
  if (scan.partial) {
    const days = Math.max(1, Math.floor((q.until.getTime() - q.since.getTime()) / 86_400_000 / 2));
    return { state: 'partial', scope: scope as 'brain' | 'yours', ...window, entries: null, code: 'ledger_scan_too_large', scanned: scan.scanned,
      fix: { argv: ['gbrain', 'ledger', 'entries', '--since', `${days}d`, ...filterArgv(q), '--json'], mcp: { tool: 'ledger_entries', arguments: { since: `${days}d`, ...filterArgs(q) } }, consent: [], actor: 'agent', requires_exclusive: false,
        why: `More than ${max} actions fall in this window; a shorter since window fits in one read.` } };
  }
  const party = q.counterparty?.trim().toLowerCase();
  const harness = q.harness?.trim().toLowerCase();
  const matched = scan.rows
    .filter(({ record: { action: a } }) => (!q.verb || a.verb === q.verb) && (!q.status || a.status === q.status)
      && (!party || a.counterparty?.trim().toLowerCase() === party) && (!harness || a.harness?.trim().toLowerCase() === harness))
    .map(r => ledgerEntry(r.slug, r.record))
    .sort((x, y) => Date.parse(y.at) - Date.parse(x.at) || (x.action_id < y.action_id ? 1 : -1));
  const after = pinned;
  const before = (e: LedgerEntry) => !after || Date.parse(e.at) < Date.parse(after.at) || (Date.parse(e.at) === Date.parse(after.at) && e.action_id < after.action_id);
  const rest = matched.filter(before);
  const entries = rest.slice(0, q.limit);
  return { state: 'complete', scope, ...window, matched: matched.length, entries, next_cursor: rest.length > q.limit ? encodeCursor(entries[entries.length - 1]!, key, q.since) : null };
}

/** Parse --since/since: <n>d, or an ISO date. */
export function parseSince(raw: unknown, now: Date): Date | null {
  if (raw === undefined || raw === null || raw === '') return new Date(now.getTime() - 30 * 86_400_000);
  if (typeof raw !== 'string') return null;
  const earliest = now.getTime() - MAX_SINCE_DAYS * 86_400_000;
  const days = /^(\d{1,4})d$/.exec(raw.trim());
  if (days) return new Date(Math.max(earliest, now.getTime() - Number(days[1]) * 86_400_000));
  const t = Date.parse(raw);
  return Number.isNaN(t) || !/^\d{4}-\d{2}-\d{2}/.test(raw) ? null : new Date(Math.max(earliest, t));
}

