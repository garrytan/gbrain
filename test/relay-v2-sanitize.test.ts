/**
 * PR 1 tests for coding-safe relayV2Sanitize(), safe buildEnvSecretNeedles(),
 * workspace path hygiene, and 16 KiB streaming hold-back buffer:
 *  - path-heavy coding diffs, git SHAs, bare URLs pass cleanly
 *  - gbrain_rl_ and gbrain_rs_ tokens blocked (full & short)
 *  - buildEnvSecretNeedles ignores bare URLs, *_PATH/*_FILE/*_DIR/*_BIN, and unanchored names
 *  - forbidden paths (~/.ssh, ~/.aws, ~/.gnupg, <GBRAIN_HOME>/relay, /etc/shadow, traversal) blocked
 *  - 16 KiB hold-back split-JWT + >= 2s idle pause leaks ZERO 8-char secret substrings
 */
import { describe, expect, test } from 'bun:test';
import { scanText } from '../src/core/secret-scan.ts';
import {
  RELAY_V2_STREAM_HOLD_BACK_BYTES,
  RELAY_V2_STREAM_STALL_NOTICE,
  RelayV2StreamSanitizer,
  buildEnvSecretNeedles,
  relayV2Sanitize,
} from '../src/relay-session/sanitize.ts';

const SAMPLE_HEX_64 = '0123456789abcdef'.repeat(4);

function makeLargeJwt(payloadBytes = 10_000): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      sub: 'alice-example',
      scope: 'session:control',
      pad: 'A'.repeat(payloadBytes),
    }),
  ).toString('base64url');
  const sig = Buffer.from('signature-secret-bytes-999999999999999999999999').toString('base64url');
  return `${header}.${payload}.${sig}`;
}

