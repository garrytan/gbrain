/**
 * Lane H1b (Tier 2), row 3: every remediation-plan command executes (plan
 * steps, repair steps, explicit-repair previews, the combined command) through
 * a `gbrain` on PATH, the way an agent pastes them. Split from
 * test/agent-journey-tier2.serial.test.ts (rows 2 and 4) to keep each serial
 * file well under the pool's per-file wall clock; the brain is seeded the same
 * way. Its init leaves out the first-run step, which that file runs, and
 * finishes the setup migrations with the command init would have used.
 *
 * Serial: real subprocesses, PGLite locks.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gb } from './helpers/agent-journey.ts';
import { expectJsonContract, gbrainShim, seedTimelineFinding, sh, writeNotes, type Check } from './helpers/agent-journey-tier2.ts';

describe('H1b: --json parses, every WARN has an executable fix, every plan command runs', () => {
  let home = '';
  let bin = '';
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-tier2-plan-'));
    bin = gbrainShim(home);
    expect((await gb(home, ['init', '--pglite', '--no-embedding', '--json'], { env: { GBRAIN_INIT_SKIP_FIRST_RUN: '1' } })).exitCode).toBe(0);
    expect((await gb(home, ['apply-migrations', '--yes', '--no-autopilot-install'])).exitCode).toBe(0);
    expect((await gb(home, ['import', writeNotes(join(home, 'notes'), 3), '--no-embed', '--json'])).exitCode).toBe(0);
    await seedTimelineFinding(home, 'tier2-note-1');
  }, 300_000);
  afterAll(() => { rmSync(home, { recursive: true, force: true }); });

  test('every remediation-plan command executes as pasted', async () => {
    const plan = expectJsonContract(await gb(home, ['doctor', '--remediation-plan', '--json']), 'doctor --remediation-plan --json');
    const commands: string[] = [
      ...(plan.explicit_repairs ?? []).map((r: { preview_command: string }) => r.preview_command),
      ...(plan.plan ?? []).map((s: { command: string }) => s.command),
      ...(plan.repair_steps ?? []).map((s: { command: string }) => s.command),
    ];
    expect(commands.length).toBeGreaterThan(2);
    for (const command of commands) {
      expect(command.startsWith('gbrain '), command).toBe(true);
      const r = await sh(home, command, bin, 240_000);
      expect(r.exitCode, `${command}: ${r.stderr.slice(-1500)}`).toBe(0);
    }
    // The combined command (approval included) completes: on PGLite its job steps run in-process.
    const after = expectJsonContract(await gb(home, ['doctor', '--remediation-plan', '--json']), 'doctor --remediation-plan --json (after)');
    expect(after.combined_command, 'the plan names its combined command').toBeTruthy();
    const combined = await sh(home, after.combined_command, bin, 240_000);
    expect(combined.exitCode, `${after.combined_command}: ${combined.stderr.slice(-1500)}`).toBe(0);
    expect(combined.ms, 'job steps run inline instead of waiting out a worker timeout').toBeLessThan(60_000);
    const timeline = expectJsonContract(await gb(home, ['doctor', '--only', 'timeline_history', '--json']), 'verify timeline_history');
    expect((timeline.checks as Check[]).find(c => c.name === 'timeline_history')?.status).toBe('ok');
  }, 900_000);
});
