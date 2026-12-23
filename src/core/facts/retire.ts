/**
 * Retire the facts extracted from a connector page whose source item changed
 * or was deleted upstream (D5, autoplan T1/T21). Selection is by provenance:
 * active facts in the source whose session is the page's extraction session or
 * whose context names the page. Each is expired with `valid_until` at the run
 * time and struck where it is fenced — on an entity page or the connector page
 * itself — with a `retired: <reason>` marker. This is not a withdrawal: a
 * re-extraction of the current content may assert the claim again.
 *
 *  - unmanaged brains (the default keyless install, and unmanaged repo
 *    brains): the existing fence-strike path, `forgetFactInFence` in its
 *    retirement mode, which strikes the fence file and row or expires a
 *    fence-less row in the database;
 *  - managed brains: each affected fenced page is re-published through the
 *    coordinator with its rows struck (one page write per page, revision
 *    checked), so the door commits the strike before the database changes.
 */
import type { BrainEngine } from '../engine.ts';
import type { OperationContext } from '../ops/contract.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { connectorFileNotUtf8, FILE_NOT_UTF8, fileNotUtf8Token } from '../file-encoding.ts';
import { OperationError } from '../ops/contract.ts';

export interface RetireFactsResult { retired: number; pages: string[]; failed: number }

/** The backstop session id a connector page's facts are extracted under. */
export const connectorFactsSession = (sourceId: string, slug: string) => `connector:${sourceId}:${slug}`;

/**
 * Before a connector replaces an unmanaged page: refuses the item when a fact taken from it sits on a page whose file is not
 * UTF-8. Its row there cannot be struck, so the old claim would stay active beside the new content; the held item is tried
 * again once the file is saved as UTF-8 (#11623).
 */
export async function assertFactsRetirable(engine: BrainEngine, input: { sourceId: string; slug: string }): Promise<void> {
  for (const row of await connectorFacts(engine, input)) {
    const held = await (await import('./forget.ts')).factExpiryHeld(engine, Number(row.id));
    if (held) throw connectorFileNotUtf8(held.slug, input.sourceId);
  }
}

interface FactRow { id: number; row_num: number | null; source_markdown_slug: string | null; entity_slug: string | null; fact: string; source: string | null }

async function connectorFacts(engine: BrainEngine, input: { sourceId: string; slug: string }): Promise<FactRow[]> {
  const pattern = `${input.slug.replace(/[\\%_]/g, m => `\\${m}`)} %`;
  return engine.executeRaw<FactRow>(`SELECT id,row_num,source_markdown_slug,entity_slug,fact,source FROM facts
    WHERE source_id=$1 AND expired_at IS NULL AND (source_session=$2 OR context=$3 OR context LIKE $4)
    ORDER BY id`, [input.sourceId, connectorFactsSession(input.sourceId, input.slug), input.slug, pattern]);
}

/** Withdraws each row through the coordinator without writing the page's file; a claim somebody else still states stays active. */
async function withdrawManaged(ctx: OperationContext, rows: FactRow[], input: { sourceId: string; slug: string; reason: string }): Promise<number> {
  const { submitForgetMutation } = await import('../persistence/memory-mutations.ts');
  let withdrawn = 0;
  for (const row of rows) {
    await submitForgetMutation(ctx, 'forget_fact', { id: Number(row.id), source_id: input.sourceId, reason: input.reason, semantic_review: false, gone_item: input.slug })
      .then(() => { withdrawn++; }, error => { if (!(error instanceof OperationError)) throw error; console.warn(`[facts.retire] fact ${row.id} stays active: ${error.message}`); });
  }
  return withdrawn;
}

/**
 * `gone`: the item was deleted or became private, so its facts must not come back. A row gbrain cannot strike because its file
 * is not UTF-8 is then withdrawn, which holds without the file, instead of being left active. A withdrawal ends every fact with
 * the same claim, so while somebody else states it (`withdrawsOtherFacts`) only this item's row is expired.
 */
