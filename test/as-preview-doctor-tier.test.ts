/**
 * run_doctor's plain, tier and only reports of a local `--as <member>` preview must match the member's own admin key,
 * checked as each check's name, status and message, with a second source the member holds sitting stale. The tier and only
 * paths took the host-form flag from the bare transport flag; the check output happens not to differ today (this pins it,
 * it is green at the base commit), and the plain report takes the member's sources through the preview floor.
 *
 * Controls: the member's admin key is the reference; the key's check list is non-empty for every row.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testBackends } from './helpers/test-backends.ts';
import { openMemberBrain, type MemberBrain, type MemberCaller } from './helpers/as-member-brain.ts';
import { payloadOf } from './helpers/as-payload.ts';

const shape = (out: unknown) => ((payloadOf(out)?.checks ?? []) as Array<{ name: string; status: string; message?: string }>).map(c => `${c.name}|${c.status}|${c.message ?? ''}`).sort();

for (const kind of testBackends()) {
  describe(`--as run_doctor tier and only (${kind})`, () => {
    let brain: MemberBrain;
    let admin: MemberCaller;
    const extraDir = mkdtempSync(join(tmpdir(), 'gbrain-doctor-tier-extra-'));
    beforeAll(async () => {
      brain = await openMemberBrain(kind, 'as-doctor-tier');
      await brain.engine.executeRaw(`INSERT INTO sources (id, name, local_path, last_sync_at) VALUES ('zq-doctor-extra', 'Zq Doctor Extra', $1, now() - interval '100 hours')`, [extraDir]);
      admin = await brain.mint('as-doctor-tier-admin', { scopes: ['read', 'admin'], sources: ['default', 'zq-doctor-extra'] });
    }, 120_000);
    afterAll(async () => { await brain?.close(); rmSync(extraDir, { recursive: true, force: true }); });

    for (const [label, params] of [['plain', {}], ['tier ops', { tier: 'ops' }], ['only sync_freshness', { only: ['sync_freshness'] }], ['only persistence_capacity', { only: ['persistence_capacity'] }]] as const) {
      test(`${label}: the preview's checks match the member's admin key`, async () => {
        const remote = shape(await brain.rawRemote('run_doctor', params, admin));
        const as = shape(await brain.rawAs('run_doctor', params));
        expect(remote.length).toBeGreaterThan(0);
        expect(as).toEqual(remote);
      }, 120_000);
    }
  });
}
