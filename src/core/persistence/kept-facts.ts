/** How a save's reply and receipt say that a fact someone added was kept (facts/page-save-facts.ts decides which). */
import { cliRenderContext, renderAction, type RenderContext } from '../agent-output.ts';
import type { OperationContext } from '../ops/contract.ts';
import { projectionEligibleSql } from '../eligibility/sql.ts';
import { resolveReadEligibility } from '../eligibility/policy.ts';
import { factVisibilitySql } from '../access/member-facts.ts';
import { callerIsOwner, privateProvenanceFilterUnderPolicy, resolveExcludePrivatePages } from '../search/private-visibility.ts';

/** The outcome field that holds the kept facts' ids; it never leaves the journal. */
export const KEPT_FACTS_FIELD = '_facts_kept';
const KEPT = 'Your save left out something that was added to this page separately, so gbrain kept it and put it back into the facts table.';
/** A receipt without the ids of the kept facts: whoever reads it is told only that something was kept. */
export function withoutKeptFactIds(outcome: Record<string, unknown>): Record<string, unknown> {
  const { [KEPT_FACTS_FIELD]: _ids, ...rest } = outcome;
  return { ...rest, facts_kept: { message: KEPT } };
}

/** `facts_kept` of a committed save's reply: each kept fact this caller may read, read now, with the command that removes it. */
export async function withKeptFacts<T extends Record<string, unknown>>(ctx: OperationContext, row: { source_id: string; outcome?: Record<string, unknown> | null }, response: T): Promise<T> {
  const ids = row.outcome?.[KEPT_FACTS_FIELD];
  if (!Array.isArray(ids)) return response;
  if (!ids.length || process.env.GBRAIN_ENFORCED_MEMBER !== undefined) return { ...response, facts_kept: { message: KEPT } };
  const local = ctx.remote === false;
  const readable = local || callerIsOwner() ? 'TRUE' : factVisibilitySql('facts', ['world']);
  const eligible = local ? 'TRUE' : projectionEligibleSql('facts', 'facts', await resolveReadEligibility(ctx));
  const provenance = !local && await resolveExcludePrivatePages(ctx.engine, ctx.remote) ? ` AND ${privateProvenanceFilterUnderPolicy('facts')}` : '';
  const facts = await ctx.engine.executeRaw<{ id: number; fact: string }>(`SELECT id, fact FROM facts WHERE source_id = $1 AND id = ANY($2::bigint[]) AND expired_at IS NULL
    AND ${readable} AND ${eligible}${provenance} ORDER BY id`, [row.source_id, ids]);
  if (!facts.length) return { ...response, facts_kept: { message: KEPT } };
  const render: RenderContext = local ? cliRenderContext() : { transport: ctx.transport ?? 'stdio', isCallable: ctx.isCallable ?? (() => false), preapproved: () => false };
  const facts_kept = { message: `${KEPT} To remove a fact for certain, forget it or delete its row in the page's file.`,
    facts: facts.map(({ id, fact }) => ({ id: String(id), fact, forget: renderAction({ argv: ['gbrain', 'forget', String(id), '--source', row.source_id],
      mcp: { tool: 'forget', arguments: { id: String(id), source_id: row.source_id } }, consent: [], actor: 'agent', requires_exclusive: false, ask_user: true,
      why: 'Withdraws this fact. Someone added it on purpose, so ask the user first.', user_message: `Should I forget this fact: ${fact}` }, render) })) };
  const nested = response.write_request as Record<string, unknown> | undefined;
  return { ...response, facts_kept, ...(nested?.facts_kept ? { write_request: { ...nested, facts_kept } } : {}) };
}
