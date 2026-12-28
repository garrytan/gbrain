/**
 * Hermetic SSRF, connect-time IP pinning, decompression cap, multi-IP fallback,
 * redirect refusal, and proxy-bypass tests for src/core/net-guard.ts (GST-6451).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import {
  NetGuardV2Error,
  OIDC_MAX_RESPONSE_BYTES,
  classifyOutboundIp,
  oidcPinnedHttpsGet,
  parseStrictCidr,
  pinnedOutboundRequest,
  resolveAndPinOutboundTarget,
  validateOutboundUrl,
  type NetGuardV2Policy,
} from '../src/core/net-guard.ts';
import {
  ExternalOidcVerifier,
  OidcConfigError,
  OidcDiscoveryCache,
  OidcProviderUnavailableError,
  parseOidcConfigJson,
} from '../src/core/oidc/index.ts';
import { jwt, nowSec, signingPair } from './helpers/oidc-issuer.ts';
import { withEnv } from './helpers/with-env.ts';

function generateSelfSignedFixture(dir: string, hostname: string): { key: string; cert: string } {
  const cfgPath = join(dir, 'openssl.cnf');
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  writeFileSync(
    cfgPath,
    [
      '[req]',
      'distinguished_name = dn',
      'x509_extensions = v3_ext',
      'prompt = no',
      '[dn]',
      'CN = ' + hostname,
      '[v3_ext]',
      'subjectAltName = DNS:' + hostname + ',IP:127.0.0.1',
      'basicConstraints = CA:TRUE',
      'keyUsage = digitalSignature,keyEncipherment,keyCertSign',
      'extendedKeyUsage = serverAuth',
    ].join('\n') + '\n',
  );
  execFileSync(
    'openssl',
    ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-keyout', keyPath, '-out', certPath, '-config', cfgPath],
    { stdio: 'ignore' },
  );
  return {
    key: readFileSync(keyPath, 'utf8'),
    cert: readFileSync(certPath, 'utf8'),
  };
}

describe('OIDC net-guard strict SSRF classification (GST-6451)', () => {
  const strictWithWildcardAllow: NetGuardV2Policy = {
    strictAlwaysDeny: true,
    httpsOnly: true,
    allowPrivateSuffixesWhenAllowlisted: true,
    allowedPrivateCidrs: ['0.0.0.0/0', '::/0'],
    localInterfaceIps: new Set(['10.0.0.5', 'fd12:3456::5']),
  };

  test('strictAlwaysDeny blocks metadata, loopback, unspecified, multicast, IETF protocol, and IPv6-embedded forms even under 0.0.0.0/0 & ::/0', () => {
    const alwaysDenied = [
      '169.254.169.254',
      '169.254.0.1',
      '100.100.100.100',
      '168.63.129.16',
      '127.0.0.1',
      '127.0.0.2',
      '127.255.255.254',
      '0.0.0.0',
      '0.1.2.3',
      '192.0.0.1',
      '224.0.0.1',
      '240.0.0.1',
      '255.255.255.255',
      '::1',
      '::',
      'fe80::1',
      'fd00:ec2::254',
      'fd00:ec2::1',
      'ff02::1',
      // Embedded IPv4 forms
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:168.63.129.16',
      '::ffff:0:127.0.0.1',
      '::127.0.0.1',
      '64:ff9b::127.0.0.1',
      '64:ff9b:1::127.0.0.1',
      '2002:7f00:0001::1',
      '2002:a9fe:a9fe::1',
      // Teredo encodes inverted IPv4: ~127.0.0.1 = 128.255.255.254 = 80ff:fffe
      '2001:0000:4136:e378:8000:63bf:80ff:fffe',
      // ISATAP with 127.0.0.1
      '2001:db8::5efe:127.0.0.1',
    ];
    for (const ip of alwaysDenied) {
      const verdict = classifyOutboundIp(ip, strictWithWildcardAllow);
      expect(verdict.allowed, `expected ${ip} to be strictly denied`).toBe(false);
    }
  });

  test('strictAlwaysDeny blocks local host interface IPs (direct and IPv4-mapped) BEFORE allowedPrivateCidrs', () => {
    const policy: NetGuardV2Policy = {
      strictAlwaysDeny: true,
      httpsOnly: true,
      allowedPrivateCidrs: ['10.0.0.0/8', 'fd12:3456::/32', '::ffff:10.0.0.0/104'],
      localInterfaceIps: new Set(['10.0.0.5', 'fd12:3456::5']),
    };
    expect(classifyOutboundIp('10.0.0.5', policy)).toMatchObject({ allowed: false, reason: 'local_interface_ip' });
    expect(classifyOutboundIp('fd12:3456::5', policy)).toMatchObject({ allowed: false, reason: 'local_interface_ip' });
    expect(classifyOutboundIp('::ffff:10.0.0.5', policy)).toMatchObject({ allowed: false, reason: 'local_interface_ip' });
    // Non-local sibling in the same allowlisted CIDR succeeds!
    expect(classifyOutboundIp('10.0.0.99', policy)).toMatchObject({ allowed: true, matchedAllowlist: true });
    expect(classifyOutboundIp('fd12:3456::99', policy)).toMatchObject({ allowed: true, matchedAllowlist: true });
  });

  test('private LAN/Tailscale/Docker IdPs denied by default and allowed only when explicitly matched by allowedPrivateCidrs', async () => {
    const defaultPolicy: NetGuardV2Policy = {
      strictAlwaysDeny: true,
      httpsOnly: true,
      allowPrivateSuffixesWhenAllowlisted: true,
      localInterfaceIps: new Set(),
    };
    expect(classifyOutboundIp('10.10.0.50', defaultPolicy).allowed).toBe(false);
    expect(classifyOutboundIp('100.64.1.2', defaultPolicy).allowed).toBe(false);
    expect(classifyOutboundIp('fd12:3456::10', defaultPolicy).allowed).toBe(false);

    // .local and .internal refused without allowedPrivateCidrs
    expect(() => validateOutboundUrl('https://idp.corp.internal/.well-known/openid-configuration', defaultPolicy)).toThrow(NetGuardV2Error);
    expect(() => validateOutboundUrl('https://sso.home.local/.well-known/openid-configuration', defaultPolicy)).toThrow(NetGuardV2Error);

    const lanPolicy: NetGuardV2Policy = {
      ...defaultPolicy,
      allowedPrivateCidrs: ['10.10.0.0/16', '100.64.0.0/10'],
    };
    // Explicit metadata hostnames remain blocked EVEN with allowedPrivateCidrs
    for (const badHost of ['metadata.google.internal', 'sub.metadata.google.internal', 'metadata.azure.internal', 'instance-data', 'localhost', 'idp.localhost']) {
      expect(() => validateOutboundUrl(`https://${badHost}/.well-known/openid-configuration`, lanPolicy)).toThrow(NetGuardV2Error);
    }

    // Non-metadata .internal/.local passes when EVERY resolved IP is in allowedPrivateCidrs
    const ok = await resolveAndPinOutboundTarget('https://idp.corp.internal/.well-known/openid-configuration', {
      policy: lanPolicy,
      lookupAll: async () => [{ address: '10.10.0.50', family: 4 }],
    });
    expect(ok.pinnedIp).toBe('10.10.0.50');
    expect(ok.matchedAllowlist).toBe(true);

    // .internal resolving to a non-allowlisted public IP is refused fail-closed
    await expect(
      resolveAndPinOutboundTarget('https://idp.corp.internal/.well-known/openid-configuration', {
        policy: lanPolicy,
        lookupAll: async () => [{ address: '93.184.216.34', family: 4 }],
      }),
    ).rejects.toThrow(NetGuardV2Error);
  });

  test('oidcPinnedHttpsGet structurally rejects http:// even with allowedPrivateCidrs', async () => {
    await expect(
      oidcPinnedHttpsGet({
        url: 'http://10.10.0.50/.well-known/openid-configuration',
        allowedPrivateCidrs: ['10.0.0.0/8'],
      }),
    ).rejects.toMatchObject({ code: 'insecure_scheme_rejected' });
  });
});

describe('OIDC net-guard real TLS transport: proxy bypass, decompression caps, redirects & multi-IP fallback', () => {
  let certDir = '';
  let caCert = '';
  let serverKey = '';
  let wrongCaCert = '';
  let server: HttpsServer;
  let badCertServer: HttpsServer;
  let port = 0;
  let badCertPort = 0;
  let deadPort = 0;

  beforeAll(async () => {
    certDir = mkdtempSync(join(tmpdir(), 'gbrain-oidc-tls-'));
    const good = generateSelfSignedFixture(certDir, 'idp.acme-example.test');
    caCert = good.cert;
    serverKey = good.key;
    const wrongDir = mkdtempSync(join(tmpdir(), 'gbrain-oidc-tls-bad-'));
    const wrong = generateSelfSignedFixture(wrongDir, 'wrong.acme-example.test');
    wrongCaCert = wrong.cert;
    rmSync(wrongDir, { recursive: true, force: true });

    server = createHttpsServer({ key: good.key, cert: good.cert }, (req, res) => {
      if (req.url === '/ok-json') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ issuer: 'https://idp.acme-example.test', ok: true }));
        return;
      }
      if (req.url === '/gzip-ok') {
        const body = gzipSync(Buffer.from(JSON.stringify({ compressed: 'gzip' })));
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
        res.end(body);
        return;
      }
      if (req.url === '/deflate-ok') {
        const body = deflateSync(Buffer.from(JSON.stringify({ compressed: 'deflate' })));
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'deflate' });
        res.end(body);
        return;
      }
      if (req.url === '/br-ok') {
        const body = brotliCompressSync(Buffer.from(JSON.stringify({ compressed: 'br' })));
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'br' });
        res.end(body);
        return;
      }
      if (req.url === '/gzip-bomb') {
        // 512 KiB of zeroes compresses to ~600 bytes on wire, well below raw cap, exceeding 256 KiB decoded cap!
        const bomb = gzipSync(Buffer.alloc(OIDC_MAX_RESPONSE_BYTES + 64 * 1024, 0x41));
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
        res.end(bomb);
        return;
      }
      if (req.url === '/chunked-huge') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' });
        const chunk = Buffer.alloc(64 * 1024, 0x61);
        for (let i = 0; i < 6; i++) res.write(chunk);
        res.end();
        return;
      }
      if (req.url === '/redirect-302') {
        res.writeHead(302, { Location: 'https://idp.acme-example.test/ok-json' });
        res.end();
        return;
      }
      if (req.url === '/redirect-304') {
        res.writeHead(304);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    badCertServer = createHttpsServer({ key: wrong.key, cert: wrong.cert }, (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"should_never_read":true}');
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    await new Promise<void>((resolve) => badCertServer.listen(0, '127.0.0.1', resolve));
    badCertPort = (badCertServer.address() as AddressInfo).port;

    // Reserve and immediately close a port so connections get immediate ECONNREFUSED
    const ephemeral = createHttpsServer({ key: good.key, cert: good.cert });
    await new Promise<void>((resolve) => ephemeral.listen(0, '127.0.0.1', resolve));
    deadPort = (ephemeral.address() as AddressInfo).port;
    await new Promise<void>((resolve) => ephemeral.close(() => resolve()));
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => badCertServer.close(() => resolve()));
    rmSync(certDir, { recursive: true, force: true });
  });

  // Test-only loopback policy for connecting to the local self-signed HTTPS fixture
  const testLoopbackPolicy: NetGuardV2Policy = {
    httpsOnly: true,
    allowedPrivateCidrs: ['127.0.0.0/8', '::1/128'],
    blockLocalInterfaceIps: false,
  };

  test('ignores ambient HTTPS_PROXY / HTTP_PROXY / ALL_PROXY and verifies pinned TLS SNI + cert', async () => {
    await withEnv(
      {
        HTTPS_PROXY: 'http://127.0.0.1:1',
        HTTP_PROXY: 'http://127.0.0.1:1',
        ALL_PROXY: 'http://127.0.0.1:1',
      },
      async () => {
        const res = await pinnedOutboundRequest({
          url: `https://idp.acme-example.test:${port}/ok-json`,
          method: 'GET',
          policy: testLoopbackPolicy,
          lookupAll: async () => [{ address: '127.0.0.1', family: 4 }],
          ca: caCert,
          maxResponseBytes: OIDC_MAX_RESPONSE_BYTES,
          maxRedirects: 0,
          decodeContentEncoding: true,
          rejectAll3xx: true,
        });
        expect(res.statusCode).toBe(200);
        expect(res.pinnedIp).toBe('127.0.0.1');
        expect(Object.getPrototypeOf(res.headers)).toBeNull();
        expect(JSON.parse(res.body)).toEqual({ issuer: 'https://idp.acme-example.test', ok: true });
      },
    );
  });

  test('decodes valid gzip/deflate/br responses and rejects gzip decompression bombs and >256 KiB chunked streams', async () => {
    for (const [path, expected] of [
      ['/gzip-ok', { compressed: 'gzip' }],
      ['/deflate-ok', { compressed: 'deflate' }],
      ['/br-ok', { compressed: 'br' }],
    ] as const) {
      const res = await pinnedOutboundRequest({
        url: `https://idp.acme-example.test:${port}${path}`,
        method: 'GET',
        policy: testLoopbackPolicy,
        lookupAll: async () => [{ address: '127.0.0.1', family: 4 }],
        ca: caCert,
        maxResponseBytes: OIDC_MAX_RESPONSE_BYTES,
        maxRedirects: 0,
        decodeContentEncoding: true,
        rejectAll3xx: true,
      });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual(expected);
    }

    await expect(
      pinnedOutboundRequest({
        url: `https://idp.acme-example.test:${port}/gzip-bomb`,
        method: 'GET',
        policy: testLoopbackPolicy,
        lookupAll: async () => [{ address: '127.0.0.1', family: 4 }],
        ca: caCert,
        maxResponseBytes: OIDC_MAX_RESPONSE_BYTES,
        maxRedirects: 0,
        decodeContentEncoding: true,
        rejectAll3xx: true,
      }),
    ).rejects.toMatchObject({ code: 'response_too_large' });

    await expect(
      pinnedOutboundRequest({
        url: `https://idp.acme-example.test:${port}/chunked-huge`,
        method: 'GET',
        policy: testLoopbackPolicy,
        lookupAll: async () => [{ address: '127.0.0.1', family: 4 }],
        ca: caCert,
        maxResponseBytes: OIDC_MAX_RESPONSE_BYTES,
        maxRedirects: 0,
        decodeContentEncoding: true,
        rejectAll3xx: true,
      }),
    ).rejects.toMatchObject({ code: 'response_too_large' });
  });

  test('rejects all 3xx responses (including 302 and 304) when rejectAll3xx=true & maxRedirects=0', async () => {
    for (const path of ['/redirect-302', '/redirect-304']) {
      await expect(
        pinnedOutboundRequest({
          url: `https://idp.acme-example.test:${port}${path}`,
          method: 'GET',
          policy: testLoopbackPolicy,
          lookupAll: async () => [{ address: '127.0.0.1', family: 4 }],
          ca: caCert,
          maxRedirects: 0,
          rejectAll3xx: true,
        }),
      ).rejects.toMatchObject({ code: 'redirect_disallowed' });
    }
  });

  test('sequentially falls back across vetted IPs on pre-handshake connect refusal, NEVER on TLS cert mismatch', async () => {
    const tried: string[] = [];
    // ::1 has no listener on `port` (ECONNREFUSED), 127.0.0.1 has our HTTPS server -> falls back cleanly!
    const res = await pinnedOutboundRequest({
      url: `https://idp.acme-example.test:${port}/ok-json`,
      method: 'GET',
      policy: testLoopbackPolicy,
      lookupAll: async () => [
        { address: '::1', family: 6 },
        { address: '127.0.0.1', family: 4 },
      ],
      ca: caCert,
      fallbackAllResolvedIps: true,
      beforeConnect: (t) => tried.push(t.pinnedIp),
    });
    expect(res.statusCode).toBe(200);
    expect(res.pinnedIp).toBe('127.0.0.1');
    expect(tried).toEqual(['::1', '127.0.0.1']);

    // TLS cert mismatch on first IP MUST NOT fall back to second IP!
    const tlsTried: string[] = [];
    await expect(
      pinnedOutboundRequest({
        url: `https://idp.acme-example.test:${badCertPort}/ok-json`,
        method: 'GET',
        policy: testLoopbackPolicy,
        lookupAll: async () => [
          { address: '127.0.0.1', family: 4 },
          { address: '127.0.0.2', family: 4 },
        ],
        ca: [caCert, wrongCaCert],
        fallbackAllResolvedIps: true,
        beforeConnect: (t) => tlsTried.push(t.pinnedIp),
      }),
    ).rejects.toBeInstanceOf(NetGuardV2Error);
    expect(tlsTried).toEqual(['127.0.0.1']);
    expect(deadPort).toBeGreaterThan(0);
  });

  test('end-to-end ExternalOidcVerifier over real TLS pinned transport (gzipped discovery + JWKS + UserInfo) and default oidcPinnedHttpsGet loopback refusal', async () => {
    const pair = signingPair('ES256');
    const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'tls-k1', alg: 'ES256', use: 'sig' };
    const idpServer = createHttpsServer({ key: serverKey, cert: caCert }, (req, res) => {
      const origin = 'https://idp.acme-example.test:' + (idpServer.address() as AddressInfo).port;
      if (req.url === '/.well-known/openid-configuration') {
        const body = gzipSync(Buffer.from(JSON.stringify({
          issuer: origin,
          jwks_uri: origin + '/jwks.json',
          userinfo_endpoint: origin + '/userinfo',
        })));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Encoding': 'gzip' });
        res.end(body);
        return;
      }
      if (req.url === '/jwks.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ keys: [jwk] }));
        return;
      }
      if (req.url === '/userinfo') {
        if (!req.headers.authorization?.startsWith('Bearer ')) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_token' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ sub: 'alice-tls', groups: ['team-writers'] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => idpServer.listen(0, '127.0.0.1', () => resolve()));
    const idpPort = (idpServer.address() as AddressInfo).port;
    const issuerOrigin = 'https://idp.acme-example.test:' + idpPort;
    const mcpResource = new URL('https://brain.acme-example.test/mcp');

    try {
      const cfg = parseOidcConfigJson(
        JSON.stringify({
          issuer: issuerOrigin,
          groups_from: 'userinfo',
          mappings: [{ group: 'team-writers', client: 'gbrain_cl_writers' }],
        }),
        { mcpResourceUrl: mcpResource },
      );

      // 1. Default transport (oidcPinnedHttpsGet) refuses loopback even under 0.0.0.0/0
      const loopbackCfg = parseOidcConfigJson(
        JSON.stringify({
          issuer: 'https://127.0.0.1:' + idpPort,
          allowed_private_cidrs: ['0.0.0.0/0'],
          mappings: [{ group: 'team-writers', client: 'gbrain_cl_writers' }],
        }),
        { mcpResourceUrl: mcpResource },
      );
      const defaultCache = new OidcDiscoveryCache({ config: loopbackCfg, now: () => nowSec * 1000 });
      await expect(defaultCache.getMetadata()).rejects.toMatchObject({
        name: 'OidcConfigError',
        code: 'oidc_transport_rejected',
      });

      // 2. Transient DNS errors from net-guard (dns_timeout, dns_no_records) map to OidcProviderUnavailableError
      for (const dnsCode of ['dns_timeout', 'dns_no_records'] as const) {
        const dnsCache = new OidcDiscoveryCache({
          config: cfg,
          now: () => nowSec * 1000,
          fetchHttps: async () => {
            throw new NetGuardV2Error(dnsCode, 'simulated ' + dnsCode);
          },
        });
        await expect(dnsCache.getMetadata()).rejects.toBeInstanceOf(OidcProviderUnavailableError);
      }

      // 3. Full real TLS pinned transport -> discovery -> JWKS -> signature -> UserInfo -> VerifiedOidcIdentity
      const verifier = new ExternalOidcVerifier({
        config: cfg,
        now: () => nowSec * 1000,
        fetchHttps: async (opts) => {
          const r = await pinnedOutboundRequest({
            url: opts.url,
            method: 'GET',
            headers: { Accept: 'application/json', 'Accept-Encoding': 'gzip, deflate, br, identity', ...(opts.headers ?? {}) },
            policy: testLoopbackPolicy,
            lookupAll: async () => [{ address: '127.0.0.1', family: 4 }],
            ca: caCert,
            timeoutMs: opts.timeoutMs ?? 10_000,
            maxResponseBytes: opts.maxResponseBytes ?? OIDC_MAX_RESPONSE_BYTES,
            maxRedirects: 0,
            fallbackAllResolvedIps: true,
            decodeContentEncoding: true,
            rejectAll3xx: true,
          });
          return {
            statusCode: r.statusCode,
            headers: r.headers,
            body: r.bodyBuffer ?? Buffer.from(r.body, 'utf8'),
            pinnedIp: r.pinnedIp,
            finalUrl: r.finalUrl,
          };
        },
      });
      const tok = jwt(
        pair.privateKey,
        'ES256',
        { iss: issuerOrigin, sub: 'alice-tls', aud: mcpResource.href, groups: undefined },
        { kid: 'tls-k1', typ: 'at+jwt' },
      );
      expect(verifier.claims(tok)).toBe(true);
      const id = await verifier.verifyIdentity(tok);
      expect(id.issuer).toBe(issuerOrigin);
      expect(id.subject).toBe('alice-tls');
      expect(id.matchedGroup).toBe('team-writers');
      expect(id.clientId).toBe('gbrain_cl_writers');
      expect(id.subjectKey.startsWith('oidc:')).toBe(true);
      expect(id.actorTag.startsWith('oidc:')).toBe(true);
      expect(OidcConfigError.name).toBe('OidcConfigError');
    } finally {
      await new Promise<void>((resolve) => idpServer.close(() => resolve()));
    }
  });

  test('completes Content-Length: 0 and 204 responses without waiting for socket close, rejects truncated Content-Length, and preserves relay CIDR back-compat', async () => {
    // Relay CIDR back-compat: parseStrictCidr accepts leading-zero prefixes while OIDC config rejects them
    expect(parseStrictCidr('10.0.0.0/08')).not.toBeNull();
    expect(parseStrictCidr('fd00::/064')).not.toBeNull();
    expect(() =>
      parseOidcConfigJson(
        JSON.stringify({
          issuer: 'https://idp.acme-example.test',
          allowed_private_cidrs: ['10.0.0.0/08'],
          mappings: [{ group: 'readers', client: 'c1' }],
        }),
        { mcpResourceUrl: new URL('https://brain.acme-example.test/mcp') },
      ),
    ).toThrow(OidcConfigError);

    // Delayed-close server: responds with Content-Length: 0 / 204 and holds socket open until teardown
    const openSockets = new Set<import('node:net').Socket>();
    const edgeServer = createHttpsServer({ key: serverKey, cert: caCert }, (req, res) => {
      if (req.url === '/empty-200') {
        res.socket?.write('HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: keep-alive\r\n\r\n');
        return;
      }
      if (req.url === '/no-content-204') {
        res.socket?.write('HTTP/1.1 204 No Content\r\nConnection: keep-alive\r\n\r\n');
        return;
      }
      if (req.url === '/head-sized') {
        res.socket?.write('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 9999999\r\nConnection: keep-alive\r\n\r\n');
        return;
      }
      if (req.url === '/truncated') {
        res.socket?.write('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"partial":true');
        res.socket?.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    edgeServer.on('connection', (s) => {
      openSockets.add(s);
      s.once('close', () => openSockets.delete(s));
    });
    await new Promise<void>((resolve) => edgeServer.listen(0, '127.0.0.1', () => resolve()));
    const edgePort = (edgeServer.address() as AddressInfo).port;
    try {
      const emptyRes = await pinnedOutboundRequest({
        url: 'https://idp.acme-example.test:' + edgePort + '/empty-200',
        method: 'POST',
        body: '{}',
        policy: testLoopbackPolicy,
        lookupAll: async () => [{ address: '127.0.0.1', family: 4 }],
        ca: caCert,
        timeoutMs: 400,
      });
      expect(emptyRes.statusCode).toBe(200);
      expect(emptyRes.body).toBe('');

      const noContentRes = await pinnedOutboundRequest({
        url: 'https://idp.acme-example.test:' + edgePort + '/no-content-204',
        method: 'POST',
        body: '{}',
        policy: testLoopbackPolicy,
        lookupAll: async () => [{ address: '127.0.0.1', family: 4 }],
        ca: caCert,
        timeoutMs: 400,
      });
      expect(noContentRes.statusCode).toBe(204);
      expect(noContentRes.body).toBe('');

      const headRes = await pinnedOutboundRequest({
        url: 'https://idp.acme-example.test:' + edgePort + '/head-sized',
        method: 'HEAD',
        policy: testLoopbackPolicy,
        lookupAll: async () => [{ address: '127.0.0.1', family: 4 }],
        ca: caCert,
        maxResponseBytes: 1024,
        timeoutMs: 400,
      });
      expect(headRes.statusCode).toBe(200);
      expect(headRes.headers['content-length']).toBe('9999999');
      expect(headRes.body).toBe('');

      await expect(
        pinnedOutboundRequest({
          url: 'https://idp.acme-example.test:' + edgePort + '/truncated',
          method: 'GET',
          policy: testLoopbackPolicy,
          lookupAll: async () => [{ address: '127.0.0.1', family: 4 }],
          ca: caCert,
          timeoutMs: 1_000,
        }),
      ).rejects.toMatchObject({ code: 'truncated_response' });
    } finally {
      for (const s of openSockets) s.destroy();
      await new Promise<void>((resolve) => edgeServer.close(() => resolve()));
    }
  });
});
