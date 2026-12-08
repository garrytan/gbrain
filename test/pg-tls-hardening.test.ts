/**
 * Real-TLS and Postgres v3 wire-protocol integration tests for GST-5004:
 * - TLS 1.3 minimum enforcement and explicit TLS 1.2 opt-out
 * - sslmode=verify-full vs verify-ca vs sslrootcert=<path> vs untrusted/mismatched certs
 * - Default refusal of AuthenticationMD5Password (type 5) before reading password
 * - SCRAM-SHA-256-PLUS (RFC 5929 tls-server-end-point) across RSA/ECDSA/RSA-PSS/SHA-256/384/512
 * - channel_binding=prefer|require|disable downgrade & bypass guards
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import postgres from '#postgres';
import * as db from '../src/core/db.ts';
import { postgresSecurityConnectError } from '../src/core/pg-tls.ts';
import { withEnv } from './helpers/with-env.ts';

interface CertBundle {
  key: Buffer;
  cert: Buffer;
  rawDer: Buffer;
  hashAlg: 'sha256' | 'sha384' | 'sha512';
}

type AuthMode =
  | { kind: 'md5'; salt?: Buffer }
  | { kind: 'cleartext' }
  | { kind: 'trust' }
  | {
      kind: 'scram';
      mechanisms: string[];
      tamperNonce?: boolean;
      badIterations?: string;
      duplicateContinue?: boolean;
      badServerFinal?: boolean;
    };

interface ServerLog {
  sslRequests: number;
  negotiatedTlsProtocol: string | null;
  startupParams: Record<string, string>;
  clientAuthMessages: Buffer[];
  selectedSaslMechanism: string | null;
  clientFirstMessage: string | null;
  clientFinalMessage: string | null;
}

let certDir: string;
let caCertPath: string;
let caCertPem: Buffer;
let badPemPath: string;
const certs: Record<string, CertBundle> = {};

function pemToDer(pem: Buffer): Buffer {
  const b64 = pem.toString('utf8').replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  return Buffer.from(b64, 'base64');
}

function makeSignedCert(
  name: string,
  caKeyPath: string,
  caCrtPath: string,
  opts: {
    keyArgs: string[];
    digest: 'sha256' | 'sha384' | 'sha512';
    san: string;
    pss?: boolean;
  },
): CertBundle {
  const keyPath = join(certDir, `${name}.key`);
  const csrPath = join(certDir, `${name}.csr`);
  const crtPath = join(certDir, `${name}.crt`);
  const extPath = join(certDir, `${name}.ext`);
  writeFileSync(extPath, `subjectAltName=${opts.san}\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n`);
  execFileSync('openssl', ['genpkey', ...opts.keyArgs, '-out', keyPath], { stdio: 'ignore' });
  execFileSync('openssl', ['req', '-new', '-key', keyPath, '-out', csrPath, '-subj', `/CN=${name}`], { stdio: 'ignore' });
  const x509Args = [
    'x509', '-req', '-in', csrPath, '-CA', caCrtPath, '-CAkey', caKeyPath, '-CAcreateserial',
    '-out', crtPath, '-days', '2', `-${opts.digest}`, '-extfile', extPath,
  ];
  if (opts.pss) {
    x509Args.push('-sigopt', 'rsa_padding_mode:pss', '-sigopt', 'rsa_pss_saltlen:digest');
  }
  execFileSync('openssl', x509Args, { stdio: 'ignore' });
  const key = readFileSync(keyPath);
  const cert = readFileSync(crtPath);
  return { key, cert, rawDer: pemToDer(cert), hashAlg: opts.digest };
}

beforeAll(() => {
  certDir = mkdtempSync(join(tmpdir(), 'gbrain-pg-tls-hardening-'));
  const caKeyPath = join(certDir, 'ca.key');
  caCertPath = join(certDir, 'ca.crt');
  badPemPath = join(certDir, 'not-a-cert.pem');
  writeFileSync(badPemPath, 'not a certificate\n');

  const rsaCaCertPath = join(certDir, 'rsa-ca.crt');
  const ecCaKeyPath = join(certDir, 'ec-ca.key');
  const ecCaCertPath = join(certDir, 'ec-ca.crt');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-keyout', caKeyPath, '-out', rsaCaCertPath,
    '-days', '2', '-nodes', '-subj', '/CN=Test GBrain RSA CA',
  ], { stdio: 'ignore' });
  execFileSync('openssl', [
    'ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', ecCaKeyPath,
  ], { stdio: 'ignore' });
  execFileSync('openssl', [
    'req', '-x509', '-new', '-key', ecCaKeyPath, '-out', ecCaCertPath,
    '-days', '2', '-sha256', '-subj', '/CN=Test GBrain EC CA',
  ], { stdio: 'ignore' });
  caCertPem = Buffer.concat([readFileSync(rsaCaCertPath), Buffer.from('\n'), readFileSync(ecCaCertPath)]);
  writeFileSync(caCertPath, caCertPem);

  certs.rsa256 = makeSignedCert('rsa256', caKeyPath, rsaCaCertPath, {
    keyArgs: ['-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:2048'],
    digest: 'sha256',
    san: 'DNS:localhost,IP:127.0.0.1',
  });
  certs.rsa384 = makeSignedCert('rsa384', caKeyPath, rsaCaCertPath, {
    keyArgs: ['-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:2048'],
    digest: 'sha384',
    san: 'IP:127.0.0.1',
  });
  certs.rsa512 = makeSignedCert('rsa512', caKeyPath, rsaCaCertPath, {
    keyArgs: ['-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:2048'],
    digest: 'sha512',
    san: 'IP:127.0.0.1',
  });
  certs.ecdsa256 = makeSignedCert('ecdsa256', ecCaKeyPath, ecCaCertPath, {
    keyArgs: ['-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:prime256v1'],
    digest: 'sha256',
    san: 'IP:127.0.0.1',
  });
  const ecdsaText = execFileSync('openssl', ['x509', '-in', join(certDir, 'ecdsa256.crt'), '-noout', '-text'], { encoding: 'utf8' });
  if (!ecdsaText.includes('ecdsa-with-SHA256')) throw new Error('expected ecdsa-with-SHA256 signature on ecdsa256 fixture');
  certs.rsaPss256 = makeSignedCert('rsa-pss-256', caKeyPath, rsaCaCertPath, {
    keyArgs: ['-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:2048'],
    digest: 'sha256',
    san: 'IP:127.0.0.1',
    pss: true,
  });
  certs.wrongHost = makeSignedCert('wrong-host', caKeyPath, rsaCaCertPath, {
    keyArgs: ['-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:2048'],
    digest: 'sha256',
    san: 'DNS:wrong.example.invalid',
  });

  // Self-signed untrusted cert
  const ssKey = join(certDir, 'selfsigned.key');
  const ssCrt = join(certDir, 'selfsigned.crt');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-keyout', ssKey, '-out', ssCrt,
    '-days', '2', '-nodes', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
  ], { stdio: 'ignore' });
  certs.selfSigned = { key: readFileSync(ssKey), cert: readFileSync(ssCrt), rawDer: pemToDer(readFileSync(ssCrt)), hashAlg: 'sha256' };
}, 30_000);

afterAll(() => {
  if (certDir) rmSync(certDir, { recursive: true, force: true });
});

function pgMsg(type: string, payload: Buffer): Buffer {
  const buf = Buffer.alloc(1 + 4 + payload.length);
  buf[0] = type.charCodeAt(0);
  buf.writeInt32BE(4 + payload.length, 1);
  payload.copy(buf, 5);
  return buf;
}

function authOkAndReady(): Buffer {
  const authOk = Buffer.alloc(4);
  authOk.writeInt32BE(0, 0);
  return Buffer.concat([
    pgMsg('R', authOk),
    pgMsg('Z', Buffer.from('I')),
  ]);
}

function simpleSelectOneResponse(): Buffer {
  const rowDesc = Buffer.concat([
    Buffer.from([0, 1]), // 1 column
    Buffer.from('ok\0'),
    Buffer.alloc(4), // table oid
    Buffer.alloc(2), // attr num
    Buffer.from([0, 0, 0, 23]), // int4 oid
    Buffer.from([0, 4]), // len
    Buffer.from([255, 255, 255, 255]), // typmod
    Buffer.from([0, 0]), // text format
  ]);
  const dataRow = Buffer.concat([
    Buffer.from([0, 1]), // 1 col
    Buffer.from([0, 0, 0, 1]), // len 1
    Buffer.from('1'),
  ]);
  return Buffer.concat([
    pgMsg('T', rowDesc),
    pgMsg('D', dataRow),
    pgMsg('C', Buffer.from('SELECT 1\0')),
    pgMsg('Z', Buffer.from('I')),
  ]);
}

function xorBuf(a: Buffer, b: Buffer): Buffer {
  const out = Buffer.alloc(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i]! ^ b[i]!;
  return out;
}

async function startFakePgServer(opts: {
  tls?: { bundle: CertBundle; minVersion?: tls.SecureVersion; maxVersion?: tls.SecureVersion } | null;
  auth: AuthMode;
  password?: string;
  user?: string;
}): Promise<{ port: number; log: ServerLog; close: () => Promise<void> }> {
  const expectedPass = opts.password ?? 'test-fixture-value';
  const expectedUser = opts.user ?? 'alice';
  const log: ServerLog = {
    sslRequests: 0,
    negotiatedTlsProtocol: null,
    startupParams: {},
    clientAuthMessages: [],
    selectedSaslMechanism: null,
    clientFirstMessage: null,
    clientFinalMessage: null,
  };

  const tlsCtx = opts.tls
    ? tls.createSecureContext({
        key: opts.tls.bundle.key,
        cert: opts.tls.bundle.cert,
        minVersion: opts.tls.minVersion ?? 'TLSv1.3',
        maxVersion: opts.tls.maxVersion ?? 'TLSv1.3',
      })
    : null;

  const sockets = new Set<net.Socket>();
  const server = net.createServer((rawSocket) => {
    sockets.add(rawSocket);
    rawSocket.on('close', () => sockets.delete(rawSocket));
    rawSocket.on('error', () => {});

    let activeSock: net.Socket | tls.TLSSocket = rawSocket;
    let buf: Buffer = Buffer.alloc(0);
    let started = false;
    let scramState: {
      clientFirstBare: string;
      serverFirst: string;
      saltedPassword: Buffer;
      expectedCbind: string;
      combinedNonce: string;
    } | null = null;
    const md5Salt = opts.auth.kind === 'md5' ? (opts.auth.salt ?? Buffer.from([0x11, 0x22, 0x33, 0x44])) : Buffer.alloc(0);

    const attachData = (sock: net.Socket | tls.TLSSocket) => {
      sock.on('data', (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length > 0) {
          if (!started) {
            if (buf.length < 8) return;
            const len = buf.readInt32BE(0);
            if (buf.length < len) return;
            const code = buf.readInt32BE(4);
            const frame = buf.subarray(0, len);
            buf = buf.subarray(len);
            if (code === 80877103) {
              log.sslRequests++;
              // SSLRequest
              if (tlsCtx) {
                sock.write(Buffer.from('S'));
                sock.removeAllListeners('data');
                const tlsSock = new tls.TLSSocket(rawSocket, { isServer: true, secureContext: tlsCtx });
                sockets.add(tlsSock);
                tlsSock.on('close', () => sockets.delete(tlsSock));
                tlsSock.on('error', () => {});
                tlsSock.on('secure', () => {
                  log.negotiatedTlsProtocol = tlsSock.getProtocol();
                });
                activeSock = tlsSock;
                attachData(tlsSock);
                return;
              } else {
                sock.write(Buffer.from('N'));
                continue;
              }
            }
            // StartupMessage
            started = true;
            const parts = frame.subarray(8).toString('utf8').split('\0');
            for (let i = 0; i + 1 < parts.length; i += 2) {
              if (parts[i]) log.startupParams[parts[i]!] = parts[i + 1] ?? '';
            }
            if (opts.auth.kind === 'trust') {
              activeSock.write(authOkAndReady());
            } else if (opts.auth.kind === 'cleartext') {
              const p = Buffer.alloc(4);
              p.writeInt32BE(3, 0);
              activeSock.write(pgMsg('R', p));
            } else if (opts.auth.kind === 'md5') {
              const p = Buffer.alloc(8);
              p.writeInt32BE(5, 0);
              md5Salt.copy(p, 4);
              activeSock.write(pgMsg('R', p));
            } else if (opts.auth.kind === 'scram') {
              const head = Buffer.alloc(4);
              head.writeInt32BE(10, 0);
              const mechs = Buffer.from(opts.auth.mechanisms.join('\0') + '\0\0', 'utf8');
              activeSock.write(pgMsg('R', Buffer.concat([head, mechs])));
            }
            continue;
          }

          if (buf.length < 5) return;
          const msgType = String.fromCharCode(buf[0]!);
          const msgLen = buf.readInt32BE(1);
          if (buf.length < 1 + msgLen) return;
          const payload = buf.subarray(5, 1 + msgLen);
          buf = buf.subarray(1 + msgLen);

          if (msgType === 'p') {
            log.clientAuthMessages.push(Buffer.from(payload));
            if (opts.auth.kind === 'cleartext') {
              const pw = payload.toString('utf8').replace(/\0$/, '');
              if (pw === expectedPass) activeSock.write(authOkAndReady());
              else activeSock.destroy();
            } else if (opts.auth.kind === 'md5') {
              const received = payload.toString('utf8').replace(/\0$/, '');
              const inner = createHash('md5').update(expectedPass + expectedUser).digest('hex');
              const expected = 'md5' + createHash('md5').update(Buffer.concat([Buffer.from(inner), md5Salt])).digest('hex');
              if (received === expected) activeSock.write(authOkAndReady());
              else activeSock.destroy();
            } else if (opts.auth.kind === 'scram') {
              if (!scramState) {
                const nul = payload.indexOf(0);
                const mech = payload.subarray(0, nul).toString('utf8');
                const initLen = payload.readInt32BE(nul + 1);
                const clientFirst = payload.subarray(nul + 5, nul + 5 + initLen).toString('utf8');
                log.selectedSaslMechanism = mech;
                log.clientFirstMessage = clientFirst;
                const comma2 = clientFirst.indexOf(',,');
                const gs2 = clientFirst.slice(0, comma2 + 2);
                const clientFirstBare = clientFirst.slice(comma2 + 2);
                const clientNonce = clientFirstBare.split(',').find((s) => s.startsWith('r='))!.slice(2);
                const serverNonce = (opts.auth.tamperNonce ? 'WRONG-' : clientNonce) + 'srv123456';
                const salt = randomBytes(16);
                const saltB64 = salt.toString('base64');
                const iterStr = opts.auth.badIterations ?? '4096';
                const iter = Number.isInteger(Number(iterStr)) && Number(iterStr) > 0 ? Number(iterStr) : 4096;
                const serverFirst = `r=${serverNonce},s=${saltB64},i=${iterStr}`;
                let expectedCbind: string;
                if (mech === 'SCRAM-SHA-256-PLUS' && opts.tls) {
                  const certDigest = createHash(opts.tls.bundle.hashAlg).update(opts.tls.bundle.rawDer).digest();
                  expectedCbind = Buffer.concat([Buffer.from(gs2, 'utf8'), certDigest]).toString('base64');
                } else {
                  expectedCbind = Buffer.from(gs2, 'utf8').toString('base64');
                }
                const saltedPassword = pbkdf2Sync(expectedPass, salt, iter, 32, 'sha256');
                scramState = { clientFirstBare, serverFirst, saltedPassword, expectedCbind, combinedNonce: serverNonce };
                const head = Buffer.alloc(4);
                head.writeInt32BE(11, 0);
                const msg = pgMsg('R', Buffer.concat([head, Buffer.from(serverFirst, 'utf8')]));
                activeSock.write(msg);
                if (opts.auth.duplicateContinue) activeSock.write(msg);
              } else {
                const clientFinal = payload.toString('utf8');
                log.clientFinalMessage = clientFinal;
                const attrs = Object.fromEntries(clientFinal.split(',').map((s) => [s[0], s.slice(2)]));
                const withoutProof = `c=${attrs.c},r=${attrs.r}`;
                if (attrs.c !== scramState.expectedCbind || attrs.r !== scramState.combinedNonce) {
                  activeSock.destroy();
                  return;
                }
                const authMsg = `${scramState.clientFirstBare},${scramState.serverFirst},${withoutProof}`;
                const clientKey = createHmac('sha256', scramState.saltedPassword).update('Client Key').digest();
                const storedKey = createHash('sha256').update(clientKey).digest();
                const clientSig = createHmac('sha256', storedKey).update(authMsg).digest();
                const expectedProof = xorBuf(clientKey, clientSig).toString('base64');
                if (attrs.p !== expectedProof) {
                  activeSock.destroy();
                  return;
                }
                const serverKey = createHmac('sha256', scramState.saltedPassword).update('Server Key').digest();
                const serverSig = createHmac('sha256', serverKey).update(authMsg).digest().toString('base64');
                const finalHead = Buffer.alloc(4);
                finalHead.writeInt32BE(12, 0);
                const finalVal = opts.auth.badServerFinal ? 'v=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=' : `v=${serverSig}`;
                activeSock.write(Buffer.concat([
                  pgMsg('R', Buffer.concat([finalHead, Buffer.from(finalVal, 'utf8')])),
                  authOkAndReady(),
                ]));
              }
            }
          } else if (msgType === 'Q') {
            activeSock.write(simpleSelectOneResponse());
          } else if (msgType === 'X') {
            activeSock.end();
          }
        }
      });
    };
    attachData(rawSocket);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    log,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('GST-5004: TLS 1.3 minimum and opt-out', () => {
  test('rejects a TLS 1.2-only server by default with postgres_tls13_unsupported, and succeeds with ssl_min_protocol_version=TLSv1.2', async () => {
    const srv = await startFakePgServer({
      tls: { bundle: certs.rsa256!, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' },
      auth: { kind: 'trust' },
    });
    try {
      const blockedUrl = `postgres://alice@127.0.0.1:${srv.port}/db?sslmode=verify-full&sslrootcert=${encodeURIComponent(caCertPath)}`;
      const blockedSql = postgres(blockedUrl, { max: 1, fetch_types: false, prepare: false, connect_timeout: 5, password: 'test-fixture-value' });
      let err: unknown;
      try { await blockedSql.unsafe('SELECT 1'); } catch (e) { err = e; } finally { await blockedSql.end({ timeout: 1 }).catch(() => {}); }
      expect(err).toBeDefined();
      const mapped = await postgresSecurityConnectError(blockedUrl, err);
      expect(mapped?.canonicalCode).toBe('postgres_tls13_unsupported');
      expect(mapped?.suggestion).toContain('ssl_min_protocol_version=TLSv1.2');

      const optOutUrl = `${blockedUrl}&ssl_min_protocol_version=TLSv1.2`;
      const okSql = postgres(optOutUrl, { max: 1, fetch_types: false, prepare: false, connect_timeout: 5, password: 'test-fixture-value' });
      try {
        const rows = await okSql.unsafe('SELECT 1');
        expect(rows.length).toBe(1);
        expect(srv.log.negotiatedTlsProtocol).toBe('TLSv1.2');
        expect('ssl_min_protocol_version' in srv.log.startupParams).toBe(false);
        expect('sslrootcert' in srv.log.startupParams).toBe(false);
      } finally { await okSql.end({ timeout: 1 }).catch(() => {}); }
    } finally {
      await srv.close();
    }
  });
});

describe('GST-5004: verify-full, verify-ca, and sslrootcert', () => {
  test('rejects untrusted self-signed cert under verify-full and maps to postgres_tls_cert_untrusted', async () => {
    const srv = await startFakePgServer({
      tls: { bundle: certs.selfSigned! },
      auth: { kind: 'trust' },
    });
    try {
      const url = `postgres://alice@127.0.0.1:${srv.port}/db?sslmode=verify-full`;
      const sql = postgres(url, { max: 1, fetch_types: false, prepare: false, connect_timeout: 5, password: 'test-fixture-value' });
      let err: unknown;
      try { await sql.unsafe('SELECT 1'); } catch (e) { err = e; } finally { await sql.end({ timeout: 1 }).catch(() => {}); }
      expect(err).toBeDefined();
      const mapped = await postgresSecurityConnectError(url, err);
      expect(mapped?.canonicalCode).toBe('postgres_tls_cert_untrusted');
    } finally {
      await srv.close();
    }
  });

  test('trusted CA without matching IP SAN fails verify-full but succeeds under verify-ca', async () => {
    const srv = await startFakePgServer({
      tls: { bundle: certs.wrongHost! },
      auth: { kind: 'trust' },
    });
    try {
      const fullUrl = `postgres://alice@127.0.0.1:${srv.port}/db?sslmode=verify-full&sslrootcert=${encodeURIComponent(caCertPath)}`;
      const fullSql = postgres(fullUrl, { max: 1, fetch_types: false, prepare: false, connect_timeout: 5, password: 'test-fixture-value' });
      let err: unknown;
      try { await fullSql.unsafe('SELECT 1'); } catch (e) { err = e; } finally { await fullSql.end({ timeout: 1 }).catch(() => {}); }
      expect(err).toBeDefined();
      const mapped = await postgresSecurityConnectError(fullUrl, err);
      expect(mapped?.canonicalCode).toBe('postgres_tls_cert_untrusted');

      const caUrl = `postgres://alice@127.0.0.1:${srv.port}/db?sslmode=verify-ca&sslrootcert=${encodeURIComponent(caCertPath)}`;
      const caSql = postgres(caUrl, { max: 1, fetch_types: false, prepare: false, connect_timeout: 5, password: 'test-fixture-value' });
      try {
        const rows = await caSql.unsafe('SELECT 1');
        expect(rows.length).toBe(1);
        expect(srv.log.negotiatedTlsProtocol).toBe('TLSv1.3');
      } finally { await caSql.end({ timeout: 1 }).catch(() => {}); }
    } finally {
      await srv.close();
    }
  });

  test('rejects invalid sslrootcert PEM, sslrootcert=system with weaker modes including verify-ca, and unsupported security options', () => {
    expect(() => postgres(`postgres://alice@127.0.0.1:5432/db?sslrootcert=${encodeURIComponent(badPemPath)}`)).toThrow(/PEM certificate/);
    expect(() => postgres('postgres://alice@127.0.0.1:5432/db?sslmode=require&sslrootcert=system')).toThrow(/verify-full/);
    expect(() => postgres('postgres://alice@127.0.0.1:5432/db?sslmode=verify-ca&sslrootcert=system')).toThrow(/verify-full/);
    expect(() => postgres('postgres://alice@127.0.0.1:5432/db?require_auth=scram-sha-256')).toThrow(/require_auth/);
    expect(() => postgres('postgres://alice@127.0.0.1:5432/db?sslcrl=/tmp/crl.pem')).toThrow(/sslcrl/);
    expect(() => postgres('postgres://alice@127.0.0.1:5432/db?ssl_max_protocol_version=TLSv1.3')).toThrow(/ssl_max_protocol_version/);
    expect(() => postgres('postgres://alice@127.0.0.1:5432/db?sslcert=/tmp/c.pem')).toThrow(/sslcert/);
    expect(() => postgres('postgres://alice@127.0.0.1:5432/db?sslkey=/tmp/k.pem')).toThrow(/sslkey/);
  });

  test('multi-host fails over from a TLS-refusing host to a TLS 1.3 host and stops boundedly when all hosts refuse TLS', async () => {
    const plain1 = await startFakePgServer({ tls: null, auth: { kind: 'trust' } });
    const plain2 = await startFakePgServer({ tls: null, auth: { kind: 'trust' } });
    const tlsSrv = await startFakePgServer({
      tls: { bundle: certs.rsa256! },
      auth: { kind: 'scram', mechanisms: ['SCRAM-SHA-256-PLUS', 'SCRAM-SHA-256'] },
    });
    try {
      const failoverUrl = `postgres://alice@127.0.0.1:${plain1.port},127.0.0.1:${tlsSrv.port}/db?sslmode=verify-full&sslrootcert=${encodeURIComponent(caCertPath)}`;
      const okSql = postgres(failoverUrl, { max: 1, fetch_types: false, prepare: false, connect_timeout: 5, password: 'test-fixture-value' });
      try {
        const rows = await okSql.unsafe('SELECT 1');
        expect(rows.length).toBe(1);
        expect(plain1.log.sslRequests).toBe(1);
        expect(tlsSrv.log.negotiatedTlsProtocol).toBe('TLSv1.3');
      } finally { await okSql.end({ timeout: 1 }).catch(() => {}); }

      const allPlainUrl = `postgres://alice@127.0.0.1:${plain1.port},127.0.0.1:${plain2.port}/db?sslmode=verify-full&sslrootcert=${encodeURIComponent(caCertPath)}`;
      const failSql = postgres(allPlainUrl, { max: 1, fetch_types: false, prepare: false, connect_timeout: 5, password: 'test-fixture-value' });
      let err: unknown;
      try { await failSql.unsafe('SELECT 1'); } catch (e) { err = e; } finally { await failSql.end({ timeout: 1 }).catch(() => {}); }
      expect((err as { code?: string })?.code).toBe('SSL_REFUSED');
      expect(plain2.log.sslRequests).toBe(1);
    } finally {
      await Promise.all([plain1.close(), plain2.close(), tlsSrv.close()]);
    }
  });

  test('per-host ssl_for_host enforces distinct CA/mode per dialed host and preserves IP-SAN checks', async () => {
    const plainSrv = await startFakePgServer({ tls: null, auth: { kind: 'trust' } });
    const tlsSrv = await startFakePgServer({
      tls: { bundle: certs.rsa256! },
      auth: { kind: 'scram', mechanisms: ['SCRAM-SHA-256-PLUS', 'SCRAM-SHA-256'] },
    });
    const wrongSanSrv = await startFakePgServer({
      tls: { bundle: certs.wrongHost! },
      auth: { kind: 'trust' },
    });
    try {
      // Host 1 (127.0.0.1) refuses TLS under verify-full, host 2 (localhost) succeeds under per-host CA object
      const seenHosts: string[] = [];
      const url = `postgres://alice@127.0.0.1:${plainSrv.port},localhost:${tlsSrv.port}/db`;
      const sql = postgres(url, {
        max: 1, fetch_types: false, prepare: false, connect_timeout: 5, password: 'test-fixture-value',
        ssl_for_host: (h: string) => {
          seenHosts.push(h);
          return h === '127.0.0.1'
            ? 'verify-full'
            : { rejectUnauthorized: true, ca: caCertPem, minVersion: 'TLSv1.3' };
        },
      } as never);
      try {
        expect((await sql.unsafe('SELECT 1')).length).toBe(1);
        expect(seenHosts).toEqual(['127.0.0.1', 'localhost']);
        expect(tlsSrv.log.negotiatedTlsProtocol).toBe('TLSv1.3');
      } finally { await sql.end({ timeout: 1 }).catch(() => {}); }

      // Object TLS config on an IP host still enforces IP-SAN verification (wrongSan must fail, matching IP passes)
      const badIpUrl = `postgres://alice@127.0.0.1:${wrongSanSrv.port}/db`;
      const badIpSql = postgres(badIpUrl, {
        max: 1,
        fetch_types: false,
        prepare: false,
        connect_timeout: 5,
        ssl_for_host: () => ({ rejectUnauthorized: true, ca: caCertPem, minVersion: 'TLSv1.3' }),
      } as never);
      let ipErr: unknown;
      try { await badIpSql.unsafe('SELECT 1'); } catch (e) { ipErr = e; } finally { await badIpSql.end({ timeout: 1 }).catch(() => {}); }
      expect((ipErr as { code?: string })?.code).toBe('ERR_TLS_CERT_ALTNAME_INVALID');

      // Throwing ssl_for_host callback rejects cleanly (no unhandled rejection)
      const throwSql = postgres(`postgres://alice@127.0.0.1:${plainSrv.port}/db`, {
        max: 1, fetch_types: false, prepare: false, connect_timeout: 5,
        ssl_for_host: () => { throw new Error('policy-boom'); },
      } as never);
      let policyErr: unknown;
      try { await throwSql.unsafe('SELECT 1'); } catch (e) { policyErr = e; } finally { await throwSql.end({ timeout: 1 }).catch(() => {}); }
      expect((policyErr as Error)?.message).toContain('policy-boom');

      // Disabled TLS (?sslmode=disable) does not fail pool construction when PGSSLROOTCERT points to a missing file
      await withEnv({ PGSSLROOTCERT: join(certDir, 'does-not-exist.pem') }, async () => {
        const disabledSql = postgres(`postgres://alice@127.0.0.1:${plainSrv.port}/db?sslmode=disable`, {
          max: 1, fetch_types: false, prepare: false, connect_timeout: 5,
        });
        try {
          expect((await disabledSql.unsafe('SELECT 1')).length).toBe(1);
        } finally { await disabledSql.end({ timeout: 1 }).catch(() => {}); }
      });
    } finally {
      await Promise.all([plainSrv.close(), tlsSrv.close(), wrongSanSrv.close()]);
    }
  });
});

describe('GST-5004: MD5 authentication refusal and opt-in', () => {
  test('refuses AuthenticationMD5Password by default before invoking Pass() and maps to postgres_md5_auth_refused', async () => {
    const srv = await startFakePgServer({
      tls: { bundle: certs.rsa256! },
      auth: { kind: 'md5' },
    });
    try {
      let passCalls = 0;
      const url = `postgres://alice@127.0.0.1:${srv.port}/db?sslmode=verify-full&sslrootcert=${encodeURIComponent(caCertPath)}`;
      const sql = postgres(url, {
        max: 1,
        fetch_types: false,
        prepare: false,
        connect_timeout: 5,
        pass: () => { passCalls++; return 'test-fixture-value'; },
      });
      let err: unknown;
      try { await sql.unsafe('SELECT 1'); } catch (e) { err = e; } finally { await sql.end({ timeout: 1 }).catch(() => {}); }
      expect((err as { code?: string })?.code).toBe('POSTGRES_MD5_AUTH_REFUSED');
      expect(passCalls).toBe(0);
      expect(srv.log.clientAuthMessages.length).toBe(0);
      const mapped = await postgresSecurityConnectError(url, err);
      expect(mapped?.canonicalCode).toBe('postgres_md5_auth_refused');
      expect(mapped?.suggestion).toContain('allow_md5_auth=true');
    } finally {
      await srv.close();
    }
  });

  test('allow_md5_auth=false still refuses, while allow_md5_auth=true opts in cleanly', async () => {
    const srv = await startFakePgServer({
      tls: { bundle: certs.rsa256! },
      auth: { kind: 'md5' },
    });
    try {
      const deniedUrl = `postgres://alice@127.0.0.1:${srv.port}/db?sslmode=verify-full&sslrootcert=${encodeURIComponent(caCertPath)}&allow_md5_auth=false`;
      const deniedSql = postgres(deniedUrl, { max: 1, fetch_types: false, prepare: false, connect_timeout: 5, password: 'test-fixture-value' });
      let err: unknown;
      try { await deniedSql.unsafe('SELECT 1'); } catch (e) { err = e; } finally { await deniedSql.end({ timeout: 1 }).catch(() => {}); }
      expect((err as { code?: string })?.code).toBe('POSTGRES_MD5_AUTH_REFUSED');

      const allowedUrl = `postgres://alice@127.0.0.1:${srv.port}/db?sslmode=verify-full&sslrootcert=${encodeURIComponent(caCertPath)}&allow_md5_auth=true`;
      const okSql = postgres(allowedUrl, { max: 1, fetch_types: false, prepare: false, connect_timeout: 5, password: 'test-fixture-value' });
      try {
        const rows = await okSql.unsafe('SELECT 1');
        expect(rows.length).toBe(1);
        expect('allow_md5_auth' in srv.log.startupParams).toBe(false);
      } finally { await okSql.end({ timeout: 1 }).catch(() => {}); }
    } finally {
      await srv.close();
    }
  });
});

describe('GST-5004: SCRAM-SHA-256-PLUS channel binding and downgrade protection', () => {
  test.each(['rsa256', 'rsa384', 'rsa512', 'ecdsa256', 'rsaPss256'] as const)(
    'completes SCRAM-SHA-256-PLUS with RFC 5929 tls-server-end-point binding for %s cert',
    async (certKey) => {
      const srv = await startFakePgServer({
        tls: { bundle: certs[certKey]! },
        auth: { kind: 'scram', mechanisms: ['SCRAM-SHA-256-PLUS', 'SCRAM-SHA-256'] },
      });
      try {
        const url = `postgres://alice@127.0.0.1:${srv.port}/db?sslmode=verify-full&sslrootcert=${encodeURIComponent(caCertPath)}`;
        const sql = postgres(url, { max: 1, fetch_types: false, prepare: false, connect_timeout: 5, password: 'test-fixture-value' });
        try {
          const rows = await sql.unsafe('SELECT 1');
          expect(rows.length).toBe(1);
          expect(srv.log.selectedSaslMechanism).toBe('SCRAM-SHA-256-PLUS');
          expect(srv.log.clientFirstMessage?.startsWith('p=tls-server-end-point,,')).toBe(true);
        } finally { await sql.end({ timeout: 1 }).catch(() => {}); }
      } finally {
        await srv.close();
      }
    },
  );

  test('on TLS server offering only SCRAM-SHA-256, prefer sends y,, (eSws), disable sends n,, (biws), and require refuses', async () => {
    const srv = await startFakePgServer({
      tls: { bundle: certs.rsa256! },
      auth: { kind: 'scram', mechanisms: ['SCRAM-SHA-256'] },
    });
    try {
      const base = `postgres://alice@127.0.0.1:${srv.port}/db?sslmode=verify-full&sslrootcert=${encodeURIComponent(caCertPath)}`;
      const prefSql = postgres(base, { max: 1, fetch_types: false, prepare: false, connect_timeout: 5, password: 'test-fixture-value' });
      try {
        await prefSql.unsafe('SELECT 1');
        expect(srv.log.selectedSaslMechanism).toBe('SCRAM-SHA-256');
        expect(srv.log.clientFirstMessage?.startsWith('y,,')).toBe(true);
        expect(srv.log.clientFinalMessage?.startsWith('c=eSws,')).toBe(true);
      } finally { await prefSql.end({ timeout: 1 }).catch(() => {}); }

      const disSql = postgres(`${base}&channel_binding=disable`, { max: 1, fetch_types: false, prepare: false, connect_timeout: 5, password: 'test-fixture-value' });
      try {
        await disSql.unsafe('SELECT 1');
        expect(srv.log.clientFirstMessage?.startsWith('n,,')).toBe(true);
        expect(srv.log.clientFinalMessage?.startsWith('c=biws,')).toBe(true);
      } finally { await disSql.end({ timeout: 1 }).catch(() => {}); }

      const reqUrl = `${base}&channel_binding=require`;
      const reqSql = postgres(reqUrl, { max: 1, fetch_types: false, prepare: false, connect_timeout: 5, password: 'test-fixture-value' });
      let err: unknown;
      try { await reqSql.unsafe('SELECT 1'); } catch (e) { err = e; } finally { await reqSql.end({ timeout: 1 }).catch(() => {}); }
      expect((err as { code?: string })?.code).toBe('POSTGRES_CHANNEL_BINDING_REQUIRED');
      const mapped = await postgresSecurityConnectError(reqUrl, err);
      expect(mapped?.canonicalCode).toBe('postgres_channel_binding_required');
    } finally {
      await srv.close();
    }
  });

  test('plaintext server advertising PLUS is ignored under prefer (n,,) and refused under require', async () => {
    const srv = await startFakePgServer({
      tls: null,
      auth: { kind: 'scram', mechanisms: ['SCRAM-SHA-256-PLUS', 'SCRAM-SHA-256'] },
    });
    try {
      const base = `postgres://alice@127.0.0.1:${srv.port}/db?sslmode=disable`;
      const prefSql = postgres(base, { max: 1, fetch_types: false, prepare: false, connect_timeout: 5, password: 'test-fixture-value' });
      try {
        await prefSql.unsafe('SELECT 1');
        expect(srv.log.selectedSaslMechanism).toBe('SCRAM-SHA-256');
        expect(srv.log.clientFirstMessage?.startsWith('n,,')).toBe(true);
      } finally { await prefSql.end({ timeout: 1 }).catch(() => {}); }

      const reqSql = postgres(`${base}&channel_binding=require`, { max: 1, fetch_types: false, prepare: false, connect_timeout: 5, password: 'test-fixture-value' });
      let err: unknown;
      try { await reqSql.unsafe('SELECT 1'); } catch (e) { err = e; } finally { await reqSql.end({ timeout: 1 }).catch(() => {}); }
      expect((err as { code?: string })?.code).toBe('POSTGRES_CHANNEL_BINDING_REQUIRED');
    } finally {
      await srv.close();
    }
  });

  test('channel_binding=require refuses trust, cleartext, and MD5 (even with allow_md5_auth=true), while default cleartext still works', async () => {
    for (const auth of [{ kind: 'trust' }, { kind: 'cleartext' }, { kind: 'md5' }] as const) {
      const srv = await startFakePgServer({ tls: { bundle: certs.rsa256! }, auth });
      try {
        const reqUrl = `postgres://alice@127.0.0.1:${srv.port}/db?sslmode=verify-full&sslrootcert=${encodeURIComponent(caCertPath)}&channel_binding=require&allow_md5_auth=true`;
        const reqSql = postgres(reqUrl, { max: 1, fetch_types: false, prepare: false, connect_timeout: 5, password: 'test-fixture-value' });
        let err: unknown;
        try { await reqSql.unsafe('SELECT 1'); } catch (e) { err = e; } finally { await reqSql.end({ timeout: 1 }).catch(() => {}); }
        expect((err as { code?: string })?.code).toBe('POSTGRES_CHANNEL_BINDING_REQUIRED');

        if (auth.kind === 'cleartext') {
          const okUrl = `postgres://alice@127.0.0.1:${srv.port}/db?sslmode=verify-full&sslrootcert=${encodeURIComponent(caCertPath)}`;
          const okSql = postgres(okUrl, { max: 1, fetch_types: false, prepare: false, connect_timeout: 5, password: 'test-fixture-value' });
          try {
            expect((await okSql.unsafe('SELECT 1')).length).toBe(1);
          } finally { await okSql.end({ timeout: 1 }).catch(() => {}); }
        }
      } finally {
        await srv.close();
      }
    }
  });

  test('rejects tampered SCRAM server nonce, bad iteration count, and wrong server verifier cleanly', async () => {
    const cases: Array<{ name: string; auth: AuthMode; expectedCode: string }> = [
      { name: 'tampered nonce', auth: { kind: 'scram', mechanisms: ['SCRAM-SHA-256-PLUS'], tamperNonce: true }, expectedCode: 'SASL_INVALID_MESSAGE' },
      { name: 'zero iterations', auth: { kind: 'scram', mechanisms: ['SCRAM-SHA-256-PLUS'], badIterations: '0' }, expectedCode: 'SASL_INVALID_MESSAGE' },
      { name: 'excessive iterations (>1_000_000)', auth: { kind: 'scram', mechanisms: ['SCRAM-SHA-256-PLUS'], badIterations: '2000001' }, expectedCode: 'SASL_INVALID_MESSAGE' },
      { name: 'duplicate SASLContinue', auth: { kind: 'scram', mechanisms: ['SCRAM-SHA-256-PLUS'], duplicateContinue: true }, expectedCode: 'SASL_INVALID_MESSAGE' },
      { name: 'wrong server final signature', auth: { kind: 'scram', mechanisms: ['SCRAM-SHA-256-PLUS'], badServerFinal: true }, expectedCode: 'SASL_SIGNATURE_MISMATCH' },
    ];
    for (const c of cases) {
      const srv = await startFakePgServer({ tls: { bundle: certs.rsa256! }, auth: c.auth });
      try {
        const url = `postgres://alice@127.0.0.1:${srv.port}/db?sslmode=verify-full&sslrootcert=${encodeURIComponent(caCertPath)}`;
        const sql = postgres(url, { max: 1, fetch_types: false, prepare: false, connect_timeout: 5, password: 'test-fixture-value' });
        let err: unknown;
        try { await sql.unsafe('SELECT 1'); } catch (e) { err = e; } finally { await sql.end({ timeout: 1 }).catch(() => {}); }
        expect((err as { code?: string })?.code).toBe(c.expectedCode);
      } finally {
        await srv.close();
      }
    }
  });

  test('env opt-outs (PGSSLMINPROTOCOLVERSION, GBRAIN_PG_ALLOW_MD5_AUTH) and db.connect coded refusals work end to end', async () => {
    const tls12Srv = await startFakePgServer({
      tls: { bundle: certs.rsa256!, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' },
      auth: { kind: 'md5' },
    });
    try {
      const url = `postgres://alice@127.0.0.1:${tls12Srv.port}/db?sslmode=verify-full&sslrootcert=${encodeURIComponent(caCertPath)}`;

      // db.connect surfaces coded postgres_tls13_unsupported instead of a generic connect failure
      let tlsErr: unknown;
      try { await db.connect({ database_url: url } as never); } catch (e) { tlsErr = e; } finally { await db.disconnect().catch(() => {}); }
      expect((tlsErr as { canonicalCode?: string })?.canonicalCode).toBe('postgres_tls13_unsupported');

      // With PGSSLMINPROTOCOLVERSION=TLSv1.2, handshake passes and db.connect surfaces postgres_md5_auth_refused
      await withEnv({ PGSSLMINPROTOCOLVERSION: 'TLSv1.2', GBRAIN_PG_ALLOW_MD5_AUTH: undefined }, async () => {
        let md5Err: unknown;
        try { await db.connect({ database_url: url } as never); } catch (e) { md5Err = e; } finally { await db.disconnect().catch(() => {}); }
        expect((md5Err as { canonicalCode?: string })?.canonicalCode).toBe('postgres_md5_auth_refused');
      });

      // With both explicit env opt-outs set, connection succeeds
      await withEnv({ PGSSLMINPROTOCOLVERSION: 'TLSv1.2', GBRAIN_PG_ALLOW_MD5_AUTH: '1' }, async () => {
        const sql = postgres(url, { max: 1, fetch_types: false, prepare: false, connect_timeout: 5, password: 'test-fixture-value' });
        try {
          expect((await sql.unsafe('SELECT 1')).length).toBe(1);
        } finally { await sql.end({ timeout: 1 }).catch(() => {}); }
      });
    } finally {
      await tls12Srv.close();
    }
  });
});
