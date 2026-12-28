/**
 * Read-only segmented page-body materializer bundled into
 * `plugins/gbrain-context-engine/index.js` so Direct Postgres core-memory reads
 * materialize segmented pages (both plain and withdrawn) instead of blanking
 * them or pulling in the full write-side `page-body/ingest.ts` /
 * `persistence/segmented-apply.ts` closures.
 */
import type { BrainEngine } from '../../src/core/engine.ts';
import { OperationError } from '../../src/core/ops/contract.ts';
import { readTiledManifest } from '../../src/core/page-body/body-tiling.ts';
import { isSegmentedPage, withoutBody } from '../../src/core/page-body/page-shape.ts';
import type { BodyRegion } from '../../src/core/page-body/types.ts';
import { PAGE_MAX_BYTES } from '../../src/core/page-size-policy.ts';
import { overlayCanonicalBodies } from '../../src/core/page-state/snapshot.ts';
import type { PageSnapshot } from '../../src/core/page-state/types.ts';
import type { Page } from '../../src/core/types.ts';

const utf8 = new TextDecoder('utf-8');
const SEGMENT_BATCH_BYTES = 16 * 1024 * 1024;

function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

export async function materializeSegmentedBody(
  engine: BrainEngine,
  pageId: number,
  sourceId: string,
  opts: { generation?: number; bodyBytes?: number } = {},
): Promise<{ compiled_truth: string; timeline: string }> {
  const { rows } = await readTiledManifest(engine, pageId, opts.generation, opts.bodyBytes);
  const parts: Record<BodyRegion, string[]> = { truth: [], timeline: [] };
  for (let start = 0; start < rows.length;) {
    let end = start;
    let bytes = 0;
    while (end < rows.length && (end === start || bytes + rows[end]!.byteLen <= SEGMENT_BATCH_BYTES)) {
      bytes += rows[end++]!.byteLen;
    }
    const batch = rows.slice(start, end);
    start = end;
    const texts = await engine.readSegmentTexts(sourceId, batch.map((row) => row.sha256));
    for (const row of batch) {
      const text = texts.get(toHex(row.sha256));
      if (text === undefined) {
        throw new Error(`Segment text ${toHex(row.sha256)} of page ${pageId} is missing.`);
      }
      parts[row.region].push(utf8.decode(text));
    }
  }
  return { compiled_truth: parts.truth.join(''), timeline: parts.timeline.join('') };
}

export async function materializedSnapshot(
  engine: BrainEngine,
  snapshot: PageSnapshot | null,
): Promise<PageSnapshot | null> {
  if (!snapshot || !isSegmentedPage(snapshot.page)) return snapshot;
  if (typeof Object.getOwnPropertyDescriptor(snapshot.page, 'compiled_truth')?.value === 'string') {
    return snapshot;
  }

  const rawBytes = (snapshot.page as { body_bytes?: number | string | null }).body_bytes
    ?? (await engine.executeRaw<{ body_bytes: string }>(
      'SELECT body_bytes::text AS body_bytes FROM pages WHERE id = $1',
      [snapshot.page.id],
    ))[0]?.body_bytes;
  if (Number(rawBytes ?? 0) > PAGE_MAX_BYTES) return snapshot;

  const body = await materializeSegmentedBody(engine, Number(snapshot.page.id), snapshot.page.source_id, {
    ...(snapshot.bodyGeneration === undefined ? {} : { generation: snapshot.bodyGeneration, bodyBytes: Number(rawBytes ?? 0) }),
  }).catch(async (error) => {
    if (!(error instanceof OperationError) || error.code !== 'page_body_rows_unreadable' || snapshot.bodyGeneration === undefined) {
      throw error;
    }
    const [live] = await engine.executeRaw<{ body_generation: unknown }>(
      'SELECT body_generation FROM pages WHERE id = $1',
      [snapshot.page.id],
    );
    if (live && Number(live.body_generation) === snapshot.bodyGeneration) throw error;
    throw new OperationError(
      'revision_conflict',
      'Page changed while reading segmented body snapshot.',
      'Re-read the current snapshot.',
    );
  });

  const overlaid = await overlayCanonicalBodies(
    engine.executeRaw.bind(engine),
    body.compiled_truth,
    body.timeline,
    snapshot.withdrawals,
    { sourceId: snapshot.page.source_id, marker: snapshot.globalPurges, withdrawalMarker: snapshot.globalWithdrawals },
  );

  // Use withoutBody() because unread segmented Page instances install throwing
  // enumerable getters on compiled_truth / timeline (object spread would throw).
  const page = Object.assign(withoutBody(snapshot.page), {
    body_storage: 'segmented' as const,
    compiled_truth: overlaid.compiled_truth,
    timeline: overlaid.timeline,
  }) as unknown as Page;

  return { ...snapshot, page };
}
