/**
 * Lane H1b (Tier 2), row 8 of the H1b list in test/agent-journey-tier2.serial.test.ts: each exclusive fix while a live
 * stdio serve holds the lock. The refusal is the two-step plan (stop the owner, then the same command), and following it
 * succeeds. Row 7 runs in test/agent-journey-recovery-elsewhere.serial.test.ts and rows 5 and 6 in
 * test/agent-journey-surfaces.serial.test.ts, so each serial file stays well under the pool's per-file wall clock.
 *
 * Existing lane coverage this builds on: B5 test/scope-denial-contract.test.ts, A7 test/readiness.test.ts (exclusiveFix).
 *
 * Serial: real subprocesses, PGLite locks.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureBrain, gb, mcp, oneDocument, type GbResult } from './helpers/agent-journey.ts';
import { expectJsonContract, writeNotes } from './helpers/agent-journey-tier2.ts';

interface Check { name: string; status: string; message: string; fix?: Fix; fix_unavailable_reason?: string }
interface Fix { argv?: string[]; command?: string; consent: string[]; actor: string; next: string; inputs?: unknown[]; verify?: { argv?: string[] }; then?: Fix; requires_exclusive?: boolean }

describe('H1b: exclusive fixes while a live stdio serve holds the lock', () => {
  let home = '';
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-tier2-excl-'));
    await fixtureBrain(home);
  }, 120_000);
  afterAll(() => { rmSync(home, { recursive: true, force: true }); });

  // `pin`: the A1 routing flags the rendered fix appends (apply-migrations always acts on the host config, so none).
  const exclusive: Array<{ label: string; args: () => string[]; pin: string[]; done: (r: GbResult) => void }> = [
    { label: 'import --no-embed', args: () => ['import', writeNotes(join(home, 'notes'), 2), '--no-embed', '--json'], pin: ['--brain', 'host'],
      done: r => expect(oneDocument(r, 'import').imported).toBe(2) },
    { label: 'doctor --remediate (approved)', args: () => ['doctor', '--remediate', '--yes', '--target-score', '50', '--json'], pin: ['--brain', 'host'],
      done: r => expect(oneDocument(r, 'doctor --remediate').exit_status).toBe(0) },
    { label: 'apply-migrations', args: () => ['apply-migrations', '--yes', '--no-autopilot-install', '--json'], pin: [],
      done: r => expect(oneDocument(r, 'apply-migrations').status).not.toBe('failed') },
  ];

  for (const row of exclusive) {
    test(`${row.label}: the refusal is a two-step plan naming the owner; following it succeeds`, async () => {
      const owner = await mcp(home, ['--surface', 'verbs']);
      let ownerOpen = true;
      try {
        const args = row.args();
        const r = await gb(home, args);
        expect(r.exitCode, `${row.label} under a live serve: ${r.stdout.slice(0, 800)}`).not.toBe(0);
        const env = expectJsonContract(r, `${row.label} (busy)`);
        const fix = env.fix as Fix;
        expect(fix, `${row.label}: the refusal carries a fix, not "wait"`).toBeTruthy();
        expect(fix.argv).toEqual(['kill', String(owner.pid)]);
        expect(fix.actor).toBe('user');
        expect(fix.next).toBe('tell_user_to_run');
        expect(fix.then?.argv).toEqual(['gbrain', ...args, ...row.pin]);
        expect(fix.then?.next).toBe('run');
        // Step one: the user stops the owning session. Step two: the agent runs `then` as given.
        await owner.close();
        ownerOpen = false;
        const second = await gb(home, fix.then!.argv!.slice(1), { timeoutMs: 240_000 });
        expect(second.exitCode, `${row.label} then-step: ${second.stderr.slice(-1500)}`).toBe(0);
        row.done(second);
      } finally { if (ownerOpen) await owner.close(); }
    }, 300_000);
  }

  test('doctor under a live serve: no FAIL, the DB checks name the owner and the two-step plan', async () => {
    const owner = await mcp(home, ['--surface', 'verbs']);
    try {
      const r = await gb(home, ['doctor', '--json']);
      expect(r.exitCode).toBe(0);
      const report = expectJsonContract(r, 'doctor --json under a live serve');
      expect((report.checks as Check[]).filter(c => c.status === 'fail').map(c => c.name)).toEqual([]);
      const connection = (report.checks as Check[]).find(c => c.name === 'connection')!;
      expect(connection.fix?.argv).toEqual(['kill', String(owner.pid)]);
      expect(connection.fix?.then?.argv).toEqual(['gbrain', 'doctor', '--json', '--brain', 'host']);
      expect((report.checks as Check[]).filter(c => c.status === 'warn' && !c.fix?.argv).map(c => c.name)).toEqual([]);
    } finally { await owner.close(); }
  }, 300_000);
});
