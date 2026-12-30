/**
 * Where the program of the opt-in Rust engine comes from: fetched from gbrain's own release at first use, checked, and kept.
 *
 * 1. Protects: nobody runs a program that wasn't built by our release, or one of another release; a brain keeps working when there is no network;
 *    after an upgrade the engine of the new release takes over from one that still runs; and who goes back a release can still use his brain.
 * 2. Fails when: a file with another digest, builder or name is unpacked or started, a failed fetch leaves something behind, a program that a person
 *    chose is replaced, or an older engine goes on answering although the newer one is here.
 * 3. No engine and no network: the "programs" are shell scripts that say what the real one says, and the release is a stand-in.
 * 4. Seam: `FetchDeps`, the ones the self-updater has.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runEngineInstall } from '../src/commands/engine-install.ts';
import { EXPECTED_BUILDER_IDS, type ParsedAttestation } from '../src/core/binary-self-update.ts';
import { engineAssetName, enginePath, engineProgram, type FetchDeps } from '../src/core/rust-next/program.ts';
import { rustNextConnection } from '../src/cli/rust-next/status.ts';
import { VERSION } from '../src/version.ts';
import { withEnv } from './helpers/with-env.ts';

const RELEASE = '9.8.7.6';
const ASSET = engineAssetName('linux', 'x64')!;
const says = (release: string, name = 'gbrain-engine') => `#!/bin/sh\n[ "$1" = version ] && echo '${JSON.stringify({ name, release })}'\n`;
let home: string;
let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'rp-')); home = join(root, '.gbrain'); mkdirSync(home); });
afterEach(() => rmSync(root, { recursive: true, force: true }));
const inHome = <T>(run: () => Promise<T>) => withEnv({ GBRAIN_HOME: root, GBRAIN_RUST_NEXT_BIN: undefined }, run);

/** A release whose file holds `program`, and a count of downloads. */
function release(program: string, other: Partial<FetchDeps> & { attested?: Partial<ParsedAttestation> | null; name?: string } = {}) {
  const packed = Bun.zstdCompressSync(program);
  const sha256 = createHash('sha256').update(packed).digest('hex');
  const seen = { downloads: 0 };
  const { attested, name = ASSET, ...rest } = other;
  const deps: FetchDeps = {
    platform: 'linux', arch: 'x64', release: RELEASE, say: () => undefined, keyring: { enforcedFromVersion: null, keys: [], endorsements: [] },
    fetchRelease: async () => ({ tag: `v${RELEASE}`, assets: [{ name, url: 'https://example.com/it' }] }),
    download: async (_url, to) => { seen.downloads++; writeFileSync(to, packed); },
    fetchAttestation: async () => (attested === null ? null : [{ subjects: [{ name: ASSET, sha256 }], builderId: EXPECTED_BUILDER_IDS[0]!, ...attested }]),
    ...rest,
  };
  return { deps, seen };
}
const refused = (config: object | null, deps: FetchDeps) => inHome(() => engineProgram(config, deps)).then(() => 'fetched', e => (e as Error).message);
const left = () => (existsSync(join(home, 'engines')) ? readdirSync(join(home, 'engines')) : []);

test('every platform gbrain is for has a file, and no other', () => {
  expect(['darwin arm64', 'darwin x64', 'linux arm64', 'linux x64', 'win32 x64', 'linux ia32'].map(p => engineAssetName(...p.split(' ') as [string, string]))).toEqual([
    'gbrain-engine-darwin-arm64.zst', 'gbrain-engine-darwin-x64.zst', 'gbrain-engine-linux-arm64.zst', 'gbrain-engine-linux-x64.zst', null, null]);
});

test('it is fetched once, can be started only by its owner, and is there without a network after that', async () => {
  const { deps, seen } = release(says(RELEASE));
  const path = await inHome(() => engineProgram(null, deps));
  expect(path).toBe(join(home, 'engines', RELEASE, 'gbrain-engine'));
  expect(statSync(path).mode & 0o777).toBe(0o700);
  expect(await inHome(() => engineProgram(null, { release: RELEASE, fetchRelease: async () => { throw new Error('asked the network'); } }))).toBe(path);
  expect({ seen, left: left() }).toEqual({ seen: { downloads: 1 }, left: [RELEASE] });
});

test('two commands that fetch it at the same time both get it', async () => {
  const { deps } = release(says(RELEASE));
  const both = await inHome(() => Promise.all([engineProgram(null, deps), engineProgram(null, deps)]));
  expect(new Set(both).size).toBe(1);
  expect(left()).toEqual([RELEASE]);
});

test('a program that somebody chose is used as it is, and nothing is fetched', async () => {
  const { deps, seen } = release(says(RELEASE));
  expect(await inHome(() => engineProgram({ rust_next_bin: '/opt/mine' }, deps))).toBe('/opt/mine');
  expect(await refused({ rust_next_bin: 'mine' }, deps)).toContain('isn\'t absolute');
  expect(seen.downloads).toBe(0);
});

