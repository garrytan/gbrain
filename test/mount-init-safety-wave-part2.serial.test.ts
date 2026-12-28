/**
 * Regression suite (Part 2 of 3) for the Mount/Init Privacy & Credential-Leak Safety Wave:
 *   Pass 1–4 hardening regressions and Pass 5 canonicalization, self-upgrade, doctor, MCP,
 *   stdio serve recovery, hook-policy, and 409 hardening passes.
 *
 * Companion files: mount-init-safety-wave.serial.test.ts (Part 1) and
 * mount-init-safety-wave-part3.serial.test.ts (Part 3 + Postgres arm).
 * Registered in scripts/serial-files.tsv.
 */
import { describe, expect, afterEach } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { loadMounts, loadRegistry } from '../src/core/brain-registry.ts';
import { inspectMountsFileBoundary } from '../src/core/mount-boundary-guard.ts';
import { redactDisplayDatabasePath } from '../src/core/url-redact.ts';
import { inspectPgliteDatabasePath } from '../src/core/pglite-path-guard.ts';
import { loadConfig } from '../src/core/config.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { preConnectStatusReason } from '../src/commands/serve-status.ts';
import { probeStatus } from '../src/mcp/status-mode.ts';
import { withEnv } from './helpers/with-env.ts';
import {
  CLI,
  createTempDirFactory,
  runCli,
  test,
} from './helpers/mount-init-safety-wave.ts';

const { mktmp, cleanup } = createTempDirFactory();
afterEach(cleanup);

describe('Pass 1 hardening regressions (corrupt host config, regular files, .. segments, fail-closed delegates)', () => {
  test('gbrain doctor --fast --json and --brain <mount> list --json still work when host config.json is malformed', async () => {
    const base = mktmp('gbrain-corrupt-host-');
    const hostHome = join(base, 'home');
    const mountRepo = join(base, 'team-repo');
    const mountDb = join(base, 'team-db');
    mkdirSync(hostHome, { recursive: true });
    mkdirSync(mountRepo, { recursive: true });

    const mountInitHome = join(base, 'mount-init-home');
    mkdirSync(mountInitHome, { recursive: true });
    expect((await runCli(['init', '--pglite', '--no-embedding', '--path', mountDb], { home: mountInitHome })).exitCode).toBe(0);
    expect((await runCli(['init', '--pglite', '--no-embedding'], { home: hostHome })).exitCode).toBe(0);
    expect((await runCli(['mounts', 'add', 'team', '--path', mountRepo, '--engine', 'pglite', '--db-path', mountDb], { home: hostHome })).exitCode).toBe(0);

    writeFileSync(join(hostHome, '.gbrain', 'config.json'), '{ malformed');

    const docRes = await runCli(['doctor', '--fast', '--json'], { home: hostHome });
    expect(() => JSON.parse(docRes.stdout)).not.toThrow();

    const mountList = await runCli(['--brain', 'team', 'list', '--json'], { home: hostHome });
    expect(mountList.exitCode).toBe(0);

    const cfgSet = await runCli(['config', 'set', 'database_path', join(base, 'other-db')], { home: hostHome });
    expect(cfgSet.exitCode).not.toBe(0);
    expect(readFileSync(join(hostHome, '.gbrain', 'config.json'), 'utf-8')).toBe('{ malformed');

    await withEnv({ GBRAIN_HOME: hostHome, HOME: hostHome }, async () => {
      const { preConnectStatusReason } = await import('../src/commands/serve-status.ts');
      const { probeStatus } = await import('../src/mcp/status-mode.ts');
      const { serveGraduationStartRefusal, engineIdentity } = await import('../src/core/persistence/graduation-serve-guard.ts');
      expect(preConnectStatusReason()).toBe('config_unreadable');
      expect(probeStatus()?.reason).toBe('config_unreadable');
      expect(serveGraduationStartRefusal()).toBeNull();
      expect(engineIdentity()).toBeNull();
    });
  });

  test('stats --json with relative or .. GBRAIN_HOME emits reason gbrain_home, and GBRAIN_HOME=.gbrain fails closed even with GBRAIN_DATABASE_URL', async () => {
    const base = mktmp('gbrain-home-strict-');
    const hostHome = join(base, 'home');
    mkdirSync(hostHome, { recursive: true });
    expect((await runCli(['init', '--pglite', '--no-embedding'], { home: hostHome })).exitCode).toBe(0);

    const relStats = await runCli(['stats', '--json'], { home: hostHome, gbrainHome: 'relative/path' });
    expect(relStats.exitCode).not.toBe(0);
    const relDoc = JSON.parse(relStats.stdout);
    expect(relDoc.code).toBe('config_error');
    expect(relDoc.reason).toBe('gbrain_home');

    const dotDotStats = await runCli(['stats', '--json'], { home: hostHome, gbrainHome: `${hostHome}/sub/../other` });
    expect(dotDotStats.exitCode).not.toBe(0);
    const dotDotDoc = JSON.parse(dotDotStats.stdout);
    expect(dotDotDoc.code).toBe('config_error');
    expect(dotDotDoc.reason).toBe('gbrain_home');

    const nestedHome = join(hostHome, '.gbrain');
    const envUrl = ['postgresql://alice-example:', 'pw-guard-99', '@db.example.invalid:5432/brain'].join('');
    await withEnv({ GBRAIN_HOME: nestedHome, GBRAIN_DATABASE_URL: envUrl }, async () => {
      const { loadConfig } = await import('../src/core/config.ts');
      expect(() => loadConfig()).toThrow(/GBRAIN_HOME|\.gbrain/);
    });

    const cfgWrite = await runCli(['config', 'set', 'database_path', join(base, 'new-db')], { home: hostHome, gbrainHome: nestedHome });
    expect(cfgWrite.exitCode).not.toBe(0);
    expect(existsSync(join(nestedHome, '.gbrain'))).toBe(false);

    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const lockedHome = mktmp('gbrain-eacces-');
      mkdirSync(join(lockedHome, '.gbrain'), { recursive: true });
      const lockedCfg = join(lockedHome, '.gbrain', 'config.json');
      writeFileSync(lockedCfg, '{"engine":"pglite"}');
      chmodSync(lockedCfg, 0o000);
      try {
        await withEnv({ GBRAIN_HOME: lockedHome, HOME: lockedHome }, async () => {
          const { loadConfig } = await import('../src/core/config.ts');
          expect(() => loadConfig()).toThrow(/could not be read/i);
        });
      } finally {
        chmodSync(lockedCfg, 0o600);
      }
    }
  });

  test('regular file targets, config set database_path non-empty dir, PGLiteEngine non-empty dir, and mounts add --path URL/~user are all refused', async () => {
    const base = mktmp('gbrain-path-strict-');
    const hostHome = join(base, 'home');
    const notesDir = join(base, 'my-notes');
    const regularFile = join(base, 'not-a-dir.txt');
    const validMountRepo = join(base, 'repo');
    mkdirSync(hostHome, { recursive: true });
    mkdirSync(notesDir, { recursive: true });
    mkdirSync(validMountRepo, { recursive: true });
    writeFileSync(join(notesDir, 'todo.md'), '# keep me');
    writeFileSync(regularFile, 'plain file');

    const initFile = await runCli(['init', '--pglite', '--no-embedding', '--path', regularFile], { home: hostHome });
    expect(initFile.exitCode).toBe(2);
    expect(initFile.stderr).toContain('not a directory');

    const mountFile = await runCli(['mounts', 'add', 'team', '--path', validMountRepo, '--engine', 'pglite', '--db-path', regularFile], { home: hostHome });
    expect(mountFile.exitCode).not.toBe(0);
    expect(existsSync(join(hostHome, '.gbrain', 'mounts.json'))).toBe(false);

    const cfgNotes = await runCli(['config', 'set', 'database_path', notesDir], { home: hostHome });
    expect(cfgNotes.exitCode).toBe(2);
    expect(cfgNotes.stderr).toContain('todo.md');

    const eng = new PGLiteEngine();
    await expect(eng.connect({ engine: 'pglite', database_path: notesDir })).rejects.toThrow(/not empty/);
    expect(existsSync(join(notesDir, 'PG_VERSION'))).toBe(false);

    const mountUrl = await runCli(['mounts', 'add', 'team', '--path', 'https://example.invalid/repo', '--engine', 'pglite', '--db-path', join(base, 'db1')], { home: hostHome });
    expect(mountUrl.exitCode).not.toBe(0);
    const mountOtherUser = await runCli(['mounts', 'add', 'team', '--path', '~alice/repo', '--engine', 'pglite', '--db-path', join(base, 'db2')], { home: hostHome });
    expect(mountOtherUser.exitCode).not.toBe(0);
  });
});

