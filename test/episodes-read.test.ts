import { test } from 'bun:test';
import { episodeCliContract } from './helpers/episode-cli-contract.ts';

test('fresh CLI retrieves the released evidence, confirms purge and checks absence after restart', async () => {
  await episodeCliContract();
}, 120000);
