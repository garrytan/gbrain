/**
 * Changing a saved rule needs the owner while enforcement is on. A scoped correction that denies, asks before or drafts
 * a send (draft-only-narrow.ts) keeps applying until the owner releases it, whatever else is written meanwhile.
 *
 * Every gbrain process that can write, and every mutating operation, first copies the rules in force to a reserved
 * config record (holdSavedRules); the send check applies each copy the owner has not released (savedRulesFor). So this
 * module is the one place that decides, and a new write path needs no check of its own. Only releaseSavedRules drops a
 * copy, with the owner's typed code. Code that replaces a rule for the owner calls it for the old rule; until then both
 * apply. What this does and does not promise: docs/guides/standing-rules.md#changing-a-saved-send-rule.
 */
import { createHash } from 'node:crypto';
import { withReservedConfigWrite } from '../config-snapshot.ts';
import type { BrainEngine } from '../engine.ts';
import { opError } from '../ops/contract.ts';
import { resolveOwnerDirectRules, sanitizeRuleText, type ActiveScopedRuleItem } from '../facts/scoped-correction-capture.ts';
import { parseRuleContext } from '../facts/rule-resolution-pure.ts';
import { ownerWriteAgentMarker } from '../interaction.ts';
import { getCorrectionModeStrict } from '../memory-moment/correction-mode.ts';
import { confirmOnTerminal, confirmRequiredError, type OwnerProof, type TerminalProbe } from './authority.ts';
import { readEnforcement } from './enforcement.ts';

export const SAVED_RULE_PREFIX = 'policy.saved_rule.';
/** The answers that say which rules are in force; any other means the lookup failed, so the copies cannot be trusted to be complete. */
const HOLD_ANSWERS = new Set<string | null>([null, 'no_active_scoped_rules']);
const HELD_DISPOSITIONS = new Set(['deny', 'ask', 'draft_only']);
const RELEASE_ARGV = ['gbrain', 'policy', 'release'];

export interface SavedRule {
  source_id: string;
  item: ActiveScopedRuleItem;
  valid_until: string | null;
  held_at: string;
  /** The owner let this rule go: it applies only while it is still live, and the record goes once it is not. */
  released?: OwnerProof;
  /** The key of a stored copy that could not be read: until the owner releases it, gbrain asks before every send. */
  unreadable?: string;
}

const recordKey = (sourceId: string, factId: number) => `${SAVED_RULE_PREFIX}${sourceId}:${factId}`;
const writeRecord = <T>(fn: () => Promise<T>) => withReservedConfigWrite(fn, [SAVED_RULE_PREFIX]);

async function readRecords(engine: BrainEngine): Promise<SavedRule[]> {
  const keys = await engine.listConfigKeys(SAVED_RULE_PREFIX);
  if (!keys.length) return [];
  return (await engine.getConfigValues(keys)).map(r => {
    try {
      const record = JSON.parse(r.value) as SavedRule;
      if (typeof record?.source_id === 'string' && typeof record.held_at === 'string' && typeof record.item?.fact_id === 'number' && typeof record.item.claim === 'string' && HELD_DISPOSITIONS.has(record.item.disposition)) return record;
    } catch { /* silent-read-ok: answered below as a rule that asks before every send */ }
    return unreadableRecord(r.key);
  });
}

function unreadableRecord(key: string): SavedRule {
  const [, sourceId = 'default', id = '0'] = /^(.*):(\d+)$/.exec(key.slice(SAVED_RULE_PREFIX.length)) ?? [];
  return { source_id: sourceId, valid_until: null, held_at: '', unreadable: key,
    item: { fact_id: Number(id), claim: 'Always ask before sending', disposition: 'ask', audience_scope: 'owner_direct', room_key: 'owner_direct', project_id: null, entity_slug: null, action_class: 'send' } as ActiveScopedRuleItem };
}

const inForce = (r: SavedRule, now: Date) => !r.released && !(r.valid_until && Date.parse(r.valid_until) <= now.getTime());

/** Copies every send rule in force, and drops the records of released rules that are gone. No-op unless enforced. */
export async function holdSavedRules(engine: BrainEngine): Promise<void> {
  if ((await readEnforcement(engine)).mode !== 'enforced') return;
  const mode = await getCorrectionModeStrict(engine, { env: {}, timeoutMs: 5_000 });
  // An invalid setting still copies: only a setting that reads as off or shadow says no rule applies.
  if (!mode.ok && mode.reason !== 'config_invalid') throw new Error(`whether saved send rules are on could not be read (${mode.reason})`);
  if (mode.ok && mode.mode !== 'draft_only') return;
  const stored = await readRecords(engine);
  const live = engine.capabilities && !engine.capabilities.has('raw_sql') ? (await engine.listAllSources({ includeArchived: true })).map(r => r.id)
    : (await engine.executeRaw<{ source_id: string }>("SELECT DISTINCT source_id FROM facts WHERE kind = 'preference' AND expired_at IS NULL AND context LIKE '%rule_meta:%'")).map(r => r.source_id);
  for (const sourceId of new Set([...live, ...stored.filter(r => r.released).map(r => r.source_id)])) await holdSource(engine, sourceId, stored);
}