describe('Pass 2 hardening regressions (secret non-echo, status/doctor URL redaction, mount-only split-brain, ENOTDIR/EACCES)', () => {
  test('readConfigFileStrict never echoes unquoted secret tokens from malformed config.json', async () => {
    const base = mktmp('gbrain-secret-json-');
    const cfgPath = join(base, 'config.json');
    const unquotedToken = ['synthetic', 'unquoted', 'value', '98765'].join('_');
    writeFileSync(cfgPath, `{"google_api_key": ${unquotedToken}}`);
    const { readConfigFileStrict } = await import('../src/core/gbrain-home-guard.ts');
    let caught = '';
    try {
      readConfigFileStrict(() => cfgPath);
    } catch (e) {
      caught = String(e);
    }
    expect(caught).toContain('malformed JSON');
    expect(caught).not.toContain(unquotedToken);
  });

  test('status-mode probeStatus and doctor missingBrainRefusal never echo credential-bearing URLs in database_path', async () => {
    const base = mktmp('gbrain-status-url-');
    const hostHome = join(base, 'home');
    mkdirSync(join(hostHome, '.gbrain'), { recursive: true });
    const secret = 'SYNTHETIC_URL_SECRET_7788';
    const rawUrl = ['postgresql://alice-example:', secret, '@db.example.invalid:5432/prod'].join('');
    writeFileSync(join(hostHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: rawUrl }));

    await withEnv({ GBRAIN_HOME: hostHome, HOME: hostHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const { probeStatus } = await import('../src/mcp/status-mode.ts');
      const { missingBrainRefusal } = await import('../src/commands/doctor/missing-brain.ts');
      const st = probeStatus();
      expect(st?.reason).toBe('config_unreadable');
      expect(JSON.stringify(st)).not.toContain(secret);
      expect(missingBrainRefusal('host')).toBeNull();
    });

    const docRes = await runCli(['doctor', '--fast', '--json'], { home: hostHome });
    expect(`${docRes.stdout}${docRes.stderr}`).not.toContain(secret);
  });

  test('getDbUrlSource and doctor --fast tolerate invalid GBRAIN_HOME without crashing', async () => {
    const base = mktmp('gbrain-doc-badhome-');
    await withEnv({ GBRAIN_HOME: '~/.gbrain', HOME: base, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const { getDbUrlSource } = await import('../src/core/config.ts');
      expect(() => getDbUrlSource()).not.toThrow();
    });
    const docRes = await runCli(['doctor', '--fast', '--json'], { home: base, gbrainHome: '~/.gbrain' });
    expect(() => JSON.parse(docRes.stdout)).not.toThrow();
  });

  test('mount-only .gbrain/mounts.json refuses nested .gbrain/.gbrain creation and assertSafePgliteDir rejects ENOTDIR/EACCES', async () => {
    const base = mktmp('gbrain-mountonly-');
    const mountOnlyDotGbrain = join(base, '.gbrain');
    const repoDir = join(base, 'repo');
    mkdirSync(mountOnlyDotGbrain, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(mountOnlyDotGbrain, 'mounts.json'), JSON.stringify({ version: 1, mounts: [] }));

    const addRes = await runCli(
      ['mounts', 'add', 'team', '--path', repoDir, '--engine', 'pglite', '--db-path', join(base, 'db')],
      { home: base, gbrainHome: mountOnlyDotGbrain },
    );
    expect(addRes.exitCode).not.toBe(0);
    expect(existsSync(join(mountOnlyDotGbrain, '.gbrain'))).toBe(false);

    const { assertSafePgliteDir } = await import('../src/core/pglite-path-guard.ts');
    const regFile = join(base, 'plain-file');
    writeFileSync(regFile, 'x');
    expect(() => assertSafePgliteDir(join(regFile, 'child'))).toThrow(/could not be inspected|not a directory/i);

    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const noReadDir = join(base, 'unreadable-dir');
      mkdirSync(noReadDir, { recursive: true });
      chmodSync(noReadDir, 0o000);
      try {
        expect(() => assertSafePgliteDir(noReadDir)).toThrow(/could not be read/i);
      } finally {
        chmodSync(noReadDir, 0o700);
      }
    }
  });
});

