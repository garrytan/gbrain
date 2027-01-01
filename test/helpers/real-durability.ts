import { afterAll, beforeAll } from 'bun:test';
import { durabilityTurnedOff, setDurability } from '../../scripts/ci-postgres-durability.ts';

/**
 * For a test file whose result depends on how fast Postgres writes. The E2E jobs run their throwaway server without crash
 * protection; this turns it on for the file and off again afterwards. Call it before the file's own hooks. It touches a
 * server only when scripts/ci-postgres-durability.ts switched that server over.
 */
export function useRealDurability(url = process.env.DATABASE_URL): void {
  let restore = false;
  beforeAll(async () => {
    if (!url || !await durabilityTurnedOff(url)) return;
    restore = true;
    console.log(`[real durability] ${await setDurability(url, 'on')}`);
  }, 30_000);
  afterAll(async () => { if (restore) await setDurability(url!, 'off'); }, 30_000);
}
