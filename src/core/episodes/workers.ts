import type { EpisodeRead, EpisodeSlice } from './types.ts';
import { readAgentRunWorker } from './worker-agentrun.ts';
import { readCapyWorker } from './worker-capy.ts';

export { readAgentRunWorker, readCapyWorker };

export async function readWorker(req: EpisodeRead): Promise<EpisodeSlice> {
  if (req.input.origin === 'capy') {
    return readCapyWorker(req);
  }
  if (req.input.origin === 'agentrun') {
    return readAgentRunWorker(req);
  }
  return {
    events: [],
    cursor: req.cursor ?? {},
    gaps: { unsupported_origin: 1 },
    bytes: 0,
    more: false,
    retry: 'invalid_input',
  };
}
