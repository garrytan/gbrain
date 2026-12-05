/**
 * Postgres TLS default (src/core/pg-tls.ts): every postgres() pool requires
 * TLS for a host that is not on this machine unless the URL, the call site or
 * the driver's PGSSL variable names a mode. PGLite has no network connection,
 * so nothing here applies to it.
 */

import { describe, test, expect } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { X509Certificate } from 'node:crypto';
import postgres from '#postgres';
import { isLoopbackPgHost, isPublicCaCloudPgHost, isSupabasePgHost, pgConnectHosts, pgFirstHostPort, resolvePgTls, withPgTls } from '../src/core/pg-tls.ts';
import { getDefaultCaCerts, getSupabaseMergedCaCerts, SUPABASE_ROOT_2021_CA_NOT_AFTER, SUPABASE_ROOT_2021_CA_PEM, SUPABASE_ROOT_2021_CA_SHA256 } from '../src/core/pg-tls-roots.ts';

const NO_ENV = {};

function driverSsl(url: string, opts: Record<string, unknown> = {}, env: Record<string, string | undefined> = NO_ENV): unknown {
  const sql = postgres(url, withPgTls(url, opts, env));
  return (sql as unknown as { options: { ssl: unknown } }).options.ssl;
}

describe('isLoopbackPgHost', () => {
  test.each([
    'localhost', 'LOCALHOST', '127.0.0.1', '127.1.2.3', '::1', '[::1]', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1',
    '/var/run/postgresql', '/tmp/.s.PGSQL.5432',
  ])('%s is loopback', host => {
    expect(isLoopbackPgHost(host)).toBe(true);
  });

  test.each([
    'db.example.com', '10.0.0.5', '192.168.1.20', '172.17.0.2', 'postgres-1', 'pgbouncer', 'localhost.example.com',
    '128.0.0.1', '::2', 'fe80::1', '', 'localhost-db',
  ])('%s is not loopback', host => {
    expect(isLoopbackPgHost(host)).toBe(false);
  });
});

describe('pgConnectHosts', () => {
  test('reads the URL host, a multi-host list, an IPv6 literal and the driver fallbacks', () => {
    expect(pgConnectHosts('postgres://u:p@db.example.com:5432/x', {}, NO_ENV)).toEqual(['db.example.com']);
    expect(pgConnectHosts('postgres://u:p@localhost:5432,db.example.com:5433/x', {}, NO_ENV)).toEqual(['localhost', 'db.example.com']);
    expect(pgConnectHosts('postgres://u:p@[::1]:5432/x', {}, NO_ENV)).toEqual(['::1']);
    expect(pgConnectHosts('postgres:///x', {}, NO_ENV)).toEqual(['localhost']);
    expect(pgConnectHosts('postgres:///x', {}, { PGHOST: '/var/run/postgresql' })).toEqual(['/var/run/postgresql']);
    expect(pgConnectHosts('postgres://u@db.example.com/x', { host: '127.0.0.1' }, NO_ENV)).toEqual(['127.0.0.1']);
    expect(pgConnectHosts('postgres://u@db.example.com/x', { path: '/tmp/.s.PGSQL.5432' }, NO_ENV)).toEqual(['/tmp/.s.PGSQL.5432']);
  });
});

