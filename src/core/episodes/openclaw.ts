import type { EpisodeRead, EpisodeSlice } from './types.ts';
import { readOpenClawFile } from './openclaw-file.ts';
import {
  clearGatewayKeyCacheForTest,
  readOpenClawGateway,
  type OpenClawGatewayOptions,
} from './openclaw-gateway.ts';
import {
  OPENCLAW_DEFAULT_MAX_BYTES,
  OPENCLAW_DEFAULT_MAX_EVENTS,
  OPENCLAW_FILE_ANCHOR_BYTES,
  OPENCLAW_FILE_MAX_RECORD_BYTES,
  OPENCLAW_FILE_RESCAN_BYTES,
  OPENCLAW_GATEWAY_HARD_DEADLINE_MS,
  OPENCLAW_GATEWAY_MAX_DESCENDANT_DEPTH,
  OPENCLAW_GATEWAY_MAX_PAGE_LIMIT,
  OPENCLAW_GATEWAY_MIN_LAUNCH_BUDGET_MS,
  OPENCLAW_GATEWAY_OVERLAP_MS,
  OPENCLAW_GATEWAY_RETENTION_DAYS,
  OPENCLAW_GATEWAY_RPC_TIMEOUT_MS,
  normalizeUtcTimestamp,
} from './openclaw-shared.ts';

export type ReadOpenClawOptions = OpenClawGatewayOptions;

export async function readOpenClaw(req: EpisodeRead, opts: ReadOpenClawOptions = {}): Promise<EpisodeSlice> {
  if (req.input.origin === 'openclaw-file') {
    return readOpenClawFile(req, opts.now);
  }
  if (req.input.origin === 'openclaw-gateway') {
    return readOpenClawGateway(req, opts);
  }
  return {
    events: [],
    cursor: {},
    gaps: { unsupported_origin: 1 },
    bytes: 0,
    more: false,
    retry: 'invalid_input',
  };
}

export {
  clearGatewayKeyCacheForTest,
  normalizeUtcTimestamp,
  OPENCLAW_DEFAULT_MAX_BYTES,
  OPENCLAW_DEFAULT_MAX_EVENTS,
  OPENCLAW_FILE_ANCHOR_BYTES,
  OPENCLAW_FILE_MAX_RECORD_BYTES,
  OPENCLAW_FILE_RESCAN_BYTES,
  OPENCLAW_GATEWAY_HARD_DEADLINE_MS,
  OPENCLAW_GATEWAY_MAX_DESCENDANT_DEPTH,
  OPENCLAW_GATEWAY_MAX_PAGE_LIMIT,
  OPENCLAW_GATEWAY_MIN_LAUNCH_BUDGET_MS,
  OPENCLAW_GATEWAY_OVERLAP_MS,
  OPENCLAW_GATEWAY_RETENTION_DAYS,
  OPENCLAW_GATEWAY_RPC_TIMEOUT_MS,
  readOpenClawFile,
  readOpenClawGateway,
};
