import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createServer } from 'node:http';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import {
  assertAllowedRedirectUrl, buildChildEnvWithBinaryPath, DEFAULT_ATTESTATION_API,
  detectReleaseAsset, downloadWithRedirectAllowlist, parseAttestationBundle,
  RELEASE_BUILDER_ID, resolveBinary, type ResolveBinaryOptions,
} from '../../packages/openclaw-plugin/src/binary.js';
import {
  managedBinaryPathForBrain, profileKeyForConfigPath, readPluginStateFile, readSecureFile,
  resolveBrainDir, resolveGbrainHome, sha256Hex, stateFilePathForBrain, upsertProfileState,
} from '../../packages/openclaw-plugin/src/state.js';

let home: string;
let brainDir: string;
let opts: ResolveBinaryOptions;
let server: ReturnType<typeof createServer> | undefined;
const version = '1.2.3.4';
const asset = 'gbrain-linux-x64';
const bytes = Buffer.from('synthetic release bytes');
const digest = sha256Hex(bytes);

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-install-'));
  brainDir = join(home, '.gbrain');
  opts = {
    brainDir, homeDir: home, env: { PATH: '' }, platform: 'linux', arch: 'x64',
    isMusl: () => false, probeVersion: path => path.startsWith(home) ? version : null, allowDownload: false,
  };
});

afterEach(() => {
  server?.closeAllConnections();
  server?.close();
  server = undefined;
  rmSync(home, { recursive: true, force: true });
});

function executable(path: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes, { mode: 0o755 });
  return path;
}

test('explicit path and PATH preserve a Homebrew symlink across upgrades', async () => {
  const target = executable(join(home, 'Cellar/gbrain/1/bin/gbrain'));
  const path = join(home, 'bin/gbrain');
  mkdirSync(dirname(path));
  symlinkSync(target, path);
  opts.env = { PATH: dirname(path) };
  expect(await resolveBinary({ ...opts, configBinaryPath: path })).toEqual({ path, source: 'config', version });
  expect(await resolveBinary(opts)).toEqual({ path, source: 'path', version });
});

test('an invalid explicit binary never falls through to another binary or a download', async () => {
  let fetched = false;
  const path = executable(join(home, '.local/bin/gbrain'));
  opts.allowDownload = true;
  opts.fetchImpl = (async (_input: unknown): Promise<Response> => { fetched = true; throw new Error(); }) as typeof fetch;
  await expect(resolveBinary({ ...opts, configBinaryPath: join(home, 'missing') })).rejects.toThrow('binaryPath');
  await expect(resolveBinary({ ...opts, configBinaryPath: path, probeVersion: () => null })).rejects.toThrow('binaryPath');
  expect(fetched).toBe(false);
});

test('launchd-omitted directories are searched and prepended to the probe environment once', async () => {
  const path = executable(join(home, '.bun/bin/gbrain'));
  const env = { PATH: '/usr/bin' };
  const child = buildChildEnvWithBinaryPath(path, env);
  expect(child.PATH).toBe(`${dirname(path)}${delimiter}/usr/bin`);
  expect(buildChildEnvWithBinaryPath(path, child)).toEqual(child);
  expect(env.PATH).toBe('/usr/bin');
  let probePath: string | undefined;
  opts.probeVersion = (_, env) => { probePath = env.PATH; return version; };
  expect(await resolveBinary(opts)).toEqual({ path, source: 'standard', version });
  expect(probePath).toBe(dirname(path));
});

test('only Apple Silicon (including Rosetta) and glibc Linux x64 get downloads', () => {
  const mac = { ok: true, asset: 'gbrain-darwin-arm64' } as const;
  expect(detectReleaseAsset({ platform: 'darwin', arch: 'arm64' })).toEqual(mac);
  expect(detectReleaseAsset({ platform: 'darwin', arch: 'x64', isRosetta: () => true })).toEqual(mac);
  expect(detectReleaseAsset({ platform: 'linux', arch: 'x64', isMusl: () => false })).toEqual({ ok: true, asset });
  expect(detectReleaseAsset({ platform: 'linux', arch: 'x64', isMusl: () => true })).toMatchObject({ ok: false, code: 'musl_unsupported' });
  for (const [platform, arch] of [['darwin', 'x64'], ['linux', 'arm64'], ['win32', 'x64']] as const) {
    expect(detectReleaseAsset({ platform, arch, isRosetta: () => false })).toMatchObject({ ok: false, code: 'unsupported_platform' });
  }
});

function bundle(name = asset, sha256 = digest, builder = RELEASE_BUILDER_ID, predicateType = 'https://slsa.dev/provenance/v1') {
  const statement = { predicateType, subject: [{ name, digest: { sha256 } }], predicate: { runDetails: { builder: { id: builder } } } };
  return { dsseEnvelope: { payload: Buffer.from(JSON.stringify(statement)).toString('base64') } };
}