describe('resolvePgTls', () => {
  test('a loopback host keeps the driver default (no TLS required)', () => {
    for (const url of ['postgres://u:p@localhost:5432/x', 'postgres://u:p@127.0.0.1:5432/x', 'postgres://u:p@[::1]:5432/x', 'postgresql://u@localhost/x']) {
      expect(resolvePgTls(url, {}, NO_ENV).source).toBe('loopback');
      expect(driverSsl(url)).toBe(false);
    }
  });

  test('a Unix socket keeps the driver default', () => {
    expect(resolvePgTls('postgres:///x', { path: '/tmp/.s.PGSQL.5432' }, NO_ENV).source).toBe('loopback');
    expect(resolvePgTls('postgres:///x', {}, { PGHOST: '/var/run/postgresql' }).source).toBe('loopback');
  });

  test('generic remote, RDS, Render internal, LAN IP and Docker hosts default to require (with TLS 1.3 floor)', () => {
    for (const url of [
      'postgres://u@db.example.com:5432/x',
      'postgres://u@mydb.abc123.us-east-1.rds.amazonaws.com:5432/x',
      'postgres://u@dpg-abc123-a:5432/x',
      'postgres://u@10.0.0.5:5432/x',
      'postgres://u@postgres-1:5432/x',
      'postgres://u@localhost:5432,db.example.com:5432/x',
    ]) {
      const r = resolvePgTls(url, {}, NO_ENV);
      expect(r.source).toBe('default');
      expect(r.mode).toBe('require');
      expect(r.caSource).toBe('none');
      expect(r.minVersion).toBe('TLSv1.3');
      expect(r.channelBinding).toBe('prefer');
      expect(r.allowMd5Auth).toBe(false);
      expect(driverSsl(url)).toBe('require');
    }
  });

  test('Supabase and Neon cloud hosts default to verify-full with appropriate CA trust', () => {
    for (const url of [
      'postgresql://postgres.ref@aws-0-us-east-1.pooler.supabase.com:6543/postgres',
      'postgresql://postgres.ref@aws-1-us-west-2.pooler.supabase.co:5432/postgres',
      'postgresql://postgres@db.abcdefghijklmnop.supabase.co:5432/postgres',
    ]) {
      const r = resolvePgTls(url, {}, NO_ENV);
      expect(r).toEqual({
        source: 'default',
        mode: 'verify-full',
        caSource: 'supabase-bundled+system',
        minVersion: 'TLSv1.3',
        channelBinding: 'prefer',
        allowMd5Auth: false,
      });
      const ssl = driverSsl(url) as { rejectUnauthorized?: boolean; ca?: readonly string[]; minVersion?: string };
      expect(ssl.rejectUnauthorized).toBe(true);
      expect(ssl.minVersion).toBe('TLSv1.3');
      expect(ssl.ca).toContain(SUPABASE_ROOT_2021_CA_PEM);
      expect(ssl.ca!.length).toBeGreaterThan(1);
      expect(resolvePgTls(url, withPgTls(url, {}, NO_ENV), NO_ENV)).toEqual(r);
    }

    const neonUrl = 'postgresql://u@ep-cool-rain-123456.us-east-2.aws.neon.tech/neondb';
    const neon = resolvePgTls(neonUrl, {}, NO_ENV);
    expect(neon).toEqual({
      source: 'default',
      mode: 'verify-full',
      caSource: 'system',
      minVersion: 'TLSv1.3',
      channelBinding: 'prefer',
      allowMd5Auth: false,
    });
    expect(driverSsl(neonUrl)).toBe('verify-full');
  });

  test('cloud host classifiers enforce exact DNS label suffixes (no substring spoofing)', () => {
    expect(isSupabasePgHost('aws-0-us-west-2.pooler.supabase.com')).toBe(true);
    expect(isSupabasePgHost('aws-1-eu-central-1.pooler.supabase.co')).toBe(true);
    expect(isSupabasePgHost('db.abc123.supabase.co')).toBe(true);
    expect(isSupabasePgHost('supabase.co.evil.com')).toBe(false);
    expect(isSupabasePgHost('pooler.supabase.com.evil.com')).toBe(false);
    expect(isSupabasePgHost('evil-pooler.supabase.com')).toBe(false);
    expect(isSupabasePgHost('db.a.b.supabase.co')).toBe(false);
    expect(isPublicCaCloudPgHost('ep-test.us-east-2.aws.neon.tech')).toBe(true);
    expect(isPublicCaCloudPgHost('neon.tech.evil.com')).toBe(false);
    expect(isPublicCaCloudPgHost('evil-neon.tech')).toBe(false);
  });

  test('bundled Supabase Root 2021 CA PEM matches pinned SHA-256 fingerprint, expiry, and merges runtime roots', () => {
    const cert = new X509Certificate(SUPABASE_ROOT_2021_CA_PEM);
    expect(cert.fingerprint256).toBe(SUPABASE_ROOT_2021_CA_SHA256);
    expect(cert.subject).toContain('CN=Supabase Root 2021 CA');
    expect(Date.parse(cert.validTo)).toBe(Date.parse(SUPABASE_ROOT_2021_CA_NOT_AFTER));
    const defaults = getDefaultCaCerts();
    const merged = getSupabaseMergedCaCerts();
    expect(merged.length).toBe(defaults.length + 1);
    expect(merged[merged.length - 1]).toBe(SUPABASE_ROOT_2021_CA_PEM);
  });

  test('sslmode in the URL is honored, including the disable opt-out', () => {
    const base = 'postgres://u:p@db.example.com:5432/x';
    expect(resolvePgTls(base + '?sslmode=disable', {}, NO_ENV)).toMatchObject({ source: 'url', mode: 'disable' });
    expect(driverSsl(base + '?sslmode=disable')).toBe(false);
    expect(driverSsl(base + '?sslmode=require')).toBe('require');
    expect(driverSsl(base + '?sslmode=verify-full')).toBe('verify-full');
    expect(driverSsl(base + '?sslmode=prefer')).toBe('prefer');
    expect(driverSsl(base + '?prepare=false&sslmode=disable')).toBe(false);
  });

  test('the ssl parameter and sslrootcert=system count as explicit', () => {
    const base = 'postgres://u:p@db.example.com:5432/x';
    expect(resolvePgTls(base + '?ssl=false', {}, NO_ENV).source).toBe('url');
    expect(driverSsl(base + '?ssl=false')).toBe(false);
    expect(resolvePgTls(base + '?sslrootcert=system', {}, NO_ENV).source).toBe('url');
    expect(driverSsl(base + '?sslrootcert=system')).toBe('verify-full');
  });

  test('an empty ssl or sslmode value is no choice: the TLS default still applies', () => {
    const base = 'postgres://u:p@db.example.com:5432/x';
    expect(resolvePgTls(base + '?ssl=', {}, NO_ENV).source).toBe('default');
    expect(driverSsl(base + '?ssl=')).toBe('require');
    expect(resolvePgTls(base + '?sslmode=', {}, NO_ENV).source).toBe('default');
  });

  test('a repeated parameter is read the way the driver reads it: the last value wins', () => {
    const base = 'postgres://u:p@db.example.com:5432/x';
    expect(resolvePgTls(base + '?sslmode=&sslmode=verify-full', {}, NO_ENV)).toEqual({
      source: 'url',
      mode: 'verify-full',
      caSource: 'system',
      minVersion: 'TLSv1.3',
      channelBinding: 'prefer',
      allowMd5Auth: false,
    });
    expect(driverSsl(base + '?sslmode=&sslmode=verify-full')).toBe('verify-full');
    expect(resolvePgTls(base + '?ssl=require&ssl=', {}, NO_ENV).source).toBe('default');
    expect(resolvePgTls(base + '?ssl=', {}, { PGSSL: 'verify-full' })).toMatchObject({ source: 'env', mode: 'verify-full' });
  });

  test('libpq env vars, empty security params, and startup-parameter stripping work cleanly', () => {
    const base = 'postgres://u@db.example.com:5432/x';
    expect(resolvePgTls(base, {}, { PGSSLMODE: 'disable', PGSSL: 'verify-full' })).toMatchObject({ source: 'env', mode: 'disable' });
    expect(resolvePgTls(base + '?channel_binding=&ssl_min_protocol_version=&sslrootcert=', {}, NO_ENV)).toMatchObject({
      source: 'default',
      minVersion: 'TLSv1.3',
      channelBinding: 'prefer',
      allowMd5Auth: false,
    });
    const fullUrl = 'postgres://u@localhost:5432/db?sslmode=verify-full&sslrootcert=system&ssl_min_protocol_version=TLSv1.2&channel_binding=disable&allow_md5_auth=false&application_name=custom';
    const sql = postgres(fullUrl, withPgTls(fullUrl, {}, NO_ENV));
    const conn = (sql as unknown as { options: { connection: Record<string, unknown>; channel_binding: string; ssl_min_protocol_version: string; allow_md5_auth: boolean } }).options;
    expect(Object.keys(conn.connection)).toEqual(['application_name']);
    expect(conn.connection.application_name).toBe('custom');
    expect(conn.channel_binding).toBe('disable');
    expect(conn.ssl_min_protocol_version).toBe('TLSv1.2');
    expect(conn.allow_md5_auth).toBe(false);
  });

  test('a query string inside the URL fragment is not a choice the driver sees', () => {
    const url = 'postgres://u:p@db.example.com:5432/x#?sslmode=require';
    expect(resolvePgTls(url, {}, NO_ENV).source).toBe('default');
    expect(driverSsl(url)).toBe('require');
  });

  test('an explicit mode on a loopback URL is never weakened', () => {
    expect(driverSsl('postgres://u:p@localhost:5432/x?sslmode=verify-full')).toBe('verify-full');
  });

  test('a call site ssl option wins and is passed through unchanged', () => {
    const tlsObject = { rejectUnauthorized: true, ca: 'PEM' };
    expect(resolvePgTls('postgres://u@db.example.com/x', { ssl: tlsObject }, NO_ENV).source).toBe('option');
    expect(withPgTls('postgres://u@db.example.com/x', { ssl: tlsObject }, NO_ENV).ssl).toBe(tlsObject);
  });

  test('explicit verify-full/verify-ca on a Supabase host without sslrootcert keeps the bundled Supabase root + system CAs', () => {
    const url = 'postgres://postgres.abc@aws-0-us-west-2.pooler.supabase.com:6543/postgres?sslmode=verify-full';
    const r = resolvePgTls(url, {}, NO_ENV);
    expect(r.source).toBe('url');
    expect(r.mode).toBe('verify-full');
    expect(r.caSource).toBe('supabase-bundled+system');
    const out = withPgTls(url, { max: 1 }, NO_ENV) as { ssl?: { rejectUnauthorized?: boolean; ca?: unknown[]; checkServerIdentity?: unknown } };
    expect(out.ssl?.rejectUnauthorized).toBe(true);
    expect(Array.isArray(out.ssl?.ca)).toBe(true);
    expect((out.ssl?.ca as string[]).some(c => c.includes(SUPABASE_ROOT_2021_CA_PEM.trim()))).toBe(true);
    expect(out.ssl?.checkServerIdentity).toBeUndefined();
    expect(resolvePgTls(url, out as Record<string, unknown>, NO_ENV).source).toBe('url');

    const verifyCaUrl = 'postgres://postgres.abc@aws-0-us-west-2.pooler.supabase.com:6543/postgres?sslmode=verify-ca';
    const caOut = withPgTls(verifyCaUrl, { max: 1 }, NO_ENV) as { ssl?: { rejectUnauthorized?: boolean; ca?: unknown[]; checkServerIdentity?: unknown } };
    expect(caOut.ssl?.rejectUnauthorized).toBe(true);
    expect(typeof caOut.ssl?.checkServerIdentity).toBe('function');
    expect((caOut.ssl?.ca as string[]).some(c => c.includes(SUPABASE_ROOT_2021_CA_PEM.trim()))).toBe(true);

    const systemOnlyUrl = 'postgres://postgres.abc@aws-0-us-west-2.pooler.supabase.com:6543/postgres?sslmode=verify-full&sslrootcert=system';
    expect(resolvePgTls(systemOnlyUrl, {}, NO_ENV).caSource).toBe('system');
    expect('ssl' in withPgTls(systemOnlyUrl, {}, NO_ENV)).toBe(false);

    // p3/red-team#1: sslrootcert / PGSSLROOTCERT without explicit sslmode keeps cloud verify-full default
    const neonCaUrl = 'postgres://u@ep-cool-rain.us-east-2.aws.neon.tech:5432/db?sslrootcert=/tmp/custom-ca.pem';
    expect(resolvePgTls(neonCaUrl, {}, NO_ENV).mode).toBe('verify-full');
    expect(resolvePgTls(neonCaUrl, {}, NO_ENV).caSource).toBe('sslrootcert');
    expect((withPgTls(neonCaUrl, { max: 1 }, NO_ENV) as { ssl?: unknown }).ssl).toBe('verify-full');

    const neonEnvCaUrl = 'postgres://u@ep-cool-rain.us-east-2.aws.neon.tech:5432/db';
    expect(resolvePgTls(neonEnvCaUrl, {}, { PGSSLROOTCERT: '/tmp/custom-ca.pem' }).mode).toBe('verify-full');
    expect((withPgTls(neonEnvCaUrl, { max: 1 }, { PGSSLROOTCERT: '/tmp/custom-ca.pem' }) as { ssl?: unknown }).ssl).toBe('verify-full');

    const neonExplicitVerifyCa = 'postgres://u@ep-cool-rain.us-east-2.aws.neon.tech:5432/db?sslmode=verify-ca&sslrootcert=/tmp/custom-ca.pem';
    expect(resolvePgTls(neonExplicitVerifyCa, {}, NO_ENV).mode).toBe('verify-ca');

    // p3/red-team#3: ?ssl=true canonicalizes to verify-full with system CA verification
    const sslTrueUrl = 'postgres://alice@db.internal.example.com:5432/brain?ssl=true';
    expect(resolvePgTls(sslTrueUrl, {}, NO_ENV).mode).toBe('verify-full');
    expect(resolvePgTls(sslTrueUrl, {}, NO_ENV).caSource).toBe('system');

    // p3/red-team#2: mixed multi-host URLs resolve TLS mode & CA per dialed host (no pool-wide leak or primary downgrade)
    type WithHostResolver = { ssl?: unknown; ssl_for_host?: (host: string) => unknown };
    const mixedIpUrl = 'postgres://alice@127.0.0.1:5432,aws-0-us-west-2.pooler.supabase.com:6543/postgres?sslmode=verify-full';
    const mixedIpOut = withPgTls(mixedIpUrl, {}, NO_ENV) as WithHostResolver;
    expect(typeof mixedIpOut.ssl_for_host).toBe('function');
    expect(mixedIpOut.ssl_for_host!('127.0.0.1')).toBe('verify-full');
    const supaIpEntry = mixedIpOut.ssl_for_host!('aws-0-us-west-2.pooler.supabase.com') as { rejectUnauthorized?: boolean; ca?: string[] };
    expect(supaIpEntry.rejectUnauthorized).toBe(true);
    expect(supaIpEntry.ca?.some(c => c.includes(SUPABASE_ROOT_2021_CA_PEM.trim()))).toBe(true);

    const mixedCloudUrl = 'postgres://alice@ep-cool-rain.us-east-2.aws.neon.tech:5432,aws-0-us-west-2.pooler.supabase.com:6543/postgres';
    const mixedCloudOut = withPgTls(mixedCloudUrl, {}, NO_ENV) as WithHostResolver;
    expect(typeof mixedCloudOut.ssl_for_host).toBe('function');
    expect(mixedCloudOut.ssl_for_host!('ep-cool-rain.us-east-2.aws.neon.tech')).toBe('verify-full');
    const supaCloudEntry = mixedCloudOut.ssl_for_host!('aws-0-us-west-2.pooler.supabase.com') as { rejectUnauthorized?: boolean; ca?: string[] };
    expect(supaCloudEntry.rejectUnauthorized).toBe(true);
    expect(supaCloudEntry.ca?.some(c => c.includes(SUPABASE_ROOT_2021_CA_PEM.trim()))).toBe(true);

    const mixedSupaPrivateUrl = 'postgres://alice@aws-0-us-west-2.pooler.supabase.com:6543,db.internal.example.com:5432/postgres';
    const mixedSupaPrivateOut = withPgTls(mixedSupaPrivateUrl, {}, NO_ENV) as WithHostResolver;
    expect(typeof mixedSupaPrivateOut.ssl_for_host).toBe('function');
    const supaPrimary = mixedSupaPrivateOut.ssl_for_host!('aws-0-us-west-2.pooler.supabase.com') as { rejectUnauthorized?: boolean; ca?: string[] };
    expect(supaPrimary.rejectUnauthorized).toBe(true);
    expect(supaPrimary.ca?.some(c => c.includes(SUPABASE_ROOT_2021_CA_PEM.trim()))).toBe(true);
    expect(mixedSupaPrivateOut.ssl_for_host!('db.internal.example.com')).toBe('require');

    const mixedLoopbackSupaUrl = 'postgres://u@localhost:5432,aws-0-us-east-1.pooler.supabase.com:6543/x';
    expect(resolvePgTls(mixedLoopbackSupaUrl, {}, NO_ENV)).toMatchObject({ source: 'default', mode: 'verify-full', caSource: 'supabase-bundled+system' });
    // Pathless cloud URL with #fragment must still classify as Supabase verify-full (not generic require)
    const fragSupaUrl = 'postgres://db.abcdefghijklmnop.supabase.co#profile';
    expect(pgConnectHosts(fragSupaUrl, {}, NO_ENV)).toEqual(['db.abcdefghijklmnop.supabase.co']);
    expect(resolvePgTls(fragSupaUrl, {}, NO_ENV)).toMatchObject({ source: 'default', mode: 'verify-full', caSource: 'supabase-bundled+system' });
    expect(pgFirstHostPort('postgres://db.abcdefghijklmnop.supabase.co:6543#profile', {}, NO_ENV)).toEqual({ host: 'db.abcdefghijklmnop.supabase.co', port: 6543 });

    const mixedLoopbackSupaOut = withPgTls(mixedLoopbackSupaUrl, {}, NO_ENV) as WithHostResolver;
    expect(mixedLoopbackSupaOut.ssl_for_host!('localhost')).toBe(false);
    const loopSupa = mixedLoopbackSupaOut.ssl_for_host!('aws-0-us-east-1.pooler.supabase.com') as { rejectUnauthorized?: boolean; ca?: string[] };
    expect(loopSupa.rejectUnauthorized).toBe(true);
    expect(loopSupa.ca?.some(c => c.includes(SUPABASE_ROOT_2021_CA_PEM.trim()))).toBe(true);
  });

  test('the driver PGSSL variable is an explicit setting the resolver leaves alone', () => {
    const r = resolvePgTls('postgres://u@db.example.com/x', {}, { PGSSL: 'verify-full' });
    expect(r.source).toBe('env');
    expect('ssl' in withPgTls('postgres://u@db.example.com/x', {}, { PGSSL: 'verify-full' })).toBe(false);
  });

  test('withPgTls never mutates the options it is given', () => {
    const opts = { max: 1 };
    const out = withPgTls('postgres://u@db.example.com/x', opts, NO_ENV);
    expect(out as Record<string, unknown>).toEqual({ max: 1, ssl: 'require' });
    expect(opts).toEqual({ max: 1 });
  });
});

describe('every postgres() pool in src/ goes through withPgTls', () => {
  function walk(dir: string, out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p, out);
      else if (p.endsWith('.ts')) out.push(p);
    }
    return out;
  }

  test('no call site builds a pool with bare options', () => {
    const root = join(import.meta.dir, '..', 'src');
    const offenders: string[] = [];
    let sites = 0;
    for (const file of walk(root)) {
      const text = readFileSync(file, 'utf8');
      if (!/^import postgres from '#postgres'/m.test(text)) continue;
      for (const [i, line] of text.split('\n').entries()) {
        const t = line.trimStart();
        if (t.startsWith('*') || t.startsWith('//') || !/(?:=|return|\(|,)\s*postgres\(/.test(line)) continue;
        sites++;
        if (!line.includes('withPgTls(')) offenders.push(file.slice(root.length + 1) + ':' + (i + 1));
      }
    }
    expect(offenders).toEqual([]);
    expect(sites).toBeGreaterThanOrEqual(6);
  });
});
