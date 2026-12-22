/**
 * Regression suite (Part 3 of 3) for the Mount/Init Privacy & Credential-Leak Safety Wave:
 *   Pass 5 p0 hardening (URL redaction, IPv6, mounted CLI/append/gateway/routing, dream & host
 *   persistence), live Postgres dual-engine verification, and Pass 3 leaf guards.
 *
 * Dual-engine: runs PGLite tests unconditionally and live Postgres tests when DATABASE_URL is set.
 * Registered in test/postgres-unit-arms.txt and scripts/serial-files.tsv.
 */
import { describe, expect, afterEach } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { redactDisplayDatabasePath } from '../src/core/url-redact.ts';
import { inspectPgliteDatabasePath } from '../src/core/pglite-path-guard.ts';
import { GBrainError } from '../src/core/types.ts';
import { probeStatus } from '../src/mcp/status-mode.ts';
import { configureGatewayIfUninitialized } from '../src/core/ai/gateway.ts';
import { cliRoutingProvider } from '../src/cli/fix-routing-provider.ts';
import { getCliOptions, setCliOptions } from '../src/core/cli-options.ts';
import { readHeartbeatTail } from '../src/core/context/hook-heartbeat.ts';
import { pushStatusFilesExist, readPushStatusForRoot, readPushStatuses } from '../src/core/workspace-push.ts';
import { withEnv } from './helpers/with-env.ts';
import {
  createTempDirFactory,
  runCli,
  test,
} from './helpers/mount-init-safety-wave.ts';

const { mktmp, cleanup } = createTempDirFactory();
afterEach(cleanup);

