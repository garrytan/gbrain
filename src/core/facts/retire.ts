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
 *    checked), so the door commits the strike before the database changes; a
 *    fact about a page a connector writes, which has no row, is expired in the
 *    database through the coordinator.
 */
import type { BrainEngine } from '../engine.ts';
import type { OperationContext } from '../ops/contract.ts';
import { bodyUnread, isSegmentedPage } from '../page-body/page-shape.ts';
import { connectorFileNotUtf8, FILE_NOT_UTF8, fileNotUtf8Token } from '../file-encoding.ts';
import { OperationError } from '../ops/contract.ts';
import { connectorPages } from './connector-pages.ts';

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

/** A connector item that was deleted or turned private, and the fact taken from it as it read when its withdrawal was chosen. */
export interface GoneItem { slug: string; fact: string; source: string | null }

const goneItem = (slug: string, { fact, source }: FactRow): GoneItem => ({ slug, fact, source });

/**
 * Whether fact `id`, its page and its file still say what was taken from `item`, or have a table that cannot be read. When
 * somebody put another statement into its row, or took the row out, no next read brings the fact back, and a withdrawal would
 * end what they wrote; once the page was read again, the fact itself holds their statement. Asked in the withdrawal's
 * transaction, with the page locked. Letters the page or file cannot show are left out of the comparison.
 */
export async function stillStatesItem(tx: BrainEngine, id: number, sourceId: string, item: GoneItem): Promise<'yes' | 'row_taken' | 'fact_taken'> {
  const [{ rowHoldsFact }, { parseAllFactsFencesFor }, { materializedPage }, { readStoredBody }, { lockFact }] = await Promise.all([
    import('./fence-in-place.ts'), import('../facts-fence.ts'), import('../persistence/segmented-apply.ts'), import('./file-body-guard.ts'), import('./forget.ts')]);
  const locked = await lockFact(tx, id);
  if (!locked || locked.row.fact !== item.fact || locked.row.source !== item.source) return 'fact_taken';
  const fact = locked.row;
  if (fact.source_markdown_slug === null || fact.row_num === null) return 'yes';
  const slug = fact.source_markdown_slug, readable = (words: string) => words.replace(/[^\x00-\x7f]+/g, '\ufffd');
  const holds = (body: string) => {
    const parsed = parseAllFactsFencesFor(body, { slug }), row = parsed.facts.find(held => held.rowNum === Number(fact.row_num));
    if (parsed.warnings.length > 0) return true;
    return row !== undefined && (rowHoldsFact(row, fact, slug)
      || row.claim.includes('\ufffd') && rowHoldsFact({ ...row, claim: readable(row.claim) }, { ...fact, fact: readable(fact.fact) }, slug));
  };
  await readStoredBody(tx, sourceId, slug, true);
  const page = await materializedPage(tx, await tx.getPage(slug, { sourceId }));
  if (page && !bodyUnread(page) && !holds(`${page.compiled_truth}\n\n${page.timeline ?? ''}`)) return 'row_taken';
  // The file is read last: a save made while the page was locked and read counts.
  const text = await locked.fileText();
  return text === null || holds(text) ? 'yes' : 'row_taken';
}

/** Withdraws each row through the coordinator without writing the page's file; a claim somebody else still states stays active. */
async function withdrawManaged(ctx: OperationContext, rows: FactRow[], input: { sourceId: string; slug: string; reason: string }): Promise<number> {
  const { submitForgetMutation } = await import('../persistence/memory-mutations.ts');
  let withdrawn = 0;
  for (const row of rows) {
    await submitForgetMutation(ctx, 'forget_fact', { id: Number(row.id), source_id: input.sourceId, reason: input.reason, semantic_review: false, gone_item: goneItem(input.slug, row) })
      .then(() => { withdrawn++; }, error => { if (!(error instanceof OperationError)) throw error; console.warn(`[facts.retire] fact ${row.id} stays active: ${error.message}`); });
  }
  return withdrawn;
}