test('malformed and non-provenance attestations cannot authorize a binary', () => {
  expect(parseAttestationBundle({ dsseEnvelope: { payload: 'invalid' } })).toBeNull();
  expect(parseAttestationBundle(bundle(asset, digest, RELEASE_BUILDER_ID, 'other'))).toBeNull();
});

async function mirror(overrides: { version?: string; record?: string; recordStatus?: number; proof?: unknown; status?: number } = {}) {
  const requests: string[] = [];
  const auth: (string | undefined)[] = [];
  server = createServer((req, res) => {
    requests.push(req.url!);
    auth.push(req.headers.authorization);
    switch (req.url) {
      case '/stable/VERSION': return res.end(overrides.version ?? `${version}\n`);
      case '/stable.json':
        res.statusCode = overrides.recordStatus ?? 200;
        return res.end(overrides.record ?? '{"known_bad":[]}');
      case `/download/v${version}/${asset}`:
        return res.writeHead(302, { Location: '/raw' }).end();
      case '/raw': return res.end(bytes);
      case `/proof/sha256:${digest}`:
        res.statusCode = overrides.status ?? 200;
        return res.end(JSON.stringify({ attestations: [{ bundle: overrides.proof ?? bundle() }] }));
      default: return res.writeHead(404).end();
    }
  });
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No mirror port');
  const url = `http://127.0.0.1:${address.port}`;
  opts.allowDownload = true;
  opts.env = {
    PATH: '', GH_TOKEN: 'synthetic-github-value',
    GBRAIN_INSTALL_RELEASES_URL: url, GBRAIN_INSTALL_STABLE_URL: `${url}/stable`,
    GBRAIN_INSTALL_STABLE_RECORD_URL: `${url}/stable.json`, GBRAIN_INSTALL_ATTESTATION_API: `${url}/proof`,
  };
  return { requests, auth, url };
}

test('raw mirrored release is probed only after attestation and installed atomically', async () => {
  const { requests, auth } = await mirror({ proof: bundle(asset, digest.toUpperCase()) });
  const path = managedBinaryPathForBrain(brainDir);
  let staged: string | undefined;
  opts.probeVersion = candidate => {
    if (!candidate.startsWith(home)) return null;
    staged = candidate;
    expect(existsSync(path)).toBe(false);
    expect(requests.at(-1)).toBe(`/proof/sha256:${digest}`);
    expect(statSync(dirname(candidate)).mode & 0o777).toBe(0o700);
    return version;
  };
  expect(await resolveBinary(opts)).toEqual({ path, source: 'managed', version });
  expect(staged).not.toBe(path);
  expect(auth.every(header => header === undefined)).toBe(true);
  expect(readFileSync(path)).toEqual(bytes);
  expect(statSync(path).mode & 0o777).toBe(0o755);
  expect(readdirSync(dirname(path))).toEqual(['gbrain']);
});

for (const [label, overrides, error] of [
  ['invalid VERSION', { version: '1.2.3' }, /VERSION/],
  ['withdrawn', { record: `{"known_bad":["v${version}"]}` }, /known_bad_release/],
  ['corrupt record', { record: '{' }, /stable/i],
  ['record unavailable', { recordStatus: 500 }, /stable/i],
  ['wrong digest', { proof: bundle(asset, 'a'.repeat(64)) }, /provenance/],
  ['wrong builder', { proof: bundle(asset, digest, 'other') }, /provenance/],
  ['wrong asset', { proof: bundle('other') }, /provenance/],
  ['forbidden', { status: 403 }, /provenance_rate_limited/],
  ['rate limited', { status: 429 }, /provenance_rate_limited/],
] as const) {
  test(`rejects ${label} before executing downloaded bytes`, async () => {
    await mirror(overrides);
    let probes = 0;
    opts.probeVersion = path => {
      if (!path.startsWith(home)) return null;
      probes++;
      return version;
    };
    await expect(resolveBinary(opts)).rejects.toThrow(error);
    expect(probes).toBe(0);
    const bin = join(brainDir, 'bin');
    if (existsSync(bin)) expect(readdirSync(bin)).toEqual([]);
  });
}

test('GitHub-only authentication gets exactly one keyless retry', async () => {
  const { url } = await mirror({ recordStatus: 404 });
  delete opts.env!.GBRAIN_INSTALL_ATTESTATION_API;
  const headers: (string | null)[] = [];
  opts.fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).startsWith(url)) return fetch(input, init);
    if (String(input) !== `${DEFAULT_ATTESTATION_API}/sha256:${digest}` || init?.redirect !== 'error') throw new Error();
    headers.push(new Headers(init.headers).get('authorization'));
    return headers.length === 1 ? new Response(null, { status: 403 }) : Response.json({ attestations: [{ bundle: bundle() }] });
  }) as typeof fetch;
  expect((await resolveBinary(opts)).source).toBe('managed');
  expect(headers).toEqual(['Bearer synthetic-github-value', null]);
});