describe('Pass 5 hardening (p0 URL redaction, IPv6 non-port colons, mounted CLI/append/gateway/routing, dream & host persistence)', () => {
  test('Pass 1+2 (p0) hardening: fail-closed URL redaction, IPv6 non-port colons, mounted CLI/append/gateway/routing, dream fail-closed, and host persistence fail-closed', async () => {
    const qUrl = (prefix: string, hostPath: string, query: string) => [prefix, hostPath, '?', query].join('');
    const atJoin = (a: string, b: string) => [a, '@', b].join('');
    const synthUrl = (prefix: string, user: string, pw: string, rest: string) => [prefix, user, ':', pw, '@', rest].join('');

    // 1. Fail-closed redaction whenever '?' or '#' precedes '@' (never leaks userinfo, query, or fragment tokens)
    const queryAtUrl = qUrl('postgresql://', 'host/db', 'email=' + atJoin('a', 'b.example') + '&api_key=SUPERSECRET99');
    expect(redactDisplayDatabasePath(queryAtUrl)).toBe('postgresql://<redacted>');
    expect(redactDisplayDatabasePath(queryAtUrl)).not.toContain('SUPERSECRET99');
    const tildeQueryAt = '~/' + queryAtUrl;
    const tildeQueryIssue = inspectPgliteDatabasePath(tildeQueryAt);
    expect(`${tildeQueryIssue?.message ?? ''} ${tildeQueryIssue?.suggestion ?? ''}`).not.toContain('SUPERSECRET99');
    const ambigUrl = qUrl(['postgresql://', 'alice', ':', 'p#1', '@', 'db.example.com/prod'].join(''), '', 'email=' + atJoin('a', 'b.example') + '&api_key=SECRET');
    expect(redactDisplayDatabasePath(ambigUrl)).toBe('postgresql://<redacted>');
    expect(redactDisplayDatabasePath('postgresql://host#frag' + '@' + 'secret_token_not_host')).toBe('postgresql://<redacted>');
    // Pass 2 adversarial cases: credentialed fragment @, numeric pw before ?, token-only before #, path with =/space + #...@, pw? + #...@, IPv6 non-port
    const credFragAt = synthUrl('postgresql://', 'alice', 'pass', 'host/db#bearer') + '@' + 'tok_1234567890abcdef';
    expect(redactDisplayDatabasePath(credFragAt)).toBe('postgresql://<redacted>');
    const numPwQ = ['postgresql://', 'postgres', ':', '123456?abc', '@', 'db.example.com:5432/prod'].join('');
    expect(redactDisplayDatabasePath(numPwQ)).toBe('postgresql://<redacted>');
    expect(redactDisplayDatabasePath(numPwQ)).not.toContain('123456');
    const tokOnlyHash = ['https://', 'tok_SECRETTOKEN#1', '@', 'example.com/org/repo'].join('');
    expect(redactDisplayDatabasePath(tokOnlyHash)).toBe('https://<redacted>');
    expect(redactDisplayDatabasePath(tokOnlyHash)).not.toContain('SECRETTOKEN');
    const eqPathFrag = 'postgresql://host/a=b#bearer' + '@' + 'tok_1234567890abcdef';
    expect(redactDisplayDatabasePath(eqPathFrag)).toBe('postgresql://<redacted>');
    const spPathFrag = 'postgresql://host/my db#bearer' + '@' + 'tok_1234567890abcdef';
    expect(redactDisplayDatabasePath(spPathFrag)).toBe('postgresql://<redacted>');
    const pwQAndFrag = ['postgresql://', 'alice', ':', 'p?ss', '@', 'host/db#bearer', '@', 'tok_1234567890abcdef'].join('');
    expect(redactDisplayDatabasePath(pwQAndFrag)).toBe('postgresql://<redacted>');
    // IPv6 bracketed authority: valid numeric port preserved, non-port suffix or unclosed bracket redacted
    expect(redactDisplayDatabasePath('postgresql://[::1]:5432/db')).toBe('postgresql://[::1]:5432/db');
    expect(redactDisplayDatabasePath('postgresql://[::1]:SECRET_PASS/db')).toBe('postgresql://<redacted>');
    expect(redactDisplayDatabasePath('postgresql://[user:SECRET_PASS/db')).toBe('postgresql://<redacted>');

    // 2. Healthy PGLite mount commands (waiting, loops, projections, whoknows, append, doctor) + gateway + cliRoutingProvider succeed when host config.json is malformed
    const root = mktmp('p1-p0-mounted-');
    const home = join(root, 'home');
    const teamDir = join(root, 'team');
    const teamDb = join(root, 'team-db');
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    mkdirSync(teamDir, { recursive: true });

    const initTeam = await runCli(['init', '--pglite', '--path', teamDb, '--no-embedding'], { home, cwd: home });
    expect(initTeam.exitCode).toBe(0);
    const addMount = await runCli(['mounts', 'add', 'team', '--path', teamDir, '--engine', 'pglite', '--db-path', teamDb], { home, cwd: home });
    expect(addMount.exitCode).toBe(0);

    // Corrupt host config.json AFTER mount is registered
    writeFileSync(join(home, '.gbrain', 'config.json'), '{ malformed host config', 'utf-8');

    const waitingRes = await runCli(['--brain', 'team', 'waiting', '--json'], { home, cwd: home });
    expect(waitingRes.exitCode).toBe(0);
    const loopsRes = await runCli(['--brain', 'team', 'loops', 'list', '--json'], { home, cwd: home });
    expect(loopsRes.exitCode).toBe(0);
    const projRes = await runCli(['--brain', 'team', 'projections', 'drain', '--json'], { home, cwd: home });
    expect(projRes.exitCode).toBe(0);
    const whoknowsRes = await runCli(['--brain', 'team', 'whoknows', 'test', '--json'], { home, cwd: home });
    expect(whoknowsRes.exitCode).toBe(0);
    const bodyFile = join(root, 'probe-p2.md');
    writeFileSync(bodyFile, '# Probe\n\nhello mount\n', 'utf-8');
    const putFileRes = await runCli(['--brain', 'team', 'put', 'notes/probe-p2', '--file', bodyFile, '--json'], { home, cwd: home });
    expect(putFileRes.exitCode).toBe(0);
    const appendRes = await runCli(['--brain', 'team', 'append', 'notes/probe-p2', '--file', bodyFile, '--json'], { home, cwd: home });
    expect(appendRes.exitCode).toBe(0);
    const docMount = await runCli(['--brain', 'team', 'doctor', '--json'], { home, cwd: home });
    const docParsed = JSON.parse(docMount.stdout) as { checks: Array<{ name: string; status: string; details?: { reason?: string } }> };
    const connCheck = docParsed.checks.find((c) => c.name === 'connection');
    expect(connCheck?.status).toBe('ok');
    expect(connCheck?.details?.reason).not.toBe('config_unreadable');
    const cfgShowMount = await runCli(['--brain', 'team', 'config', 'show'], { home, cwd: home });
    expect(cfgShowMount.exitCode).toBe(0);
    expect(cfgShowMount.stdout).toContain('engine: pglite');
    const cfgGetMount = await runCli(['--brain', 'team', 'config', 'get', 'embedding_disabled'], { home, cwd: home });
    expect(cfgGetMount.stdout + cfgGetMount.stderr).not.toMatch(/Malformed gbrain config\.json/i);

    // Direct gateway + cliRoutingProvider under corrupt host config.json
    await withEnv(
      {
        HOME: home,
        GBRAIN_HOME: home,
        DATABASE_URL: undefined,
        GBRAIN_DATABASE_URL: undefined,
        GBRAIN_MOUNTS_PATH: undefined,
      },
      () => {
        expect(() => configureGatewayIfUninitialized()).not.toThrow();
        const prevOpts = getCliOptions();
        setCliOptions({ ...prevOpts, brain: 'team' });
        try {
          const routing = cliRoutingProvider(() => 'doctor', ['--brain', 'team', 'doctor', '--json'])();
          expect(routing?.brain).toBe('team');
        } finally {
          setCliOptions(prevOpts);
        }
      },
    );

    // 3. dream fails closed (exit != 0) on corrupt host config.json AND on unreachable mounted DB
    const dreamHostCorrupt = await runCli(['dream', '--json'], { home, cwd: home });
    expect(dreamHostCorrupt.exitCode).not.toBe(0);
    // Register a mount with an invalid/unreachable DB path
    const brokenDir = join(root, 'broken-team');
    mkdirSync(brokenDir, { recursive: true });
    writeFileSync(
      join(home, '.gbrain', 'mounts.json'),
      JSON.stringify({
        version: 1,
        mounts: [
          { id: 'team', path: teamDir, engine: 'pglite', database_path: teamDb },
          { id: 'broken-mount', path: brokenDir, engine: 'pglite', database_path: '' },
        ],
      }),
      'utf-8',
    );
    const dreamMountUnreachable = await runCli(['--brain', 'broken-mount', 'dream', '--json'], { home, cwd: home });
    expect(dreamMountUnreachable.exitCode).not.toBe(0);

    // 4. --brain host persistence administration fails closed on corrupt host config.json (does not mask as unconfigured)
    const projHostCorrupt = await runCli(['--brain', 'host', 'projections', 'drain', '--json'], { home, cwd: home });
    expect(projHostCorrupt.exitCode).not.toBe(0);
    expect(projHostCorrupt.stdout + projHostCorrupt.stderr).toMatch(/config|JSON|malformed/i);

    // 5. mounts add/list redactUrl never leaks #/? passwords or sslpassword= query params; db-repair redacts mount database_path
    const cleanRoot = mktmp('clean-p1-rt-');
    const cleanHome = join(cleanRoot, 'home');
    const pgMountDir = join(cleanRoot, 'pgmount');
    mkdirSync(join(cleanHome, '.gbrain'), { recursive: true });
    mkdirSync(pgMountDir, { recursive: true });
    const hashPwUrl = synthUrl('postgresql://', 'dave', 'DAVE#SECRET_666', 'db.example.com:5432/pgdb');
    const addPgHash = await runCli(['mounts', 'add', 'pghash', '--path', pgMountDir, '--engine', 'postgres', '--db-url', hashPwUrl], { home: cleanHome, cwd: cleanHome });
    expect(addPgHash.exitCode).toBe(0);
    expect(addPgHash.stdout + addPgHash.stderr).not.toContain('DAVE#SECRET_666');
    const listPgHash = await runCli(['mounts', 'list', '--json'], { home: cleanHome, cwd: cleanHome });
    expect(listPgHash.exitCode).toBe(0);
    expect(listPgHash.stdout).not.toContain('DAVE#SECRET_666');

    const sslQueryDir = join(cleanRoot, 'pgssl');
    mkdirSync(sslQueryDir, { recursive: true });
    const sslQueryUrl = [synthUrl('postgresql://', 'dave', 'PW_999', 'db.example.com:5432/pgdb'), '?sslpassword=QUERY_SECRET_777&sslmode=require'].join('');
    const addSslQ = await runCli(['mounts', 'add', 'pgssl', '--path', sslQueryDir, '--engine', 'postgres', '--db-url', sslQueryUrl], { home: cleanHome, cwd: cleanHome });
    expect(addSslQ.exitCode).toBe(0);
    expect(addSslQ.stdout + addSslQ.stderr).not.toContain('QUERY_SECRET_777');
    expect(addSslQ.stdout + addSslQ.stderr).not.toContain('PW_999');

    const urlDbPathDir = join(cleanRoot, 'url-pglite');
    mkdirSync(urlDbPathDir, { recursive: true });
    writeFileSync(
      join(cleanHome, '.gbrain', 'mounts.json'),
      JSON.stringify({
        version: 1,
        mounts: [
          { id: 'team-url-db', path: urlDbPathDir, engine: 'pglite', database_path: synthUrl('postgresql://', 'alice', 'TOP_SECRET_999', 'db.example.com:5432/teamdb') },
        ],
      }),
      'utf-8',
    );
    const dbRepairRes = await runCli(['db-repair', '--brain', 'team-url-db', '--json'], { home: cleanHome, cwd: cleanHome });
    expect(dbRepairRes.exitCode).not.toBe(0);
    expect(dbRepairRes.stdout + dbRepairRes.stderr).not.toContain('TOP_SECRET_999');

    // 6. GBRAIN_HOME pointing at existing .gbrain creates zero nested .gbrain/.gbrain/audit or agent-contract directories on doctor --fast
    const splitRoot = mktmp('clean-p1-split-');
    const splitDot = join(splitRoot, '.gbrain');
    mkdirSync(splitDot, { recursive: true });
    writeFileSync(join(splitDot, 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(splitDot, 'brain.pglite') }), 'utf-8');
    const splitDoc = await runCli(['doctor', '--fast', '--json'], { home: splitRoot, gbrainHome: splitDot, cwd: splitRoot });
    expect(splitDoc.exitCode).not.toBe(0);
    expect(existsSync(join(splitDot, '.gbrain'))).toBe(false);

    // 7. Malformed mounts.json with missing host brain dir reports malformed mounts.json (not host brain_missing) in doctor and fails closed in dream
    const mOnlyRoot = mktmp('clean-p1-monly-');
    const mOnlyHome = join(mOnlyRoot, 'home');
    mkdirSync(join(mOnlyHome, '.gbrain'), { recursive: true });
    writeFileSync(join(mOnlyHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(mOnlyRoot, 'missing-host-db') }), 'utf-8');
    writeFileSync(join(mOnlyHome, '.gbrain', 'mounts.json'), '{ malformed mounts', 'utf-8');
    const mOnlyDoc = await runCli(['doctor', '--json'], { home: mOnlyHome, cwd: mOnlyHome });
    const mOnlyParsed = JSON.parse(mOnlyDoc.stdout) as { code?: string; checks?: Array<{ name: string; status: string; message?: string }> };
    expect(mOnlyParsed.code).not.toBe('brain_missing');
    const mOnlyConn = mOnlyParsed.checks?.find((c) => c.name === 'connection');
    expect(mOnlyConn?.status).toBe('fail');
    expect(mOnlyConn?.message ?? '').toMatch(/mounts\.json|malformed|JSON/i);
    rmSync(join(mOnlyHome, '.gbrain', 'config.json'));
    const mOnlyDream = await runCli(['dream', '--json'], { home: mOnlyHome, cwd: mOnlyHome });
    expect(mOnlyDream.exitCode).not.toBe(0);

    // 8. Pass 2 regressions: mounts redactUrl slash/backslash/libpq passwords, db-repair mount.database_url redaction,
    //    readHeartbeatTail + workspace-push read-only safety under split-brain/relative GBRAIN_HOME
    const slashDir = join(cleanRoot, 'pgslash');
    mkdirSync(slashDir, { recursive: true });
    const slashUrl = synthUrl('postgresql://', 'dave', '1234/SECRET_SLASH', 'db.example.com:5432/pgdb');
    const addSlash = await runCli(['mounts', 'add', 'pgslash', '--path', slashDir, '--engine', 'postgres', '--db-url', slashUrl], { home: cleanHome, cwd: cleanHome });
    expect(addSlash.exitCode).toBe(0);
    expect(addSlash.stdout + addSlash.stderr).not.toContain('SECRET_SLASH');
    const listSlash = await runCli(['mounts', 'list', '--json'], { home: cleanHome, cwd: cleanHome });
    expect(listSlash.stdout).not.toContain('SECRET_SLASH');

    const bslashDir = join(cleanRoot, 'pgbslash');
    mkdirSync(bslashDir, { recursive: true });
    const bslashUrl = synthUrl('postgresql://', 'dave', '5432\\SECRET_BSLASH', 'db.example.com:5432/pgdb');
    const addBslash = await runCli(['mounts', 'add', 'pgbslash', '--path', bslashDir, '--engine', 'postgres', '--db-url', bslashUrl], { home: cleanHome, cwd: cleanHome });
    expect(addBslash.exitCode).toBe(0);
    expect(addBslash.stdout + addBslash.stderr).not.toContain('SECRET_BSLASH');

    const pgUrlMountDir = join(cleanRoot, 'pg-url-repair');
    mkdirSync(pgUrlMountDir, { recursive: true });
    const pgUrlWithSecrets = [synthUrl('postgresql://', 'dave', '1234/SECRET_PW_DBR', 'db.example.com:5432/pgdb'), '?token=TOP_SECRET_TOK#FRAG_SECRET'].join('');
    writeFileSync(
      join(cleanHome, '.gbrain', 'mounts.json'),
      JSON.stringify({ version: 1, mounts: [{ id: 'pg-url-dbr', path: pgUrlMountDir, engine: 'postgres', database_url: pgUrlWithSecrets }] }),
      'utf-8',
    );
    const dbRepairPg = await runCli(['db-repair', '--brain', 'pg-url-dbr', '--json'], { home: cleanHome, cwd: cleanHome });
    expect(dbRepairPg.exitCode).not.toBe(0);
    expect(dbRepairPg.stdout + dbRepairPg.stderr).not.toContain('SECRET_PW_DBR');
    expect(dbRepairPg.stdout + dbRepairPg.stderr).not.toContain('TOP_SECRET_TOK');
    expect(dbRepairPg.stdout + dbRepairPg.stderr).not.toContain('FRAG_SECRET');

    await withEnv({ HOME: splitRoot, GBRAIN_HOME: splitDot, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      expect(await readHeartbeatTail(10)).toEqual([]);
      expect(existsSync(join(splitDot, '.gbrain'))).toBe(false);
      expect(readPushStatusForRoot(splitRoot)).toBeNull();
      expect(existsSync(join(splitDot, '.gbrain'))).toBe(false);
    });
    await withEnv({ HOME: splitRoot, GBRAIN_HOME: '~/.gbrain', DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => {
      expect(readPushStatuses()).toEqual([]);
      expect(pushStatusFilesExist()).toBe(false);
    });

    // 9. p0-v2 Pass 1 regressions: falsy non-string database_path (null/false/0) fails closed instead of booting in-memory,
    //    and mounted config show / config get succeed when host config.json is corrupt
    const falsyHome = join(cleanRoot, 'falsy-home');
    mkdirSync(join(falsyHome, '.gbrain'), { recursive: true });
    for (const badVal of [null, false, 0]) {
      writeFileSync(join(falsyHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: badVal }), 'utf-8');
      await withEnv({ HOME: falsyHome, GBRAIN_HOME: falsyHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => {
        expect(probeStatus()?.reason).toBe('config_unreadable');
      });
      const statsBad = await runCli(['stats', '--json'], { home: falsyHome, cwd: falsyHome });
      expect(statsBad.exitCode).not.toBe(0);
      expect(statsBad.stdout + statsBad.stderr).toMatch(/path_empty|database_path/i);
    }

    // 10. p0-v2 Pass 2 regressions: hostPgliteDataDir + BrainRegistry.initHostBrain refuse malformed/empty database_path,
    //     migrate --to pglite validates --path before pausing autopilot, and stdio serve config_unreadable stays status_only
    const { hostPgliteDataDir } = await import('../src/core/persistence/graduation-serve-guard.ts');
    const badUrlDb = synthUrl('postgresql://', 'bob', 'GRAD_SECRET_88', 'db.example.com:5432/gbrain');
    expect(hostPgliteDataDir({ engine: 'pglite', database_path: '' })).toBeNull();
    expect(hostPgliteDataDir({ engine: 'pglite', database_path: badUrlDb })).toBeNull();
    expect(hostPgliteDataDir({ engine: 'pglite', database_path: false as unknown as string })).toBeNull();
    expect(hostPgliteDataDir({ engine: 'pglite', database_path: '  /tmp/p2-trim-db  ' })).toBe('/tmp/p2-trim-db');
    const { toEngineConfig } = await import('../src/core/config.ts');
    expect(() => toEngineConfig({ engine: 'pglite', database_path: '' })).toThrow(/path_empty|database_path/i);

    writeFileSync(join(falsyHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: '' }), 'utf-8');
    await withEnv({ HOME: falsyHome, GBRAIN_HOME: falsyHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const { BrainRegistry } = await import('../src/core/brain-registry.ts');
      const reg = new BrainRegistry([]);
      await expect(reg.getBrain('host')).rejects.toThrow(/path_empty|database_path/i);
      await reg.disconnectAll();
    });

    for (const badArgs of [
      ['migrate', '--to', 'pglite', '--path'],
      ['migrate', '--to', 'pglite', '--path', ''],
      ['migrate', '--to', 'pglite', '--path', '--force'],
      ['migrate', '--to', 'pglite', '--path', badUrlDb],
    ]) {
      const migRes = await runCli(badArgs, { home: cleanHome, cwd: cleanHome });
      expect(migRes.exitCode).not.toBe(0);
      expect(migRes.stdout + migRes.stderr).not.toContain('GRAD_SECRET_88');
    }
    expect(existsSync(join(cleanHome, '.gbrain', 'autopilot-paused'))).toBe(false);

    // Stdio serve under config_unreadable enters status_only (never full surface) and responds cleanly
    const stdioProc = Bun.spawn([process.execPath, 'src/cli.ts', 'serve'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        HOME: falsyHome,
        GBRAIN_HOME: falsyHome,
        GBRAIN_NO_BANNER: '1',
        GBRAIN_SKIP_STARTUP_HOOKS: '1',
        DATABASE_URL: '',
        GBRAIN_DATABASE_URL: '',
      },
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const reqs = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    ].join('\n') + '\n';
    stdioProc.stdin.write(reqs);
    stdioProc.stdin.end();
    const stdioOut = await new Response(stdioProc.stdout).text();
    const stdioExit = await stdioProc.exited;
    expect(stdioExit).toBe(0);
    const toolsListLine = stdioOut.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
      try { return JSON.parse(l) as { id?: number; result?: { tools?: Array<{ name: string }> } }; } catch { return null; }
    }).find((msg) => msg?.id === 2);
    const toolNames = (toolsListLine?.result?.tools ?? []).map((t) => t.name);
    expect(toolNames).toEqual(['gbrain_status']);

    // 11. p0-v4 Pass 1 informational hardening: toEngineConfig carries GBrainError.reason, serveFailFast honors
    //     GBRAIN_SERVE_FAIL_FAST=true, engine status rejects non-string database_path without crashing, config set
    //     database_url recovers from URL database_path without leaking it, and stdio config_unreadable exits 75 on repair.
    let toEcErr: unknown = null;
    try { toEngineConfig({ engine: 'pglite', database_path: '' }); } catch (e) { toEcErr = e; }
    expect((toEcErr as { reason?: string } | null)?.reason).toBe('path_empty');

    const { serveFailFast } = await import('../src/commands/serve-status.ts');
    await withEnv({ GBRAIN_SERVE_FAIL_FAST: 'true' }, () => {
      expect(serveFailFast([])).toBe(true);
    });
    await withEnv({ GBRAIN_SERVE_FAIL_FAST: '0' }, () => {
      expect(serveFailFast(['--', '--fail-fast'])).toBe(false);
    });

    const numDbHome = join(cleanRoot, 'num-db-home');
    mkdirSync(join(numDbHome, '.gbrain'), { recursive: true });
    writeFileSync(join(numDbHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: 12345 }), 'utf-8');
    const engNumRes = await runCli(['engine', 'status', '--json'], { home: numDbHome, cwd: numDbHome });
    expect(engNumRes.exitCode).toBe(0);
    const engNumJson = JSON.parse(engNumRes.stdout) as { database_path?: string | null; pglite_lock?: unknown };
    expect(engNumJson.database_path).toBeNull();
    expect(engNumJson.pglite_lock).toBeUndefined();
    const engNumProbe = await runCli(['engine', 'status', '--probe', '--json'], { home: numDbHome, cwd: numDbHome });
    expect(engNumProbe.exitCode).toBe(1);
    const engNumProbeJson = JSON.parse(engNumProbe.stdout) as { probe?: { ok?: boolean; refusal?: { reason?: string } } };
    expect(engNumProbeJson.probe?.ok).toBe(false);
    expect(engNumProbeJson.probe?.refusal?.reason).toBe('path_empty');
    const docNumRes = await runCli(['doctor', '--json'], { home: numDbHome, cwd: numDbHome });
    const docNumJson = JSON.parse(docNumRes.stdout) as { checks?: Array<{ name: string; status: string; details?: { reason?: string } }> };
    const docNumDirCheck = docNumJson.checks?.find((c) => c.name === 'pglite_data_dir');
    expect(docNumDirCheck?.status).toBe('fail');
    expect(docNumDirCheck?.details?.reason).toBe('path_empty');
    const docAlertNumRes = await runCli(['doctor', '--alert', '--json'], { home: numDbHome, cwd: numDbHome });
    expect(docAlertNumRes.stdout + docAlertNumRes.stderr).not.toMatch(/ERR_INVALID_ARG_TYPE|internal_error/);
    const listNumRes = await runCli(['list', '--json'], { home: numDbHome, cwd: numDbHome });
    expect(listNumRes.exitCode).not.toBe(0);
    expect(listNumRes.stdout + listNumRes.stderr).not.toMatch(/ERR_INVALID_ARG_TYPE|internal_error/);

    const recUrlHome = join(cleanRoot, 'rec-url-home');
    mkdirSync(join(recUrlHome, '.gbrain'), { recursive: true });
    const longBrokenUrl = [synthUrl('postgresql://', 'bob', 'RECOVER_SECRET_42', 'db.example.com:5432/gbrain'), '/', 'a'.repeat(5000)].join('');
    writeFileSync(join(recUrlHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: longBrokenUrl }), 'utf-8');
    const recSetRes = await runCli(['config', 'set', 'database_url', synthUrl('postgresql://', 'bob', 'NEW_PW_99', 'db.example.com:5432/gbrain')], { home: recUrlHome, cwd: recUrlHome });
    expect(recSetRes.exitCode).toBe(0);
    expect(recSetRes.stdout + recSetRes.stderr).not.toContain('RECOVER_SECRET_42');
    expect(recSetRes.stdout + recSetRes.stderr).not.toContain('NEW_PW_99');
    writeFileSync(join(recUrlHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: '/dev/null/not-a-dir' }), 'utf-8');
    const recEnotdir = await runCli(['config', 'set', 'database_url', synthUrl('postgresql://', 'bob', 'NEW_PW_99', 'db.example.com:5432/gbrain')], { home: recUrlHome, cwd: recUrlHome });
    expect(recEnotdir.exitCode).toBe(0);

    // Stdio config_unreadable -> repair config.json -> gbrain_status re-probe -> exits 75 (GRADUATION_SERVE_EXIT)
    const relaunchHome = join(cleanRoot, 'relaunch-home');
    const relaunchDb = join(cleanRoot, 'relaunch-brain.pglite');
    mkdirSync(join(relaunchHome, '.gbrain'), { recursive: true });
    const initRelaunch = await runCli(['init', '--pglite', '--path', relaunchDb, '--no-embedding', '--non-interactive'], { home: relaunchHome, cwd: relaunchHome });
    expect(initRelaunch.exitCode).toBe(0);
    const goodCfgText = readFileSync(join(relaunchHome, '.gbrain', 'config.json'), 'utf-8');
    writeFileSync(join(relaunchHome, '.gbrain', 'config.json'), '{ malformed', 'utf-8');
    const relaunchProc = Bun.spawn([process.execPath, 'src/cli.ts', 'serve'], {
      cwd: process.cwd(),
      env: { ...process.env, HOME: relaunchHome, GBRAIN_HOME: relaunchHome, GBRAIN_NO_BANNER: '1', GBRAIN_SKIP_STARTUP_HOOKS: '1', DATABASE_URL: '', GBRAIN_DATABASE_URL: '' },
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    relaunchProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } }) + '\n');
    const rReader = relaunchProc.stdout.getReader();
    const rDec = new TextDecoder();
    let rBuf = '';
    const rDeadline = Date.now() + 15_000;
    while (!rBuf.includes('"id":1') && Date.now() < rDeadline) {
      const ch = await Promise.race([
        rReader.read(),
        new Promise<{ done: true; value: undefined }>((res) => setTimeout(() => res({ done: true, value: undefined }), 5000)),
      ]);
      if (ch.value) rBuf += rDec.decode(ch.value, { stream: true });
      if (ch.done) break;
    }
    rReader.releaseLock();
    writeFileSync(join(relaunchHome, '.gbrain', 'config.json'), goodCfgText, 'utf-8');
    let nextCallId = 2;
    const probeTimer = setInterval(() => {
      try {
        relaunchProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: nextCallId++, method: 'tools/call', params: { name: 'gbrain_status', arguments: {} } }) + '\n');
      } catch { /* exited */ }
    }, 1000);
    let relaunchExit = -1;
    try {
      relaunchExit = await Promise.race([
        relaunchProc.exited,
        new Promise<number>((res) => setTimeout(() => { relaunchProc.kill('SIGKILL'); res(-1); }, 15_000)),
      ]);
    } finally {
      clearInterval(probeTimer);
      try { relaunchProc.stdin.end(); } catch { /* exited */ }
    }
    const relaunchStderr = await new Response(relaunchProc.stderr).text();
    expect(relaunchExit).toBe(75);
    expect(relaunchStderr).toMatch(/config.json became readable|relaunch/i);

    // 12. Ready Pass 1 red-team CRITICAL regressions: resolve-ipc + resident-owner refuse URL/tilde/non-string
    //     database_path, and engine-free skills.resolver config writes refuse split-brain GBRAIN_HOME=.gbrain.
    const { resolveSocketPathForConfig, ipcSecretPathForConfig } = await import('../src/core/context/resolve-ipc.ts');
    const badIpcUrl = synthUrl('postgresql://', 'carol', 'IPC_SECRET_77', 'db.example.com:5432/gbrain');
    for (const badPath of [badIpcUrl, '~/brain.pglite', '', 12345 as unknown as string]) {
      expect(resolveSocketPathForConfig({ engine: 'pglite', database_path: badPath })).toBeNull();
      expect(ipcSecretPathForConfig({ engine: 'pglite', database_path: badPath })).toBeNull();
    }
    const { localBrainEngine, persistenceResidentOwner } = await import('../src/core/persistence/resident-owner.ts');
    for (const badPath of [badIpcUrl, '~/brain.pglite', '', 12345 as unknown as string]) {
      expect(localBrainEngine({ engine: 'pglite', database_path: badPath })).toBeNull();
      expect(await persistenceResidentOwner({ engine: 'pglite', database_path: badPath })).toBeNull();
    }
    const srRes = await runCli(['config', 'set', 'skills.resolver.enabled', 'true'], { home: splitRoot, gbrainHome: splitDot, cwd: splitRoot });
    expect(srRes.exitCode).not.toBe(0);
    expect(existsSync(join(splitDot, '.gbrain', 'config.json'))).toBe(false);

    // 13. Ready Pass 2 regressions: readIpcSecret / inspectLockHolder / probeLivePgliteHolder / residentPersistenceSocketPath
    //     refuse URL/tilde/non-string paths, and assertSkillConfigWriteAllowed guards nested .gbrain/.gbrain without blocking explicit homes.
    const { readIpcSecret } = await import('../src/core/context/resolve-ipc.ts');
    const { inspectLockHolder } = await import('../src/core/pglite-lock.ts');
    const { probeLivePgliteHolder } = await import('../src/core/bootstrap/uninstall.ts');
    const { residentPersistenceSocketPath } = await import('../src/core/persistence/resident-owner.ts');
    const { assertSkillConfigWriteAllowed } = await import('../src/core/setup/skill-resolver-config.ts');
    for (const badPath of [badIpcUrl, '~/brain.pglite', '', 12345 as unknown as string]) {
      expect(readIpcSecret(badPath)).toBeNull();
      expect(inspectLockHolder(badPath).held).toBe(false);
      expect(probeLivePgliteHolder(badPath)).toBeNull();
      expect(residentPersistenceSocketPath('rust', { engine: 'rust', database_path: badPath })).toBeNull();
    }
    expect(() => assertSkillConfigWriteAllowed(join(splitDot, '.gbrain', 'config.json'))).toThrow();
    const unrelatedHome = join(cleanRoot, 'explicit-home');
    mkdirSync(unrelatedHome, { recursive: true });
    await withEnv({ GBRAIN_HOME: 'relative-bad-home' }, () => {
      expect(() => assertSkillConfigWriteAllowed(join(unrelatedHome, 'config.json'))).not.toThrow();
    });
  });
});

