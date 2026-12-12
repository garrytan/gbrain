/**
 * Community small-fix wave 2026-11-30: core fixes.
 * #10729 scraper_junk_pages scan failure, #10737 negative signed inode,
 * #10750 mcp.instructions cap note. Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { buildChecks } from '../src/commands/doctor.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import {
  PHYSICAL_ROOT_MARKER, physicalRootReservationPath, readPhysicalRootReservation, readPhysicalRootStamp, reservePhysicalRootRecord,
} from '../src/core/persistence/physical-root-record.ts';
import { runConfig } from '../src/commands/config.ts';
import { withEnv } from './helpers/with-env.ts';

describe('scraper_junk_pages when the scan fails (#10729)', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 60_000);
  afterAll(async () => { await engine.disconnect(); });

  const failingScan = (inner: BrainEngine): BrainEngine => new Proxy(inner, {
    get(target, prop) {
      if (prop === 'executeRaw') {
        return async (sql: string, params?: unknown[]) => {
          if (sql.includes('AS body_head')) throw new Error('synthetic scan failure');
          return target.executeRaw(sql, params as never);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  test('a failed scan is not reported as ok', async () => {
    const checks = await buildChecks(failingScan(engine), ['--only', 'scraper_junk_pages']);
    const junk = checks.find(c => c.name === 'scraper_junk_pages');
    expect(junk).toBeDefined();
    expect(junk!.status).toBe('warn');
    expect(junk!.message).toContain('synthetic scan failure');
  }, 60_000);

  test('a scan that succeeds on an empty brain is still ok', async () => {
    const checks = await buildChecks(engine, ['--only', 'scraper_junk_pages']);
    expect(checks.find(c => c.name === 'scraper_junk_pages')!.status).toBe('ok');
  }, 60_000);
});

describe('physical-root records with a negative signed inode (#10737)', () => {
  const NEGATIVE = '-8074875493278981047';

  test('the reservation and the stamp read back', () => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'gb-neg-ino-')));
    try {
      const root = join(base, 'brain');
      mkdirSync(root);
      reservePhysicalRootRecord(root, { brainId: randomUUID(), worktreeId: randomUUID(), hostId: randomUUID(), coordinationPath: join(base, 'coord') });
      const path = physicalRootReservationPath(root);
      const record = JSON.parse(readFileSync(path, 'utf8'));
      writeFileSync(path, JSON.stringify({ ...record, initialInode: NEGATIVE }), { mode: 0o600 });
      expect(readPhysicalRootReservation(root)?.initialInode).toBe(NEGATIVE);

      writeFileSync(join(root, PHYSICAL_ROOT_MARKER), JSON.stringify({ version: 1, token: record.token, brainId: record.brainId,
        worktreeId: record.worktreeId, root, device: '1', inode: NEGATIVE, birth: '1' }), { mode: 0o600 });
      expect(readPhysicalRootStamp(root)?.inode).toBe(NEGATIVE);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });

  test('a malformed inode is still refused', () => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'gb-bad-ino-')));
    try {
      const root = join(base, 'brain');
      mkdirSync(root);
      reservePhysicalRootRecord(root, { brainId: randomUUID(), worktreeId: randomUUID(), hostId: randomUUID(), coordinationPath: join(base, 'coord') });
      const path = physicalRootReservationPath(root);
      const record = JSON.parse(readFileSync(path, 'utf8'));
      for (const bad of ['-', '--1', '1-2', '-1a']) {
        writeFileSync(path, JSON.stringify({ ...record, initialInode: bad }), { mode: 0o600 });
        expect(() => readPhysicalRootReservation(root)).toThrow();
      }
    } finally { rmSync(base, { recursive: true, force: true }); }
  });
});

describe('config set mcp.instructions cap note (#10750)', () => {
  test('the success line says the text is appended last and may be cut by a capped client', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gb-mcp-cap-'));
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite' }));
    const logs: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => { logs.push(a.map(String).join(' ')); };
    try {
      await withEnv({ GBRAIN_HOME: home, GBRAIN_MCP_INSTRUCTIONS: undefined }, () =>
        runConfig(null as unknown as BrainEngine, ['set', 'mcp.instructions', 'Read the routing skill first.']));
    } finally {
      console.log = log;
      rmSync(home, { recursive: true, force: true });
    }
    const out = logs.join('\n');
    expect(out).toContain('appended after the generated operating contract');
    expect(out).toContain('4,096');
    expect(out).toContain('CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH');
  });
});
