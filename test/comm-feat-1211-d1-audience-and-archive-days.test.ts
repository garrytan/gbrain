/**
 * comm-feat-1211 Pick D1 (#11372, @Rowan-Zardoz):
 *  - Solo gbrain init, solo gbrain setup, and single-principal gbrain bootstrap
 *    explicitly declare brain.audience=personal (set-if-unset; never clobber shared
 *    or multi-user setup), so keyless default-on archiving survives >=3 MCP tokens.
 *  - Undeclared brains still fail closed under GST-3180 when >=3 unbound clients exist.
 *  - gbrain doctor emits a hygiene warning ('brain_audience') whenever brain.audience
 *    is undeclared, even when ambient writeback is off.
 *  - archiveStatus.archived_days counts distinct local days (not ledger entries),
 *    and exposes archived_entries alongside it.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { BRAIN_AUDIENCE_KEY, classifyBrainAudience } from '../src/core/facts/writeback-audience.ts';
import { resolveArchiveEnabled } from '../src/core/transcripts/archive-default.ts';
import { archiveStatus } from '../src/core/transcripts/archive.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { applyDeclaredAudienceFromInterview } from '../src/commands/bootstrap.ts';
import { initState, setAnswer } from '../src/core/bootstrap/interview.ts';
import { HYGIENE_CHECK_NAMES } from '../src/core/doctor-priority.ts';
import { makeDoctorHome, runGbrain, type DoctorHome } from './helpers/doctor-json-golden.ts';
import { isMultiUserSetup } from '../src/commands/setup-serves.ts';

const tempDirs: string[] = [];
const homes: DoctorHome[] = [];

afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
  for (const h of homes) h.cleanup();
});

function tmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function withEnv<T>(patch: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(patch)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe('D1 (#11372): brain.audience explicit declaration on solo init/setup/bootstrap', () => {
  test('solo gbrain init writes brain.audience=personal to DB and config.json so >=3 unbound MCP tokens keep archive ON', async () => {
    const h = makeDoctorHome('d1-solo-init-');
    homes.push(h);
    const init = await runGbrain(h, ['init', '--pglite', '--no-embedding']);
    expect(init.exitCode).toBe(0);

    const cfgPath = join(h.home, '.gbrain', 'config.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as { database_path: string; brain?: { audience?: string } };
    expect(cfg.brain?.audience).toBe('personal');

    const engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite', database_path: cfg.database_path });
    try {
      expect(await engine.getConfig(BRAIN_AUDIENCE_KEY)).toBe('personal');

      for (const name of ['tool-a', 'tool-b', 'tool-c', 'tool-d']) {
        await mintLegacyToken(engine, { name, scopes: ['read'], takesHolders: ['world'] });
        await engine.executeRaw(
          "INSERT INTO mcp_request_log (token_name, operation, latency_ms, status) VALUES ($1, 'search', 5, 'success')",
          [name],
        );
      }

      const aud = await classifyBrainAudience(engine, cfg as never);
      expect(aud.audience).toBe('personal');
      expect(aud.reasons[0]).toBe('declared: brain.audience=personal');

      const arch = await resolveArchiveEnabled(engine, { config: cfg as never });
      expect(arch.enabled).toBe(true);
      expect(arch.source).toBe('default');
      expect(arch.audience).toBe('personal');
    } finally {
      await engine.disconnect();
    }
  }, 120_000);

  test('gbrain init --force preserves an existing brain.audience=shared declaration', async () => {
    const h = makeDoctorHome('d1-init-preserve-shared-');
    homes.push(h);
    expect((await runGbrain(h, ['init', '--pglite', '--no-embedding'])).exitCode).toBe(0);
    expect((await runGbrain(h, ['config', 'set', 'brain.audience', 'shared'])).exitCode).toBe(0);
    expect((await runGbrain(h, ['init', '--pglite', '--no-embedding', '--force'])).exitCode).toBe(0);

    const cfg = JSON.parse(readFileSync(join(h.home, '.gbrain', 'config.json'), 'utf8')) as { database_path: string; brain?: { audience?: string } };
    expect(cfg.brain?.audience).toBe('shared');
    const engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite', database_path: cfg.database_path });
    try {
      expect(await engine.getConfig(BRAIN_AUDIENCE_KEY)).toBe('shared');
    } finally {
      await engine.disconnect();
    }
  }, 120_000);

  test('single-principal gbrain bootstrap declares brain.audience=personal (set-if-unset)', async () => {
    const parent = tmpDir('d1-bootstrap-aud-');
    const ws = join(parent, 'ws');
    mkdirSync(join(ws, 'state'), { recursive: true });
    await withEnv({ GBRAIN_HOME: parent }, async () => {
      initState(ws);
      applyDeclaredAudienceFromInterview(ws);
      const cfgPath = join(parent, '.gbrain', 'config.json');
      expect(existsSync(cfgPath)).toBe(true);
      const cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as { brain?: { audience?: string } };
      expect(cfg.brain?.audience).toBe('personal');

      cfg.brain!.audience = 'shared';
      writeFileSync(cfgPath, JSON.stringify(cfg));
      setAnswer(ws, 'SURFACE_MULTIUSER', 'single-principal');
      applyDeclaredAudienceFromInterview(ws);
      const cfg2 = JSON.parse(readFileSync(cfgPath, 'utf8')) as { brain?: { audience?: string } };
      expect(cfg2.brain?.audience).toBe('shared');
    });
  });

  test('isMultiUserSetup flags --serves several, --team, and --household while allowing solo setup', () => {
    expect(isMultiUserSetup({})).toBe(false);
    expect(isMultiUserSetup({ serves: 'one' })).toBe(false);
    expect(isMultiUserSetup({ serves: 'several' })).toBe(true);
    expect(isMultiUserSetup({ teamRun: { active: true } })).toBe(true);
    expect(isMultiUserSetup({ householdRun: { active: true } })).toBe(true);
  });
});

describe('D1 (#11372): brain_audience doctor hygiene warning', () => {
  test('brain_audience is classified as hygiene in doctor-priority.ts', () => {
    expect(HYGIENE_CHECK_NAMES.has('brain_audience')).toBe(true);
  });

  test('gbrain doctor warns on an undeclared brain even when ambient writeback is off, and passes once declared', async () => {
    const h = makeDoctorHome('d1-doctor-aud-');
    homes.push(h);
    expect((await runGbrain(h, ['init', '--pglite', '--no-embedding'])).exitCode).toBe(0);
    expect((await runGbrain(h, ['config', 'unset', 'brain.audience'])).exitCode).toBe(0);

    const warnRun = await runGbrain(h, ['doctor', '--only', 'brain_audience', '--json', '--skills-dir', h.skillsDir]);
    expect(warnRun.json).not.toBeNull();
    const checks1 = (warnRun.json as { checks: Array<{ name: string; status: string; message: string; priority?: string }> }).checks;
    const c1 = checks1.find((c) => c.name === 'brain_audience');
    expect(c1).toBeDefined();
    expect(c1!.status).toBe('warn');
    expect(c1!.priority).toBe('hygiene');
    expect(c1!.message).toContain('gbrain config set brain.audience personal|shared');

    expect((await runGbrain(h, ['config', 'set', 'brain.audience', 'personal'])).exitCode).toBe(0);
    const okRun = await runGbrain(h, ['doctor', '--only', 'brain_audience', '--json', '--skills-dir', h.skillsDir]);
    const checks2 = (okRun.json as { checks: Array<{ name: string; status: string; message: string }> }).checks;
    const c2 = checks2.find((c) => c.name === 'brain_audience');
    expect(c2).toBeDefined();
    expect(c2!.status).toBe('ok');
  }, 180_000);
});

describe('D1 (#11372): archiveStatus.archived_days counts distinct local days', () => {
  test('multiple ledger entries on the same day count as 1 day in archived_days and full count in archived_entries', async () => {
    const engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    try {
      await engine.setConfig(BRAIN_AUDIENCE_KEY, 'personal');
      const ledgerRows = [
        { source_id: 'default', harness: 'claude-code', conversation_key_hash: 'c1', day: '2026-12-01', hash: 'h1', complete: true },
        { source_id: 'default', harness: 'claude-code', conversation_key_hash: 'c2', day: '2026-12-01', hash: 'h2', complete: true },
        { source_id: 'default', harness: 'codex', conversation_key_hash: 'c3', day: '2026-12-01', hash: 'h3', complete: true },
        { source_id: 'default', harness: 'claude-code', conversation_key_hash: 'c4', day: '2026-12-02', hash: 'h4', complete: true },
        { source_id: 'default', harness: 'codex', conversation_key_hash: 'c5', day: '2026-12-02', hash: 'h5', complete: true },
        { source_id: 'default', harness: 'claude-code', conversation_key_hash: 'c6', day: '2026-12-03', hash: 'h6', held: { code: 'secret', at: '2026-12-03T12:00:00Z' } },
      ];
      for (const row of ledgerRows) {
        const { source_id, harness, conversation_key_hash, day, ...rest } = row;
        const key = `transcripts.archive.ledger.${source_id}.${harness}.${conversation_key_hash}.${day}`;
        await engine.setConfig(key, JSON.stringify({ ...rest, updated_at: new Date().toISOString() }));
      }
      const status = await archiveStatus(engine, { sourceId: 'default', readers: [] });
      expect(status.archived_days).toBe(2);
      expect(status.archived_entries).toBe(5);
      expect(status.held).toHaveLength(1);
    } finally {
      await engine.disconnect();
    }
  }, 60_000);
});
