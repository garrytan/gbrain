/** #10477: a transient connection loss during the one-by-one link replay is retried instead of ending the walk. */
import { expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { replaceDerivedLinksBatchOrReplay } from '../src/core/derived-links.ts';
import { withEnv } from './helpers/with-env.ts';

const item = { origin: { slug: 'notes/x', sourceId: 'default', expectedRevision: '00000000-0000-0000-0000-000000000000', sourceIncarnation: '00000000-0000-0000-0000-000000000000' }, links: [] };
const fast = { GBRAIN_BULK_RETRY_BASE_MS: '1', GBRAIN_BULK_RETRY_MAX_MS: '2' };

test('the replay retries a transient resolver error and keeps the outcome', async () => {
  await withEnv(fast, async () => {
    let calls = 0;
    const engine = {
      replaceDerivedLinksBatch: async () => { throw new Error('batch failed'); },
      replaceDerivedLinks: async () => {
        if (++calls <= 2) throw Object.assign(new Error('getaddrinfo ENOTFOUND pooler.invalid'), { code: 'ENOTFOUND' });
        return { created: 1, removed: 0 };
      },
    } as unknown as BrainEngine;
    expect(await replaceDerivedLinksBatchOrReplay(engine, [item])).toEqual([{ created: 1, removed: 0 }]);
    expect(calls).toBe(3);
  });
});

test('a connection error that never recovers escapes after the bounded attempts', async () => {
  await withEnv({ ...fast, GBRAIN_BULK_MAX_RETRIES: '2' }, async () => {
    let calls = 0;
    const down = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    const engine = {
      replaceDerivedLinksBatch: async () => { throw down; },
      replaceDerivedLinks: async () => { calls++; throw down; },
    } as unknown as BrainEngine;
    expect(await replaceDerivedLinksBatchOrReplay(engine, [item]).then(() => null, error => error)).toBe(down);
    expect(calls).toBe(3);
  });
});

test('a non-connection error is not retried', async () => {
  await withEnv(fast, async () => {
    let calls = 0;
    const boom = new Error('constraint violated');
    const engine = {
      replaceDerivedLinksBatch: async () => { throw boom; },
      replaceDerivedLinks: async () => { calls++; throw boom; },
    } as unknown as BrainEngine;
    expect(await replaceDerivedLinksBatchOrReplay(engine, [item]).then(() => null, error => error)).toBe(boom);
    expect(calls).toBe(1);
  });
});
