import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { run } from '../src/cli/commands/doctor.ts';
import { withEnv } from './helpers/with-env.ts';

test('remediation preview connects probe-only, as the plan does', async () => {
  const home = mkdtempSync(join(tmpdir(), 'doctor-probe-'));
  try {
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const stop = new Error('end of probe');
      async function probe(args: string[]) {
        let observed: boolean | undefined;
        let thrown: unknown;
        const ctx = {
          dbMarkerBrainId: () => undefined,
          connectEngine: async (opts: { probeOnly?: boolean }) => {
            observed = opts.probeOnly;
            throw stop;
          },
        };
        try { await run(args, ctx as unknown as Parameters<typeof run>[1]); } catch (e) { thrown = e; }
        return { observed, thrown };
      }
      const plan = await probe(['--remediation-plan']);
      expect(plan.observed).toBe(true);
      const dry = await probe(['--remediate', '--dry-run']);
      expect(dry.observed).toBe(true);
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