test('version mismatch does not replace the managed file or leave staged bytes', async () => {
  await mirror();
  opts.probeVersion = path => path.startsWith(home) ? '1.2.3.5' : null;
  await expect(resolveBinary(opts)).rejects.toThrow('version_mismatch');
  expect(readdirSync(join(brainDir, 'bin'))).toEqual([]);
});

test('download validates redirects before fetching them and caps the streamed bytes', async () => {
  const destPath = join(home, 'asset');
  const allowedHosts = new Set(['mirror.example']);
  const url = 'https://mirror.example/raw';
  expect(() => assertAllowedRedirectUrl('http://mirror.example', allowedHosts)).toThrow();
  expect(() => assertAllowedRedirectUrl('https://user@mirror.example', allowedHosts)).toThrow();
  let calls = 0;
  const fetchImpl = (async (_input: unknown) => { calls++; return Response.redirect('https://other.example/raw'); }) as typeof fetch;
  await expect(downloadWithRedirectAllowlist(url, { allowedHosts, destPath, fetchImpl })).rejects.toThrow(/host/i);
  expect(calls).toBe(1);
  await expect(downloadWithRedirectAllowlist(url, {
    allowedHosts, destPath, maxBytes: 2, fetchImpl: (async (_input: unknown) => new Response(bytes)) as typeof fetch,
  })).rejects.toThrow(/size|bytes/i);
  expect(existsSync(destPath)).toBe(false);
});

for (const mode of ['stall', 'wall', 'interrupted'] as const) {
  test(`cleans up a partial download on ${mode}`, async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.write('partial');
      if (mode === 'interrupted') setTimeout(() => res.destroy(), 30);
    });
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No port');
    const destPath = join(home, 'partial');
    const pending = downloadWithRedirectAllowlist(`http://127.0.0.1:${address.port}/asset`, {
      destPath, allowedHosts: new Set(['127.0.0.1']), allowHttp: true,
      stallTimeoutMs: mode === 'stall' ? 100 : 5000, maxWallMs: mode === 'wall' ? 100 : 5000,
    });
    if (mode === 'interrupted') await expect(pending).rejects.toThrow();
    else await expect(pending).rejects.toThrow(mode === 'wall' ? /time limit/ : /stalled/);
    expect(existsSync(destPath)).toBe(false);
  });
}

test('validates GBRAIN_HOME before appending .gbrain', () => {
  for (const raw of ['relative', '/dir/../other', '~/../other', '/dir\\..\\other', '/dir\0']) {
    expect(() => resolveGbrainHome(raw, home)).toThrow();
  }
  expect(resolveGbrainHome(' ~ ', home)).toBe(home);
  expect(resolveBrainDir({ GBRAIN_HOME: '~/other' }, home)).toBe(join(home, 'other/.gbrain'));
  expect(resolveBrainDir({}, home)).toBe(brainDir);
});

test('private reads reject loose files, directories, symlinks and oversized files', () => {
  const path = join(home, 'value');
  writeFileSync(path, 'test');
  chmodSync(path, 0o644);
  expect(() => readSecureFile(path, { checkMode0600: true })).toThrow(/0600/);
  chmodSync(path, 0o600);
  expect(() => readSecureFile(path, { maxBytes: 3 })).toThrow();
  expect(() => readSecureFile(home)).toThrow();
  symlinkSync(path, `${path}.link`);
  expect(() => readSecureFile(`${path}.link`)).toThrow();
  expect(readSecureFile(path, { checkMode0600: true })).toBe('test');
});

test('profiles share a private atomic state file without persisting extra token fields', () => {
  const path = stateFilePathForBrain(brainDir);
  expect(readPluginStateFile(path).profiles).toEqual({});
  const keys = ['first', 'second'].map(id => {
    const openclawConfigPath = join(home, id);
    writeFileSync(openclawConfigPath, '{}');
    const profileKey = profileKeyForConfigPath(openclawConfigPath);
    const record = {
      profileKey, openclawConfigPath, keyId: id, keyName: id, token: 'synthetic-secret',
      url: 'http://127.0.0.1:8787/mcp', tokenSha256: sha256Hex(id),
      status: 'active' as const, updatedAt: new Date().toISOString(),
    };
    upsertProfileState(path, record);
    return profileKey;
  });
  symlinkSync(join(home, 'first'), join(home, 'alias'));
  expect(profileKeyForConfigPath(join(home, 'alias'))).toBe(keys[0]);
  expect(Object.keys(readPluginStateFile(path).profiles)).toEqual(keys);
  expect(readFileSync(path, 'utf8')).not.toContain('synthetic-secret');
  expect(statSync(path).mode & 0o777).toBe(0o600);
  writeFileSync(path, 'corrupt');
  expect(() => readPluginStateFile(path)).toThrow();
  symlinkSync(path, `${path}.link`);
  expect(() => readPluginStateFile(`${path}.link`)).toThrow();
});