describe('Pass 1 review hardening (resolveServeStartupBrain, status-marker, serve-log, symlinked configDir, file-plane config)', () => {
  test('resolveServeStartupBrain handles host, mount, gbrain_home status-only, malformed mounts.json, and --fail-fast', async () => {
    const { resolveServeStartupBrain } = await import('../src/commands/serve-status.ts');
    expect(await resolveServeStartupBrain([], () => 'host')).toBe(true);
    expect(await resolveServeStartupBrain([], () => 'team-mount')).toBe(false);

    const badHome = Object.assign(new Error('invalid GBRAIN_HOME'), { reason: 'gbrain_home' });
    expect(await resolveServeStartupBrain([], () => { throw badHome; })).toBe(true);
    await expect(resolveServeStartupBrain([], () => { throw new Error('Malformed mounts.json'); })).rejects.toThrow(/Malformed mounts.json/);

    const base = mktmp('gbrain-serve-ff-');
    const ffRes = await runCli(['serve', '--fail-fast'], { home: base, gbrainHome: '~/.gbrain' });
    expect(ffRes.exitCode).not.toBe(0);
    expect(ffRes.stdout + ffRes.stderr).toMatch(/config_unreadable|GBRAIN_HOME|gbrain_home/i);
  });

  test('writeStatusMarker/removeStatusMarker/readStatusMarkers and installServeLogSink stay safe under invalid GBRAIN_HOME', async () => {
    const base = mktmp('gbrain-status-marker-');
    const dotGbrain = join(base, '.gbrain');
    mkdirSync(dotGbrain, { recursive: true });
    writeFileSync(join(dotGbrain, 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(base, 'db') }));

    const { writeStatusMarker, removeStatusMarker, readStatusMarkers, liveStatusMarkerFor } = await import('../src/core/serve-http-status-marker.ts');
    await withEnv({ GBRAIN_HOME: dotGbrain, HOME: base, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => {
      writeStatusMarker({
        pid: process.pid,
        instance_nonce: 'nonce-1',
        brain_id: 'host',
        bind: '127.0.0.1',
        port: 19876,
        reason: 'config_unreadable',
        since: new Date().toISOString(),
      });
      expect(existsSync(join(dotGbrain, '.gbrain'))).toBe(false);
      expect(readStatusMarkers()).toEqual([]);
      expect(() => removeStatusMarker(19876, 'nonce-1')).not.toThrow();
    });

    await withEnv({ GBRAIN_HOME: '~/.gbrain', HOME: base, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => {
      expect(() => writeStatusMarker({
        pid: process.pid,
        instance_nonce: 'nonce-2',
        brain_id: 'host',
        bind: '127.0.0.1',
        port: 19877,
        reason: 'config_unreadable',
        since: new Date().toISOString(),
      })).not.toThrow();
      expect(readStatusMarkers()).toEqual([]);
      expect(liveStatusMarkerFor(19877)).toBeNull();
      expect(() => removeStatusMarker(19877, 'nonce-2')).not.toThrow();
    });

    // Redirected regular log file under relative GBRAIN_HOME must not crash installServeLogSink
    const logFile = join(base, 'serve.err');
    const proc = Bun.spawnSync(
      ['bun', '-e', "import { installServeLogSink } from './src/core/serve-log.ts'; installServeLogSink({ http: true });"],
      {
        cwd: process.cwd(),
        env: { ...process.env, HOME: base, GBRAIN_HOME: '~/.gbrain' },
        stderr: Bun.file(logFile),
        stdout: Bun.file(join(base, 'serve.out')),
      },
    );
    expect(proc.exitCode).toBe(0);
  });

  test('preConnectStatusReason returns config_unreadable for URL database_path, assertSafeMountPath blocks symlinked configDir ancestor, and file-plane config set fails closed on corrupt config.json', async () => {
    const base = mktmp('gbrain-p1-fixes-');
    const hostHome = join(base, 'home');
    mkdirSync(join(hostHome, '.gbrain'), { recursive: true });
    const rawUrl = ['postgresql://alice-example:', 'tok_p1_0001', '@db.example.invalid:5432/prod'].join('');
    writeFileSync(join(hostHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: rawUrl }));

    await withEnv({ GBRAIN_HOME: hostHome, HOME: hostHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => {
      expect(preConnectStatusReason()).toBe('config_unreadable');
    });

    // Symlinked configDir ancestor guard (#12598)
    const externalParent = join(base, 'external');
    const externalCfg = join(externalParent, 'gbrain-data');
    const symHome = join(base, 'sym-home');
    mkdirSync(externalCfg, { recursive: true });
    mkdirSync(symHome, { recursive: true });
    symlinkSync(externalCfg, join(symHome, '.gbrain'));
    const { assertSafeMountPath } = await import('../src/commands/mount-path-guard.ts');
    await withEnv({ GBRAIN_HOME: symHome, HOME: symHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => {
      expect(() => assertSafeMountPath(externalParent, 'team')).toThrow(/above your gbrain config directory/i);
    });

    // File-plane config set fails closed on malformed config.json without clobbering it (#12590)
    const corruptHome = join(base, 'corrupt-home');
    mkdirSync(join(corruptHome, '.gbrain'), { recursive: true });
    const corruptContent = '{ not valid json';
    writeFileSync(join(corruptHome, '.gbrain', 'config.json'), corruptContent);
    const setRes = await runCli(['config', 'set', 'integrations.memorable.enabled', 'true'], { home: corruptHome });
    expect(setRes.exitCode).not.toBe(0);
    expect(readFileSync(join(corruptHome, '.gbrain', 'config.json'), 'utf-8')).toBe(corruptContent);
  });
});

describe('Pass 4 hardening (kept URL non-echo in init, serve status-mode tickers, mounted serve/slow-read on corrupt host config, symlinked non-existent GBRAIN_HOME)', () => {
  test('init --non-interactive --no-embedding rejects kept credential-bearing URL in config.json without echoing credentials', async () => {
    const base = mktmp('gbrain-init-kept-url-');
    const hostHome = join(base, 'home');
    mkdirSync(join(hostHome, '.gbrain'), { recursive: true });
    const credToken = ['kept', 'url', 'cred', '8812'].join('_');
    const badUrl = ['postgresql://alice-example:', credToken, '@db.example.invalid:5432/prod'].join('');
    writeFileSync(join(hostHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: badUrl }));

    const jsonRes = await runCli(['init', '--non-interactive', '--no-embedding', '--json'], { home: hostHome });
    expect(jsonRes.exitCode).not.toBe(0);
    expect(jsonRes.stdout + jsonRes.stderr).not.toContain(credToken);

    const textRes = await runCli(['init', '--non-interactive', '--no-embedding'], { home: hostHome });
    expect(textRes.exitCode).not.toBe(0);
    expect(textRes.stdout + textRes.stderr).not.toContain(credToken);
  });

  test('mounts add refuses ancestor of not-yet-created GBRAIN_HOME beneath a symlinked parent', async () => {
    const base = mktmp('gbrain-sym-uncreated-home-');
    const realParent = join(base, 'real-parent');
    const linkParent = join(base, 'link-parent');
    mkdirSync(realParent, { recursive: true });
    symlinkSync(realParent, linkParent);

    const res = await runCli(
      ['--quiet', 'mounts', 'add', 'team', '--path', realParent, '--engine', 'pglite', '--db-path', join(base, 'new-db')],
      { home: base, gbrainHome: join(linkParent, 'new-home') },
    );
    expect(res.exitCode).not.toBe(0);
    expect(existsSync(join(realParent, 'new-home', '.gbrain', 'mounts.json'))).toBe(false);
  });

  test('mounted brain slow-read CLI and loadServeConfigs succeed when host config.json is malformed', async () => {
    const base = mktmp('gbrain-mount-corrupt-host-');
    const hostHome = join(base, 'home');
    const mountRepo = join(base, 'team-repo');
    const mountDb = join(base, 'team-db');
    mkdirSync(mountRepo, { recursive: true });

    const mountInitHome = join(base, 'mount-init-home');
    mkdirSync(mountInitHome, { recursive: true });
    const initMount = await runCli(['init', '--pglite', '--path', mountDb, '--no-embedding', '--non-interactive'], {
      home: mountInitHome,
    });
    expect(initMount.exitCode).toBe(0);

    mkdirSync(join(hostHome, '.gbrain'), { recursive: true });
    const addMount = await runCli(['mounts', 'add', 'team', '--path', mountRepo, '--engine', 'pglite', '--db-path', mountDb], {
      home: hostHome,
    });
    expect(addMount.exitCode).toBe(0);

    // Corrupt host config.json after mount registration
    writeFileSync(join(hostHome, '.gbrain', 'config.json'), '{ malformed host config');

    const srcStatus = await runCli(['--brain', 'team', 'sources', 'status', '--json'], { home: hostHome });
    expect(srcStatus.exitCode).toBe(0);

    const { loadServeConfigs } = await import('../src/mcp/serve-config.ts');
    const { PGLiteEngine } = await import('../src/core/pglite-engine.ts');
    const eng = new PGLiteEngine();
    await eng.connect({ engine: 'pglite', database_path: mountDb });
    try {
      await withEnv({ GBRAIN_HOME: hostHome, HOME: hostHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
        const cfgs = await loadServeConfigs(eng);
        expect(cfgs.fileConfig).toBeNull();
        expect(cfgs.operationConfig?.engine).toBe('pglite');
      });
    } finally {
      await eng.disconnect();
    }
  });

  test('stdio serve under GBRAIN_HOME pointing at existing .gbrain does not create nested .gbrain/.gbrain', async () => {
    const base = mktmp('gbrain-serve-dotgbrain-');
    const dotGbrain = join(base, '.gbrain');
    mkdirSync(dotGbrain, { recursive: true });
    writeFileSync(join(dotGbrain, 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(base, 'db') }));

    const proc = Bun.spawnSync(['bun', 'src/cli.ts', 'serve'], {
      cwd: process.cwd(),
      env: { ...process.env, HOME: base, GBRAIN_HOME: dotGbrain, GBRAIN_SKIP_STARTUP_HOOKS: '1' },
      stdin: new Uint8Array(0),
      timeout: 5000,
    });
    expect(existsSync(join(dotGbrain, '.gbrain'))).toBe(false);
    // Clean stdin EOF exits cleanly in status-only mode without creating nested .gbrain
    expect(proc.stderr.toString()).toContain('serve_status_mode_enter');
  });
});

