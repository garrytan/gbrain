/** How a save's reply and receipt say that a fact someone added was kept (facts/page-save-facts.ts decides which). */
import { cliRenderContext, renderAction, type RenderContext } from '../agent-output.ts';
import type { BrainEngine } from '../engine.ts';
import type { OperationContext } from '../ops/contract.ts';
import type { Body } from '../facts/filed-facts.ts';
import { settlePageFacts, type SettledPageFacts } from '../facts/page-save-facts.ts';
import type { WriteRequest } from './model.ts';
import { storedWriterReadsHeld } from './page-visibility.ts';
import { projectionEligibleSql } from '../eligibility/sql.ts';
import { READ_POLICY_KEY, resolveReadEligibility } from '../eligibility/policy.ts';
import { redactRetrievalOutput } from '../search/output-redaction.ts';
import type { WriteTrust } from '../trust/tier.ts';
import { factVisibilitySql } from '../access/member-facts.ts';
import { appliesRemoteReadPolicy, callerIsOwner, currentCallerAccess, privateProvenanceFilterUnderPolicy, resolveExcludePrivatePages, withCallerAccess } from '../search/private-visibility.ts';

const KEPT = 'Your save left out something that was added to this page separately, so gbrain kept it and put it back into the facts table.';

/**
 * Settles a whole-page save (`put_page`, `capture`) with the facts filed on the page, and records what it kept: the
 * outcome says only that something was, because every reader of the receipt gets it as it is, and the ids go into the
 * stored authority, which no version of gbrain serves. An enforced member's save (`keep_hidden_rows`) records none.
 * With `facts_settled` the save has every fact of the page already, and nothing is kept against it.
 */
export function savedPageFacts(engine: BrainEngine, row: WriteRequest, prior: Body, writer: WriteTrust | null): { settle(page: { compiled_truth: string; timeline: string }): Promise<SettledPageFacts | null>; record(tx: BrainEngine): Promise<Record<string, unknown>> } | null {
  const p = row.intent ?? {};
  if (p.kind || p.facts_settled === true || row.operation !== 'put_page' && row.operation !== 'capture') return null;
  let kept: number[] = [];
  return {
    settle: async page => settlePageFacts(engine, { sourceId: row.source_id, slug: row.slug, page, prior, hidden: row.authority.remote || p.keep_hidden_rows === true,
      reads: p.keep_hidden_rows !== true && await storedWriterReadsHeld(engine, row.authority), forced: p.force === true, writer,
      keep: facts => { kept = facts.map(fact => fact.id); } }),
    record: async tx => {
      if (!kept.length) return {};
      if (p.keep_hidden_rows !== true) await tx.executeRaw(`UPDATE persistence_requests SET authority = jsonb_set(authority, '{factsKept}', $2::text::jsonb) WHERE id = $1::uuid`, [row.id, JSON.stringify(kept)]);
      return { facts_kept: { message: KEPT } };
    },
  };
}

/**
 * `facts_kept` of a committed save's reply: each kept fact this caller may read, read now, with the command that removes
 * it. The reply is a read, so it needs what a read of the page needs (a credential that may read, a requester the brain
 * may answer, a readable policy, redaction); a caller without it is told only that something was kept.
 */
export async function withKeptFacts<T extends Record<string, unknown>>(ctx: OperationContext, row: Pick<WriteRequest, 'source_id' | 'outcome' | 'authority'>, response: T): Promise<T> {
  if (!row.outcome?.facts_kept) return response;
  const ids = row.authority.factsKept ?? [], facts = ids.length ? await readableFacts(ctx, row.source_id, ids).catch(() => []) : []; // silent-read-ok: the save is committed, so an unreadable policy or fact leaves the general message
  if (!facts.length) return { ...response, facts_kept: { message: KEPT } };
  const render: RenderContext = ctx.remote === false ? cliRenderContext() : { transport: ctx.transport ?? 'stdio', isCallable: ctx.isCallable ?? (() => false), preapproved: () => false };
  const facts_kept = { message: `${KEPT} To remove a fact for certain, forget it or delete its row in the page's file.`,
    facts: facts.map(({ id, fact }) => ({ id: String(id), fact, forget: renderAction({ argv: ['gbrain', 'forget', String(id), '--source', row.source_id],
      mcp: { tool: 'forget', arguments: { id: String(id), source_id: row.source_id } }, consent: [], actor: 'agent', requires_exclusive: false, ask_user: true,
      why: 'Withdraws this fact. Someone added it on purpose, so ask the user first.', user_message: `Should I forget this fact: ${fact}` }, render) })) };
  const nested = response.write_request as Record<string, unknown> | undefined;
  return { ...response, facts_kept, ...(nested?.facts_kept ? { write_request: { ...nested, facts_kept } } : {}) };
}

async function readableFacts(ctx: OperationContext, sourceId: string, ids: readonly unknown[]): Promise<Array<{ id: number; fact: string }>> {
  const select = (where: string) => ctx.engine.executeRaw<{ id: number; fact: string }>(`SELECT id, fact FROM facts WHERE source_id = $1 AND id = ANY($2::bigint[]) AND expired_at IS NULL${where} ORDER BY id`, [sourceId, ids]);
  if (!appliesRemoteReadPolicy(ctx.remote)) return select('');
  const { isSourceReadableByCaller, resolveAdvisoryReadContext } = await import('./page-advisories.ts');
  const read = await resolveAdvisoryReadContext(ctx, currentCallerAccess());
  if (!read || !isSourceReadableByCaller(read.readCtx, sourceId)) return [];
  await ctx.engine.getConfig(READ_POLICY_KEY);
  return withCallerAccess(read.readAccess, async () => {
    const visible = callerIsOwner() ? '' : ` AND ${factVisibilitySql('facts', ['world'])}`;
    const eligible = ` AND ${projectionEligibleSql('facts', 'facts', await resolveReadEligibility(read.readCtx))}`;
    const provenance = await resolveExcludePrivatePages(ctx.engine, true) ? ` AND ${privateProvenanceFilterUnderPolicy('facts')}` : '';
    return redactRetrievalOutput(await select(visible + eligible + provenance), {}, { uncapped: true }).results;
  });
}
