/**
 * Trust: the write gate's receipt and hold members (BrainEngine upsertWriteGateReceipt, upsertPageWriteGateReceipt,
 * deleteStalePageWriteGateReceipts, listWriteGateReceiptsFor, deleteStaleWriteGateReceipts, upsertWriteGateHold,
 * listWriteGateHoldRows, getWriteGateHoldRow, decideWriteGateHold), over
 * `rust/crates/gbrain-store/src/trust/write_gate.rs`. The store returns times as ISO text; these members turn them
 * into Dates, as the SQL engines return them (rust/docs/store/trust.md). The owner's allow rules (`trust allow`:
 * addTrustAllowRule, removeTrustAllowRule, readTrustAllowRule, listTrustAllowRuleRows) are served from
 * `trust/allow_rules.rs`. A rule id that is not a whole number fails as Postgres fails the bigint cast (22P02); a whole id
 * below 1 names no rule, so it answers null without a store call.
 */
import type { BrainEngine } from '../../engine.ts';
import { withDates } from '../store-codec.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

export const deleteStalePageWriteGateReceipts: Member<'deleteStalePageWriteGateReceipts'> = async (brain, sourceId, slug, contentHash) => {
  await storeCall({ member: 'deleteStalePageWriteGateReceipts', sourceId, slug },
    () => brain.deleteStalePageWriteGateReceipts(sourceId, slug, contentHash ?? null));
};

const RULE_DATES = ['created_at', 'removed_at'];
const toRule = (row: unknown): Record<string, unknown> | null =>
  row === null || row === undefined ? null : withDates(row as Record<string, unknown>, RULE_DATES);

/** A rule id as Postgres binds it to `bigint`: a fraction or a non-number fails the cast; `false` for a whole id below 1. */
function ruleId(id: number): boolean {
  if (!Number.isSafeInteger(id)) throw Object.assign(new Error(`invalid input syntax for type bigint: "${String(id)}"`), { code: '22P02' });
  return id >= 1;
}

export const listTrustAllowRuleRows: Member<'listTrustAllowRuleRows'> = async (brain, opts = {}) => {
  const rows = await storeCall({ member: 'listTrustAllowRuleRows' }, () => brain.listTrustAllowRules({
    sourceIds: opts.sourceIds?.length ? opts.sourceIds : null, includeRemoved: opts.includeRemoved === true })) as unknown[];
  return rows.map(row => toRule(row)!);
};

export const addTrustAllowRule: Member<'addTrustAllowRule'> = async (brain, rule) => {
  const out = await storeCall({ member: 'addTrustAllowRule', sourceId: rule.sourceId }, () => brain.addTrustAllowRule({
    sourceId: rule.sourceId, uriPrefix: rule.uriPrefix, reasonFamily: rule.reasonFamily, createdBy: rule.createdBy, reason: rule.reason,
  })) as { source_active: boolean; row: unknown; created: boolean };
  return { source_active: out.source_active, row: toRule(out.row), created: out.created };
};

export const removeTrustAllowRule: Member<'removeTrustAllowRule'> = async (brain, id, removedBy) =>
  ruleId(id) ? toRule(await storeCall({ member: 'removeTrustAllowRule' }, () => brain.removeTrustAllowRule(id, removedBy))) : null;

export const readTrustAllowRule: Member<'readTrustAllowRule'> = async (brain, id) =>
  ruleId(id) ? toRule(await storeCall({ member: 'readTrustAllowRule' }, () => brain.readTrustAllowRule(id))) : null;