describe('relayV2Sanitize & buildEnvSecretNeedles', () => {
  test('allows path-heavy coding diffs, git SHAs, bare URLs, and rewrites allowed workspace roots', () => {
    const wsRoot = '/tmp/alice-example/my-app';
    const diff = [
      'diff --git a/src/relay-session/auth.ts b/src/relay-session/auth.ts',
      'index 4a8f12c90e1d3b5a7c9e0f1234567890abcdef12..9f0e1d2c3b4a59687766554433221100fedcba98 100644',
      '--- a/src/relay-session/auth.ts',
      '+++ b/src/relay-session/auth.ts',
      '@@ -12,4 +12,6 @@',
      '+// Edited file: /tmp/alice-example/my-app/src/relay-session/auth.ts',
      '+const endpoint = "http://127.0.0.1:8720/relay/v2/mcp";',
      '+const docs = "https://api.openai.com/v1";',
      '+const token = readTokenFromFile();',
    ].join('\n');

    const env = {
      GBRAIN_HOME: '/tmp/alice-example/.gbrain',
      GBRAIN_RELAY_V2_CORE_URL: 'http://127.0.0.1:8720',
      OPENAI_BASE_URL: 'https://api.openai.com/v1',
      GBRAIN_RELAY_V2_TOKEN_FILE: '/tmp/alice-example/.gbrain/relay/operator-v2.token',
      KEYBOARD_LAYOUT: 'us-qwerty-long-value',
      AUTHOR_NAME: 'alice-example-author',
    };

    const res = relayV2Sanitize({ diff, path: `${wsRoot}/src/index.ts` }, {
      env,
      allowedWorkspaceRoots: [wsRoot],
      gbrainHome: '/tmp/alice-example/.gbrain',
      homeDir: '/tmp/alice-example',
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.path).toBe('<workspace>/src/index.ts');
      expect(res.value.diff).toContain('<workspace>/src/relay-session/auth.ts');
      expect(res.value.diff).toContain('http://127.0.0.1:8720/relay/v2/mcp');
      expect(res.value.diff).toContain('https://api.openai.com/v1');
    }
  });

  test('buildEnvSecretNeedles never flags bare URLs, file pointers, or unanchored names, but extracts embedded URL secrets', () => {
    const needles = buildEnvSecretNeedles({
      GBRAIN_RELAY_V2_CORE_URL: 'http://127.0.0.1:8720',
      OPENAI_BASE_URL: 'https://api.openai.com/v1',
      DATABASE_URL: 'postgres://localhost:5432/gbrain',
      GBRAIN_RELAY_V2_TOKEN_FILE: '/tmp/secret-location/operator-v2.token',
      GBRAIN_RELAY_V2_SECRET_PATH: '/tmp/secret-location/worker-v2.secret',
      TLS_KEY_DIR: '/etc/ssl/private-keys',
      AUTH_BIN: '/usr/local/bin/auth-helper',
      KEYBOARD_LAYOUT: 'colemak-dh-wide',
      AUTHOR_NAME: 'alice-example',
      CREDENTIAL_DSN: [
        'postgres://',
        'admin',
        ':',
        'UltraSecretPass9876',
        '@db.acme-example.internal:5432/app?token=',
        'QuerySecretToken5555',
      ].join(''),
      MY_API_KEY: ['custom', 'secret', 'value', '1234'].join('-'),
    });

    // Bare URLs and hostnames must NOT appear
    expect(needles).not.toContain('http://127.0.0.1:8720');
    expect(needles).not.toContain('https://api.openai.com/v1');
    expect(needles).not.toContain('postgres://localhost:5432/gbrain');
    expect(needles).not.toContain('db.acme-example.internal');
    expect(needles).not.toContain('/tmp/secret-location/operator-v2.token');
    expect(needles).not.toContain('colemak-dh-wide');
    expect(needles).not.toContain('alice-example');

    // Real secret components MUST appear (raw + base64)
    expect(needles).toContain('UltraSecretPass9876');
    expect(needles).toContain('QuerySecretToken5555');
    expect(needles).toContain('custom-secret-value-1234');
    expect(needles).toContain(Buffer.from('custom-secret-value-1234').toString('base64'));
  });

  test.each([['a quote', 'made-up"login-000222'], ['a backslash', 'made-up\\login-000333'], ['neither', 'made-up-login-000111']])('a secret with %s stays blocked when it is shown as JSON', (_, secret) => {
    const env = { EXAMPLE_API_KEY: secret };
    for (const text of [`The file says: ${JSON.stringify({ service: 'exa', token: secret })}`, `The file says: ${secret}`]) {
      const out = relayV2Sanitize(text, { env });
      expect(JSON.stringify(out)).not.toContain('login-000');
    }
    expect(JSON.stringify(relayV2Sanitize('The file says: {"plan":"garden \\"house\\" opens in May"}', { env }))).toContain('opens in May');
  });

  test('blocks gbrain_rl_, gbrain_rs_, and gbrain_l1_ tokens in both scanText and relayV2Sanitize', () => {
    const rlToken = `gbrain_rl_${SAMPLE_HEX_64}`;
    const rsToken = `gbrain_rs_${SAMPLE_HEX_64}`;
    const l1Token = `gbrain_l1_${SAMPLE_HEX_64}`;

    expect(scanText(`Authorization: Bearer ${rlToken}`).map((f) => f.pattern)).toEqual(['gbrain_token']);
    expect(scanText(`Authorization: Bearer ${rsToken}`).map((f) => f.pattern)).toEqual(['gbrain_token']);
    expect(scanText(`Authorization: Bearer ${l1Token}`).map((f) => f.pattern)).toEqual(['gbrain_token']);

    let deepL1: unknown = l1Token;
    for (let i = 0; i < 34; i++) deepL1 = { n: deepL1 };

    for (const bad of [
      { msg: rlToken },
      { msg: rsToken },
      { msg: l1Token },
      { msg: 'gbrain_rs_0123456789abcdef' },
      { msg: 'gbrain_rl_0123456789abcdef' },
      { msg: 'gbrain_l1_0123456789abcdef' },
      { [rsToken]: 'key-leak' },
      { [l1Token]: 'key-leak' },
      deepL1,
    ]) {
      const res = relayV2Sanitize(bad, { env: {} });
      expect(res).toEqual({ ok: false, reason: 'secret_blocked' });
    }
  });

  test('blocks forbidden host paths outside allowed workspace roots including parent traversal', () => {
    const opts = {
      env: { GBRAIN_HOME: '/tmp/alice-example/.gbrain' },
      allowedWorkspaceRoots: ['/tmp/alice-example/my-app'],
      gbrainHome: '/tmp/alice-example/.gbrain',
      homeDir: '/tmp/alice-example',
    };

    for (const badPath of [
      '/tmp/alice-example/.gbrain/relay/relay-v2.sqlite',
      '/tmp/alice-example/.ssh/id_ed25519',
      '/tmp/alice-example/.aws/credentials',
      '/tmp/alice-example/.gnupg/pubring.kbx',
      '/etc/shadow',
      '/run/secrets/worker.token',
      '/tmp/alice-example/my-app/../../.ssh/id_rsa',
    ]) {
      expect(relayV2Sanitize({ output: `Reading ${badPath}` }, opts)).toEqual({
        ok: false,
        reason: 'secret_blocked',
      });
    }
  });
});