// ---------------------------------------------------------------------------
// Live Postgres dual-engine arm (runs when DATABASE_URL is provided)
// ---------------------------------------------------------------------------
describe.if(Boolean(process.env.DATABASE_URL))('Postgres dual-engine verification for mount/init safety wave', () => {
  test('#12594 + #12588: init --url against live Postgres + init --pglite override warning + malformed mounts.json fail-closed', async () => {
    const { isolatedPersistencePostgres } = await import('./helpers/persistence-postgres.ts');
    const isolated = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    try {
      const pgUrl = isolated.databaseUrl;
      const root = mktmp('pg-safety-wave-');
      const home = join(root, 'home');
      const teamDir = join(root, 'team');
      mkdirSync(home, { recursive: true });
      mkdirSync(teamDir, { recursive: true });

      // 1. Live Postgres init via --url against isolated scratch DB
      const pgInit = await runCli(['init', '--url', pgUrl, '--no-embedding', '--non-interactive'], {
        home,
        cwd: home,
      });
      expect(pgInit.exitCode).toBe(0);

      // 2. Switching to --pglite while GBRAIN_DATABASE_URL is exported emits stderr override note without echoing URL
      const pgliteUnderPgEnv = await runCli(['init', '--pglite', '--no-embedding', '--force'], {
        home,
        cwd: home,
        env: { GBRAIN_DATABASE_URL: pgUrl },
      });
      expect(pgliteUnderPgEnv.exitCode).toBe(0);
      expect(pgliteUnderPgEnv.stderr).toContain('GBRAIN_DATABASE_URL');
      expect(pgliteUnderPgEnv.stderr).not.toContain(pgUrl);

      // 3. Malformed mounts.json fails closed against Postgres host brain too; --brain host override still works
      writeFileSync(join(home, '.gbrain', 'mounts.json'), '{ malformed', 'utf-8');
      const listBlocked = await runCli(['list', '--json'], {
        home,
        cwd: teamDir,
        env: { GBRAIN_DATABASE_URL: pgUrl },
      });
      expect(listBlocked.exitCode).not.toBe(0);
      expect(listBlocked.stderr + listBlocked.stdout).toMatch(/mounts.json/i);

      const listHost = await runCli(['--brain', 'host', 'list', '--json'], {
        home,
        cwd: teamDir,
        env: { GBRAIN_DATABASE_URL: pgUrl },
      });
      expect(listHost.exitCode).toBe(0);
    } finally {
      await isolated.close();
    }
  });
});

