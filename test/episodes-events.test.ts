import { expect, test } from 'bun:test';
import { eventBase } from '../src/core/episodes/identity.ts';
import type { EpisodeRead } from '../src/core/episodes/types.ts';
import { sanitizeEvent } from '../src/core/episodes/validate.ts';

const req: EpisodeRead = {
  scope: { source_id: 'build', tenant: 'lab', room: 'dev', project: 'demo' },
  input: { origin: 'portable', id: 'main', principal: 'job', producer: 'ci' },
  cursor: {}, dictionary: ['test', 'rejected'], maxEvents: 10, maxBytes: 1000,
  deadline: 0, since: '', until: '', live: false,
};
const observed = { ...eventBase(req, 'tool_result', 'a'), status: 'error', tool: 'test', args: { count: 2 } };

test('unrecognized content is not a log or storage payload', () => {
  const marker = 'inert-private-marker';
  const row = sanitizeEvent({ ...observed, args: { command: marker }, result: { data: marker }, objective: marker, prompt: marker }, req);
  expect(row?.redacted).toBe(true);
  expect(JSON.stringify(row)).not.toContain(marker);
  expect(row?.args).toBeUndefined();
  expect(row?.status).toBe('error');
  expect(sanitizeEvent({ ...observed, room: 'other' }, req)).toBeNull();
  expect(sanitizeEvent({ ...observed, event_id: marker }, req)).toBeNull();
});

test('only explicit, supported evidence is retained', () => {
  expect(sanitizeEvent(observed, req)?.args).toEqual({ count: 2 });
  expect(sanitizeEvent({ ...observed, provenance: 'derived' }, req)).toBeNull();
  expect(sanitizeEvent({ ...observed, stage: 'applied' }, req)?.stage).toBeUndefined();
  expect(sanitizeEvent({ ...observed, measurement: Infinity }, req)?.measurement).toBeUndefined();
});
