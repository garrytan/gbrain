/**
 * Lane H1b (Tier 2), row 7 of the H1b list in test/agent-journey-tier2.serial.test.ts: recovery from another directory
 * with conflicting ambient brain/source (GBRAIN_BRAIN_ID, GBRAIN_SOURCE, .gbrain-mount, .gbrain-source) acts on the
 * intended brain and source.
 *
 * Serial: real subprocesses, PGLite locks.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { shellQuote } from '../src/core/agent-output.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { fixtureBrain, gb } from './helpers/agent-journey.ts';
import { MARKER, expectJsonContract, seedTimelineFinding, withBrain, writeNotes, type Check, type Fix } from './helpers/agent-journey-tier2.ts';

async function pagesOf(home: string): Promise<string[]> {
  return withBrain(home, async engine => (await engine.executeRaw<{ s: string }>(
    "SELECT source_id || ':' || slug AS s FROM pages WHERE deleted_at IS NULL ORDER BY 1")).map(r => r.s));
}

describe('H1b: recovery from another directory with conflicting ambient brain/source', () => {
  let root = '';
  let host = '';
  let team = '';
  let work = '';
  const ambient = () => ({ GBRAIN_BRAIN_ID: 'teambrain', GBRAIN_SOURCE: 'other' });
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'gbrain-tier2-route-'));
    host = join(root, 'host'); team = join(root, 'team'); work = join(root, 'elsewhere');
    for (const d of [host, team, work]) mkdirSync(d, { recursive: true });
    await fixtureBrain(host);
    await fixtureBrain(team);
    for (const id of ['other', 'third']) {
      writeNotes(join(root, id), 1, id);
      const added = await gb(host, ['sources', 'add', id, '--path', join(root, id), '--force']);
      expect(added.exitCode, added.stderr).toBe(0);
    }
    const mounted = await gb(host, ['mounts', 'add', 'teambrain', '--path', team, '--engine', 'pglite', '--db-path', join(team, '.gbrain', 'brain.pglite')]);
    expect(mounted.exitCode, mounted.stderr).toBe(0);
    writeFileSync(join(work, '.gbrain-mount'), 'teambrain\n');
    writeFileSync(join(work, '.gbrain-source'), 'other\n');
  }, 300_000);
  afterAll(() => { rmSync(root, { recursive: true, force: true }); });

  test('the import refusal fix, the approved remediation and the plan fix act on host/default', async () => {
    const notes = writeNotes(join(root, 'notes'), 2, 'route-note');
    // The refusal is produced in the intended context: the host brain, no ambient routing.
    const refused = await gb(host, ['import', notes, '--json']);
    expect(refused.exitCode).toBe(1);
    const fix = expectJsonContract(refused, 'import --json (keyless refusal)').fix as Fix;
    expect(fix.next).toBe('run');
    expect(fix.argv).toEqual(expect.arrayContaining(['--no-embed', '--brain', 'host', '--source', 'default']));
    // The agent runs it later from another directory whose ambient settings point elsewhere.
    const ran = await gb(host, fix.argv!.slice(1), { cwd: work, env: ambient() });
    expect(ran.exitCode, ran.stderr.slice(-1500)).toBe(0);
    expect(await pagesOf(host)).toEqual(expect.arrayContaining(['default:route-note-1', 'default:route-note-2']));
    expect(await pagesOf(team)).toEqual([]);

    await seedTimelineFinding(host, 'route-note-1');
    const consent = await gb(host, ['doctor', '--remediate', '--include-repairs', '--json']);
    expect(consent.exitCode).toBe(3);
    const payload = expectJsonContract(consent, 'doctor --remediate --json (refusal)');
    expect(payload.fix.argv).toEqual(expect.arrayContaining(['--brain', 'host']));
    expect(payload.preview.argv).toEqual(expect.arrayContaining(['--brain', 'host']));
    const preview = await gb(host, payload.preview.argv.slice(1), { cwd: work, env: ambient() });
    const previewDoc = expectJsonContract(preview, 'remediation preview from elsewhere');
    expect(previewDoc.repair_steps.map((s: { kind: string }) => s.kind)).toContain('timeline');
    const approved = await gb(host, payload.fix.argv.slice(1), { cwd: work, env: ambient(), timeoutMs: 240_000 });
    expect(approved.exitCode, approved.stderr.slice(-2000)).toBe(0);
    expect(expectJsonContract(approved, 'approved remediation from elsewhere').repairs_completed).toBe(1);
    const verify = expectJsonContract(await gb(host, ['doctor', '--only', 'timeline_history', '--json']), 'verify on host');
    expect((verify.checks as Check[]).find(c => c.name === 'timeline_history')?.status).toBe('ok');
  }, 600_000);

  test('a generic fix (no site-specific routing) is pinned at render time and acts on host/default from elsewhere', async () => {
    const notes = writeNotes(join(root, 'gone'), 1, 'route-gone');
    expect((await gb(host, ['import', notes, '--no-embed', '--json'])).exitCode).toBe(0);
    await withBrain(host, engine => engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw(
      "UPDATE pages SET deleted_at = now() WHERE source_id = 'default' AND slug = 'route-gone-1'"), TEST_WRITE_ATTRIBUTION)));
    // The op handler's fix is `gbrain get <slug> --include-deleted`; the brain and source come only from the render-time pin.
    const missing = await gb(host, ['get', 'route-gone-1', '--json']);
    expect(missing.exitCode).toBe(1);
    const doc = expectJsonContract(missing, 'get on a soft-deleted page');
    expect(doc.code).toBe('page_not_found');
    const fix = doc.fix as Fix;
    expect(fix.argv).toEqual(['gbrain', 'get', 'route-gone-1', '--include-deleted', '--brain', 'host', '--source', 'default']);
    expect(fix.command).toBe(shellQuote(fix.argv!));
    expect(doc.suggestion).toContain(fix.command!);
    const ran = await gb(host, fix.argv!.slice(1), { cwd: work, env: ambient() });
    expect(ran.exitCode, ran.stderr.slice(-1500)).toBe(0);
    expect(ran.stdout).toContain(`The ${MARKER} 1.`);
    // Control: the same command without the pin follows the ambient settings to the wrong brain/source.
    const unpinned = await gb(host, ['get', 'route-gone-1', '--include-deleted'], { cwd: work, env: ambient() });
    expect(unpinned.exitCode).not.toBe(0);
    expect(unpinned.stdout).not.toContain(MARKER);
  }, 300_000);
});
