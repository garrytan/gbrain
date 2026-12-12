/**
 * run_doctor's tier and only paths hand the doctor collectors one input flag, "this run serves a remote caller", and the collectors that
 * name pages and paths confine their output by it. persistence_terminal_failures names the blocking write receipt's page slug and the
 * local fix command for a local run, and ranks receipts by id and source only for a remote one. A local `--as <member>` preview took
 * the flag from the bare transport flag, so it was handed the page slug, the blocker's path-bearing fix and the local ranking a
 * member's own admin key never gets. Under --as the check now matches the member's key.
 *
 * The blocker read answers only on Postgres (as test/terminal-failures-6650.test.ts #7146 does), so the rows register there.
 * Controls: the member's admin key is the reference (no slug, no path); the trusted local CLI still names the page.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { testBackends } from './helpers/test-backends.ts';
import { openMemberBrain, type MemberBrain, type MemberCaller } from './helpers/as-member-brain.ts';
import { payloadOf } from './helpers/as-payload.ts';

const NAME = 'persistence_terminal_failures';
const SLUG = 'notes/zq-held-blocker';
const checkOf = (out: unknown) => ((payloadOf(out)?.checks ?? []) as Array<{ name: string; status: string; message?: string; details?: unknown; fix?: unknown }>).find(c => c.name === NAME);
const text = (check: unknown) => JSON.stringify(check ?? null);

for (const kind of testBackends()) {
  describe(`--as run_doctor collectors (${kind})`, () => {
    if (kind !== 'postgres') test('the blocker read answers on Postgres only; the rows below register there', () => { expect(kind).toBe('pglite'); });
    let brain: MemberBrain;
    let admin: MemberCaller;
    let blocker: string;
    beforeAll(async () => {
      brain = await openMemberBrain(kind, 'as-doctor-collect');
      admin = await brain.mint('as-doctor-collect-admin', { scopes: ['read', 'admin'], sources: ['default'] });
      blocker = randomUUID();
      await brain.engine.executeRaw(`INSERT INTO persistence_requests(principal_kind,principal_id,request_id,operation,source_id,source_incarnation,slug,digest,authority,intent_bytes,terminal_reservation,
          state,error_code,error_message,error_detail,recovery,compacted,intent,completed_at,updated_at,admitter_version)
        VALUES('local_cli','fixture',$1::uuid,'put_page','default',(SELECT incarnation FROM sources WHERE id='default'),$2,$3,'{}'::jsonb,0,0,'committed',NULL,NULL,NULL,$4::text::jsonb,false,'{"content":"x"}'::text::jsonb,
          now()-interval '1 hour',now()-interval '1 hour','0.60.216.0')`,
      [blocker, SLUG, randomUUID(), JSON.stringify({ version: 1, path: '/zq-nonexistent/x.md', root: '/zq-nonexistent', beforeHash: null, afterHash: 'a' })]);
    }, 120_000);
    afterAll(async () => { await brain?.close(); });

    if (kind === 'postgres') test('only persistence_terminal_failures: the preview names no page slug or path, as the member\'s key', async () => {
      const params = { only: [NAME] };
      const remote = checkOf(await brain.rawRemote('run_doctor', params, admin))!;
      expect(remote.status).toBe('warn');
      expect(text(remote)).toContain(blocker);
      expect(text(remote)).not.toMatch(/zq-held-blocker|zq-nonexistent/);
      const as = checkOf(await brain.rawAs('run_doctor', params))!;
      expect(text(as)).not.toMatch(/zq-held-blocker|zq-nonexistent/);
      expect({ status: as.status, message: as.message, fix: as.fix, details: as.details }).toEqual({ status: remote.status, message: remote.message, fix: remote.fix, details: remote.details });
    }, 120_000);

    if (kind === 'postgres') test('the trusted local CLI still names the blocking page', async () => {
      const local = checkOf(await brain.rawLocal('run_doctor', { only: [NAME] }))!;
      expect(local.status).toBe('warn');
      expect(text(local)).toContain(blocker);
    }, 120_000);
  });
}