describe('Pass 3 leaf guards (pglite-lock, resolve-ipc, resident-owner, skill-resolver-config)', () => {
  test('Pass 3 leaf guards: peekLock/liveHolderToken/heldLockFor, resolveSocketPath/ensureIpcSecret, hookServeOwner/StillHolds, and ambient GBRAIN_HOME skill config writes', async () => {
    const base = mktmp('gbrain-p3-leaves-');
    const dbDir = join(base, 'db');
    mkdirSync(dbDir, { recursive: true });
    const badUrl = ['postgresql://u:', 's3cr3t', '@example.invalid:5432/db'].join('');

    const { peekLock, liveHolderToken, heldLockFor } = await import('../src/core/pglite-lock.ts');
    expect(peekLock('~/brain')).toEqual({ held: false });
    expect(peekLock(badUrl)).toEqual({ held: false });
    expect(liveHolderToken('~/brain')).toBeNull();
    expect(heldLockFor('~/brain')).toBeNull();
    expect(peekLock(`  ${dbDir}  `)).toEqual(peekLock(dbDir));

    const { resolveSocketPath, ensureIpcSecret } = await import('../src/core/context/resolve-ipc.ts');
    expect(() => resolveSocketPath('~/brain')).toThrow(/GBRAIN|tilde|home|path/i);
    expect(() => resolveSocketPath(badUrl)).toThrow(/URL|PostgreSQL|path/i);
    expect(() => ensureIpcSecret('~/brain')).toThrow(/tilde|home|path/i);
    expect(() => ensureIpcSecret(badUrl)).toThrow(/URL|PostgreSQL|path/i);
    expect(resolveSocketPath(`  ${dbDir}  `)).toBe(resolveSocketPath(dbDir));
    const sec = ensureIpcSecret(`  ${dbDir}  `);
    expect(sec.length).toBeGreaterThan(16);
    expect(existsSync(join(dbDir, '.gbrain-ipc-secret'))).toBe(true);

    const { hookServeOwner, hookServeStillHolds } = await import('../src/core/persistence/resident-owner.ts');
    expect(await hookServeOwner('pglite', '~/brain')).toBeNull();
    expect(await hookServeOwner('rust', badUrl)).toBeNull();
    expect(await hookServeStillHolds('pglite', '~/brain')).toBe(false);
    expect(await hookServeStillHolds('rust', badUrl)).toBe(false);

    const { assertSkillConfigWriteAllowed } = await import('../src/core/setup/skill-resolver-config.ts');
    const relTarget = join('rel-home-p3', '.gbrain', 'config.json');
    await withEnv({ GBRAIN_HOME: 'rel-home-p3' }, () => {
      expect(() => assertSkillConfigWriteAllowed(relTarget)).toThrow(/relative|absolute/i);
      expect(() => assertSkillConfigWriteAllowed(join(base, 'unrelated', 'config.json'))).not.toThrow();
    });
    const dotdotHome = `${base}/sub/..`;
    await withEnv({ GBRAIN_HOME: dotdotHome }, () => {
      expect(() => assertSkillConfigWriteAllowed(join(base, '.gbrain', 'config.json'))).toThrow(/must not contain|../i);
    });
  });

  test('Step 11 voice fixes: legacy pglite database_url mount stays removable, validateMountId CLI reason not config_unreadable, %3A redactUrl, and read-only hook-heartbeat probes stay fail-open', async () => {
    const base = mktmp('gbrain-step11-');
    const hostHome = join(base, 'home');
    const hostDb = join(base, 'host.pglite');
    const teamPath = join(base, 'team-repo');
    mkdirSync(join(hostHome, '.gbrain'), { recursive: true });
    mkdirSync(teamPath, { recursive: true });

    const initRes = await runCli(['init', '--pglite', '--no-embedding', '--path', hostDb], { home: hostHome, cwd: base });
    expect(initRes.exitCode).toBe(0);

    // Legacy mounts.json entry with engine: "pglite" and only database_url (no database_path)
    writeFileSync(
      join(hostHome, '.gbrain', 'mounts.json'),
      JSON.stringify({
        version: 1,
        mounts: [{ id: 'legacy-team', path: teamPath, engine: 'pglite', database_url: 'file:///tmp/legacy-pglite', enabled: true }],
      }),
    );

    // Host commands outside the mount and mounts remove MUST still work (never brick the user)
    const listRes = await runCli(['list', '--json'], { home: hostHome, cwd: base });
    expect(listRes.exitCode).toBe(0);
    const openLegacy = await runCli(['--brain', 'legacy-team', 'list', '--json'], { home: hostHome, cwd: base });
    expect(openLegacy.exitCode).not.toBe(0);
    expect(openLegacy.stderr + openLegacy.stdout).toMatch(/mounts remove legacy-team/i);
    const rmRes = await runCli(['mounts', 'remove', 'legacy-team'], { home: hostHome, cwd: base });
    expect(rmRes.exitCode).toBe(0);

    // CLI validateMountId does not mislabel user typos as config_unreadable
    const { validateMountId } = await import('../src/core/brain-registry.ts');
    let cliErrReason: string | undefined;
    try { validateMountId('INVALID_ID', '--brain value'); } catch (e) { cliErrReason = (e as { reason?: string }).reason; }
    expect(cliErrReason).toBeUndefined();

    // redactUrl redacts %3A-encoded userinfo without breaking plain user@host
    const { __testing } = await import('../src/commands/mounts.ts');
    const encSecret = 'SYNTHETIC_ENC_SECRET_5544';
    const encUrl = ['postgresql://alice%3A', encSecret, '@db.example.invalid:5432/prod'].join('');
    expect(__testing.redactUrl(encUrl)).not.toContain(encSecret);

    // Read-only hook-heartbeat probes never throw on invalid GBRAIN_HOME
    const { lastRelayResult, readSessionReceiptsTail } = await import('../src/core/context/hook-heartbeat.ts');
    await withEnv({ GBRAIN_HOME: '~/.gbrain', HOME: hostHome }, async () => {
      expect(await lastRelayResult()).toBeNull();
      expect(await readSessionReceiptsTail(5)).toEqual([]);
    });

    // Engine-less database_url config stays postgres in toEngineConfig (Opus 5.5 #1)
    const { toEngineConfig } = await import('../src/core/config.ts');
    const pgUrlOnly = ['postgresql://u@db.example.invalid:5432/prod'].join('');
    expect(toEngineConfig({ database_url: pgUrlOnly } as Parameters<typeof toEngineConfig>[0]).database_url).toBe(pgUrlOnly);

    // Contradictory engine='pglite' + database_url fails closed in probeStatus and engine status --probe --json
    const contraHome = join(base, 'contra-home');
    mkdirSync(join(contraHome, '.gbrain'), { recursive: true });
    writeFileSync(join(contraHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_url: pgUrlOnly }));
    await withEnv({ GBRAIN_HOME: contraHome, HOME: contraHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const { probeStatus } = await import('../src/mcp/status-mode.ts');
      expect(probeStatus()?.reason).toBe('config_unreadable');
    });
    const contraProbe = await runCli(['engine', 'status', '--probe', '--json'], { home: contraHome, cwd: base });
    expect(contraProbe.exitCode).toBe(1);
    const contraJson = JSON.parse(contraProbe.stdout) as { probe?: { ok?: boolean; refusal?: { reason?: string } } };
    expect(contraJson.probe?.ok).toBe(false);
    expect(contraJson.probe?.refusal?.reason).toBe('config_unreadable');

    // redactDisplayDatabasePath redacts non-@ secrets and equals-form flags never echo credentials
    const { redactDisplayDatabasePath } = await import('../src/core/url-redact.ts');
    const eqSecret = 'SYNTHETIC_EQ_SECRET_8899';
    expect(redactDisplayDatabasePath(`postgresql://db.example.invalid/app&api_key=${eqSecret}`)).not.toContain(eqSecret);
    expect(redactDisplayDatabasePath(`postgresql://db.example.invalid/app pwd=${eqSecret}`)).not.toContain(eqSecret);
    const eqUrl = ['postgresql://u:', eqSecret, '@db.example.invalid:5432/db'].join('');
    const eqInit = await runCli(['init', '--json', '--pglite', `--path=${eqUrl}`], { home: hostHome, cwd: base });
    expect(eqInit.exitCode).not.toBe(0);
    expect(eqInit.stdout + eqInit.stderr).not.toContain(eqSecret);
    const eqMount = await runCli(['mounts', 'add', 'm2', '--path', teamPath, `--db-path=${eqUrl}`], { home: hostHome, cwd: base });
    expect(eqMount.exitCode).not.toBe(0);
    expect(eqMount.stdout + eqMount.stderr).not.toContain(eqSecret);
    const bareUrlMount = await runCli(['mounts', 'add', 'm2', '--path', teamPath, `${eqUrl}?sslmode=require`], { home: hostHome, cwd: base });
    expect(bareUrlMount.exitCode).not.toBe(0);
    expect(bareUrlMount.stdout + bareUrlMount.stderr).not.toContain(eqSecret);
    const kvMount = await runCli(['mounts', 'add', 'm2', '--path', teamPath, `PGPASSWORD=${eqSecret}`], { home: hostHome, cwd: base });
    expect(kvMount.exitCode).not.toBe(0);
    expect(kvMount.stdout + kvMount.stderr).not.toContain(eqSecret);
    const tokMount = await runCli(['mounts', 'add', 'm2', '--path', teamPath, `token=${eqSecret}`], { home: hostHome, cwd: base });
    expect(tokMount.exitCode).not.toBe(0);
    expect(tokMount.stdout + tokMount.stderr).not.toContain(eqSecret);

    // Empty HOME="" falls back to homedir() instead of cwd in checkMountPathBoundary
    const { checkMountPathBoundary } = await import('../src/core/mount-boundary-guard.ts');
    const cleanDir = join(base, 'clean-mount-dir');
    mkdirSync(cleanDir, { recursive: true });
    expect(checkMountPathBoundary(cleanDir, { home: '', configDir: join(hostHome, '.gbrain') }).unsafe).toBe(false);

    // hook user-prompt stays fail-open with exit 0 and no unhandled rejection on malformed config.json
    const badHookHome = join(base, 'bad-hook-home');
    mkdirSync(join(badHookHome, '.gbrain'), { recursive: true });
    writeFileSync(join(badHookHome, '.gbrain', 'config.json'), '{ malformed', 'utf-8');
    const hookRes = await runCli(['hook', 'user-prompt'], { home: badHookHome, cwd: base, stdin: '{"prompt":"hi"}' });
    expect(hookRes.exitCode).toBe(0);

    // recordFirstSessionOutcome stays fail-open and never creates nested .gbrain/.gbrain under split-brain GBRAIN_HOME
    const splitHookDot = join(base, 'split-hook', '.gbrain');
    mkdirSync(splitHookDot, { recursive: true });
    writeFileSync(join(splitHookDot, 'config.json'), JSON.stringify({ engine: 'pglite', database_path: hostDb }));
    const { recordFirstSessionOutcome } = await import('../src/core/context/session-start-sections.ts');
    await withEnv({ GBRAIN_HOME: splitHookDot, HOME: join(base, 'split-hook') }, () => {
      expect(() => recordFirstSessionOutcome({ harness: 'claude-code', sessionId: 's-split', outcome: 'no_ipc' })).not.toThrow();
    });
    expect(existsSync(join(splitHookDot, '.gbrain'))).toBe(false);
  });

  test('mounted queries preserve caller eval.capture=false opt-out under GBRAIN_CONTRIBUTOR_MODE=1 and fail open on malformed host config', async () => {
    const base = mktmp('gbrain-mount-eval-optout-');
    const hostHome = join(base, 'host-home');
    const hostDb = join(base, 'host-db');
    const teamHome = join(base, 'team-home');
    const teamDb = join(base, 'team-db');
    const teamPath = join(base, 'team-repo');
    mkdirSync(hostHome, { recursive: true });
    mkdirSync(teamHome, { recursive: true });
    mkdirSync(teamPath, { recursive: true });

    expect((await runCli(['init', '--pglite', '--no-embedding', '--path', hostDb], { home: hostHome, cwd: base })).exitCode).toBe(0);
    expect((await runCli(['init', '--pglite', '--no-embedding', '--path', teamDb], { home: teamHome, cwd: teamPath })).exitCode).toBe(0);
    expect((await runCli(['mounts', 'add', 'team', '--path', teamPath, '--db-path', teamDb], { home: hostHome, cwd: base })).exitCode).toBe(0);

    // Explicit caller opt-out in valid host config.json must survive mounted queries even when GBRAIN_CONTRIBUTOR_MODE=1.
    const cfgPath = join(hostHome, '.gbrain', 'config.json');
    const hostCfg = JSON.parse(readFileSync(cfgPath, 'utf-8')) as Record<string, unknown>;
    writeFileSync(cfgPath, JSON.stringify({ ...hostCfg, eval: { capture: false } }, null, 2), 'utf-8');

    const optedOutSearch = await runCli(['--brain', 'team', 'search', 'mounted-optout-probe', '--json'], {
      home: hostHome,
      cwd: base,
      env: { GBRAIN_CONTRIBUTOR_MODE: '1' },
    });
    expect(optedOutSearch.exitCode).toBe(0);
    const exportedAfterOptOut = await runCli(['--brain', 'team', 'eval', 'export', '--json'], { home: hostHome, cwd: base });
    expect(exportedAfterOptOut.exitCode).toBe(0);
    const optOutLines = exportedAfterOptOut.stdout.trim().split('\n').filter(Boolean);
    expect(optOutLines).toHaveLength(0);

    // Positive control: removing the opt-out allows GBRAIN_CONTRIBUTOR_MODE=1 capture on the mounted brain.
    writeFileSync(cfgPath, JSON.stringify(hostCfg, null, 2), 'utf-8');
    const capturedSearch = await runCli(['--brain', 'team', 'search', 'mounted-optin-probe', '--json'], {
      home: hostHome,
      cwd: base,
      env: { GBRAIN_CONTRIBUTOR_MODE: '1' },
    });
    expect(capturedSearch.exitCode).toBe(0);
    const exportedAfterOptIn = await runCli(['--brain', 'team', 'eval', 'export', '--json'], { home: hostHome, cwd: base });
    expect(exportedAfterOptIn.exitCode).toBe(0);
    const optInLines = exportedAfterOptIn.stdout.trim().split('\n').filter(Boolean);
    expect(optInLines.length).toBeGreaterThan(0);

    // Postgres host config with eval.capture=false must never leak host database_url into a PGLite mount while still honoring opt-out.
    const pgHostSecret = 'SYNTHETIC_HOST_PASS_7711';
    const pgHostUrl = ['postgresql://u:', pgHostSecret, '@db.example.invalid:5432/host'].join('');
    writeFileSync(cfgPath, JSON.stringify({ engine: 'postgres', database_url: pgHostUrl, eval: { capture: false } }, null, 2), 'utf-8');
    const crossEngineOptOut = await runCli(['--brain', 'team', 'search', 'mounted-cross-engine-optout', '--json'], {
      home: hostHome,
      cwd: base,
      env: { GBRAIN_CONTRIBUTOR_MODE: '1' },
    });
    expect(crossEngineOptOut.exitCode).toBe(0);
    expect(crossEngineOptOut.stdout + crossEngineOptOut.stderr).not.toContain(pgHostSecret);
    const exportedAfterCrossEngine = await runCli(['--brain', 'team', 'eval', 'export', '--json'], { home: hostHome, cwd: base });
    expect(exportedAfterCrossEngine.exitCode).toBe(0);
    const crossEngineLines = exportedAfterCrossEngine.stdout.trim().split('\n').filter(Boolean);
    expect(crossEngineLines).toHaveLength(optInLines.length);

    // Malformed host config.json still fails open on mounted commands (mount datastore identity wins).
    writeFileSync(cfgPath, '{ broken-json', 'utf-8');
    const malformedHostSearch = await runCli(['--brain', 'team', 'search', 'mounted-malformed-host-probe', '--json'], {
      home: hostHome,
      cwd: base,
    });
    expect(malformedHostSearch.exitCode).toBe(0);
  });
});
