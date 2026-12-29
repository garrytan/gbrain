/**
 * Public barrel for the gbrain/ingestion subpath.
 *
 * Skillpack publishers import from here:
 *
 *   import { IngestionSource, IngestionEvent, computeContentHash } from 'gbrain/ingestion';
 *
 * Treat this surface as a versioned public API. Adding exports is a minor
 * release; removing or breaking-changing them is a major. Pinned by
 * test/public-exports.test.ts.
 *
 * The daemon itself is intentionally NOT exported — it's gbrain-internal.
 * Note (#8812): the IngestionSource contract and test harness
 * (gbrain/ingestion/test-harness) are library/test-only primitives today —
 * stock GBrain does not wire a `gbrain ingest` CLI/daemon runner, autopilot
 * skillpack-source loader, or `gbrain doctor ingestion_health` check yet.
 * For custom feeds in production, run an external scheduler (cron/launchd)
 * calling `gbrain import`, `gbrain sync`, `gbrain capture`, or `put_page`.
 */

export type {
  IngestionContentType,
  IngestionEvent,
  IngestionSource,
  IngestionSourceContext,
  IngestionSourceHealth,
} from './types.ts';

export {
  INGESTION_CONTENT_TYPES,
  INGESTION_SOURCE_API_VERSION,
  IngestionEventError,
  computeContentHash,
  validateIngestionEvent,
} from './types.ts';
