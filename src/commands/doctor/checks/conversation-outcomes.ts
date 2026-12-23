/**
 * conversation_outcomes_stale (wave 9 follow-ups, Decision 8): conversation
 * pages whose durable extraction outcome (EXTRACTION_COMPLETE or
 * EXTRACTION_NOT_APPLICABLE) was recorded by an older conversation
 * parser/extractor version than this binary's CONVERSATION_EXTRACTOR_VERSION.
 *
 * An outcome stays fresh across a parser change (nothing reopens on its own,
 * so an upgrade never spends without the user), so this check is how a newer
 * parser's reach is seen: it counts stale outcomes and names the dry run that
 * previews re-extracting them. Outcomes older than the version stamp itself
 * are counted separately and never warn. Bounded: an indexed scan of the
 * extractor rows (idx_facts_extract_conversation_session), capped at
 * OUTCOME_SCAN_CAP and reported as "at least N" past it. Read-only.
 * It also counts the pages whose slash-command text an older noise rule
 * dropped (#13131), the same way: named, never read again on its own.
 */
import type { BrainEngine } from '../../../core/engine.ts';
import type { Check } from '../../doctor.ts';
import { boundUnknownDetails } from '../bounded-unknown.ts';
import { CONVERSATION_EXTRACTOR_VERSION, NON_EXTRACTABLE_AUDIT_SOURCE, outcomeExtractorVersion, TERMINAL_AUDIT_SOURCE } from '../../../core/facts/audit-sources.ts';

export const OUTCOME_SCAN_CAP = 5000;

/** Pages one printed command reads again; the check names the next ones once these are done. */
const SLASH_TEXT_COMMAND_PAGES = 20;
const SLASH_TEXT_RE = '<command-args>(?!\\s*</command-args>)';

/**
 * #13131: pages read under noise rules version 1, which dropped the text after a slash command, that hold such text.
 * Counted only: reading a page again is a paid model pass the user starts.
 */
async function slashTextPages(engine: BrainEngine, sources: string[]): Promise<Array<{ source_id: string; slug: string }>> {
  return engine.executeRaw<{ source_id: string; slug: string }>(
    `SELECT DISTINCT f.source_id, f.source_markdown_slug AS slug FROM facts f
       JOIN pages p ON p.source_id = f.source_id AND p.slug = f.source_markdown_slug AND p.deleted_at IS NULL
      WHERE f.source_id = ANY($1::text[]) AND f.source LIKE 'cli:extract-conversation-facts%' AND f.source = ANY($2::text[]) AND f.expired_at IS NULL
        AND f.context ~ '\\mnsv=1\\M'
        AND (p.compiled_truth ~ $3 OR EXISTS (SELECT 1 FROM page_body_manifest m JOIN page_segment_texts t ON t.source_id = m.source_id AND t.sha256 = m.sha256
          WHERE m.page_id = p.id AND m.staging_id IS NULL AND m.gen_to IS NULL AND convert_from(t.body, 'UTF8') ~ $3))
      ORDER BY 1, 2 LIMIT $4`, [sources, [TERMINAL_AUDIT_SOURCE, NON_EXTRACTABLE_AUDIT_SOURCE], SLASH_TEXT_RE, OUTCOME_SCAN_CAP + 1]);
}

export async function conversationOutcomesStaleCheck(engine: BrainEngine, sourceIds?: string[]): Promise<Check> {
  const name = 'conversation_outcomes_stale';
  try {
    const sources = sourceIds ?? (await engine.executeRaw<{ id: string }>('SELECT id FROM sources WHERE archived IS NOT TRUE ORDER BY id')).map(row => row.id);
    const check = await outdatedExtractorCheck(engine, sources);
    const slash = await slashTextPages(engine, sources);
    if (!slash.length) return check;
    const first = slash[0]!.source_id;
    const batch = slash.filter(row => row.source_id === first).slice(0, SLASH_TEXT_COMMAND_PAGES).map(row => row.slug);
    const capped = slash.length > OUTCOME_SCAN_CAP;
    return { name, status: 'warn',
      details: { ...check.details, slash_text_pages: Math.min(slash.length, OUTCOME_SCAN_CAP), slash_text_capped: capped, slash_text_sample: slash.slice(0, 5).map(row => `${row.source_id}:${row.slug}`) },
      message: `${capped ? 'At least ' : ''}${Math.min(slash.length, OUTCOME_SCAN_CAP)} archived conversation page(s) were read before gbrain kept the text typed after a slash command, so facts in that text may be missing. `
        + 'They are not read again on their own, because each one is a paid model pass. After the user agrees, read '
        + `${batch.length === slash.length ? 'them' : `the first ${batch.length}`} again with: gbrain extract-conversation-facts --source-id ${first} --slugs ${batch.join(',')} --force --max-cost-usd 5 `
        + `(add --dry-run for a preview without model calls)${batch.length === slash.length ? '.' : '; this check then names the next ones.'}${check.status === 'ok' ? '' : ` ${check.message}`}` };
  } catch (error) {
    return { name, status: 'warn', details: { stale: 'unknown' },
      message: `Conversation extraction outcomes could not be inspected: ${error instanceof Error ? error.message : String(error)}. Health is unknown.` };
  }
}