/**
 * `gone`: the item was deleted or became private, so its facts must not come back. A row gbrain cannot strike because its file
 * is not UTF-8 is then withdrawn, which holds without the file, instead of being left active. A withdrawal ends every fact with
 * the same claim, so while somebody else states it (`refuseClaimStatedElsewhere`) only this item's row is expired.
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
        const item = goneItem(input.slug, row);
        out = await forgetFactInFence(engine, Number(row.id), { sourceId: input.sourceId, reason: input.reason, goneItem: item }).catch(async (error: unknown) => {
          if (!(error instanceof ClaimStatedElsewhere)) throw error;
          return engine.transaction(async tx => {
            if (await stillStatesItem(tx, Number(row.id), input.sourceId, item) === 'fact_taken') return { ...held, path: 'already_expired' as const };
            return { ...held, ok: (await tx.expireFactsByIds(input.sourceId, [Number(row.id)])).length > 0 };
          });
        });
      }
      if (out.ok) result.retired++;
      else if (out.path !== 'already_expired') result.failed++;
      if (out.ok && row.source_markdown_slug && !result.pages.includes(row.source_markdown_slug)) result.pages.push(row.source_markdown_slug);
    }
    return result;
  }
  const byPage = new Map<string, Array<{ rowNum: number; fact: FactRow }>>();
  const inDatabase = await connectorPages(engine, input.sourceId, rows.flatMap(row => row.row_num === null && row.entity_slug ? [row.entity_slug] : []));
  const byOrigin = new Map<string, { slug: string; factSource: string; factIds: number[] }>();
  for (const row of rows) {
    if (row.row_num === null && row.source !== null && row.entity_slug && inDatabase.has(row.entity_slug)) {
      const key = JSON.stringify([row.entity_slug, row.source]);
      byOrigin.set(key, { slug: row.entity_slug, factSource: row.source, factIds: [...byOrigin.get(key)?.factIds ?? [], Number(row.id)] });
      continue;
    }
    if (row.row_num === null || !row.source_markdown_slug) { result.failed++; continue; }
    byPage.set(row.source_markdown_slug, [...byPage.get(row.source_markdown_slug) ?? [], { rowNum: Number(row.row_num), fact: row }]);
  }
  if (byOrigin.size) {
    const { retireConnectorFacts } = await import('../persistence/connector-fact-retirement.ts');
    for (const { slug, ...facts } of byOrigin.values()) {
      const { facts_retired } = await retireConnectorFacts(engine, input.sourceId, slug, { ...facts, note: input.reason });
      result.retired += Number(facts_retired ?? 0);
      result.failed += facts.factIds.length - Number(facts_retired ?? 0);
    }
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
    const ended: FactRow[] = [];
    for (const { rowNum, fact } of targets) {
      const next = endFactRow(body, rowNum, held => retiredFact(held, today, input.reason), { slug, fact });
      if (next === null) continue;
      body = next;
      ended.push(fact);
    }
    result.failed += targets.length - ended.length;
    if (!ended.length) continue;
    try {
      await submitPageMutation(ctx, { operation: 'put_page', params: { slug, source_id: input.sourceId,
        content: serializePageToMarkdown({ ...snapshot.page, compiled_truth: body }, snapshot.tags), expected_revision: snapshot.revision } });
    } catch (error) {
      if (!(error instanceof OperationError) || error.reason !== FILE_NOT_UTF8) throw error;
      console.warn(`[facts.retire] ${fileNotUtf8Token(slug, input.sourceId, input.gone ? 'the facts taken from it are withdrawn in the database only' : 'the facts taken from it stay active')}`);
      const withdrawn = input.gone ? await withdrawManaged(ctx, ended, input) : 0;
      result.retired += withdrawn; result.failed += ended.length - withdrawn;
      if (withdrawn) result.pages.push(slug);
      continue;
    }
    result.retired += ended.length;
    result.pages.push(slug);
  }
  return result;
}
