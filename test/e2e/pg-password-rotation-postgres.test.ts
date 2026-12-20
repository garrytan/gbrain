/**
 * Real PostgreSQL 16 E2E proof for dynamic per-connection password rotation and
 * honest write-aware readiness (#12932).
 *
 * Uses an ephemeral synthetic database role created and dropped inside this test
 * (never mutates the shared CI superuser role) so it runs safely both against
 * disposable local Docker PG16 containers and in shared Postgres CI.
 *
 * Explicitly proves all 4 mandatory scenarios + connection-storm & zero-mutation bounds:
 *   (a) Expiry with surviving pooled reads
 *   (b) Failed refresh (fail-closed, non-secret error, zero credential leakage, no crash)
 *   (c) Clean write recovery without container replacement or process restart (file, shell:false command, and embedded openEngine)
 *   (d) Honest readiness on /health?deep=1 when reads work but writes cannot (auth failure, refresh failure, and revoked write privilege), with ZERO persistent mutations and bounded anti-storm connection count
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import postgres from '#postgres';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import * as db from '../../src/core/db.ts';
import { ConnectionManager } from '../../src/core/connection-manager.ts';
import { openEngine, embeddedSettings } from '../../src/core/engine-open.ts';
import { mountHealth, probeDeepHealth } from '../../src/commands/serve-http-metrics.ts';
import { isPgPasswordRefreshError } from '../../src/core/pg-password.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import type { ServeHttpContext } from '../../src/commands/serve-http.ts';

const ADMIN_URL = process.env.DATABASE_URL;

function buildRoleUrl(baseUrl: string, role: string, password: string): string {
  const parsed = new URL(baseUrl.replace(/^postgres(ql)?:\/\//, 'http://'));
  const scheme = baseUrl.startsWith('postgresql://') ? 'postgresql://' : 'postgres://';
  const auth = `${encodeURIComponent(role)}:${encodeURIComponent(password)}`;
  const hostPort = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  return `${scheme}${auth}@${hostPort}${parsed.pathname}${parsed.search}`;
}

describe.skipIf(!ADMIN_URL)('Postgres dynamic password rotation & honest write readiness (#12932)', () => {
  const suffix = randomBytes(4).toString('hex');
  const roleName = `gbrain_rot_${suffix}`;
  const tableName = `rot_writes_${suffix}`;
  const passV1 = `synth_rot_v1_${suffix}`;
  const passV2 = `synth_rot_v2_${suffix}`;
  const passV3 = `synth_rot_v3_${suffix}`;
  const passV4 = `synth_rot_v4_${suffix}`;
  let admin: ReturnType<typeof postgres>;
  let tmpDir: string;

  beforeAll(async () => {
    assertSafeE2eDatabaseUrl(ADMIN_URL!);
    tmpDir = mkdtempSync(join(tmpdir(), 'gbrain-pg-rot-e2e-'));
    admin = postgres(ADMIN_URL!, { max: 2, onnotice: () => {} });
    await admin.unsafe(`CREATE ROLE ${roleName} LOGIN PASSWORD '${passV1}'`);
    await admin.unsafe(`GRANT USAGE ON SCHEMA public TO ${roleName}`);
    await admin.unsafe(`CREATE TABLE IF NOT EXISTS public.${tableName} (id serial primary key, label text not null)`);
    await admin.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON public.${tableName} TO ${roleName}`);
    await admin.unsafe(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${roleName}`);
    // Ensure public.pages and public.config exist if running against a bare disposable PG16 container
    await admin.unsafe(`
      CREATE TABLE IF NOT EXISTS public.config (key text primary key, value text not null);
      CREATE TABLE IF NOT EXISTS public.pages (id serial primary key, slug text not null);
      CREATE SEQUENCE IF NOT EXISTS public.page_generation_clock_seq;
    `);
    await admin.unsafe(`GRANT SELECT, INSERT, UPDATE ON public.pages, public.config TO ${roleName}`);
    await admin.unsafe(`GRANT USAGE, SELECT ON SEQUENCE public.page_generation_clock_seq TO ${roleName}`);
  }, 60_000);

  afterAll(async () => {
    try {
      await admin.unsafe(`DROP TABLE IF EXISTS public.${tableName}`);
      await admin.unsafe(`REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM ${roleName}`);
      await admin.unsafe(`REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM ${roleName}`);
      await admin.unsafe(`REVOKE ALL PRIVILEGES ON SCHEMA public FROM ${roleName}`);
      await admin.unsafe(`DROP ROLE IF EXISTS ${roleName}`);
    } finally {
      await admin.end({ timeout: 3 }).catch(() => {});
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60_000);

  test('(a) + (d) static expiry with surviving pooled reads: reads survive while new connections fail and /health?deep=1 honestly reports 503', async () => {
    const staticUrl = buildRoleUrl(ADMIN_URL!, roleName, passV1);
    const engine = new PostgresEngine();
    await engine.connect({ engine: 'postgres', database_url: staticUrl, poolSize: 2 });

    // Mount real Express /health route
    const app = express();
    mountHealth(app, { engine, config: { engine: 'postgres' } } as unknown as ServeHttpContext);
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as AddressInfo).port;
    const prevCooldown = process.env.GBRAIN_DEEP_HEALTH_WRITE_COOLDOWN_MS;
    process.env.GBRAIN_DEEP_HEALTH_WRITE_COOLDOWN_MS = '0';

    try {
      // Warm connection #1 and prove baseline write + 200 deep health
      const baselineWrite = await engine.executeRaw<{ id: number }>(`INSERT INTO public.${tableName} (label) VALUES ($1) RETURNING id`, ['static-before']);
      expect(baselineWrite[0]?.id).toBeGreaterThan(0);

      const okRes = await fetch(`http://127.0.0.1:${port}/health?deep=1`);
      expect(okRes.status).toBe(200);
      const okBody = await okRes.json() as Record<string, any>;
      expect(okBody.write_readiness).toMatchObject({ fresh_auth: true, transaction_writable: true, app_writable: true });

      // Rotate password out-of-band on Postgres
      await admin.unsafe(`ALTER ROLE ${roleName} WITH PASSWORD '${passV2}'`);

      // (a) Surviving pooled connection #1 STILL serves reads
      const survivingRead = await engine.executeRaw<{ ok: number }>('SELECT 1 AS ok');
      expect(survivingRead[0]?.ok).toBe(1);

      // (d) Live HTTP /health?deep=1 MUST detect stale credentials and report 503 auth_failed (ZERO password leakage)
      const failRes = await fetch(`http://127.0.0.1:${port}/health?deep=1`);
      expect(failRes.status).toBe(503);
      const failText = await failRes.text();
      expect(failText).not.toContain(passV1);
      expect(failText).not.toContain(passV2);
      const failBody = JSON.parse(failText) as Record<string, any>;
      expect(failBody.code).toBe('deep_health_probe_failed');
      expect(failBody.reason).toBe('auth_failed');
      expect(failBody.write_readiness).toMatchObject({
        fresh_auth: false,
        transaction_writable: false,
        app_writable: false,
        failure: 'auth_failed',
      });

      // While connection #1 is busy, a concurrent write forces connection #2 and fails 28P01
      const holdRead = engine.executeRaw('SELECT pg_sleep(0.35) AS held');
      await new Promise((r) => setTimeout(r, 60));
      let writeErr: unknown;
      try {
        await engine.executeRaw(`INSERT INTO public.${tableName} (label) VALUES ($1)`, ['should-fail-28P01']);
      } catch (e) { writeErr = e; }
      await holdRead;
      expect((writeErr as { code?: string })?.code).toBe('28P01');
    } finally {
      if (prevCooldown === undefined) delete process.env.GBRAIN_DEEP_HEALTH_WRITE_COOLDOWN_MS;
      else process.env.GBRAIN_DEEP_HEALTH_WRITE_COOLDOWN_MS = prevCooldown;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await engine.disconnect();
    }
  }, 60_000);

  test('(b) + (c) + (d) dynamic password file: failed refresh fails closed with zero secret leak, then writes & /health?deep=1 recover cleanly in the SAME process', async () => {
    const pwFile = join(tmpDir, 'rotated-pass.txt');
    writeFileSync(pwFile, `${passV2}\n`, { mode: 0o600 });
    // URL deliberately carries a stale dummy password; dynamic file provider must override it
    const staleUrl = buildRoleUrl(ADMIN_URL!, roleName, 'stale_unused_url_pw');

    const prevCooldown = process.env.GBRAIN_DEEP_HEALTH_WRITE_COOLDOWN_MS;
    process.env.GBRAIN_DEEP_HEALTH_WRITE_COOLDOWN_MS = '0';
    const engine = new PostgresEngine();
    await engine.connect({ engine: 'postgres', database_url: staleUrl, database_password_file: pwFile, poolSize: 2 });

    try {
      // Initial write + deep health succeed with passV2 from file
      const w1 = await engine.executeRaw<{ id: number }>(`INSERT INTO public.${tableName} (label) VALUES ($1) RETURNING id`, ['dyn-file-v2']);
      expect(w1[0]?.id).toBeGreaterThan(0);
      const h1 = await probeDeepHealth(engine, 'postgres', 'test');
      expect(h1.status).toBe(200);

      // Rotate DB password to passV3 AND break the refresh file -> (b) Failed refresh
      await admin.unsafe(`ALTER ROLE ${roleName} WITH PASSWORD '${passV3}'`);
      rmSync(pwFile);

      // Surviving pooled read still works
      expect((await engine.executeRaw<{ ok: number }>('SELECT 1 AS ok'))[0]?.ok).toBe(1);

      // New connection fails closed with POSTGRES_PASSWORD_REFRESH_FAILED and zero secret leakage
      const hold1 = engine.executeRaw('SELECT pg_sleep(0.35)');
      await new Promise((r) => setTimeout(r, 60));
      let refreshErr: unknown;
      try {
        await engine.executeRaw(`INSERT INTO public.${tableName} (label) VALUES ($1)`, ['during-broken-refresh']);
      } catch (e) { refreshErr = e; }
      await hold1;
      expect(isPgPasswordRefreshError(refreshErr)).toBe(true);
      expect(String((refreshErr as Error).message)).not.toContain(passV2);
      expect(String((refreshErr as Error).message)).not.toContain(passV3);

      // /health?deep=1 reports 503 password_refresh_failed while pooled reads survive
      const hFail = await probeDeepHealth(engine, 'postgres', 'test');
      expect(hFail.status).toBe(503);
      const hFailJson = JSON.stringify(hFail.body);
      expect(hFailJson).not.toContain(passV2);
      expect(hFailJson).not.toContain(passV3);
      if (!hFail.ok) {
        expect(hFail.body.reason).toBe('auth_failed');
        expect(hFail.body.write_readiness?.failure).toBe('password_refresh_failed');
      }

      // (c) Restore password file with fresh passV3 -> writes & /health?deep=1 recover cleanly in SAME running process!
      writeFileSync(pwFile, `${passV3}\n`, { mode: 0o600 });

      const hold2 = engine.executeRaw('SELECT pg_sleep(0.35)');
      await new Promise((r) => setTimeout(r, 60));
      const recoveredWrite = await engine.executeRaw<{ id: number }>(
        `INSERT INTO public.${tableName} (label) VALUES ($1) RETURNING id`,
        ['dyn-file-v3-recovered'],
      );
      await hold2;
      expect(recoveredWrite[0]?.id).toBeGreaterThan(0);

      // Reconnect in the SAME process also uses fresh passV3
      await engine.reconnect();
      const postReconnectWrite = await engine.executeRaw<{ id: number }>(
        `INSERT INTO public.${tableName} (label) VALUES ($1) RETURNING id`,
        ['dyn-file-v3-post-reconnect'],
      );
      expect(postReconnectWrite[0]?.id).toBeGreaterThan(0);

      const hRecovered = await probeDeepHealth(engine, 'postgres', 'test');
      expect(hRecovered.status).toBe(200);
      if (hRecovered.ok) {
        expect(hRecovered.body.write_readiness).toMatchObject({ fresh_auth: true, transaction_writable: true, app_writable: true });
      }
    } finally {
      if (prevCooldown === undefined) delete process.env.GBRAIN_DEEP_HEALTH_WRITE_COOLDOWN_MS;
      else process.env.GBRAIN_DEEP_HEALTH_WRITE_COOLDOWN_MS = prevCooldown;
      await engine.disconnect();
    }
  }, 60_000);

  test('(b) + (c) shell:false command provider + embedded openEngine password callback recover without restart and never leak command secrets', async () => {
    const tokenFile = join(tmpDir, 'cmd-token.txt');
    const script = join(tmpDir, 'cmd-provider.mjs');
    const secretMarker = `SYNTH_CMD_STDERR_SECRET_${suffix}`;
    writeFileSync(tokenFile, passV3, { mode: 0o600 });
    writeFileSync(script, `
      import { readFileSync } from 'node:fs';
      const v = readFileSync(process.argv[2], 'utf8').trim();
      if (v === 'FAIL') {
        process.stdout.write('${secretMarker}\\n');
        process.stderr.write('err:${secretMarker}\\n');
        process.exit(1);
      }
      process.stdout.write(v + '\\n');
    `, { mode: 0o700 });
    chmodSync(script, 0o700);

    const cmdSpec = JSON.stringify([process.execPath, script, tokenFile]);
    const staleUrl = buildRoleUrl(ADMIN_URL!, roleName, 'stale_unused');
    const prevCooldown = process.env.GBRAIN_DEEP_HEALTH_WRITE_COOLDOWN_MS;
    process.env.GBRAIN_DEEP_HEALTH_WRITE_COOLDOWN_MS = '0';

    // 1) Command-based engine
    const cmdEngine = new PostgresEngine();
    await cmdEngine.connect({ engine: 'postgres', database_url: staleUrl, database_password_command: cmdSpec, poolSize: 2 });
    try {
      await admin.unsafe(`ALTER ROLE ${roleName} WITH PASSWORD '${passV4}'`);
      writeFileSync(tokenFile, 'FAIL', { mode: 0o600 });
      const failHealth = await probeDeepHealth(cmdEngine, 'postgres', 'test');
      expect(failHealth.status).toBe(503);
      expect(JSON.stringify(failHealth.body)).not.toContain(secretMarker);

      writeFileSync(tokenFile, passV4, { mode: 0o600 });
      const okHealth = await probeDeepHealth(cmdEngine, 'postgres', 'test');
      expect(okHealth.status).toBe(200);

      await cmdEngine.reconnect();
      const row = await cmdEngine.executeRaw<{ id: number }>(`INSERT INTO public.${tableName} (label) VALUES ($1) RETURNING id`, ['cmd-v4-recovered']);
      expect(row[0]?.id).toBeGreaterThan(0);
    } finally {
      await cmdEngine.disconnect();
    }

    // 2) Embedded openEngine with programmatic database.password callback
    let currentEmbeddedPw = passV4;
    const embedded = await openEngine({
      embedded_core: true,
      engine: 'postgres',
      database: { url: staleUrl, password: async () => currentEmbeddedPw },
      pool: { max: 2 },
      host: { id: randomUUID() },
    });
    try {
      expect(embeddedSettings(embedded)?.database.hasPasswordProvider).toBe(true);
      await admin.unsafe(`ALTER ROLE ${roleName} WITH PASSWORD '${passV1}'`);
      currentEmbeddedPw = passV1;
      await embedded.reconnect();
      const row = await embedded.executeRaw<{ id: number }>(`INSERT INTO public.${tableName} (label) VALUES ($1) RETURNING id`, ['embedded-v1-recovered']);
      expect(row[0]?.id).toBeGreaterThan(0);
      expect((await probeDeepHealth(embedded, 'postgres', 'test')).status).toBe(200);
    } finally {
      if (prevCooldown === undefined) delete process.env.GBRAIN_DEEP_HEALTH_WRITE_COOLDOWN_MS;
      else process.env.GBRAIN_DEEP_HEALTH_WRITE_COOLDOWN_MS = prevCooldown;
      await embedded.disconnect();
    }
  }, 60_000);

  test('(d) non-writable role privilege failure reports 503 with ZERO persistent mutations, and repeated/concurrent /health?deep=1 never creates connection storms', async () => {
    const urlV1 = buildRoleUrl(ADMIN_URL!, roleName, passV1);
    const engine = new PostgresEngine();
    await engine.connect({ engine: 'postgres', database_url: urlV1, poolSize: 2 });

    const app = express();
    mountHealth(app, { engine, config: { engine: 'postgres' } } as unknown as ServeHttpContext);
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as AddressInfo).port;
    const prevCooldown = process.env.GBRAIN_DEEP_HEALTH_WRITE_COOLDOWN_MS;

    try {
      // Snapshot state BEFORE health probes to assert ZERO persistent mutations
      const [pagesBefore] = await admin.unsafe('SELECT count(*)::int AS n FROM public.pages');
      const [configBefore] = await admin.unsafe('SELECT count(*)::int AS n FROM public.config');
      const [seqBefore] = await admin.unsafe('SELECT last_value::text AS lv, is_called FROM public.page_generation_clock_seq');

      // Connection-storm test: 15 concurrent + 15 rapid sequential /health?deep=1 calls with bounded cooldown
      process.env.GBRAIN_DEEP_HEALTH_WRITE_COOLDOWN_MS = '3000';
      const monitor = engine.connectionManager!.getWriteReadinessMonitor();
      const probesBefore = monitor.executedProbeCount;

      const concurrent = await Promise.all(
        Array.from({ length: 15 }, () => fetch(`http://127.0.0.1:${port}/health?deep=1`).then((r) => r.status)),
      );
      for (let i = 0; i < 15; i++) {
        const res = await fetch(`http://127.0.0.1:${port}/health?deep=1`);
        expect(res.status).toBe(200);
        const body = await res.json() as Record<string, any>;
        expect(body.write_readiness?.cached).toBe(true);
      }
      expect(concurrent.filter((s) => s === 200).length).toBeGreaterThan(0);
      // Single-flight + cooldown keeps executed fresh probes to exactly 1 across all 30 requests!
      expect(monitor.executedProbeCount - probesBefore).toBe(1);

      // Deterministic teardown: ZERO lingering gbrain-deep-health-probe connections in pg_stat_activity!
      const [lingering] = await admin.unsafe(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = 'gbrain-deep-health-probe'",
      );
      expect(lingering.n).toBe(0);

      // Revoke write privileges on public.pages while SELECT reads still succeed!
      process.env.GBRAIN_DEEP_HEALTH_WRITE_COOLDOWN_MS = '0';
      await admin.unsafe(`REVOKE INSERT, UPDATE ON public.pages FROM ${roleName}`);
      expect((await engine.executeRaw<{ ok: number }>('SELECT 1 AS ok'))[0]?.ok).toBe(1);

      const deniedRes = await fetch(`http://127.0.0.1:${port}/health?deep=1`);
      expect(deniedRes.status).toBe(503);
      const deniedBody = await deniedRes.json() as Record<string, any>;
      expect(deniedBody.code).toBe('deep_health_probe_failed');
      expect(deniedBody.reason).toBe('write_unavailable');
      expect(deniedBody.write_readiness).toMatchObject({
        fresh_auth: true,
        transaction_writable: true,
        app_writable: false,
        failure: 'privilege_denied',
      });

      // Restore write privileges -> 200 immediately
      await admin.unsafe(`GRANT INSERT, UPDATE ON public.pages TO ${roleName}`);
      const restoredRes = await fetch(`http://127.0.0.1:${port}/health?deep=1`);
      expect(restoredRes.status).toBe(200);
      const restoredBody = await restoredRes.json() as Record<string, any>;
      expect(restoredBody.write_readiness).toMatchObject({
        fresh_auth: true,
        transaction_writable: true,
        app_writable: true,
      });

      // Verify ZERO persistent mutations (no rows inserted/updated, no page_generation_clock_seq increment!)
      const [pagesAfter] = await admin.unsafe('SELECT count(*)::int AS n FROM public.pages');
      const [configAfter] = await admin.unsafe('SELECT count(*)::int AS n FROM public.config');
      const [seqAfter] = await admin.unsafe('SELECT last_value::text AS lv, is_called FROM public.page_generation_clock_seq');
      expect(pagesAfter.n).toBe(pagesBefore.n);
      expect(configAfter.n).toBe(configBefore.n);
      expect(seqAfter.lv).toBe(seqBefore.lv);
      expect(seqAfter.is_called).toBe(seqBefore.is_called);

      // Also prove module-singleton db.connect() + ConnectionManager direct pool rotate dynamically
      const modPwFile = join(tmpDir, 'mod-rot.txt');
      writeFileSync(modPwFile, `${passV1}\n`, { mode: 0o600 });
      const staleUrl = buildRoleUrl(ADMIN_URL!, roleName, 'stale_mod_unused');
      await db.connect({ engine: 'postgres', database_url: staleUrl, database_password_file: modPwFile, pool_max: 2 });
      const cm = new ConnectionManager({ url: staleUrl, directUrl: staleUrl, passwordConfig: { passwordFile: modPwFile } });
      try {
        await admin.unsafe(`ALTER ROLE ${roleName} WITH PASSWORD '${passV2}'`);
        writeFileSync(modPwFile, `${passV2}\n`, { mode: 0o600 });
        const directPool = await cm.ddl();
        const directWrite = await directPool.unsafe(`INSERT INTO public.${tableName} (label) VALUES ($1) RETURNING id`, ['direct-pool-v2']);
        expect(directWrite[0]?.id).toBeGreaterThan(0);

        const modHold = db.getConnection().unsafe('SELECT pg_sleep(0.3)');
        await new Promise((r) => setTimeout(r, 60));
        const modWrite = await db.getConnection().unsafe(`INSERT INTO public.${tableName} (label) VALUES ($1) RETURNING id`, ['module-pool-v2']);
        await modHold;
        expect(modWrite[0]?.id).toBeGreaterThan(0);
      } finally {
        await cm.disconnect();
        await db.disconnect();
      }
    } finally {
      if (prevCooldown === undefined) delete process.env.GBRAIN_DEEP_HEALTH_WRITE_COOLDOWN_MS;
      else process.env.GBRAIN_DEEP_HEALTH_WRITE_COOLDOWN_MS = prevCooldown;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await engine.disconnect();
    }
  }, 60_000);
});
