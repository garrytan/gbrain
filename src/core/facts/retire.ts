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

interface FactRow { id: number; row_num: number | null; source_markdown_slug: string | null; entity_slug: string | null }

async function connectorFacts(engine: BrainEngine, input: { sourceId: string; slug: string }): Promise<FactRow[]> {
  const pattern = `${input.slug.replace(/[\\%_]/g, m => `\\${m}`)} %`;
  return engine.executeRaw<FactRow>(`SELECT id,row_num,source_markdown_slug,entity_slug FROM facts
    WHERE source_id=$1 AND expired_at IS NULL AND (source_session=$2 OR context=$3 OR context LIKE $4)
    ORDER BY id`, [input.sourceId, connectorFactsSession(input.sourceId, input.slug), input.slug, pattern]);
}

/** Withdraws each row through the coordinator without writing the page's file; a claim another fact still makes stays active. */
async function withdrawManaged(ctx: OperationContext, rows: FactRow[], input: { sourceId: string; reason: string }, standsElsewhere: (row: FactRow) => Promise<boolean>): Promise<number> {
  const { submitForgetMutation } = await import('../persistence/memory-mutations.ts');
  let withdrawn = 0;
  for (const row of rows) {
    if (await standsElsewhere(row)) continue;
    await submitForgetMutation(ctx, 'forget_fact', { id: Number(row.id), source_id: input.sourceId, reason: input.reason, semantic_review: false, keep_unreadable_file: true })
      .then(() => { withdrawn++; }, error => { if (!(error instanceof OperationError)) throw error; console.warn(`[facts.retire] fact ${row.id} stays active: ${error.message}`); });
  }
  return withdrawn;
}

/**
 * `gone`: the item was deleted or became private, so its facts must not come back. A row gbrain cannot strike because its file
 * is not UTF-8 is then withdrawn, which holds without the file, instead of being left active. A withdrawal ends every fact with
 * the same claim, so while another source of the claim still stands (`withdrawsOtherFacts`) only this item's row is expired.
 */
export async function retireFactsFromPage(engine: BrainEngine, input: { sourceId: string; slug: string; reason: string; managed: boolean; gone?: boolean; ctx?: OperationContext }): Promise<RetireFactsResult> {
  const rows = await connectorFacts(engine, input);
  const result: RetireFactsResult = { retired: 0, pages: [], failed: 0 };
  if (!rows.length) return result;
  const { withdrawsOtherFacts } = await import('./withdrawal.ts');
  const claimStandsElsewhere = (row: FactRow) => withdrawsOtherFacts(engine, Number(row.id), input.sourceId, rows.map(r => Number(r.id)));
  if (!input.managed) {
    const { forgetFactInFence } = await import('./forget.ts');
    for (const row of rows) {
      let out = await forgetFactInFence(engine, Number(row.id), { sourceId: input.sourceId, retired: input.reason });
      if (input.gone && out.path === 'file_not_utf8') {
        if (await claimStandsElsewhere(row)) out = { ...out, ok: (await engine.expireFactsByIds(input.sourceId, [Number(row.id)])).length > 0 };
        else out = await forgetFactInFence(engine, Number(row.id), { sourceId: input.sourceId, reason: input.reason });
      }
      if (out.ok) result.retired++;
      else if (out.path !== 'already_expired') result.failed++;
      if (out.ok && row.source_markdown_slug && !result.pages.includes(row.source_markdown_slug)) result.pages.push(row.source_markdown_slug);
    }
    return result;
  }
  const byPage = new Map<string, FactRow[]>();
  for (const row of rows) {
    if (row.row_num === null || !row.source_markdown_slug) { result.failed++; continue; }
    byPage.set(row.source_markdown_slug, [...byPage.get(row.source_markdown_slug) ?? [], row]);
  }
  const [{ strikeFenceRow, retiredFact }, { serializePageToMarkdown }, { submitPageMutation }] = await Promise.all([
    import('./forget.ts'), import('../markdown.ts'), import('../persistence/page-mutations.ts')]);
  const today = new Date().toISOString().slice(0, 10);
  const ctx = input.ctx ?? { engine, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId: input.sourceId,
    logger: { info: () => {}, warn: () => {}, error: () => {} } } as unknown as OperationContext;
  for (const [slug, pageRows] of byPage) {
    const rowNums = pageRows.map(row => Number(row.row_num));
    const snapshot = await engine.readPageSnapshot(slug, { sourceId: input.sourceId });
    if (!snapshot || isSegmentedPage(snapshot.page)) { result.failed += rowNums.length; continue; }
    let body = snapshot.page.compiled_truth ?? '';
    let struck = 0;
    for (const rowNum of rowNums) {
      const next = strikeFenceRow(body, rowNum, fact => retiredFact(fact, today, input.reason));
      if (next === null) continue;
      body = next;
      struck++;
    }
    result.failed += rowNums.length - struck;
    if (!struck) continue;
    try {
      await submitPageMutation(ctx, { operation: 'put_page', params: { slug, source_id: input.sourceId,
        content: serializePageToMarkdown({ ...snapshot.page, compiled_truth: body }, snapshot.tags), expected_revision: snapshot.revision } });
    } catch (error) {
      if (!(error instanceof OperationError) || error.reason !== FILE_NOT_UTF8) throw error;
      console.warn(`[facts.retire] ${fileNotUtf8Token(slug, input.sourceId, input.gone ? 'the facts taken from it are withdrawn in the database only' : 'the facts taken from it stay active')}`);
      const withdrawn = input.gone ? await withdrawManaged(ctx, pageRows, input, claimStandsElsewhere) : 0;
      result.retired += withdrawn; result.failed += struck - withdrawn;
      if (withdrawn) result.pages.push(slug);
      continue;
    }
    result.retired += struck;
    result.pages.push(slug);
  }
  return result;
}