async function outdatedExtractorCheck(engine: BrainEngine, sources: string[]): Promise<Check> {
  const name = 'conversation_outcomes_stale';
  const rows = await engine.executeRaw<{ source_id: string; slug: string; context: string | null }>(
    `SELECT source_id, source_markdown_slug AS slug, context FROM facts
      WHERE source_id = ANY($1::text[]) AND source LIKE 'cli:extract-conversation-facts%' AND source = ANY($2::text[]) AND expired_at IS NULL
      ORDER BY id DESC LIMIT $3`, [sources, [TERMINAL_AUDIT_SOURCE, NON_EXTRACTABLE_AUDIT_SOURCE], OUTCOME_SCAN_CAP + 1]);
  const capped = rows.length > OUTCOME_SCAN_CAP;
  const scanned = rows.slice(0, OUTCOME_SCAN_CAP).map(row => ({ ...row, version: outcomeExtractorVersion(row.context) }));
  const stale = scanned.filter(row => row.version !== null && row.version < CONVERSATION_EXTRACTOR_VERSION);
  const unstamped = scanned.filter(row => row.version === null).length;
  const sample = stale.slice(0, 5).map(row => `${row.source_id}:${row.slug}`);
  const details = { extractor_version: CONVERSATION_EXTRACTOR_VERSION, scanned: scanned.length, capped,
    stale: stale.length, unstamped, sample, docs: 'docs/guides/repair.md#conversation-labels' };
  const atLeast = capped ? 'at least ' : '';
  // #7145: stale outcomes are the old rows, which this newest-first cap reaches last: none found under it is unknown, not clear.
  if (!stale.length && capped) {
    return { name, status: 'warn', details: { ...details, ...boundUnknownDetails('rows'), limit: OUTCOME_SCAN_CAP },
      message: `Stale conversation extraction outcomes unknown: only the newest ${OUTCOME_SCAN_CAP} outcome rows were read (OUTCOME_SCAN_CAP, no setting), `
        + `and outcomes older than those, where a stale extractor version would be, were not. None of the rows read predates extractor version ${CONVERSATION_EXTRACTOR_VERSION}.` };
  }
  if (!stale.length) {
    return { name, status: 'ok', details,
      message: `No conversation extraction outcome predates extractor version ${CONVERSATION_EXTRACTOR_VERSION}`
        + (unstamped ? ` (${atLeast}${unstamped} outcome(s) were recorded before outcomes carried a version; they stay as they are).` : '.') };
  }
  const first = stale[0]!;
  return { name, status: 'warn', details,
    message: `${atLeast}${stale.length} conversation page(s) keep an extraction outcome from an older parser/extractor version (current ${CONVERSATION_EXTRACTOR_VERSION}); `
      + 'they are not reopened automatically. Preview re-extracting one with: '
      + `gbrain extract-conversation-facts --source-id ${first.source_id} --slug ${first.slug} --force --dry-run — then run it without --dry-run (spend is capped by --max-cost-usd, default $5).` };
}

export const LABEL_SCAN_CAP = 1000;

/**
 * conversation_label_facts (wave 9 follow-ups, item 2): active conversation
 * facts on meeting-note pages whose context names a 1970-01-01 segment, the
 * signature of the pre-v0.60.69 parser reading `**Date:**`-style labels as
 * speakers. Bounded (indexed extractor rows, capped at LABEL_SCAN_CAP and
 * reported as at least N). Points at the repair's preview, never at apply.
 * Read-only.
 */
export async function conversationLabelFactsCheck(engine: BrainEngine, sourceIds?: string[]): Promise<Check> {
  const name = 'conversation_label_facts';
  try {
    const { countLabelFacts } = await import('../../../core/repair/conversation-labels.ts');
    const sources = sourceIds ?? (await engine.executeRaw<{ id: string }>('SELECT id FROM sources WHERE archived IS NOT TRUE ORDER BY id')).map(row => row.id);
    const { count, capped } = await countLabelFacts(engine, sources, LABEL_SCAN_CAP);
    const details = { evidenced: count, capped, repair: 'conversation-labels', docs: 'docs/guides/repair.md#conversation-labels' };
    if (!count) return { name, status: 'ok', details, message: 'No conversation fact carries the pre-fix meeting-label signature (a 1970-01-01 segment on a label page).' };
    return { name, status: 'warn', details,
      message: `${capped ? 'At least ' : ''}${count} conversation fact(s) were extracted by the pre-v0.60.69 parser from meeting-note labels (**Date:**, **Attendees:** …) `
        + 'read as speakers, and recall still returns them. Preview the repair on the brain host (it makes no model calls): gbrain repair conversation-labels '
        + '— then run the apply command it prints after the user agrees.' };
  } catch (error) {
    return { name, status: 'warn', details: { evidenced: 'unknown' },
      message: `Label-misattributed conversation facts could not be inspected: ${error instanceof Error ? error.message : String(error)}. Health is unknown.` };
  }
}