/** holdSavedRules before a command that could change what a rule applies to: it does not run when the copy fails. */
export async function holdSavedRulesOrRefuse(engine: BrainEngine): Promise<void> {
  try { await holdSavedRules(engine); } catch (err) { throw opError('unavailable', savedRulesNotCopied(err), 'Nothing ran. Try again; if it keeps failing, run gbrain doctor --json.'); }
}
export const savedRulesNotCopied = (err: unknown): string => `The saved send rules could not be copied while enforcement is on: ${(err as Error).message}.`;

async function holdSource(engine: BrainEngine, sourceId: string, stored: readonly SavedRule[]): Promise<void> {
  const live = await resolveOwnerDirectRules(engine, {
    source_id: sourceId, session: { room_type: 'owner_direct', remote: false, brain_audience: 'personal' }, action_class: 'send',
    every_rule: true, diagnostic_wildcard_omitted_filters: true,
  });
  if (!HOLD_ANSWERS.has(live.internal_diagnostic)) throw new Error(`the saved send rules of source ${sourceId} could not be read (${live.internal_diagnostic})`);
  const items = live.wire.outcome === 'items' ? live.wire.items : [];
  const records = new Map(stored.filter(r => r.source_id === sourceId && !r.unreadable).map(r => [r.item.fact_id, r]));
  for (const item of items) {
    if (!HELD_DISPOSITIONS.has(item.disposition) || records.has(item.fact_id)) continue;
    const record: SavedRule = { source_id: sourceId, item, valid_until: live.valid_until?.get(item.fact_id) ?? null, held_at: new Date().toISOString() };
    await writeRecord(() => engine.setConfig(recordKey(sourceId, item.fact_id), JSON.stringify(record)));
  }
  if (live.internal_diagnostic !== null && live.internal_diagnostic !== 'no_active_scoped_rules') return;
  for (const r of records.values()) {
    if (r.released && !items.some(i => i.fact_id === r.item.fact_id)) await writeRecord(() => engine.unsetConfig(recordKey(sourceId, r.item.fact_id)));
  }
}

/** The owner turned enforcement off, so nothing is held; turning it on again starts from the rules live then. */
export async function dropSavedRuleCopies(engine: BrainEngine): Promise<void> {
  for (const key of await engine.listConfigKeys(SAVED_RULE_PREFIX)) await writeRecord(() => engine.unsetConfig(key));
}

/** The held rules that apply to a send from this room and project, whether or not they are still live, and whichever source the session reads. */
export async function savedRulesFor(engine: BrainEngine, at: { room?: string | null; project?: string | null; now: Date }): Promise<ActiveScopedRuleItem[]> {
  const room = at.room?.trim().toLowerCase() || null;
  const project = at.project?.trim().toLowerCase() || null;
  return (await readRecords(engine)).filter(r => inForce(r, at.now)
    && (r.item.room_key === r.item.audience_scope || r.item.room_key === room)
    && (!r.item.project_id || !project || r.item.project_id === project)).map(r => r.item);
}

/** Every rule still held, for gbrain policy release and status. */
export async function heldSavedRules(engine: BrainEngine, now = new Date()): Promise<SavedRule[]> {
  return (await readRecords(engine)).filter(r => inForce(r, now)).sort((a, b) => a.held_at.localeCompare(b.held_at) || a.item.fact_id - b.item.fact_id);
}

/**
 * The owner lets these rules go. Asks for the typed code, which covers exactly these rules; an agent session or a
 * process with no terminal is refused without naming them. A copy with the same words and scope goes with its rule.
 */
export async function releaseSavedRules(engine: BrainEngine, rules: readonly SavedRule[], opts: { probe?: TerminalProbe } = {}): Promise<number> {
  const words = (r: SavedRule) => JSON.stringify([r.source_id, r.item.claim, r.item.room_key, r.item.project_id, r.item.entity_slug, r.item.action_class]);
  const named = new Set(rules.map(words));
  const all = (await heldSavedRules(engine)).filter(r => named.has(words(r)));
  if (all.length) await confirmRelease(engine, all, opts);
  return all.length;
}

