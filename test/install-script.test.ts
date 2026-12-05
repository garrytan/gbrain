/**
 * scripts/install.sh against a fake local release: a Bun server stands in for github.com/garrytan/gbrain/releases and
 * for the GitHub attestation API (the script's two test seams), and a shell script stands in for the gbrain binary,
 * recording every run. The checks that matter: nothing downloaded is unpacked or run before its attestation matches,
 * the archive is preferred with the raw binary as fallback, and gbrain's own exit codes 3 and 10 pass through.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(import.meta.dir, '..', 'scripts', 'install.sh');
const BUILDER = 'https://github.com/garrytan/gbrain/.github/workflows/release.yml@refs/heads/master';
const TAG = 'v9.9.9.1';
const TARGET = process.platform === 'darwin' && process.arch === 'arm64' ? 'darwin-arm64' : process.platform === 'linux' && process.arch === 'x64' ? 'linux-x64' : null;
const ASSET = `gbrain-${TARGET}`;
const HAS_XZ = process.platform === 'darwin' || Bun.which('xz') !== null;

const FAKE_GBRAIN = `#!/bin/sh
echo "run $*" >> "$FAKE_LOG"
case "$1" in
  --version) if [ -n "\${FAKE_INSTALLED_AT:-}" ] && [ "$0" = "\${FAKE_INSTALLED_AT:-}" ]; then echo "gbrain \${FAKE_INSTALLED_VERSION:-}"; else echo "gbrain \${FAKE_VERSION:-9.9.9.1}"; fi ;;
  init) mkdir -p "$HOME/.gbrain" && echo '{"engine":"pglite","database_path":"brain.pglite"}' > "$HOME/.gbrain/config.json"
    case "$*" in
      *--json*) echo '{"phase":"search_mode_picker","mode":"conservative"}'; printf '{\n  "status": "success",\n  "notices": [{"code": "first_run_decisions"}]\n}\n' ;;
      *) echo '[AGENT] relay the telemetry question' ;;
    esac
    exit "\${FAKE_INIT_EXIT:-0}" ;;
  setup) if [ -t 0 ]; then echo "stdin tty" >> "$FAKE_LOG"; else echo "stdin closed" >> "$FAKE_LOG"; fi
    echo '{"status":"ok","receipt":"r-123"}'; exit "\${FAKE_SETUP_EXIT:-0}" ;;
esac
`;

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

type Mode = { archive: boolean; raw: boolean; attest: 'ok' | 'reordered' | 'wrong-builder' | 'wrong-digest' | 'none' | 'rate-limited'; refuseToken?: boolean; latestTag?: string; knownBad?: string[] };
let mode: Mode;
let root: string;
let files: Record<string, Buffer>;
let server: ReturnType<typeof Bun.serve>;
let attestCalls = 0;
let bearerCalls = 0;

function statement(name: string, digest: string, builder: string, reordered = false): string {
  if (reordered) {
    return Buffer.from(JSON.stringify({
      predicate: { runDetails: { metadata: {}, builder: { id: builder } }, buildDefinition: {} },
      predicateType: 'https://slsa.dev/provenance/v1',
      subject: [{ name: `${name}.sig`, digest: { sha256: 'e'.repeat(64) } }, { digest: { sha256: digest }, name }],
      _type: 'https://in-toto.io/Statement/v1',
    }, null, 2)).toString('base64');
  }
  return Buffer.from(JSON.stringify({
    _type: 'https://in-toto.io/Statement/v1',
    subject: [{ name, digest: { sha256: digest } }],
    predicateType: 'https://slsa.dev/provenance/v1',
    predicate: { buildDefinition: {}, runDetails: { builder: { id: builder }, metadata: {} } },
  })).toString('base64');
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'gbrain-install-sh-'));
  const stage = join(root, 'stage');
  mkdirSync(stage);
  writeFileSync(join(stage, 'gbrain'), FAKE_GBRAIN);
  chmodSync(join(stage, 'gbrain'), 0o755);
  files = { [ASSET]: readFileSync(join(stage, 'gbrain')) };
  if (HAS_XZ) {
    execFileSync('tar', ['-cJf', join(root, 'a.tar.xz'), '-C', stage, 'gbrain']);
    files[`${ASSET}.tar.xz`] = readFileSync(join(root, 'a.tar.xz'));
  }
  const names = Object.fromEntries(Object.entries(files).map(([n, b]) => [sha(b), n]));
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === '/releases/latest') return new Response(null, { status: 302, headers: { Location: `/releases/tag/${mode.latestTag ?? TAG}` } });
      if (path === '/stable/VERSION') return new Response(`${TAG.slice(1)}\n`);
      if (path === '/stable-record/stable.json') return mode.knownBad ? Response.json({ version: TAG.slice(1), known_bad: mode.knownBad }) : new Response('Not Found', { status: 404 });
      if (path.startsWith('/releases/tag/')) return new Response('ok');
      const dl = path.match(/^\/releases\/download\/([^/]+)\/(.+)$/);
      if (dl) {
        const name = dl[2]!;
        const allowed = name.endsWith('.tar.xz') ? mode.archive : mode.raw;
        return allowed && files[name] ? new Response(new Uint8Array(files[name])) : new Response('Not Found', { status: 404 });
      }
      const at = path.match(/^\/attest\/sha256:([0-9a-f]{64})$/);
      if (at) {
        attestCalls++;
        if (req.headers.get('authorization')?.startsWith('Bearer ')) bearerCalls++;
        const digest = at[1]!;
        if (mode.refuseToken && req.headers.get('authorization')) return new Response('{"message":"Bad credentials"}', { status: 401 });
        if (mode.attest === 'rate-limited') return new Response('{"message":"API rate limit exceeded"}', { status: 403 });
        if (mode.attest === 'none' || !names[digest]) return new Response('{"message":"Not Found"}', { status: 404 });
        const payload = mode.attest === 'wrong-builder' ? statement(names[digest]!, digest, BUILDER.replace('master', 'evil'))
          : mode.attest === 'wrong-digest' ? statement(names[digest]!, 'f'.repeat(64), BUILDER)
          : statement(names[digest]!, digest, BUILDER, mode.attest === 'reordered');
        return Response.json({ attestations: [{ bundle: { dsseEnvelope: { payload, payloadType: 'application/vnd.in-toto+json' } } }] }, { headers: { 'content-type': 'application/json' } });
      }
      return new Response('Not Found', { status: 404 });
    },
  });
});

afterAll(() => {
  server?.stop(true);
  rmSync(root, { recursive: true, force: true });
});

/** Async on purpose: a synchronous spawn would block the event loop the fake release server answers on. */
async function sh(argv: string[], env: Record<string, string>) {
  const proc = Bun.spawn(argv, { env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

function envFor(home: string, extra: Record<string, string> = {}, path?: string): Record<string, string> {
  return {
    PATH: path ?? process.env.PATH ?? '/usr/bin:/bin',
    HOME: home,
    FAKE_LOG: join(home, 'fake.log'),
    NO_PROXY: '127.0.0.1',
    GBRAIN_INSTALL_RELEASES_URL: `http://127.0.0.1:${server.port}/releases`,
    GBRAIN_INSTALL_STABLE_URL: `http://127.0.0.1:${server.port}/stable`,
    GBRAIN_INSTALL_STABLE_RECORD_URL: `http://127.0.0.1:${server.port}/stable-record/stable.json`,
    GBRAIN_INSTALL_ATTESTATION_API: `http://127.0.0.1:${server.port}/attest`,
    ...extra,
  };
}

async function run(args: string[], opts: { env?: Record<string, string>; path?: string } = {}) {
  const home = mkdtempSync(join(root, 'home-'));
  const log = join(home, 'fake.log');
  writeFileSync(log, '');
  const { stdout, stderr, code } = await sh(['bash', SCRIPT, '--prefix', join(home, 'bin'), ...args], envFor(home, opts.env, opts.path));
  const lines = stdout.trim().split('\n').filter(Boolean);
  return { code, stdout, stderr, doc: lines.length === 1 && lines[0]!.startsWith('{') ? JSON.parse(lines[0]!) : null, lines, home, bin: join(home, 'bin', 'gbrain'), log: () => readFileSync(log, 'utf8') };
}

describe.skipIf(TARGET === null)('scripts/install.sh', () => {
  test.skipIf(!HAS_XZ)('installs from the attested archive, creates a keyless brain, prints one JSON document', async () => {
    mode = { archive: true, raw: true, attest: 'ok' };
    const r = await run(['--json', '--unattended']);
    expect(r.code).toBe(0);
    expect(r.lines).toHaveLength(1);
    expect(r.doc).toMatchObject({ ok: true, version: '9.9.9.1', via: 'archive', brain: 'created', setup: null });
    expect(readFileSync(r.bin, 'utf8')).toBe(FAKE_GBRAIN);
    expect(r.log()).toContain('run init --pglite --no-embedding --non-interactive --json');
    expect(r.doc.init_result).toEqual({ status: 'success', notices: [{ code: 'first_run_decisions' }] });
    expect(existsSync(join(r.home, 'bin'))).toBe(true);
    expect(execFileSync('ls', ['-A', join(r.home, 'bin')]).toString().trim()).toBe('gbrain');
  });

  test('falls back to the attested raw binary when the release has no archive', async () => {
    mode = { archive: false, raw: true, attest: 'ok' };
    const r = await run(['--json', '--no-init']);
    expect(r.code).toBe(0);
    expect(r.doc).toMatchObject({ ok: true, via: 'raw', brain: 'skipped' });
  });

  test.skipIf(process.platform !== 'linux' || !HAS_XZ)('uses the raw binary when xz is missing, never the unverifiable path', async () => {
    mode = { archive: true, raw: true, attest: 'ok' };
    const dir = mkdtempSync(join(root, 'path-'));
    for (const tool of ['bash', 'sh', 'curl', 'tar', 'sha256sum', 'base64', 'grep', 'sed', 'tr', 'cut', 'mktemp', 'mkdir', 'rm', 'mv', 'chmod', 'head', 'uname', 'ldd', 'cat', 'printf', 'awk']) {
      const at = Bun.which(tool);
      if (at) symlinkSync(at, join(dir, tool));
    }
    const r = await run(['--json', '--no-init'], { path: dir });
    expect(r.code).toBe(0);
    expect(r.doc).toMatchObject({ ok: true, via: 'raw' });
  });

  for (const [attest, exit, code] of [
    ['wrong-builder', 23, 'provenance_failed'],
    ['wrong-digest', 23, 'provenance_failed'],
    ['none', 23, 'provenance_failed'],
    ['rate-limited', 22, 'provenance_unavailable'],
  ] as const) {
    test(`attestation ${attest}: exit ${exit}, nothing installed and the download never runs`, async () => {
      mode = { archive: HAS_XZ, raw: true, attest };
      const r = await run(['--json']);
      expect(r.code).toBe(exit);
      expect(r.doc).toMatchObject({ ok: false, exit, code });
      expect(existsSync(r.bin)).toBe(false);
      expect(r.log()).toBe('');
      expect(execFileSync('ls', ['-A', join(r.home, 'bin')]).toString().trim()).toBe('');
    });
  }

  test('a token GitHub refuses is retried once without it, and never appears on a command line', async () => {
    mode = { archive: false, raw: true, attest: 'ok', refuseToken: true };
    const shim = mkdtempSync(join(root, 'curl-shim-'));
    writeFileSync(join(shim, 'curl'), `#!/bin/sh\necho "$*" >> "${join(shim, 'argv.log')}"\nexec ${Bun.which('curl')} "$@"\n`);
    chmodSync(join(shim, 'curl'), 0o755);
    const before = attestCalls;
    const r = await run(['--json', '--no-init'], { env: { GH_TOKEN: 'not-a-real-token' }, path: `${shim}:${process.env.PATH}` });
    expect(r.code).toBe(0);
    expect(attestCalls - before).toBe(2);
    expect(r.stdout + r.stderr).not.toContain('not-a-real-token');
    expect(readFileSync(join(shim, 'argv.log'), 'utf8')).toContain('/attest/sha256:');
    expect(readFileSync(join(shim, 'argv.log'), 'utf8')).not.toContain('not-a-real-token');
  });

  test('a token never goes to a look-alike loopback URL whose real host comes after userinfo', async () => {
    mode = { archive: false, raw: true, attest: 'ok' };
    const before = bearerCalls;
    const r = await run(['--json', '--no-init'], { env: { GH_TOKEN: 'not-a-real-token', GBRAIN_INSTALL_ATTESTATION_API: ['http://127.0.0.1:1', `127.0.0.1:${server.port}/attest`].join('@') } });
    expect(r.code).toBe(0);
    expect(bearerCalls - before).toBe(0);
  });

  test('the version comes from the stable ref, not from GitHub\'s Latest badge', async () => {
    mode = { archive: false, raw: true, attest: 'ok', latestTag: 'v9.9.9.99' };
    const r = await run(['--json', '--no-init']);
    expect(r.code).toBe(0);
    expect(r.doc).toMatchObject({ ok: true, version: '9.9.9.1', via: 'raw' });
  });

  test('a newer attested binary already installed is kept, not downgraded to stable', async () => {
    mode = { archive: false, raw: true, attest: 'ok' };
    const first = await run(['--json', '--no-init']);
    expect(first.code).toBe(0);
    const again = await sh(['bash', SCRIPT, '--prefix', join(first.home, 'bin'), '--json', '--no-init'], envFor(first.home, { FAKE_VERSION: '9.9.10.0' }));
    expect(again.code).toBe(0);
    expect(JSON.parse(again.stdout.trim())).toMatchObject({ ok: true, version: '9.9.10.0', via: 'existing' });
  });

  test('an older attested binary already installed is replaced by the stable release', async () => {
    mode = { archive: false, raw: true, attest: 'ok' };
    const first = await run(['--json', '--no-init']);
    expect(first.code).toBe(0);
    const bin = join(first.home, 'bin', 'gbrain');
    const again = await sh(['bash', SCRIPT, '--prefix', join(first.home, 'bin'), '--json', '--no-init'], envFor(first.home, { FAKE_INSTALLED_AT: bin, FAKE_INSTALLED_VERSION: '9.9.8.0' }));
    expect(again.code).toBe(0);
    expect(JSON.parse(again.stdout.trim())).toMatchObject({ ok: true, version: '9.9.9.1', via: 'raw' });
  });

  test('a newer installed build the stable record lists as known bad is replaced by the stable release', async () => {
    mode = { archive: false, raw: true, attest: 'ok', knownBad: ['9.9.10.0'] };
    const first = await run(['--json', '--no-init']);
    expect(first.code).toBe(0);
    const bin = join(first.home, 'bin', 'gbrain');
    const again = await sh(['bash', SCRIPT, '--prefix', join(first.home, 'bin'), '--json', '--no-init'], envFor(first.home, { FAKE_INSTALLED_AT: bin, FAKE_INSTALLED_VERSION: '9.9.10.0' }));
    expect(again.code).toBe(0);
    expect(JSON.parse(again.stdout.trim())).toMatchObject({ ok: true, version: '9.9.9.1', via: 'raw' });
  });

  test('a directory where the binary belongs is refused, and nothing is moved into it', async () => {
    mode = { archive: false, raw: true, attest: 'ok' };
    const home = mkdtempSync(join(root, 'home-'));
    mkdirSync(join(home, 'bin', 'gbrain'), { recursive: true });
    const r = await sh(['bash', SCRIPT, '--prefix', join(home, 'bin'), '--json', '--no-init'], envFor(home));
    expect(r.code).toBe(24);
    expect(JSON.parse(r.stdout.trim())).toMatchObject({ ok: false, code: 'prefix_not_writable' });
    expect(existsSync(join(home, 'bin', 'gbrain', 'gbrain'))).toBe(false);
  });

  test('an attestation with other key order, whitespace and extra subjects still verifies', async () => {
    mode = { archive: false, raw: true, attest: 'reordered' };
    const r = await run(['--json', '--no-init']);
    expect(r.code).toBe(0);
    expect(r.doc).toMatchObject({ ok: true, via: 'raw' });
  });

  test('an attested binary that reports another version is refused before it is installed', async () => {
    mode = { archive: false, raw: true, attest: 'ok' };
    for (const version of ['1.0.0.0', '9.9.9.10']) {
      const r = await run(['--json', '--no-init'], { env: { FAKE_VERSION: version } });
      expect(r.code).toBe(23);
      expect(r.doc).toMatchObject({ code: 'version_mismatch' });
      expect(existsSync(r.bin)).toBe(false);
    }
  });

  test('--setup codex --unattended runs setup with stdin closed and --history none; a failure exits 26 naming codex', async () => {
    mode = { archive: false, raw: true, attest: 'ok' };
    const ok = await run(['--json', '--unattended', '--setup', 'codex']);
    expect(ok.code).toBe(0);
    expect(ok.doc).toMatchObject({ ok: true, setup: 'codex', setup_result: { status: 'ok' } });
    expect(ok.log()).toContain(`run setup codex --gbrain-bin ${ok.bin} --history none --json`);
    expect(ok.log()).not.toContain('run init');
    expect(ok.doc).toMatchObject({ brain: 'setup' });
    expect(ok.log()).toContain('stdin closed');
    const bad = await run(['--json', '--unattended', '--setup', 'codex'], { env: { FAKE_SETUP_EXIT: '1' } });
    expect(bad.code).toBe(26);
    expect(bad.doc).toMatchObject({ code: 'setup_failed', child_exit: 1 });
    expect(bad.doc.fix).toContain(`setup codex --gbrain-bin ${bad.bin}`);
    expect(bad.doc.fix).not.toContain('claude-code');
    expect(bad.doc.child).toEqual({ status: 'ok', receipt: 'r-123' });
  });

  test('a reinstall with --setup never overrides the provider choice setup already recorded', async () => {
    mode = { archive: false, raw: true, attest: 'ok' };
    const first = await run(['--json', '--unattended', '--setup', 'claude-code']);
    expect(first.code).toBe(0);
    const again = await sh(['bash', SCRIPT, '--prefix', join(first.home, 'bin'), '--json', '--unattended', '--setup', 'claude-code'], envFor(first.home));
    expect(again.code).toBe(0);
    const setups = first.log().split('\n').filter(l => l.startsWith('run setup '));
    expect(setups.length).toBe(2);
    for (const line of setups) expect(line).not.toContain('--no-providers');
  });

  test('gbrain registry exits (10 pending, 3 needs the user, 13 verify pending) pass through with the child document', async () => {
    mode = { archive: false, raw: true, attest: 'ok' };
    const pending = await run(['--json', '--unattended', '--setup', 'claude-code', '--import-history'], { env: { FAKE_SETUP_EXIT: '10' } });
    expect(pending.code).toBe(10);
    expect(pending.doc).toMatchObject({ ok: false, code: 'pending', stage: 'setup', child: { receipt: 'r-123' } });
    expect(pending.log()).toContain('--history latest');
    const ask = await run(['--json', '--unattended'], { env: { FAKE_INIT_EXIT: '3' } });
    expect(ask.code).toBe(3);
    expect(ask.doc).toMatchObject({ code: 'needs_user', stage: 'init', child_exit: 3, child: { notices: [{ code: 'first_run_decisions' }] } });
    const verify = await run(['--json', '--unattended', '--setup', 'codex'], { env: { FAKE_SETUP_EXIT: '13' } });
    expect(verify.code).toBe(13);
    expect(verify.doc).toMatchObject({ code: 'harness_pending_verify', stage: 'setup' });
  });

  // Value: protects=a plain install shows init's first-run notices (telemetry question, search-mode matrix) to the caller;
  // fails_when=init runs with --json in plain mode and its output is captured and discarded; why_new=other tests run
  // --json only; seam=none; no_claim=real init notice text (fake gbrain binary)
  test('a plain install passes init through to the terminal, notices included', async () => {
    mode = { archive: false, raw: true, attest: 'ok' };
    const r = await run([]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('[AGENT] relay the telemetry question');
    expect(r.log()).toContain('run init --pglite --no-embedding --non-interactive\n');
  });

  test('an existing brain is kept, and the same version is not downloaded again', async () => {
    mode = { archive: false, raw: true, attest: 'ok' };
    const first = await run(['--json']);
    expect(first.doc).toMatchObject({ brain: 'created' });
    const again = await sh(['bash', SCRIPT, '--prefix', join(first.home, 'bin'), '--json'], envFor(first.home));
    expect(again.code).toBe(0);
    expect(JSON.parse(again.stdout)).toMatchObject({ via: 'existing', brain: 'kept' });
    writeFileSync(first.bin, `${FAKE_GBRAIN}# changed\n`);
    const changed = await sh(['bash', SCRIPT, '--prefix', join(first.home, 'bin'), '--json'], envFor(first.home));
    expect(JSON.parse(changed.stdout)).toMatchObject({ via: 'raw', brain: 'kept' });
    expect(readFileSync(first.bin, 'utf8')).toBe(FAKE_GBRAIN);
  });

  test('a settings-only config.json is not a brain, so one is created', async () => {
    mode = { archive: false, raw: true, attest: 'ok' };
    const home = mkdtempSync(join(root, 'home-'));
    mkdirSync(join(home, '.gbrain'));
    writeFileSync(join(home, '.gbrain', 'config.json'), '{"skills":{"resolver":{}}}');
    writeFileSync(join(home, 'fake.log'), '');
    const r = await sh(['bash', SCRIPT, '--prefix', join(home, 'bin'), '--json'], envFor(home));
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ brain: 'created' });
  });

  // Value: protects=a shell with DATABASE_URL set gets no init, so the installer never points a brain at that database;
  // fails_when=the DATABASE_URL guard is removed or reordered after init; why_new=no install-script test sets a database
  // URL; seam=none; no_claim=real gbrain init behaviour (fake gbrain binary)
  test('a database URL in the shell skips brain creation and never runs init', async () => {
    mode = { archive: false, raw: true, attest: 'ok' };
    const r = await run(['--json'], { env: { DATABASE_URL: 'postgres://example.invalid/db' } });
    expect(r.code).toBe(0);
    expect(r.doc).toMatchObject({ ok: true, brain: 'skipped' });
    expect(r.log()).not.toContain('run init');
    expect(existsSync(join(r.home, '.gbrain'))).toBe(false);
    const withSetup = await run(['--json', '--unattended', '--setup', 'codex'], { env: { DATABASE_URL: 'postgres://example.invalid/db' } });
    expect(withSetup.code).toBe(0);
    expect(withSetup.doc).toMatchObject({ ok: true, brain: 'skipped', setup_result: null });
    expect(withSetup.log()).not.toContain('run setup');
    expect(withSetup.stderr).toContain(`setup codex --gbrain-bin ${withSetup.bin}`);
  });

  test('usage errors and --uninstall', async () => {
    mode = { archive: false, raw: true, attest: 'ok' };
    expect((await run(['--setup', 'openclaw'])).code).toBe(2);
    expect((await run(['--import-history'])).code).toBe(2);
    const r = await run(['--json', '--no-init']);
    const swapLock = join(r.home, 'bin', '.gbrain-swap-d94077a84b77f60277805960c10c7655.lock');
    writeFileSync(swapLock, '');
    const un = await sh(['bash', SCRIPT, '--prefix', join(r.home, 'bin'), '--uninstall', '--json'], envFor(r.home));
    expect(un.code).toBe(0);
    expect(existsSync(r.bin)).toBe(false);
    expect(existsSync(swapLock)).toBe(false);
  });
});

describe('scripts/install.sh network bounds and published command', () => {
  test('every curl call has a total time limit, so a stalled server cannot hang an unattended install', () => {
    const script = readFileSync(SCRIPT, 'utf8');
    const calls = script.split('\n').filter(l => !l.trimStart().startsWith('#') && /\bcurl -/.test(l));
    expect(calls.length).toBeGreaterThanOrEqual(4);
    for (const line of calls) expect(line).toContain('--max-time');
    expect(script).toContain('--speed-limit');
  });

  test('the README downloads the installer to a file before running it, so a failed fetch fails loudly', () => {
    const readme = readFileSync(join(import.meta.dir, '..', 'README.md'), 'utf8');
    expect(readme).not.toMatch(/install\.sh \| (ba)?sh/);
    expect(readme).toContain('scripts/install.sh -o "$f" && bash "$f"');
  });
});
