/** Frozen admission decisions from 252ea5add3; compare all error bytes, not a reimplemented expected envelope. */
import { DEFAULT_INLINE_BODY_BYTES } from '../../src/core/ops/get-page-body.ts';
import { OperationError, opError } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
const SHRINK_REFUSE_FRACTION=0.5;
const sizeFix = (slug: string, sourceId: string) => ({ argv: ['gbrain', 'get', '--source', sourceId, '--', slug],
  mcp: { tool: 'get_page', arguments: { slug, source_id: sourceId, body: 'none' } },
  consent: [], actor: 'agent' as const, requires_exclusive: false, why: "Returns the page's revision and size without its body." });

export async function assertLargePageAdmission(engine: Pick<BrainEngine, 'executeRaw'>, slug: string, sourceId: string, intent: Record<string, unknown>): Promise<void> {
  const ref = intent.body_ref as { bytes?: unknown } | undefined;
  const next = typeof intent.content === 'string' ? Buffer.byteLength(intent.content, 'utf8') : Number.isSafeInteger(ref?.bytes) ? Number(ref!.bytes) : null;
  if (next === null) return;
  const [row] = await engine.executeRaw<{ bytes: unknown }>(
    `SELECT CASE WHEN body_storage = 'segmented' THEN body_bytes ELSE octet_length(compiled_truth) + COALESCE(octet_length(timeline), 0) END AS bytes
      FROM pages WHERE slug = $1 AND source_id = $2 AND deleted_at IS NULL`, [slug, sourceId]);
  const stored = Number(row?.bytes ?? 0);
  if (stored <= DEFAULT_INLINE_BODY_BYTES) return;
  if (intent.expected_revision === undefined && intent.force === true) {
    const e = new OperationError('revision_required', `Page ${slug} is ${stored} bytes, over the ${DEFAULT_INLINE_BODY_BYTES}-byte inline read size; replacing it needs expected_revision (force does not apply). Nothing was written.`,
      "Read the revision with get_page body: 'none' and change the part you mean with edit_page, or send the complete page with that expected_revision.");
    e.fix = sizeFix(slug, sourceId);
    e.contractVersion = 1;
    throw e;
  }
  if (intent.allow_shrink !== true) assertNotShrunk(slug, sourceId, stored, next);
}

function assertNotShrunk(slug: string, sourceId: string, stored: number, next: number): void {
  if (next >= stored * SHRINK_REFUSE_FRACTION) return;
  throw opError('page_shrink_refused',
    `Refusing to replace ${slug} (${stored} bytes) with ${next} bytes: under ${Math.round(SHRINK_REFUSE_FRACTION * 100)}% of the stored body. Nothing was written.`,
    "A window or outline sent back as the page would delete the unread rest. Change part of the page with edit_page (revision from get_page body: 'none'); pass allow_shrink: true only when the smaller content is the intended complete page.",
    { detail: JSON.stringify({ stored_bytes: stored, content_bytes: next, min_bytes: Math.ceil(stored * SHRINK_REFUSE_FRACTION) }), fix: sizeFix(slug, sourceId) });
}