describe('text that only looks like a key', () => {
  const lookalikes: Record<string, unknown> = {
    'vendor key': { text: 'use ' + ['ghp', 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'].join('_') },
    'signed token': { text: makeLargeJwt(200) },
    'URL with a password': { text: ['postgres://', 'app', ':', 'example-pass-1234', '@db.acme-example.test/app'].join('') },
    'cookie header': { text: 'Cookie: sid=sampleopaque1234567890' },
    'password field': { password: ['hunter', '2', 'prod', 'secret', '999'].join('_') },
  };
  for (const [name, value] of Object.entries(lookalikes)) {
    test(`${name}: passes unchanged between the owner's own sessions, blocked with blockLikelyKeys`, () => {
      expect(relayV2Sanitize(value, { env: {} })).toEqual({ ok: true, value });
      expect(relayV2Sanitize(value, { env: {}, blockLikelyKeys: true })).toEqual({ ok: false, reason: 'secret_blocked' });
    });
  }

  test('a turn that prints such a text streams to the end instead of going silent', () => {
    const streamer = new RelayV2StreamSanitizer({ env: {} });
    const full = `${'Wrote the config.\n'.repeat(1_200)}${makeLargeJwt(9_000)}\n${'Then ran the tests.\n'.repeat(1_200)}`;
    let out = '';
    for (let i = 0; i < full.length; i += 700) {
      const r = streamer.push(full.slice(i, i + 700));
      expect(r.redacted).toBe(false);
      out += r.emit;
    }
    expect(out + streamer.finish().emit).toBe(full);
  });

  test("GBrain's own server tokens are blocked without blockLikelyKeys", () => {
    for (const kind of ['at_', 'rt_', 'cs_', 'code_', '']) {
      expect(relayV2Sanitize({ text: `token: gbrain_${kind}${SAMPLE_HEX_64}` }, { env: {} }).ok, kind).toBe(false);
    }
  });

  test('a secret of this host is still blocked in the same text', () => {
    const own = ['host', 'secret', 'value', '1234'].join('-');
    const text = `${makeLargeJwt(200)} ${own}`;
    expect(relayV2Sanitize({ text }, { env: { SERVICE_API_KEY: own } }).ok).toBe(false);
  });
});

describe('RelayV2StreamSanitizer 16 KiB hold-back buffer', () => {
  test('split 12 KiB JWT + >= 2s idle pause emits inert notice and leaks ZERO 8-char secret substrings', () => {
    const jwt = makeLargeJwt(9_000);
    expect(jwt.length).toBeGreaterThan(11_000);
    expect(jwt.length).toBeLessThan(RELAY_V2_STREAM_HOLD_BACK_BYTES);

    const streamer = new RelayV2StreamSanitizer({
      env: { WORKER_AUTH_TOKEN: jwt },
      holdBackBytes: RELAY_V2_STREAM_HOLD_BACK_BYTES,
      idleStallMs: 2_000,
    });

    let nowMs = 1_700_000_000_000;
    let emitted = '';
    const notices: string[] = [];

    // Stream 20 KiB of harmless prose before the JWT so the hold-back buffer is actively flushing earlier bytes.
    const harmlessLine = 'Compiling module src/relay-session/auth.ts cleanly with zero warnings.\n';
    const prefix = harmlessLine.repeat(320); // ~22 KiB
    for (let i = 0; i < prefix.length; i += 256) {
      const r = streamer.push(prefix.slice(i, i + 256), nowMs);
      expect(r.redacted).toBe(false);
      emitted += r.emit;
      nowMs += 5;
    }
    expect(emitted.length).toBeGreaterThan(4_000);

    // Now stream the first half of the 12 KiB JWT in tiny 19-byte chunks.
    const half = Math.floor(jwt.length / 2);
    for (let i = 0; i < half; i += 19) {
      const r = streamer.push(jwt.slice(i, Math.min(half, i + 19)), nowMs);
      emitted += r.emit;
      nowMs += 2;
    }

    // Simulate a >= 2s pause mid-JWT: MUST NEVER flush raw tail bytes, ONLY emit inert stall notice!
    const idle1 = streamer.checkIdle(nowMs + 2_500);
    expect(idle1.emit).toBe('');
    expect(idle1.notice).toBe(RELAY_V2_STREAM_STALL_NOTICE);
    if (idle1.notice) notices.push(idle1.notice);

    // Second idle check during the same stall emits neither raw bytes nor duplicate notices
    const idle2 = streamer.checkIdle(nowMs + 5_000);
    expect(idle2.emit).toBe('');
    expect(idle2.notice).toBeNull();

    // Stream the second half of the JWT and finish the turn.
    let sawRedacted = false;
    for (let i = half; i < jwt.length; i += 31) {
      const r = streamer.push(jwt.slice(i, Math.min(jwt.length, i + 31)), nowMs + 5_100);
      emitted += r.emit;
      if (r.redacted) sawRedacted = true;
    }
    const fin = streamer.finish();
    emitted += fin.emit;
    if (fin.redacted) sawRedacted = true;

    expect(sawRedacted).toBe(true);
    expect(notices).toEqual([RELAY_V2_STREAM_STALL_NOTICE]);

    // Exhaustive check: ZERO 8-char slices of the JWT header, payload-marker, or signature ever leaked!
    const jwtHeaderSlice = jwt.slice(0, 32);
    const jwtSigSlice = jwt.slice(-32);
    for (let i = 0; i <= jwtHeaderSlice.length - 8; i++) {
      expect(emitted).not.toContain(jwtHeaderSlice.slice(i, i + 8));
    }
    for (let i = 0; i <= jwtSigSlice.length - 8; i++) {
      expect(emitted).not.toContain(jwtSigSlice.slice(i, i + 8));
    }
    expect(emitted).not.toContain(jwt.slice(0, 8));
  });

  test('streams clean > 20 KiB coding output progressively and flushes cleanly on finish()', () => {
    const streamer = new RelayV2StreamSanitizer({ env: {} });
    const full = 'All 12 unit assertions passed in test/relay-v2-store.test.ts.\n'.repeat(400);
    let out = '';
    for (let i = 0; i < full.length; i += 500) {
      const r = streamer.push(full.slice(i, i + 500));
      expect(r.redacted).toBe(false);
      out += r.emit;
    }
    expect(out.length).toBeGreaterThan(0);
    expect(out.length).toBeLessThan(full.length);
    const fin = streamer.finish();
    expect(fin.redacted).toBe(false);
    out += fin.emit;
    expect(out).toBe(full);
  });

  test('R147 regressions: ReDoS-free URL check, whitespace-padded 12 KiB JWT, prefix-shadowing + dot-segment + multi-hop traversal + env needles', () => {
    const startMs = Date.now();
    const evilScheme = 'a.'.repeat(40_000) + '://user:pass';
    const resReDos = relayV2Sanitize(evilScheme, { env: {} });
    expect(resReDos.ok).toBe(true);
    expect(Date.now() - startMs).toBeLessThan(1_000);

    const hdr = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const wsPay = Buffer.from('  ' + JSON.stringify({ sub: 'alice-example', pad: 'z'.repeat(9000) })).toString('base64url');
    expect(wsPay.startsWith('eyJ')).toBe(false);
    const sig = Buffer.from('k'.repeat(64)).toString('base64url');
    expect(relayV2Sanitize({ tok: hdr + '.' + wsPay + '.' + sig }, { env: {}, blockLikelyKeys: true }).ok).toBe(false);

    const customHome = '/var/lib/custom-gbrain';
    const shadowed = 'worktree=' + customHome + '/relay-worktrees/sess_1 secret=' + customHome + '/relay/operator-v2.token';
    expect(relayV2Sanitize(shadowed, { env: {}, gbrainHome: customHome }).ok).toBe(false);

    const bypassSamples = [
      '/etc/./shadow',
      '/etc//shadow',
      '/proc/self/./environ',
      '/run//secrets/worker.token',
      'cat</proc/self/environ',
      '`/etc/shadow`',
      '[/home/alice-example/.ssh/id_rsa]',
      '~/./.ssh/id_ed25519',
      '/home/alice-example/.gbrain/./relay/operator-v2.token',
    ];
    for (const sample of bypassSamples) {
      expect(
        relayV2Sanitize(sample, {
          env: {},
          homeDir: '/home/alice-example',
          gbrainHome: '/home/alice-example/.gbrain',
        }).ok,
        'expected blocked: ' + sample,
      ).toBe(false);
    }

    const multiHop = relayV2Sanitize('/tmp/ws/src/../../other/file.txt', {
      env: {},
      allowedWorkspaceRoots: ['/tmp/ws'],
    });
    expect(multiHop.ok).toBe(true);
    if (multiHop.ok) {
      expect(multiHop.value).toBe('/tmp/ws/src/../../other/file.txt');
    }
    const multiHopSecret = relayV2Sanitize('/tmp/ws/src/../../../etc/shadow', {
      env: {},
      allowedWorkspaceRoots: ['/tmp/ws'],
    });
    expect(multiHopSecret.ok).toBe(false);

    const synthPg = ['pgpass', 'secret', 'value', '1234'].join('_');
    const synthMysql = ['mysql', 'secret', 'value', '5678'].join('_');
    const synthSvc = ['svc', 'apikey', 'value', '9999'].join('_');
    const synthPat = ['pat', 'secret', 'value', 'abcd'].join('_');
    const synthConn = ['conn', 'secret', 'value', 'efgh'].join('_');
    const synthHook = ['https://hooks.slack.com', 'services', 'T00000000', 'B00000000', 'secretHookToken123456789'].join('/');
    const needles = buildEnvSecretNeedles(
      Object.fromEntries([
        ['PWD', '/workspace/gbrain'],
        ['OPENAI_BASE_URL', 'https://api.openai.com/v1'],
        ['PGPASSWORD', synthPg],
        ['MYSQL_PWD', synthMysql],
        ['SERVICE_APIKEY', synthSvc],
        ['GITHUB_PAT', synthPat],
        ['DB_CONNECTION_STRING', synthConn],
        ['SLACK_WEBHOOK_URL', synthHook],
      ]),
    );
    expect(needles).toContain('pgpass_secret_value_1234');
    expect(needles).toContain('mysql_secret_value_5678');
    expect(needles).toContain('svc_apikey_value_9999');
    expect(needles).toContain('pat_secret_value_abcd');
    expect(needles).toContain('conn_secret_value_efgh');
    expect(needles).toContain('secretHookToken123456789');
    expect(needles).not.toContain('/workspace/gbrain');
    expect(needles).not.toContain('https://api.openai.com/v1');

    // Structured object key:value labeled-credential context preserved
    const structuredSecret = relayV2Sanitize(
      { password: ['hunter', '2', 'prod', 'secret', '999'].join('_') },
      { env: {}, blockLikelyKeys: true },
    );
    expect(structuredSecret.ok).toBe(false);
    // Benign structured coding keys still pass
    const structuredBenign = relayV2Sanitize(
      { file: 'src/relay-session/auth.ts', status: 'ok', message: 'All checks passed' },
      { env: {} },
    );
    expect(structuredBenign.ok).toBe(true);

    // Key collision after workspace prefix rewrite fails closed; __proto__ stays an own property
    const collidingObj = { '/tmp/ws/a': 'first', '<workspace>/a': 'second' };
    expect(relayV2Sanitize(collidingObj, { env: {}, allowedWorkspaceRoots: ['/tmp/ws'] }).ok).toBe(false);
    const protoParsed = JSON.parse('{"__proto__":{"polluted":true},"a":"ok"}') as Record<string, unknown>;
    const protoClean = relayV2Sanitize(protoParsed, { env: {} });
    expect(protoClean.ok).toBe(true);
    if (protoClean.ok) {
      expect(Object.prototype.hasOwnProperty.call(protoClean.value, '__proto__')).toBe(true);
      expect((protoClean.value as Record<string, unknown>).polluted).toBeUndefined();
    }

    // Sibling path boundary: /work/app must NEVER corrupt /work/application/file.ts
    const siblingRes = relayV2Sanitize('/work/application/file.ts and /work/app/src/a.ts', {
      env: {},
      allowedWorkspaceRoots: ['/work/app'],
    });
    expect(siblingRes.ok).toBe(true);
    if (siblingRes.ok) {
      expect(siblingRes.value).toBe('/work/application/file.ts and <workspace>/src/a.ts');
    }

    // Unicode whitespace (NBSP / U+2028) ends workspace-root tokens just like ASCII whitespace
    const nbspRes = relayV2Sanitize('see /work/app\u00a0and /work/app\u2028next', {
      env: {},
      allowedWorkspaceRoots: ['/work/app'],
    });
    expect(nbspRes.ok).toBe(true);
    if (nbspRes.ok) {
      expect(nbspRes.value).toBe('see <workspace>\u00a0and <workspace>\u2028next');
    }

    // Transcript rules enabled: Cookie header blocked
    const cookieRes = relayV2Sanitize('Cookie: sid=sampleopaque1234567890', { env: {}, blockLikelyKeys: true });
    expect(cookieRes.ok).toBe(false);

    // Long whitespace-free minified JSON streams progressively without hitting maxPendingBytes or silent drops
    const stream = new RelayV2StreamSanitizer({ env: {} });
    const chunks: string[] = [];
    let emittedBeforeFinish = 0;
    let totalSent = '';
    for (let i = 0; i < 40; i++) {
      const piece = `{"idx":${i},"msg":"${'a'.repeat(4000)}"},`;
      totalSent += piece;
      const res = stream.push(piece);
      expect(res.redacted).toBe(false);
      if (res.emit.length > 0) {
        emittedBeforeFinish += res.emit.length;
        chunks.push(res.emit);
      }
    }
    const fin = stream.finish();
    expect(fin.redacted).toBe(false);
    chunks.push(fin.emit);
    expect(emittedBeforeFinish).toBeGreaterThan(0);
    expect(chunks.join('')).toBe(totalSent);

    // Whitespace-free stream containing a split secret still redacts with zero leaked bytes
    const secStream = new RelayV2StreamSanitizer({ env: {} });
    const rawSecret = ['gbrain_rs', '0123456789abcdef'.repeat(4)].join('_');
    const secOut: string[] = [];
    for (let i = 0; i < 12; i++) {
      const r = secStream.push(`{"i":${i},"p":"${'x'.repeat(2000)}"},`);
      if (r.emit) secOut.push(r.emit);
    }
    const r1 = secStream.push(`{"tok":"${rawSecret.slice(0, 14)}`);
    if (r1.emit) secOut.push(r1.emit);
    const r2 = secStream.push(`${rawSecret.slice(14)}"},`);
    expect(r2.redacted).toBe(true);
    expect(secOut.join('')).not.toContain(rawSecret.slice(0, 12));
    expect(secOut.join('')).not.toContain(rawSecret.slice(14, 24));

    // Configured extra needle longer than 16 KiB expands holdBackBytes automatically so it never straddles a cut
    const longNeedle = 'LONG_SECRET_NEEDLE_' + 'Z'.repeat(18_000);
    const longStream = new RelayV2StreamSanitizer({ env: {}, extraNeedles: [longNeedle] });
    const lOut: string[] = [];
    const l1 = longStream.push('{"p":"' + longNeedle.slice(0, 9_500));
    if (l1.emit) lOut.push(l1.emit);
    const l2 = longStream.push(longNeedle.slice(9_500) + '"}');
    expect(l2.redacted).toBe(true);
    expect(lOut.join('')).not.toContain('LONG_SECRET_NEEDLE_');

    // Small explicit holdBackBytes cannot weaken overlap below 16 KiB or split a 20 KiB JWT before signature arrives
    const bigHdr = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT', pad: 'h'.repeat(1000) })).toString('base64url');
    const bigPay = Buffer.from(JSON.stringify({ sub: 'u1', blob: 'p'.repeat(11_800) })).toString('base64url');
    const bigSig = 'S'.repeat(64);
    const bigJwt = `${bigHdr}.${bigPay}.${bigSig}`;
    expect(bigJwt.length).toBeGreaterThan(16_384);
    expect(bigJwt.length).toBeLessThan(24_578);
    const smallHoldStream = new RelayV2StreamSanitizer({ env: {}, holdBackBytes: 64, extraNeedles: [bigJwt] });
    const jwtOut: string[] = [];
    for (let off = 0; off < bigJwt.length; off += 1024) {
      const r = smallHoldStream.push(bigJwt.slice(off, off + 1024));
      if (r.emit) jwtOut.push(r.emit);
    }
    const jwtFin = smallHoldStream.finish();
    if (jwtFin.emit) jwtOut.push(jwtFin.emit);
    expect(smallHoldStream.isRedacted).toBe(true);
    expect(jwtOut.join('')).toBe('');
  });
});