async function confirmRelease(engine: BrainEngine, rules: readonly SavedRule[], opts: { probe?: TerminalProbe } = {}): Promise<void> {
  // A resident serve runs a call its local CLI delegated: that caller's marker counts, not only this process's.
  const marker = opts.probe ? null : ownerWriteAgentMarker();
  if (marker) throw confirmRequiredError(RELEASE_ARGV, { reason: 'agent_marker', marker }, '', null);
  const digest = createHash('sha256').update(JSON.stringify(rules.map(r => [recordKey(r.source_id, r.item.fact_id), r.item.claim, r.item.disposition]))).digest('hex');
  const proof = await confirmOnTerminal({ argv: RELEASE_ARGV, digest, probe: opts.probe, subject: 'release of a saved rule', route: null,
    summary: rules.map(r => `Saved rule (${r.item.disposition}): ${r.item.claim}`) });
  for (const r of rules) await writeRecord<unknown>(() => r.unreadable ? engine.unsetConfig(r.unreadable) : engine.setConfig(recordKey(r.source_id, r.item.fact_id), JSON.stringify({ ...r, released: proof } satisfies SavedRule)));
}

/**
 * The saved rules a withdrawal or purge of `factId` reaches: the fact itself and every fact with the same words in its
 * source, when it is a live rule or one still held, and the owner has not let it go. The subject and visibility the
 * operation narrows by are left out, so this never reaches less than the operation does.
 */
async function rulesReachedBy(engine: BrainEngine, factId: number): Promise<SavedRule[]> {
  if (!Number.isSafeInteger(factId) || factId <= 0) return [];
  const records = await readRecords(engine);
  const held = records.filter(r => inForce(r, new Date()));
  // Without SQL the copies with the same words cannot be looked up, so any held rule counts.
  if (engine.capabilities && !engine.capabilities.has('raw_sql')) return held;
  const rows = await engine.executeRaw<{ id: number | string; source_id: string; fact: string; context: string | null }>(`SELECT f.id, f.source_id, f.fact, f.context FROM facts u
    JOIN facts f ON f.source_id = u.source_id AND (f.id = u.id OR gbrain_fact_fingerprint(f.fact) = gbrain_fact_fingerprint(u.fact))
    WHERE u.id = $1 AND (f.id = ANY($2::bigint[]) OR (f.expired_at IS NULL AND f.context LIKE '%rule_meta:%'))`, [factId, held.map(r => r.item.fact_id)]);
  return rows.flatMap(row => {
    const copy = records.find(r => r.source_id === row.source_id && r.item.fact_id === Number(row.id));
    if (copy && !copy.unreadable) return copy.released ? [] : [copy];
    const rule = parseRuleContext(row.context);
    return rule && HELD_DISPOSITIONS.has(rule.disposition) ? [{ source_id: row.source_id, valid_until: null, held_at: new Date().toISOString(), item: { fact_id: Number(row.id), claim: sanitizeRuleText(row.fact), disposition: rule.disposition } as ActiveScopedRuleItem }] : [];
  });
}

/**
 * Every local withdrawal and purge of a fact calls this before it is admitted (submitForgetMutation,
 * submitPurgeFactMutation), and `correct` before its first step: while enforcement is on, one that reaches a saved rule
 * needs the owner's code. A remote call meets the operation's own refusal instead, which never says whether the fact exists.
 */
export async function guardRuleRemoval(engine: BrainEngine, factId: number): Promise<void> {
  if ((await readEnforcement(engine)).mode !== 'enforced') return;
  await holdSavedRules(engine);
  const reached = await rulesReachedBy(engine, factId);
  if (reached.length) await confirmRelease(engine, reached);
}

/** The same question inside the write's own transaction, where nobody can be asked: a rule saved since the guard ran refuses it. */
export async function assertNoSavedRuleReached(tx: BrainEngine, factId: number): Promise<void> {
  if ((await readEnforcement(tx)).mode !== 'enforced') return;
  if ((await rulesReachedBy(tx, factId)).length) throw confirmRequiredError(RELEASE_ARGV, { reason: 'declined' }, '', null);
}

/** Asks the owner for the typed code before a change that cannot be taken back, while enforcement is on; nothing otherwise. */
export async function confirmWhileEnforced(engine: BrainEngine, change: { argv: string[]; subject: string; summary: string; probe?: TerminalProbe }): Promise<void> {
  if ((await readEnforcement(engine)).mode !== 'enforced') return;
  const digest = createHash('sha256').update(JSON.stringify(change.argv)).digest('hex');
  await confirmOnTerminal({ argv: change.argv, digest, probe: change.probe, subject: change.subject, route: null, summary: [change.summary] });
}

/**
 * Runs before every mutating operation. The rules in force are copied first, so whatever the operation changes they keep
 * applying. True while enforcement is on: the caller then copies again once the operation is done, so a rule it saved is
 * held at once.
 */
export async function guardSavedRules(engine: BrainEngine, op: string, params: Record<string, unknown>, remote: boolean): Promise<boolean> {
  if (typeof engine?.getConfig !== 'function' || (await readEnforcement(engine)).mode !== 'enforced') return false;
  if (op === 'correct' && !remote && params.fact_id !== undefined) await guardRuleRemoval(engine, Number(params.fact_id));
  else await holdSavedRules(engine);
  return true;
}
