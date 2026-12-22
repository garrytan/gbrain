/**
 * Lane H2 missing_brain (split from test/agent-journey.serial.test.ts, GST-3002): the configured brain is on a drive
 * that is not mounted. serve completes the MCP handshake in status-only mode naming the path, creates nothing there,
 * and recovers in place once the drive is back. Wire golden: test/fixtures/agent-contract/v1/journey/.
 *
 * Serial: real subprocesses and PGLite datastores in temp homes.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { body, call, gb, journeyGolden, mcp } from './helpers/agent-journey.ts';
import { brainPath } from './helpers/agent-journey-h1a.ts';

describe('H2 missing_brain: the configured brain is on a drive that is not mounted', () => {
  let home = '';
  beforeAll(() => { home = mkdtempSync(join(tmpdir(), 'gbrain-journey-missing-')); });
  afterAll(() => { rmSync(home, { recursive: true, force: true }); });

  test('serve completes the handshake in status-only mode naming the path; nothing is created there; mounting it recovers in place', async () => {
    expect((await gb(home, ['init', '--pglite', '--no-embedding', '--json'])).exitCode).toBe(0);
    const offline = join(home, 'offline', 'brain.pglite');
    const mounted = join(home, 'mnt', 'external', 'gbrain', 'brain.pglite');
    mkdirSync(join(home, 'offline'), { recursive: true });
    renameSync(brainPath(home), offline);
    const cfgPath = join(home, '.gbrain', 'config.json');
    writeFileSync(cfgPath, JSON.stringify({ ...JSON.parse(readFileSync(cfgPath, 'utf8')), database_path: mounted }, null, 2));

    const session = await mcp(home, ['--surface', 'verbs']);
    try {
      expect(session.client.getInstructions()).toContain('STATUS-ONLY MODE');
      expect((await session.client.listTools()).tools.map(t => t.name)).toEqual(['gbrain_status']);
      const statusResult = await call(session, 'gbrain_status');
      const status = body(statusResult);
      expect(status).toMatchObject({ status: 'unavailable', reason: 'missing_brain', brain_path: mounted });
      expect(status.why).toContain(mounted);
      expect(status.fix.next).toBe('tell_user_to_run');
      expect(status.decisions[0].options.map((o: { id: string }) => o.id)).toEqual(['reconnect', 'new_brain']);
      expect(status.decisions[0].options[1].argv).toEqual(['gbrain', 'init', '--pglite', '--no-embedding', '--path', mounted]);
      journeyGolden('status-only-missing-brain.json', statusResult, { home });
      expect(existsSync(join(home, 'mnt'))).toBe(false);

      // The drive comes back: the next gbrain_status call opens the brain in place.
      mkdirSync(join(home, 'mnt', 'external', 'gbrain'), { recursive: true });
      renameSync(offline, mounted);
      let recovered = false;
      for (let i = 0; i < 40 && !recovered; i++) {
        recovered = body(await call(session, 'gbrain_status')).status === 'recovered';
        if (!recovered) await new Promise(r => setTimeout(r, 500));
      }
      expect(recovered).toBe(true);
    } finally {
      await session.close();
    }
  }, 180_000);

  test('an opened brain whose drive leaves an empty mount point: serve is status-only, builds nothing, and recovers', async () => {
    const h = join(home, 'second'), drive = join(h, 'drive'), store = join(drive, 'brain.pglite'), offline = join(h, 'offline');
    mkdirSync(h);
    expect((await gb(h, ['init', '--pglite', '--no-embedding', '--json', '--path', store])).exitCode).toBe(0);
    renameSync(drive, offline);
    mkdirSync(store, { recursive: true });
    const session = await mcp(h, ['--surface', 'verbs']);
    try {
      expect(body(await call(session, 'gbrain_status'))).toMatchObject({ status: 'unavailable', reason: 'missing_brain', brain_path: store });
      expect(readdirSync(store)).toEqual([]);
      rmSync(drive, { recursive: true });
      renameSync(offline, drive);
      let recovered = false;
      for (let i = 0; i < 40 && !recovered; i++) {
        recovered = body(await call(session, 'gbrain_status')).status === 'recovered';
        if (!recovered) await new Promise(r => setTimeout(r, 500));
      }
      expect(recovered).toBe(true);
    } finally { await session.close(); }
  }, 180_000);
});
