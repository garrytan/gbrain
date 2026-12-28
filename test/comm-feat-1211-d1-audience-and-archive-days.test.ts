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
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { applySetupAutoAudience, BRAIN_AUDIENCE_KEY, BRAIN_AUDIENCE_ORIGIN_KEY, classifyBrainAudience, readDeclaredBrainAudience } from '../src/core/facts/writeback-audience.ts';
import { checkBrainAudience } from '../src/commands/doctor/checks/brain-audience.ts';
import { resolveArchiveEnabled } from '../src/core/transcripts/archive-default.ts';
import { archiveStatus } from '../src/core/transcripts/archive.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { applyDeclaredAudienceFromInterview } from '../src/commands/bootstrap.ts';
import { initState, setAnswer } from '../src/core/bootstrap/interview.ts';
import { HYGIENE_CHECK_NAMES } from '../src/core/doctor-priority.ts';
import { ensureSoloSetupAudience, isMultiUserSetup } from '../src/commands/setup-serves.ts';
import { makeDoctorHome, runGbrain, type DoctorHome } from './helpers/doctor-json-golden.ts';
import { withEnv } from './helpers/with-env.ts';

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

describe('D1 (#11372): solo gbrain init declares brain.audience=personal', () => {
  let soloHome: DoctorHome;
  let soloCfg: { database_path: string; brain?: { audience?: string } };
  let soloEngine: PGLiteEngine;

  beforeAll(async () => {
    soloHome = makeDoctorHome('d1-solo-init-');
    homes.push(soloHome);
    const init = await runGbrain(soloHome, ['init', '--pglite', '--no-embedding']);
    expect(init.exitCode).toBe(0);
    soloCfg = JSON.parse(readFileSync(join(soloHome.home, '.gbrain', 'config.json'), 'utf8')) as { database_path: string; brain?: { audience?: string } };
    soloEngine = new PGLiteEngine();
    await soloEngine.connect({ engine: 'pglite', database_path: soloCfg.database_path });
  }, 120_000);

  afterAll(async () => {
    await soloEngine?.disconnect();
  }, 60_000);

  test('solo gbrain init writes brain.audience=personal to DB and config.json so >=3 unbound MCP tokens keep archive ON', async () => {
    expect(soloCfg.brain?.audience).toBe('personal');
    expect(await soloEngine.getConfig(BRAIN_AUDIENCE_KEY)).toBe('personal');

    for (const name of ['tool-a', 'tool-b', 'tool-c', 'tool-d']) {
      await mintLegacyToken(soloEngine, { name, scopes: ['read'], takesHolders: ['world'] });
      await soloEngine.executeRaw(
        "INSERT INTO mcp_request_log (token_name, operation, latency_ms, status) VALUES ($1, 'search', 5, 'success')",
        [name],
      );
    }

    const aud = await classifyBrainAudience(soloEngine, soloCfg as never);
    expect(aud.audience).toBe('personal');
    expect(aud.reasons[0]).toBe('declared: brain.audience=personal');

    const arch = await resolveArchiveEnabled(soloEngine, { config: soloCfg as never });
    expect(arch.enabled).toBe(true);
    expect(arch.source).toBe('default');
    expect(arch.audience).toBe('personal');

    // Negative check: once undeclared with >=3 unbound active clients, applySetupAutoAudience refuses to stamp personal
    await soloEngine.unsetConfig(BRAIN_AUDIENCE_KEY);
    await soloEngine.unsetConfig(BRAIN_AUDIENCE_ORIGIN_KEY);
    const undeclaredCfg = { engine: 'pglite' as const };
    expect(await applySetupAutoAudience(soloEngine, undeclaredCfg, false)).toBe(false);
    expect(await soloEngine.getConfig(BRAIN_AUDIENCE_KEY)).toBeNull();

    // Atomic conditional write: if a concurrent writer inserts brain.audience=shared right before the transaction commits,
    // ON CONFLICT DO NOTHING refuses to overwrite it and returns false.
    const racingEngine = Object.assign(Object.create(Object.getPrototypeOf(soloEngine)), soloEngine, {
      transaction: async <T>(fn: Parameters<typeof soloEngine.transaction<T>>[0]): Promise<T> => {
        await soloEngine.setConfig(BRAIN_AUDIENCE_KEY, 'shared');
        return soloEngine.transaction(fn);
      },
    });
    await soloEngine.executeRaw('DELETE FROM mcp_request_log');
    expect(await applySetupAutoAudience(racingEngine, undeclaredCfg, false)).toBe(false);
    expect(await soloEngine.getConfig(BRAIN_AUDIENCE_KEY)).toBe('shared');
    expect(await soloEngine.getConfig(BRAIN_AUDIENCE_ORIGIN_KEY)).toBeNull();
  }, 120_000);

  test('gbrain init --force preserves an existing brain.audience=shared declaration', async () => {
    const h = makeDoctorHome('d1-init-preserve-shared-');
    homes.push(h);
    expect((await runGbrain(h, ['init', '--pglite', '--no-embedding'])).exitCode).toBe(0);
    expect((await runGbrain(h, ['config', 'set', 'brain.audience', 'shared'])).exitCode).toBe(0);
    expect((await runGbrain(h, ['init', '--pglite', '--no-embedding', '--force'])).exitCode).toBe(0);

    const cfg = JSON.parse(readFileSync(join(h.home, '.gbrain', 'config.json'), 'utf8')) as { brain?: { audience?: string } };
    expect(cfg.brain?.audience).toBe('shared');
    const getAud = await runGbrain(h, ['config', 'get', 'brain.audience']);
    expect(getAud.exitCode).toBe(0);
    expect(getAud.stdout.trim()).toBe('shared');
  }, 120_000);

  test('single-principal gbrain bootstrap declares brain.audience=personal only on explicit answer and never overwrites unreadable config.json', async () => {
    const parent = tmpDir('d1-bootstrap-aud-');
    const ws = join(parent, 'ws');
    mkdirSync(join(ws, 'state'), { recursive: true });
    await withEnv({ GBRAIN_HOME: parent }, async () => {
      initState(ws);
      const cfgPath = join(parent, '.gbrain', 'config.json');
      // Unanswered SURFACE_MULTIUSER must NOT write an explicit personal declaration
      applyDeclaredAudienceFromInterview(ws);
      expect(existsSync(cfgPath)).toBe(false);

      // Existing malformed config.json must NEVER be overwritten with an empty pglite config
      mkdirSync(join(parent, '.gbrain'), { recursive: true });
      const malformed = '{ "engine": "postgres", broken';
      writeFileSync(cfgPath, malformed);
      setAnswer(ws, 'SURFACE_MULTIUSER', 'single-principal');
      applyDeclaredAudienceFromInterview(ws);
      expect(readFileSync(cfgPath, 'utf8')).toBe(malformed);

      // Clean absent config.json + explicit single-principal answer declares personal (set-if-unset)
      rmSync(cfgPath);
      applyDeclaredAudienceFromInterview(ws);
      expect(existsSync(cfgPath)).toBe(true);
      const cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as { brain?: { audience?: string } };
      expect(cfg.brain?.audience).toBe('personal');

      cfg.brain!.audience = 'shared';
      writeFileSync(cfgPath, JSON.stringify(cfg));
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

  test('ensureSoloSetupAudience stamps auto-origin personal on undeclared personal brain, yields to bootstrap shared, and clears auto-stamp on multi-user conversion while keeping explicit personal', async () => {
    const launcherDir = tmpDir('d1-launcher-');
    const launcher = join(launcherDir, 'gbrain-launcher.sh');
    writeFileSync(launcher, `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, '..', 'src', 'cli.ts')}" "$@"\n`);
    chmodSync(launcher, 0o755);

    const h = makeDoctorHome('d1-setup-existing-');
    homes.push(h);
    expect((await runGbrain(h, ['init', '--pglite', '--no-embedding'])).exitCode).toBe(0);
    expect((await runGbrain(h, ['config', 'unset', 'brain.audience'])).exitCode).toBe(0);

    const stamped = await withEnv({ GBRAIN_HOME: h.home }, () =>
      ensureSoloSetupAudience(launcher, { dryRun: false, multiUser: false, servesStatus: null, liveServe: false }),
    );
    expect(stamped).toBe(true);
    const cfgAfterStamp = JSON.parse(readFileSync(join(h.home, '.gbrain', 'config.json'), 'utf8')) as { brain?: { audience?: string; audience_auto?: boolean } };
    expect(cfgAfterStamp.brain).toEqual({ audience: 'personal', audience_auto: true });

    // Multi-user conversion clears the automatic stamp
    const cleared = await withEnv({ GBRAIN_HOME: h.home }, () =>
      ensureSoloSetupAudience(launcher, { dryRun: false, multiUser: true, servesStatus: null, liveServe: false }),
    );
    expect(cleared).toBe(true);
    expect((await runGbrain(h, ['config', 'get', 'brain.audience'])).exitCode).toBe(1);

    // Explicit operator declaration is preserved on multi-user conversion
    expect((await runGbrain(h, ['config', 'set', 'brain.audience', 'personal'])).exitCode).toBe(0);
    const notCleared = await withEnv({ GBRAIN_HOME: h.home }, () =>
      ensureSoloSetupAudience(launcher, { dryRun: false, multiUser: true, servesStatus: null, liveServe: false }),
    );
    expect(notCleared).toBe(false);
    expect((await runGbrain(h, ['config', 'get', 'brain.audience'])).stdout.trim()).toBe('personal');
  }, 180_000);

  test('auto-stamped personal from init yields to explicit bootstrap SURFACE_MULTIUSER=shared across both planes', async () => {
    const parent = tmpDir('d1-auto-yield-');
    const ws = join(parent, 'ws');
    mkdirSync(join(ws, 'state'), { recursive: true });
    const gbrainDir = join(parent, '.gbrain');
    mkdirSync(gbrainDir, { recursive: true });
    const cfgPath = join(gbrainDir, 'config.json');
    writeFileSync(cfgPath, JSON.stringify({ engine: 'pglite', brain: { audience: 'personal', audience_auto: true } }));

    await withEnv({ GBRAIN_HOME: parent }, async () => {
      initState(ws);
      setAnswer(ws, 'SURFACE_MULTIUSER', 'shared');
      applyDeclaredAudienceFromInterview(ws);
      const updatedCfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as { brain?: { audience?: string; audience_auto?: boolean } };
      expect(updatedCfg.brain?.audience).toBe('shared');
      expect(updatedCfg.brain?.audience_auto).toBeUndefined();

      const fakeEngine = {
        getConfig: async (k: string) => (k === BRAIN_AUDIENCE_KEY ? 'personal' : k === BRAIN_AUDIENCE_ORIGIN_KEY ? 'auto' : null),
      };
      const decl = await readDeclaredBrainAudience(fakeEngine, updatedCfg as never);
      expect(decl).toEqual({ value: 'shared', source: 'file' });
      // Also works when callers omit fileCfg (e.g. newSourceJoinsDefaultSearch / brainIsPersonal)
      const declImplicit = await readDeclaredBrainAudience(fakeEngine);
      expect(declImplicit).toEqual({ value: 'shared', source: 'file' });

      // Origin marker read failure when explicit file 'shared' overrides DB 'personal' fails closed (unreadable), never 'personal'
      const failingOriginEngine = {
        getConfig: async (k: string) => {
          if (k === BRAIN_AUDIENCE_KEY) return 'personal';
          if (k === BRAIN_AUDIENCE_ORIGIN_KEY) throw new Error('transient DB read error');
          return null;
        },
      };
      expect(await readDeclaredBrainAudience(failingOriginEngine, updatedCfg as never)).toEqual({ value: null, source: null, unreadable: true });

      // Auto-stamped personal yields automatically when access.serves='several' (e.g. gbrain access serves several / team), while explicit personal stays
      const servesSeveralAutoEngine = {
        getConfig: async (k: string) => {
          if (k === BRAIN_AUDIENCE_KEY) return 'personal';
          if (k === BRAIN_AUDIENCE_ORIGIN_KEY) return 'auto';
          if (k === 'access.serves') return 'several';
          return null;
        },
      };
      expect(await readDeclaredBrainAudience(servesSeveralAutoEngine, null)).toEqual({ value: null, source: null });
      const servesSeveralExplicitEngine = {
        getConfig: async (k: string) => {
          if (k === BRAIN_AUDIENCE_KEY) return 'personal';
          if (k === 'access.serves') return 'several';
          return null;
        },
      };
      expect(await readDeclaredBrainAudience(servesSeveralExplicitEngine, null)).toEqual({ value: 'personal', source: 'db' });
    });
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

  test('brain_audience reports unavailable evidence honestly when client usage cannot be read', async () => {
    const fakeEngine = {
      getConfig: async () => null,
      executeRaw: async () => { throw new Error('usage table unavailable'); },
    } as never;
    const chk = await checkBrainAudience(fakeEngine);
    expect(chk.status).toBe('warn');
    expect(chk.message).toContain('client-usage evidence is unavailable');
    expect((chk.details as { inferred_audience?: string; unproven?: boolean }).inferred_audience).toBe('unknown');
    expect((chk.details as { unproven?: boolean }).unproven).toBe(true);
    expect(chk.fix).toBeUndefined();
    expect(chk.fix_unavailable_reason).toBe('operator_judgement');
  });
});

describe('D1 (#11372): archiveStatus.archived_days counts distinct local days', () => {
  let archiveEngine: PGLiteEngine;

  beforeAll(async () => {
    archiveEngine = new PGLiteEngine();
    await archiveEngine.connect({});
    await archiveEngine.initSchema();
  }, 60_000);

  afterAll(async () => {
    await archiveEngine?.disconnect();
  }, 60_000);

  test('multiple ledger entries on the same day count as 1 day in archived_days and full count in archived_entries', async () => {
    await archiveEngine.setConfig(BRAIN_AUDIENCE_KEY, 'personal');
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
      await archiveEngine.setConfig(key, JSON.stringify({ ...rest, updated_at: new Date().toISOString() }));
    }
    const status = await archiveStatus(archiveEngine, { sourceId: 'default', readers: [] });
    expect(status.archived_days).toBe(2);
    expect(status.archived_entries).toBe(5);
    expect(status.held).toHaveLength(1);
  }, 60_000);
});