describe('Pass 5 hardening (symmetric canonicalization + dangling symlink, self-upgrade refresh lock guard, doctor without --fast URL redaction, MCP tryLoadConfig boundary, status-only ticker recovery)', () => {
  test('checkMountPathBoundary and isWriteTargetContained handle symlinked uncreated paths and dangling symlinks symmetrically', async () => {
    const base = mktmp('gbrain-p5-canon-');
    const realParent = join(base, 'real-parent');
    const linkParent = join(base, 'link-parent');
    const outside = join(base, 'outside');
    mkdirSync(realParent, { recursive: true });
    mkdirSync(outside, { recursive: true });
    symlinkSync(realParent, linkParent);

    const { checkMountPathBoundary } = await import('../src/core/mount-boundary-guard.ts');
    const { isWriteTargetContained } = await import('../src/core/path-confine.ts');

    const uncreatedHome = join(linkParent, 'new-home');
    const boundary = checkMountPathBoundary(uncreatedHome, {
      home: uncreatedHome,
      configDir: join(uncreatedHome, '.gbrain'),
    });
    expect(boundary.unsafe).toBe(true);

    // Symmetric canonicalization: write target under uncreated root beneath symlinked parent is contained
    const uncreatedRoot = join(linkParent, 'new-root');
    expect(isWriteTargetContained(join(uncreatedRoot, 'page.md'), uncreatedRoot)).toBe(true);

    // Dangling symlink pointing outside root is rejected by isWriteTargetContained
    const realRoot = join(base, 'real-root');
    mkdirSync(realRoot, { recursive: true });
    symlinkSync(join(outside, 'missing-target.md'), join(realRoot, 'escape.md'));
    expect(isWriteTargetContained(join(realRoot, 'escape.md'), realRoot)).toBe(false);
  });

  test('self-upgrade lock/cache/snooze helpers stay silent and create no nested .gbrain under invalid GBRAIN_HOME', async () => {
    const base = mktmp('gbrain-p5-selfup-');
    const dotGbrain = join(base, '.gbrain');
    mkdirSync(dotGbrain, { recursive: true });
    writeFileSync(join(dotGbrain, 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(base, 'db') }));

    const {
      tryAcquireRefreshLock,
      writeSnooze,
      writeUpdateCache,
      clearSnooze,
      clearUpdateCache,
      readSnooze,
      readUpdateCache,
    } = await import('../src/core/self-upgrade.ts');

    await withEnv({ GBRAIN_HOME: dotGbrain, HOME: base, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => {
      expect(tryAcquireRefreshLock(undefined, 'stable')).toBeNull();
      writeSnooze('9.9.9', Date.now(), 'stable');
      writeUpdateCache(null, { channel: 'stable' });
      clearSnooze('stable');
      clearUpdateCache();
      expect(readSnooze('stable')).toBeNull();
      expect(readUpdateCache('stable')).toBeNull();
      expect(existsSync(join(dotGbrain, '.gbrain'))).toBe(false);
    });

    await withEnv({ GBRAIN_HOME: '~/.gbrain', HOME: base, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => {
      expect(tryAcquireRefreshLock(undefined, 'stable')).toBeNull();
      expect(() => writeSnooze('9.9.9', Date.now(), 'stable')).not.toThrow();
      expect(() => writeUpdateCache(null, { channel: 'stable' })).not.toThrow();
      expect(() => clearSnooze('stable')).not.toThrow();
      expect(() => clearUpdateCache()).not.toThrow();
    });
  });

  test('doctor --json (without --fast) never echoes credentials from URL database_path', async () => {
    const base = mktmp('gbrain-p5-doc-url-');
    const hostHome = join(base, 'home');
    mkdirSync(join(hostHome, '.gbrain'), { recursive: true });
    const secret = ['p5', 'doc', 'url', 'secret', '9911'].join('_');
    const rawUrl = ['postgresql://alice-example:', secret, '@db.example.invalid:5432/prod'].join('');
    writeFileSync(join(hostHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: rawUrl }));

    const docRes = await runCli(['doctor', '--json'], { home: hostHome });
    expect(`${docRes.stdout}${docRes.stderr}`).not.toContain(secret);
    const parsed = JSON.parse(docRes.stdout) as { checks?: Array<{ name?: string; status?: string; details?: { code?: string; reason?: string } }> };
    const dirCheck = parsed.checks?.find(c => c.name === 'pglite_data_dir');
    expect(dirCheck?.status).toBe('fail');
    expect(dirCheck?.details?.reason).toBe('path_is_url');
  });

  test('MCP episodeRefusal and skill-resources do not throw when host config.json is malformed', async () => {
    const base = mktmp('gbrain-p5-mcp-cfg-');
    const hostHome = join(base, 'home');
    mkdirSync(join(hostHome, '.gbrain'), { recursive: true });
    writeFileSync(join(hostHome, '.gbrain', 'config.json'), '{ malformed host json');

    const fakeEngine = {
      kind: 'pglite',
      getConfig: async () => null,
    } as unknown as import('../src/core/engine.ts').BrainEngine;

    const { episodeRefusal } = await import('../src/mcp/episode-admission.ts');
    const { createSkillResources } = await import('../src/mcp/skill-resources.ts');

    await withEnv({ GBRAIN_HOME: hostHome, HOME: hostHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const refusal = await episodeRefusal(fakeEngine, { transport: 'stdio' });
      expect(refusal).toBeDefined();
      const resources = createSkillResources(fakeEngine, async () => ({ transport: 'stdio' }));
      const listed = await resources.list();
      expect(Array.isArray(listed)).toBe(true);
    });
  });

  test('status-only stdio serve defers resident tickers and installs them on recovery', async () => {
    const base = mktmp('gbrain-p5-status-recover-');
    const hostHome = join(base, 'home');
    const dbDir = join(base, 'brain.pglite');
    mkdirSync(hostHome, { recursive: true });

    const initRes = await runCli(['init', '--pglite', '--path', dbDir, '--no-embedding', '--non-interactive'], { home: hostHome });
    expect(initRes.exitCode).toBe(0);

    const { PGLiteEngine } = await import('../src/core/pglite-engine.ts');
    const { createDegradedEngine } = await import('../src/core/degraded-engine.ts');
    const { initialStatusState, markStatusModeEngine } = await import('../src/mcp/status-mode.ts');
    const { runServe } = await import('../src/commands/serve.ts');
    const { PassThrough } = await import('node:stream');

    const liveEngine = new PGLiteEngine();
    await liveEngine.connect({ engine: 'pglite', database_path: dbDir });
    let drainTicks = 0;
    let allowRecover = false;
    let recovered = false;

    const degraded = markStatusModeEngine(createDegradedEngine({
      initialError: new Error('transient lock'),
      reconnect: async () => {
        if (!allowRecover) throw new Error('still locked');
        recovered = true;
        return liveEngine;
      },
      minIntervalMs: 1,
      callerWaitMs: 5_000,
      kind: 'pglite',
    }), initialStatusState('lock_held'));

    const stdin = new PassThrough();
    await withEnv({ GBRAIN_HOME: hostHome, HOME: hostHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const servePromise = runServe(degraded, ['--no-startup-sweep'], {
        stdin,
        exit: () => {},
        factsDrain: {
          run: async () => {
            drainTicks++;
            return { startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), owner: 'serve', outcome: 'idle', drained: 0, succeeded: 0, failed: 0, remaining: 0 } as unknown as import('../src/core/facts/drain.ts').FactsDrainRunResult;
          },
          tickMs: 25,
          maxGapMs: 25,
        },
        eofDrainMs: 20,
      });

      // Give serve time to complete startup while degraded: resident ticker must NOT fire yet
      await new Promise(r => setTimeout(r, 80));
      // gstack-timing-ok: asserts deferred resident ticker stays idle while degraded before recovery is triggered
      expect(drainTicks).toBe(0);

      // Trigger recovery through the degraded engine proxy
      allowRecover = true;
      await degraded.getConfig('version').catch(() => {});
      expect(recovered).toBe(true);

      // Once recovered, deferred resident ticker must start and tick
      for (let i = 0; i < 40 && drainTicks === 0; i++) {
        await new Promise(r => setTimeout(r, 25));
      }
      expect(drainTicks).toBeGreaterThan(0);

      stdin.end();
      await servePromise;
    });
    await liveEngine.disconnect().catch(() => {});
  });

  test('hook-policy falls through to served.json on malformed config.json; doctor --json reports config_unreadable fail; mounts add rejects --engine pglite --db-url; mounted search/call work on corrupt host config', async () => {
    const base = mktmp('gbrain-p1v3-fixes-');
    const hostHome = join(base, 'home');
    const mountRepo = join(base, 'team-repo');
    const mountDb = join(base, 'team-db');
    const mountInitHome = join(base, 'mount-init-home');
    mkdirSync(mountRepo, { recursive: true });
    mkdirSync(mountInitHome, { recursive: true });

    const initMount = await runCli(['init', '--pglite', '--path', mountDb, '--no-embedding', '--non-interactive'], { home: mountInitHome });
    expect(initMount.exitCode).toBe(0);

    mkdirSync(join(hostHome, '.gbrain'), { recursive: true });
    const addMount = await runCli(['mounts', 'add', 'team', '--path', mountRepo, '--engine', 'pglite', '--db-path', mountDb], { home: hostHome });
    expect(addMount.exitCode).toBe(0);

    // Reject --engine pglite --db-url without echoing credentials
    const secret = ['mnt', 'pg', 'url', 'sec', '4411'].join('_');
    const badUrl = ['postgresql://alice-example:', secret, '@db.example.invalid:5432/prod'].join('');
    const badMount = await runCli(['mounts', 'add', 'badpg', '--path', mountRepo, '--engine', 'pglite', '--db-url', badUrl], { home: hostHome });
    expect(badMount.exitCode).not.toBe(0);
    expect(badMount.stdout + badMount.stderr).not.toContain(secret);
    expect(badMount.stdout + badMount.stderr).toMatch(/--db-path|--db-url/i);

    // Corrupt host config.json
    writeFileSync(join(hostHome, '.gbrain', 'config.json'), '{ malformed host json');

    // 1. Policy hook stays fail-open on config read (does not reject into policy_hook_timeout)
    const { decidePolicyHook } = await import('../src/commands/hook-policy.ts');
    await withEnv({ GBRAIN_HOME: hostHome, HOME: hostHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const pre = await decidePolicyHook({ home: hostHome }, 'pre', { harness: 'claude-code', tool: 'Bash', input: { command: 'ls' } });
      expect(pre.code).not.toBe('policy_hook_timeout');
    });

    // 2. Default doctor --json surfaces connection status=fail (config_unreadable) instead of warn "No database configured"
    const docRes = await runCli(['doctor', '--json'], { home: hostHome });
    const docParsed = JSON.parse(docRes.stdout) as { checks?: Array<{ name?: string; status?: string; message?: string; details?: { reason?: string } }> };
    const connCheck = docParsed.checks?.find(c => c.name === 'connection');
    expect(connCheck?.status).toBe('fail');
    expect(connCheck?.message).not.toMatch(/No database configured/i);
    expect(connCheck?.details?.reason).toBe('config_unreadable');

    // 3. Mounted brain search, call, status, and recall keep working when host config.json is corrupt
    const searchRes = await runCli(['--brain', 'team', 'search', 'nonexistent', '--json'], { home: hostHome });
    expect(searchRes.exitCode).toBe(0);
    const callRes = await runCli(['--brain', 'team', 'call', 'list_pages', '{}'], { home: hostHome });
    expect(callRes.exitCode).toBe(0);
    const statusRes = await runCli(['--brain', 'team', 'status', '--json'], { home: hostHome });
    expect(statusRes.exitCode).toBe(0);
    const recallRes = await runCli(['--brain', 'team', 'recall', 'nonexistent', '--json'], { home: hostHome });
    expect(recallRes.exitCode).toBe(0);

    // Whitespace-only or non-postgres --db-url is rejected before touching mounts.json
    const wsUrlRes = await runCli(['mounts', 'add', 'wsurl', '--path', mountRepo, '--engine', 'postgres', '--db-url', '   '], { home: hostHome });
    expect(wsUrlRes.exitCode).not.toBe(0);
    const badSchemeRes = await runCli(['mounts', 'add', 'badscheme', '--path', mountRepo, '--engine', 'postgres', '--db-url', 'http://secret@example.invalid/db'], { home: hostHome });
    expect(badSchemeRes.exitCode).not.toBe(0);
    expect(badSchemeRes.stdout + badSchemeRes.stderr).not.toContain('secret');

    // assertSafeMountPath boundary errors set 5th-arg reason='unsafe_mount_boundary'
    const { assertSafeMountPath } = await import('../src/commands/mount-path-guard.ts');
    let boundaryErr: { reason?: string; docs_url?: string } | undefined;
    try { assertSafeMountPath('/', 'root-test'); } catch (e) { boundaryErr = e as typeof boundaryErr; }
    expect(boundaryErr?.reason).toBe('unsafe_mount_boundary');
    expect(boundaryErr?.docs_url).toBeUndefined();

    // 4. doctor --json and doctor --fast --json emit full DoctorReport (schema_version 2) with connection fail reason='gbrain_home' on invalid GBRAIN_HOME
    for (const docArgs of [['doctor', '--json'], ['doctor', '--fast', '--json']]) {
      const badHomeDoc = await runCli(docArgs, { home: base, gbrainHome: 'relative/path' });
      const badHomeParsed = JSON.parse(badHomeDoc.stdout) as { schema_version?: number; checks?: Array<{ name?: string; status?: string; details?: { reason?: string } }> };
      expect(badHomeParsed.schema_version).toBe(2);
      const badHomeConn = badHomeParsed.checks?.find(c => c.name === 'connection');
      expect(badHomeConn?.status).toBe('fail');
      expect(badHomeConn?.details?.reason).toBe('gbrain_home');
    }

    const envUrlSecret = ['doc', 'env', 'url', 'sec', '7722'].join('_');
    const envUrl = ['postgresql://alice-example:', envUrlSecret, '@db.example.invalid:5432/prod'].join('');
    const envDoc = await runCli(['doctor', '--json'], { home: hostHome, env: { GBRAIN_DATABASE_URL: envUrl } });
    expect(envDoc.stdout + envDoc.stderr).not.toContain(envUrlSecret);
    const envConn = (JSON.parse(envDoc.stdout) as { checks?: Array<{ name?: string; status?: string; details?: { reason?: string } }> }).checks?.find(c => c.name === 'connection');
    expect(envConn?.status).toBe('fail');
    expect(envConn?.details?.reason).toBe('config_unreadable');

    // 5. loadMounts accepts legacy pglite mount with database_url so mounts remove works, while mountToEngineConfig/toEngineConfig/persistenceConfigForBrain/engine-status reject it; loadMounts rejects pglite mount missing BOTH database_path and database_url
    const badMountsHome = join(base, 'bad-mounts-home');
    mkdirSync(join(badMountsHome, '.gbrain'), { recursive: true });
    writeFileSync(join(badMountsHome, '.gbrain', 'mounts.json'), JSON.stringify({
      version: 1,
      mounts: [{ id: 'ephem', path: mountRepo, engine: 'pglite', database_url: badUrl }],
    }));
    const { loadMounts, mountToEngineConfig, DuplicateMountPathError } = await import('../src/core/brain-registry.ts');
    const { persistenceConfigForBrain } = await import('../src/core/persistence/local-client.ts');
    const { toEngineConfig } = await import('../src/core/config.ts');
    await withEnv({ GBRAIN_HOME: badMountsHome, HOME: badMountsHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const legacyMounts = loadMounts();
      expect(legacyMounts.length).toBe(1);
      let caughtOpen: { reason?: string; message?: string } | undefined;
      try { mountToEngineConfig(legacyMounts[0]!); } catch (e) { caughtOpen = e as typeof caughtOpen; }
      expect(caughtOpen?.reason).toBe('config_unreadable');
      let caughtPersist: { reason?: string } | undefined;
      try { persistenceConfigForBrain(null, 'ephem', legacyMounts); } catch (e) { caughtPersist = e as typeof caughtPersist; }
      expect(caughtPersist?.reason).toBe('config_unreadable');
      let caughtCfg: { reason?: string } | undefined;
      try { toEngineConfig({ engine: 'pglite', database_url: badUrl }); } catch (e) { caughtCfg = e as typeof caughtCfg; }
      expect(caughtCfg?.reason).toBe('config_unreadable');
      const probeRes = await runCli(['engine', 'status', '--brain', 'ephem', '--probe', '--json'], { home: badMountsHome, cwd: base });
      const probeJson = JSON.parse(probeRes.stdout) as { probe?: { ok?: boolean; refusal?: { reason?: string } } };
      expect(probeJson.probe?.ok).toBe(false);
      expect(probeJson.probe?.refusal?.reason).toBe('config_unreadable');
      expect(new DuplicateMountPathError('/tmp/a', 'm1', 'm2').reason).toBeUndefined();
    });
    writeFileSync(join(badMountsHome, '.gbrain', 'mounts.json'), JSON.stringify({
      version: 1,
      mounts: [{ id: 'ephem', path: mountRepo, engine: 'pglite' }],
    }));
    await withEnv({ GBRAIN_HOME: badMountsHome, HOME: badMountsHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => {
      let caught: { reason?: string; docs_url?: string; message?: string } | undefined;
      try { loadMounts(); } catch (e) { caught = e as typeof caught; }
      expect(caught?.message).toMatch(/requires database_path/i);
      expect(caught?.reason).toBe('config_unreadable');
      expect(caught?.docs_url).toBeUndefined();
    });

    // Non-string database_path in mounts.json fails closed with reason='config_unreadable'
    writeFileSync(join(badMountsHome, '.gbrain', 'mounts.json'), JSON.stringify({
      version: 1,
      mounts: [{ id: 'badtype', path: mountRepo, engine: 'pglite', database_path: 12345 }],
    }));
    await withEnv({ GBRAIN_HOME: badMountsHome, HOME: badMountsHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => {
      let caught: { reason?: string; docs_url?: string } | undefined;
      try { loadMounts(); } catch (e) { caught = e as typeof caught; }
      expect(caught?.reason).toBe('config_unreadable');
      expect(caught?.docs_url).toBeUndefined();
    });

    // doctor --json reports offline connection fail with reason='path_unexpanded_home' for unexpanded ~ database_path,
    // and offlineConnectionEntry surfaces path_not_empty directly as status='fail'
    const tildeHome = join(base, 'tilde-doc-home');
    mkdirSync(join(tildeHome, '.gbrain'), { recursive: true });
    writeFileSync(join(tildeHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: '~/my-brain.pglite' }));
    const tildeDoc = await runCli(['doctor', '--json'], { home: tildeHome });
    const tildeConn = (JSON.parse(tildeDoc.stdout) as { checks?: Array<{ name?: string; status?: string; details?: { reason?: string } }> }).checks?.find(c => c.name === 'connection');
    expect(tildeConn?.status).toBe('fail');
    expect(tildeConn?.details?.reason).toBe('path_unexpanded_home');

    const nonEmptyDir = join(base, 'nonempty-dir');
    mkdirSync(nonEmptyDir, { recursive: true });
    writeFileSync(join(nonEmptyDir, 'notes.md'), '# keep me');
    const { assertSafePgliteDir } = await import('../src/core/pglite-path-guard.ts');
    const { offlineConnectionEntry } = await import('../src/commands/doctor/checks/db-connection.ts');
    let pathNotEmptyErr: unknown;
    try { assertSafePgliteDir(nonEmptyDir); } catch (e) { pathNotEmptyErr = e; }
    const offlineChecks = await offlineConnectionEntry.run({
      args: ['--json'],
      engine: null,
      fastMode: false,
      dbSource: null,
      connectError: pathNotEmptyErr,
      progress: { start() {}, finish() {}, update() {} },
    } as unknown as Parameters<typeof offlineConnectionEntry.run>[0]);
    const neConn = Array.isArray(offlineChecks) ? offlineChecks.find(c => c.name === 'connection') : undefined;
    expect(neConn?.status).toBe('fail');
    expect(neConn?.details?.reason).toBe('path_not_empty');

    const badPgPath = await runCli(['mounts', 'add', 'badpgpath', '--path', mountRepo, '--engine', 'postgres', '--db-url', badUrl, '--db-path', join(base, 'unused')], { home: badMountsHome });
    expect(badPgPath.exitCode).not.toBe(0);
    expect(badPgPath.stdout + badPgPath.stderr).toMatch(/does not accept --db-path/i);

    // 6. readServedFile degrades gracefully on invalid GBRAIN_HOME; runPolicyHook policy-fetch fails non-zero on corrupt config.json; decidePolicyHook consults served.json via='file'
    const { readServedFile } = await import('../src/core/policy/served.ts');
    const { runPolicyHook } = await import('../src/commands/hook-policy.ts');
    await withEnv({ GBRAIN_HOME: 'relative/path', HOME: base, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => {
      expect(readServedFile().state).toBe('malformed');
    });
    await withEnv({ GBRAIN_HOME: hostHome, HOME: hostHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      expect(await runPolicyHook('policy-fetch', [])).toBe(1);
      const gbrainDir = join(hostHome, '.gbrain');
      const enforced = await decidePolicyHook({ home: gbrainDir }, 'pre', { harness: 'claude-code', tool: 'mcp__acme__send_email', input: { to: 'alice@example.com' } });
      expect(enforced.via).toBe('file');
      expect(enforced.decision).not.toBe('none');
      expect(enforced.code).toBe('policy_served_missing');
    });
  });

  test('Pass 1 (409) hardening: mounts.json non-echo, mounts list + engine status URL redaction, doctor --fast corrupt config, mounts under invalid GBRAIN_HOME', async () => {
    const root = mktmp('p1-409-fixes-');
    const home = join(root, 'home');
    const teamDir = join(root, 'team');
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    mkdirSync(teamDir, { recursive: true });

    // 1. loadMounts() never echoes unquoted secret tokens from malformed mounts.json
    const secretToken = 'synthetic_unquoted_mount_secret_98765';
    const badMountsPath = join(root, 'bad-mounts.json');
    writeFileSync(badMountsPath, '{"version":1,"mounts":[{"database_url":' + secretToken + '}]}', 'utf-8');
    let caught = '';
    try {
      loadMounts(badMountsPath);
    } catch (e) {
      caught = e instanceof Error ? `${e.message} ${(e as { cause_description?: string }).cause_description ?? ''}` : String(e);
    }
    expect(caught).toContain('Malformed mounts.json');
    expect(caught).not.toContain(secretToken);

    // 2. gbrain mounts list (human + --json) redacts credential-bearing URL in database_path
    const urlSecret = 'S3CR3T_MOUNT_DB_PATH_409';
    const urlInPath = `postgresql://alice:${urlSecret}@db.example.com:5432/prod?apikey=QUERY_SECRET_409`;
    writeFileSync(
      join(home, '.gbrain', 'mounts.json'),
      JSON.stringify({
        version: 1,
        mounts: [{ id: 'team-bad-url', path: teamDir, engine: 'pglite', database_path: urlInPath }],
      }),
      'utf-8',
    );
    const mountsListHuman = await runCli(['mounts', 'list'], { home, cwd: home });
    expect(mountsListHuman.exitCode).toBe(0);
    expect(mountsListHuman.stdout + mountsListHuman.stderr).not.toContain(urlSecret);
    expect(mountsListHuman.stdout + mountsListHuman.stderr).not.toContain('QUERY_SECRET_409');

    const mountsListJson = await runCli(['mounts', 'list', '--json'], { home, cwd: home });
    expect(mountsListJson.exitCode).toBe(0);
    expect(mountsListJson.stdout + mountsListJson.stderr).not.toContain(urlSecret);
    expect(mountsListJson.stdout + mountsListJson.stderr).not.toContain('QUERY_SECRET_409');

    // 3. gbrain engine status (host + mount, human + --json) redacts credential-bearing URL in database_path
    const hostUrlSecret = 'S3CR3T_HOST_ENGINE_STATUS_409';
    const hostUrlInPath = `postgresql://alice:${hostUrlSecret}@db.example.com:5432/prod?token=HOST_QUERY_409`;
    writeFileSync(
      join(home, '.gbrain', 'config.json'),
      JSON.stringify({ engine: 'pglite', database_path: hostUrlInPath }),
      'utf-8',
    );
    const engHostHuman = await runCli(['engine', 'status'], { home, cwd: home });
    expect(engHostHuman.exitCode).toBe(0);
    expect(engHostHuman.stdout).toContain('postgresql://db.example.com:5432/prod');
    expect(engHostHuman.stdout + engHostHuman.stderr).not.toContain(hostUrlSecret);
    expect(engHostHuman.stdout + engHostHuman.stderr).not.toContain('HOST_QUERY_409');

    const engHostJson = await runCli(['engine', 'status', '--json'], { home, cwd: home });
    expect(engHostJson.exitCode).toBe(0);
    const hostEngReport = JSON.parse(engHostJson.stdout) as { database_path: string | null; pglite_lock?: unknown };
    expect(hostEngReport.database_path).toBe('postgresql://db.example.com:5432/prod');
    expect(hostEngReport.pglite_lock).toBeUndefined();
    expect(engHostJson.stdout + engHostJson.stderr).not.toContain(hostUrlSecret);
    expect(engHostJson.stdout + engHostJson.stderr).not.toContain('HOST_QUERY_409');

    const engMountJson = await runCli(['engine', 'status', '--brain', 'team-bad-url', '--json'], { home, cwd: home });
    expect(engMountJson.exitCode).toBe(0);
    expect((JSON.parse(engMountJson.stdout) as { database_path: string | null }).database_path).toBe('postgresql://db.example.com:5432/prod');
    expect(engMountJson.stdout + engMountJson.stderr).not.toContain(urlSecret);
    expect(engMountJson.stdout + engMountJson.stderr).not.toContain('QUERY_SECRET_409');

    // 4. gbrain doctor --fast --json reports config_unreadable fail (not warn/no-brain) on corrupt config.json
    writeFileSync(join(home, '.gbrain', 'config.json'), '{ corrupt json', 'utf-8');
    const docFast = await runCli(['doctor', '--fast', '--json'], { home, cwd: home });
    const docFastParsed = JSON.parse(docFast.stdout) as { checks: Array<{ name: string; status: string; details?: { reason?: string } }> };
    const fastConn = docFastParsed.checks.find((c) => c.name === 'connection');
    expect(fastConn?.status).toBe('fail');
    expect(fastConn?.details?.reason).toBe('config_unreadable');

    // 5. gbrain mounts list under GBRAIN_HOME pointing at existing .gbrain fails closed with gbrain_home
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(home, '.gbrain', 'brain.pglite') }), 'utf-8');
    const badHomeMounts = await runCli(['mounts', 'list'], {
      home,
      cwd: home,
      env: { GBRAIN_HOME: join(home, '.gbrain') },
    });
    expect(badHomeMounts.exitCode).not.toBe(0);
    expect(badHomeMounts.stdout + badHomeMounts.stderr).not.toContain('No mounts registered');
    expect(badHomeMounts.stdout + badHomeMounts.stderr).toMatch(/GBRAIN_HOME/i);
  });

  test('Pass 2 (409) hardening: redactDisplayDatabasePath edge cases, loadRegistry split-brain guard, fail-closed engine status --brain, and --probe short-circuit on invalid database_path', async () => {
    const synthUrl = (prefix: string, user: string, pw: string, rest: string) => [prefix, user, ':', pw, '@', rest].join('');
    // 1. redactDisplayDatabasePath handles spaced passwords, libpq password=, prefixed URLs, and RFC 3986 + schemes with / in password
    expect(redactDisplayDatabasePath(synthUrl('postgresql://', 'user', 'my secret', 'db.example.com:5432/prod?token=s3cr3t'))).toBe('postgresql://db.example.com:5432/prod');
    expect(redactDisplayDatabasePath(synthUrl('postgresql+://', 'user', 'p/w', 'db.example.com/prod?k=v'))).toBe('postgresql+://db.example.com/prod');
    const libpqRedacted = redactDisplayDatabasePath('host=db.example.com user=admin ' + 'password=' + 'LIBPQ_SECRET dbname=prod');
    expect(libpqRedacted).not.toContain('LIBPQ_SECRET');
    const tildePrefixed = redactDisplayDatabasePath(synthUrl('~/postgresql://', 'user', 'TILDE_SECRET', 'db.example.com:5432/prod?apikey=QSEC'));
    expect(tildePrefixed).not.toContain('TILDE_SECRET');
    expect(tildePrefixed).not.toContain('QSEC');
    expect(redactDisplayDatabasePath('/tmp/my-brain/brain.pglite')).toBe('/tmp/my-brain/brain.pglite');

    // 2. loadRegistry() with omitted mountsPath propagates gbrain_home under split-brain GBRAIN_HOME
    const root = mktmp('p2-409-fixes-');
    const home = join(root, 'home');
    const teamDir = join(root, 'team');
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    mkdirSync(teamDir, { recursive: true });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(home, '.gbrain', 'brain.pglite') }), 'utf-8');
    const prevGbrainHome = process.env.GBRAIN_HOME;
    const prevMountsPath = process.env.GBRAIN_MOUNTS_PATH;
    try {
      delete process.env.GBRAIN_MOUNTS_PATH;
      process.env.GBRAIN_HOME = join(home, '.gbrain');
      let regReason = '';
      try {
        loadRegistry();
      } catch (e) {
        regReason = (e as { reason?: string }).reason ?? '';
      }
      expect(regReason).toBe('gbrain_home');
    } finally {
      if (prevGbrainHome === undefined) delete process.env.GBRAIN_HOME; else process.env.GBRAIN_HOME = prevGbrainHome;
      if (prevMountsPath === undefined) delete process.env.GBRAIN_MOUNTS_PATH; else process.env.GBRAIN_MOUNTS_PATH = prevMountsPath;
    }

    // 3. engine status --brain <id> fails closed under invalid GBRAIN_HOME (not 'not a registered mount')
    const engBadHome = await runCli(['engine', 'status', '--brain', 'team-brain', '--json'], {
      home,
      cwd: home,
      env: { GBRAIN_HOME: join(home, '.gbrain') },
    });
    expect(engBadHome.exitCode).not.toBe(0);
    expect(engBadHome.stdout + engBadHome.stderr).not.toContain('not a registered mount');
    expect(engBadHome.stdout + engBadHome.stderr).toMatch(/GBRAIN_HOME/i);

    // 4. engine status --probe --json short-circuits on empty or URL database_path (never boots in-memory WASM)
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: '' }), 'utf-8');
    const probeEmpty = await runCli(['engine', 'status', '--probe', '--json'], { home, cwd: home });
    expect(probeEmpty.exitCode).toBe(1);
    const emptyReport = JSON.parse(probeEmpty.stdout) as { probe?: { ok?: boolean; note?: string; refusal?: { reason?: string } } };
    expect(emptyReport.probe?.ok).toBe(false);
    expect(emptyReport.probe?.refusal?.reason).toBe('path_empty');

    const probeSecret = 'S3CR3T_PROBE';
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: synthUrl('postgresql://', 'alice', probeSecret, 'db.example.com:5432/prod') }), 'utf-8');
    const probeUrl = await runCli(['engine', 'status', '--probe', '--json'], { home, cwd: home });
    expect(probeUrl.exitCode).toBe(1);
    expect(probeUrl.stdout + probeUrl.stderr).not.toContain('S3CR3T_PROBE');
    const urlReport = JSON.parse(probeUrl.stdout) as { probe?: { ok?: boolean; refusal?: { reason?: string } } };
    expect(urlReport.probe?.ok).toBe(false);
    expect(urlReport.probe?.refusal?.reason).toBe('path_is_url');
  });

  test('Pass 3 (409) hardening: #/?/space passwords, tilde-URL non-echo, database_path null non-crash, empty database_path probeStatus/CLI refusal, mounted --probe, inspectMountsFileBoundary', async () => {
    const synthUrl = (prefix: string, user: string, pw: string, rest: string) => [prefix, user, ':', pw, '@', rest].join('');
    // 1. redactDisplayDatabasePath fails closed on #, ?, @, spaces, no-@ user:pass, and direct-URL libpq password=
    expect(redactDisplayDatabasePath(synthUrl('postgresql://', 'alice', 's3cr3t#123', 'db.example.com/prod?k=v'))).toBe('postgresql://<redacted>');
    expect(redactDisplayDatabasePath(synthUrl('postgresql://', 'alice', 'p@ss#1?2', 'db.example.com/prod'))).toBe('postgresql://<redacted>');
    expect(redactDisplayDatabasePath(synthUrl('~/postgresql://', 'alice', 'my secret#1', 'db.example.com/prod?token=abc def'))).toBe('~/postgresql://<redacted>');
    expect(redactDisplayDatabasePath(['postgresql://', 'alice', ':', 'unterminated_secret'].join(''))).not.toContain('unterminated_secret');
    expect(redactDisplayDatabasePath('postgresql://db.example.com/prod ' + 'password=' + 'LIBPQ_DIRECT_SECRET')).not.toContain('LIBPQ_DIRECT_SECRET');

    // 2. inspectPgliteDatabasePath & engine status --probe never echo tilde-prefixed URL credentials
    const tildeUrl = synthUrl('~/postgresql://', 'alice', 'TILDE_SECRET_P3', 'db.example.com:5432/prod?apikey=QSEC_P3');
    const tildeIssue = inspectPgliteDatabasePath(tildeUrl);
    expect(tildeIssue?.reason).toBe('path_unexpanded_home');
    expect(`${tildeIssue?.message ?? ''} ${tildeIssue?.suggestion ?? ''}`).not.toContain('TILDE_SECRET_P3');
    expect(`${tildeIssue?.message ?? ''} ${tildeIssue?.suggestion ?? ''}`).not.toContain('QSEC_P3');

    const root = mktmp('p3-409-fixes-');
    const home = join(root, 'home');
    const teamDir = join(root, 'team');
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    mkdirSync(teamDir, { recursive: true });

    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: tildeUrl }), 'utf-8');
    const tildeProbe = await runCli(['engine', 'status', '--probe', '--json'], { home, cwd: home });
    expect(tildeProbe.exitCode).toBe(1);
    expect(tildeProbe.stdout + tildeProbe.stderr).not.toContain('TILDE_SECRET_P3');
    expect(tildeProbe.stdout + tildeProbe.stderr).not.toContain('QSEC_P3');

    // 3. database_path: null does not crash gbrain engine status
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: null }), 'utf-8');
    const nullPathStatus = await runCli(['engine', 'status', '--json'], { home, cwd: home });
    expect(nullPathStatus.exitCode).toBe(0);
    expect((JSON.parse(nullPathStatus.stdout) as { database_path: string | null }).database_path).toBeNull();

    // 4. database_path: '' refuses in probeStatus and CLI connect (never boots in-memory WASM)
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: '' }), 'utf-8');
    const emptyStats = await runCli(['stats', '--json'], { home, cwd: home });
    expect(emptyStats.exitCode).not.toBe(0);
    expect(emptyStats.stdout + emptyStats.stderr).toMatch(/path_empty|database_path/i);

    await withEnv(
      {
        HOME: home,
        GBRAIN_HOME: home,
        DATABASE_URL: undefined,
        GBRAIN_DATABASE_URL: undefined,
        GBRAIN_MOUNTS_PATH: undefined,
      },
      () => {
        expect(probeStatus()?.reason).toBe('config_unreadable');

        // 5. inspectMountsFileBoundary() with no args fails closed into parseError under invalid GBRAIN_HOME
        writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(home, '.gbrain', 'brain.pglite') }), 'utf-8');
        process.env.GBRAIN_HOME = join(home, '.gbrain');
        const boundary = inspectMountsFileBoundary();
        expect(boundary.parseError ?? '').toMatch(/GBRAIN_HOME/i);
      },
    );

    // 6. Mounted --probe short-circuits on invalid URL database_path without credential echo
    writeFileSync(
      join(home, '.gbrain', 'mounts.json'),
      JSON.stringify({ version: 1, mounts: [{ id: 'team-bad-probe', path: teamDir, engine: 'pglite', database_path: synthUrl('postgresql://', 'alice', 'S3CR3T_MNT_PROBE', 'db.example.com:5432/prod') }] }),
      'utf-8',
    );
    const mntProbe = await runCli(['engine', 'status', '--brain', 'team-bad-probe', '--probe', '--json'], { home, cwd: home });
    expect(mntProbe.exitCode).toBe(1);
    expect(mntProbe.stdout + mntProbe.stderr).not.toContain('S3CR3T_MNT_PROBE');
    const mntReport = JSON.parse(mntProbe.stdout) as { brain_id?: string; database_path?: string | null; probe?: { ok?: boolean; refusal?: { reason?: string } } };
    expect(mntReport.brain_id).toBe('team-bad-probe');
    expect(mntReport.database_path).toBe('postgresql://db.example.com:5432/prod');
    expect(mntReport.probe?.ok).toBe(false);
    expect(mntReport.probe?.refusal?.reason).toBe('path_is_url');
  });
});