test('what our release didn\'t build is never started, and leaves nothing behind', async () => {
  const ran = join(root, 'ran');
  const program = `#!/bin/sh\ntouch ${ran}\n`;
  const cases: Array<[Parameters<typeof release>[1], string]> = [
    [{ attested: { subjects: [{ name: ASSET, sha256: 'a'.repeat(64) }] } }, 'isn\'t what we built'],
    [{ attested: { subjects: [{ name: 'gbrain-linux-x64', sha256: 'a'.repeat(64) }] } }, 'isn\'t what we built'],
    [{ attested: { builderId: 'https://github.com/someone/else/.github/workflows/release.yml@refs/heads/master' } }, 'isn\'t what we built'],
    [{ attested: null }, 'didn\'t confirm'],
  ];
  for (const [other, why] of cases) expect(await refused(null, release(program, other).deps)).toContain(why);
  expect({ ran: existsSync(ran), left: left() }).toEqual({ ran: false, left: [] });
});

test('a release or a machine without one, no network, and a program of another release each say so', async () => {
  const cases: Array<[FetchDeps, string]> = [
    [release('', { platform: 'win32' }).deps, 'there is none for win32'],
    [release('', { name: 'gbrain-linux-x64' }).deps, `release v${RELEASE} has none`],
    [release('', { fetchRelease: async () => null }).deps, 'GitHub didn\'t say'],
    [release('', { download: async () => { throw new Error('no route'); } }).deps, 'the download stopped (no route)'],
    [release(says('1.2.3.4')).deps, 'of release 1.2.3.4, not 9.8.7.6'],
    [release(says(RELEASE, 'other')).deps, 'it says'],
    [release('#!/bin/sh\necho "GLIBC_2.28 not found" >&2; exit 1\n').deps, 'doesn\'t start on this machine'],
  ];
  for (const [deps, why] of cases) expect(await refused(null, deps)).toContain(why);
  expect(left()).toEqual([]);
});

test('the program of the release before is kept, older ones and what a killed fetch left are not', async () => {
  const old = (name: string, hours: number) => { const at = join(home, 'engines', name); mkdirSync(at, { recursive: true }); const t = Date.now() / 1000 - hours * 3600; utimesSync(at, t, t); };
  old('9.8.5.0', 48); old('9.8.6.0', 24); old('.new-killed', 2); old('.new-now', 0);
  await inHome(() => engineProgram(null, release(says(RELEASE)).deps));
  expect(left().sort()).toEqual(['.new-now', '9.8.6.0', RELEASE]);
});

test('`engine install rust-next` fetches it, and says why it couldn\'t', async () => {
  const lines: string[] = [];
  const io = { out: (l: string) => { lines.push(l); }, err: (l: string) => { lines.push(l); } };
  writeFileSync(join(home, 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(root, 'b') }));
  expect(await inHome(() => runEngineInstall(['rust-next', '--json'], io, release(says(RELEASE)).deps))).toBe(0);
  expect(JSON.parse(lines.pop()!)).toMatchObject({ status: 'ok', program: join(home, 'engines', RELEASE, 'gbrain-engine'), chosen: false });
  rmSync(join(home, 'engines'), { recursive: true });
  expect(await inHome(() => runEngineInstall(['rust-next'], io, release('', { fetchRelease: async () => null }).deps))).toBe(1);
  expect(lines.join('\n')).toContain('couldn\'t be fetched');
});

