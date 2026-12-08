/**
 * Codex's default registration is CORE_PROFILE (serve --surface core, 25 pure memory tools, <5K tokens).
 * Because core is strictly narrower than starter and omits request_tools, mcp.allow_session_widen = false
 * does not need to downgrade Codex or open the brain database. Explicit mcp.default_surface_codex overrides
 * (core | starter | full) still take effect without opening the brain, and readSessionWidenDb still reads
 * the brain database cleanly for callers that probe it.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { acquireLock, releaseLock } from '../src/core/pglite-lock.ts';
import { CORE_PROFILE, FULL_PROFILE, registrationProfile, STARTER_PROFILE } from '../src/core/mcp-registration.ts';
import { harnessDefaultProfile, readSessionWidenDb, type DbWidenRead } from '../src/commands/setup-codex-default.ts';
import type { GBrainConfig } from '../src/core/config.ts';

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const cfg = (mcp: Record<string, unknown> = {}): GBrainConfig => ({ engine: 'pglite', database_path: '/nonexistent/brain.pglite', mcp } as GBrainConfig);
const reader = (r: DbWidenRead) => { const calls: number[] = []; return { calls, read: async () => { calls.push(1); return r; } }; };

describe('Codex default registration profile', () => {
  test('ships core by default regardless of mcp.allow_session_widen, since core is narrower than starter and has no request_tools', () => {
    for (const v of [false, 'false', 'off', 'no', '0', ' FALSE ', true, 'true', 'on', undefined]) {
      expect(registrationProfile('codex', { mcp: { allow_session_widen: v } })).toEqual(CORE_PROFILE);
    }
  });

  test('mcp.default_surface_codex selects core, starter or full explicitly', () => {
    expect(registrationProfile('codex', { mcp: { default_surface_codex: 'core' } })).toEqual(CORE_PROFILE);
    expect(registrationProfile('codex', { mcp: { default_surface_codex: 'starter' } })).toEqual(STARTER_PROFILE);
    expect(registrationProfile('codex', { mcp: { default_surface_codex: 'full' } })).toEqual(FULL_PROFILE);
  });
});

describe('harnessDefaultProfile', () => {
  test('core default and explicit knobs never open the brain database', async () => {
    const { calls, read } = reader({ value: 'false' });
    const def = await harnessDefaultProfile('codex', cfg(), { note: () => {}, probe: true }, read);
    expect(def.profile).toEqual(CORE_PROFILE);
    expect(def.why).toContain('core');
    expect((await harnessDefaultProfile('codex', cfg({ default_surface_codex: 'full' }), { note: () => {}, probe: true }, read)).profile).toEqual(FULL_PROFILE);
    expect((await harnessDefaultProfile('codex', cfg({ default_surface_codex: 'starter' }), { note: () => {}, probe: true }, read)).profile).toEqual(STARTER_PROFILE);
    expect((await harnessDefaultProfile('codex', cfg(), { note: () => {}, probe: false }, read)).profile).toEqual(CORE_PROFILE);
    expect((await harnessDefaultProfile('hermes', cfg(), { note: () => {}, probe: true }, read)).profile).toEqual(STARTER_PROFILE);
    expect((await harnessDefaultProfile('codex', null, { note: () => {}, probe: true }, read)).profile).toEqual(CORE_PROFILE);
    expect(calls).toHaveLength(0);
  });
});

describe('readSessionWidenDb on a real PGLite brain', () => {
  let db = '';
  beforeAll(async () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-widen-')); roots.push(root);
    db = join(root, 'brain.pglite');
    expect(await readSessionWidenDb({ engine: 'pglite', database_path: db } as GBrainConfig)).toEqual({ value: null });
    const engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite', database_path: db });
    try { await engine.initSchema(); await engine.setConfig('mcp.allow_session_widen', 'false'); } finally { await engine.disconnect(); }
  }, 60_000);

  test('reads the row and gives up on a held lock', async () => {
    const c = { engine: 'pglite', database_path: db } as GBrainConfig;
    expect(await readSessionWidenDb(c)).toEqual({ value: 'false' });
    const lock = await acquireLock(db);
    try {
      const r = await readSessionWidenDb(c, 200);
      expect(r).toHaveProperty('unreadable');
    } finally { await releaseLock(lock); }
    expect(await readSessionWidenDb(c)).toEqual({ value: 'false' });
  }, 60_000);
});