export async function retireFactsFromPage(engine: BrainEngine, input: { sourceId: string; slug: string; reason: string; managed: boolean; gone?: boolean; ctx?: OperationContext }): Promise<RetireFactsResult> {
  const rows = await connectorFacts(engine, input);
  const result: RetireFactsResult = { retired: 0, pages: [], failed: 0 };
  if (!rows.length) return result;
  if (!input.managed) {
    const [{ forgetFactInFence }, { ClaimStatedElsewhere }] = await Promise.all([import('./forget.ts'), import('./withdrawal.ts')]);
    for (const row of rows) {
      let out = await forgetFactInFence(engine, Number(row.id), { sourceId: input.sourceId, retired: input.reason });
      if (input.gone && out.path === 'file_not_utf8') {
        const held = out;
        out = await forgetFactInFence(engine, Number(row.id), { sourceId: input.sourceId, reason: input.reason, goneItem: input.slug }).catch(async (error: unknown) => {
          if (!(error instanceof ClaimStatedElsewhere)) throw error;
          return { ...held, ok: (await engine.expireFactsByIds(input.sourceId, [Number(row.id)])).length > 0 };
        });
      }
      if (out.ok) result.retired++;
      else if (out.path !== 'already_expired') result.failed++;
      if (out.ok && row.source_markdown_slug && !result.pages.includes(row.source_markdown_slug)) result.pages.push(row.source_markdown_slug);
    }
    return result;
  }
  const byPage = new Map<string, Array<{ rowNum: number; fact: FactRow }>>();
  for (const row of rows) {
    if (row.row_num === null || !row.source_markdown_slug) { result.failed++; continue; }
    byPage.set(row.source_markdown_slug, [...byPage.get(row.source_markdown_slug) ?? [], { rowNum: Number(row.row_num), fact: row }]);
  }
  const [{ retiredFact }, { endFactRow }, { serializePageToMarkdown }, { submitPageMutation }] = await Promise.all([
    import('./forget.ts'), import('./fence-in-place.ts'), import('../markdown.ts'), import('../persistence/page-mutations.ts')]);
  const today = new Date().toISOString().slice(0, 10);
  const ctx = input.ctx ?? { engine, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId: input.sourceId,
    logger: { info: () => {}, warn: () => {}, error: () => {} } } as unknown as OperationContext;
  for (const [slug, targets] of byPage) {
    const snapshot = await engine.readPageSnapshot(slug, { sourceId: input.sourceId });
    if (!snapshot || isSegmentedPage(snapshot.page)) { result.failed += targets.length; continue; }
    let body = snapshot.page.compiled_truth ?? '';
    let struck = 0;
    for (const { rowNum, fact } of targets) {
      const next = endFactRow(body, rowNum, held => retiredFact(held, today, input.reason), { slug, fact });
      if (next === null) continue;
      body = next;
      struck++;
    }
    result.failed += targets.length - struck;
    if (!struck) continue;
    try {
      await submitPageMutation(ctx, { operation: 'put_page', params: { slug, source_id: input.sourceId,
        content: serializePageToMarkdown({ ...snapshot.page, compiled_truth: body }, snapshot.tags), expected_revision: snapshot.revision } });
    } catch (error) {
      if (!(error instanceof OperationError) || error.reason !== FILE_NOT_UTF8) throw error;
      console.warn(`[facts.retire] ${fileNotUtf8Token(slug, input.sourceId, input.gone ? 'the facts taken from it are withdrawn in the database only' : 'the facts taken from it stay active')}`);
      const withdrawn = input.gone ? await withdrawManaged(ctx, targets.map(({ fact }) => fact), input) : 0;
      result.retired += withdrawn; result.failed += struck - withdrawn;
      if (withdrawn) result.pages.push(slug);
      continue;
    }
    result.retired += struck;
    result.pages.push(slug);
  }
  return result;
}