describe('a brain whose engine still runs from before an upgrade', () => {
  let server: Server;
  let asked: string[];
  const dir = () => join(root, 'b');
  const config = (more: object = {}) => ({ engine: 'rust-next', database_path: dir(), ...more }) as never;
  /** An engine of `its` release. Told to stop, it's gone. */
  async function running(its: string) {
    asked = [];
    mkdirSync(dir(), { recursive: true });
    server = createServer(socket => {
      let text = '';
      socket.on('data', d => {
        text += String(d);
        if (!text.includes('\n')) return;
        const { op } = JSON.parse(text) as { op: string };
        text = '';
        asked.push(op);
        socket.write(`${JSON.stringify({ engine: { release: its }, status: { pages_indexed: 3, sources: { default: { trouble: null } } } })}\n`);
        if (op === 'stop') { rmSync(join(dir(), 'engine.sock'), { force: true }); server.close(); socket.end(); }
      });
    });
    await new Promise<void>(done => server.listen(join(dir(), 'engine.sock'), done));
  }
  afterEach(() => { server?.close(); });
  const doctor = (more?: object) => inHome(() => rustNextConnection(config(more), false));
  /** The new program notes that it was started, and ends. */
  const newer = () => {
    const started = join(root, 'started');
    mkdirSync(join(home, 'engines', VERSION), { recursive: true });
    writeFileSync(join(home, 'engines', VERSION, 'gbrain-engine'), `#!/bin/sh\necho "$@" > ${started}\nexit 1\n`, { mode: 0o700 });
    return started;
  };

  test('is told to stop, and the program of this release is started', async () => {
    const started = newer();
    await running('0.1.0.0');
    const check = await doctor();
    expect(asked).toEqual(['version', 'stop']);
    expect(await Bun.file(started).text()).toStartWith(`serve ${dir()}`);
    expect(check).toMatchObject({ name: 'connection', status: 'fail', details: { engine: 'rust-next' } });
  });

  test('goes on if it is of this release, or somebody chose the program', async () => {
    const started = newer();
    for (const [its, more] of [[VERSION, {}], ['0.1.0.0', { rust_next_bin: '/opt/mine' }]] as const) {
      await running(its);
      expect(await doctor(more)).toMatchObject({ status: 'ok', message: expect.stringContaining('with 3 pages') });
      expect(asked).not.toContain('stop');
      server.close();
      rmSync(join(dir(), 'engine.sock'), { force: true });
    }
    expect(existsSync(started)).toBe(false);
  });

  test('that a later release raised is opened by the later program that is still here, once its owner went back', async () => {
    mkdirSync(dir());
    const put = (release: string, program: string) => { mkdirSync(join(home, 'engines', release), { recursive: true }); writeFileSync(join(home, 'engines', release, 'gbrain-engine'), program, { mode: 0o700 }); };
    /** Answers like the real one, for five seconds. */
    const answers = (its: string) => `#!${process.execPath}
      const answer = JSON.stringify({ engine: { release: '${its}' }, status: { pages_indexed: 3, sources: {} } }) + '\\n';
      require('node:net').createServer(s => s.on('data', () => s.write(answer))).listen(process.argv[3] + '/engine.sock');
      setTimeout(() => process.exit(), 5000);\n`;
    const tooOld = '#!/bin/sh\nexit 76\n';
    put(VERSION, tooOld);
    put('0.1.0.0', answers('0.1.0.0'));
    expect(await doctor()).toMatchObject({ status: 'fail', message: expect.stringContaining('update gbrain to that release or a later one') });
    put('9999.0.0.0', answers('9999.0.0.0'));
    expect(await doctor({ rust_next_bin: join(home, 'engines', VERSION, 'gbrain-engine') })).toMatchObject({ status: 'fail', message: expect.stringContaining('If a later gbrain used it, use the program of that release') });
    put(VERSION, '#!/bin/sh\nexit 1\n');
    expect(await doctor()).toMatchObject({ status: 'fail', message: expect.stringContaining('didn\'t start') });
    put(VERSION, tooOld);
    expect(await doctor()).toMatchObject({ status: 'ok', message: expect.stringContaining('of release 9999.0.0.0') });
  });

  test('doctor, engine status, init and post-upgrade know what it is and change nothing', async () => {
    newer();
    await running(VERSION);
    const file = join(home, 'config.json');
    writeFileSync(file, JSON.stringify({ engine: 'rust-next', database_path: dir(), self_upgrade: { mode: 'notify', mode_prompted: true } }));
    const before = await Bun.file(file).text();
    const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_RUST_NEXT_BIN: _c, ...env } = process.env as Record<string, string>;
    const gbrain = async (...args: string[]) => {
      const p = Bun.spawn([process.execPath, 'src/cli.ts', ...args], { env: { ...env, HOME: root, GBRAIN_HOME: root }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
      const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { out, err, code };
    };
    expect(await gbrain('doctor')).toMatchObject({ code: 0, out: expect.stringContaining('Engine: rust-next') });
    const doctor = await gbrain('doctor', '--alert', '--json');
    const report = JSON.parse(doctor.out);
    expect({ code: doctor.code, engine: report.engine, level: report.alert.level }).toEqual({ code: 0, engine: 'rust-next', level: 'none' });
    const status = JSON.parse((await gbrain('engine', 'status', '--probe', '--json')).out);
    expect(status).toMatchObject({ effective_engine: 'rust-next', rust_engine: { release: VERSION, here: true, chosen: false }, probe: { ok: true } });
    for (const args of [['init'], ['init', '--non-interactive'], ['init', '--migrate-only']]) {
      expect(await gbrain(...args)).toMatchObject({ code: 0, out: expect.stringContaining('It was left as it is') });
    }
    const upgraded = await gbrain('post-upgrade', '--no-autopilot-install', '--json');
    expect(JSON.parse(upgraded.out)).toMatchObject({ status: 'ok', schema: 'not_needed', rust_engine: join(home, 'engines', VERSION, 'gbrain-engine'), warnings: [] });
    expect(await Bun.file(file).json()).toMatchObject(JSON.parse(before));
    expect(asked).not.toContain('stop');
  }, 60_000);
});

test('the doctor says where the program is without starting it', async () => {
  mkdirSync(join(root, 'b'));
  const check = await inHome(() => rustNextConnection({ engine: 'rust-next', database_path: join(root, 'b') } as never, true));
  expect(check).toMatchObject({ status: 'warn', readiness_state: 'unknown', details: { engine: 'rust-next' } });
  expect(existsSync(enginePath())).toBe(false);
});
