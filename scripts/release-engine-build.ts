#!/usr/bin/env bun
/**
 * Builds the program of the opt-in Rust engine for this machine and packs it as the release's file: `bun scripts/release-engine-build.ts --out <folder>`.
 *
 * On Linux it is linked in an image with glibc 2.28, so it starts on every Linux since 2018, and nothing in there has a network. No cache is used:
 * what is attested comes from this checkout and Cargo.lock alone.
 */
import { chmodSync, copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { engineAssetName } from '../src/core/rust-next/program.ts';
import { execFileSync } from '../src/core/spawn.ts';

/** Moving one means trying the new program on an old Linux too. */
const IMAGES: Record<string, string> = {
  x64: 'quay.io/pypa/manylinux_2_28_x86_64@sha256:277f0f39fe27975b3e40beaab66f459089f574bd0429b84baa319052a9fada8a',
  arm64: 'quay.io/pypa/manylinux_2_28_aarch64@sha256:26d6f1dc5123defd732bff3c3684b6b641176f73f1fedd14bf232193169de671',
};
const MACOS = '11.0';

const root = resolve(import.meta.dir, '..');
const workspace = join(root, 'rust-next/stage1-integrated');
const target = join(workspace, 'target/release-engine');
const program = join(target, 'release/gbrain-engine');
const flag = process.argv.indexOf('--out');
const asset = engineAssetName();
if (flag < 0 || !process.argv[flag + 1] || !asset) throw new Error('usage: bun scripts/release-engine-build.ts --out <folder>, on Mac or Linux');
const out = resolve(process.argv[flag + 1]!);
const run = (command: string, args: string[], env: Record<string, string> = {}) => execFileSync(command, args, { cwd: workspace, stdio: 'inherit', env: { ...process.env, ...env } });
const said = (command: string, args: string[]) => execFileSync(command, args, { cwd: workspace, encoding: 'utf8' }).trim();

mkdirSync(target, { recursive: true });
mkdirSync(out, { recursive: true });
const build = ['build', '--release', '--locked', '--offline', '-p', 'gbrain-query', '--bin', 'gbrain-engine'];
const settings = { CARGO_TARGET_DIR: target, CARGO_PROFILE_RELEASE_STRIP: 'symbols', CARGO_PROFILE_RELEASE_LTO: 'thin', CARGO_PROFILE_RELEASE_CODEGEN_UNITS: '1' };
run('cargo', ['fetch', '--locked']);
if (process.platform === 'darwin') {
  run('cargo', build, { ...settings, MACOSX_DEPLOYMENT_TARGET: MACOS });
  run('codesign', ['--force', '--sign', '-', program]);
  run('codesign', ['--verify', '--strict', '--verbose=2', program]);
} else {
  const registry = join(process.env.CARGO_HOME ?? join(homedir(), '.cargo'), 'registry');
  const env = { ...settings, HOME: '/tmp', CARGO_HOME: '/cargo', PATH: '/toolchain/bin:/opt/rh/gcc-toolset-14/root/usr/bin:/usr/local/bin:/usr/bin:/bin' };
  const image = IMAGES[process.arch]!;
  run('docker', ['pull', '--quiet', image]);
  const inside = ['run', '--rm', '--network', 'none', '--entrypoint', '', '--user', `${process.getuid!()}:${process.getgid!()}`,
    '-v', `${said('rustc', ['--print', 'sysroot'])}:/toolchain:ro`, '-v', `${registry}:/cargo/registry`, '-v', `${root}:${root}`, '-w', workspace, ...Object.entries(env).flatMap(([name, value]) => ['-e', `${name}=${value}`]), image];
  run('docker', [...inside, 'cargo', ...build]);
  // There, with the oldest glibc it's for.
  run('docker', [...inside, program, 'version']);
}

const is = JSON.parse(said(program, ['version'])) as { release?: string; commit?: string };
const [release, commit] = [readFileSync(join(root, 'VERSION'), 'utf8').trim(), said('git', ['rev-parse', 'HEAD'])];
if (is.release !== release || is.commit !== commit) throw new Error(`the program says release ${is.release} of ${is.commit}, and this is ${release} of ${commit}`);
const packed = Bun.zstdCompressSync(readFileSync(program), { level: 19 });
if (!Buffer.from(Bun.zstdDecompressSync(packed)).equals(readFileSync(program))) throw new Error('what was packed isn\'t the program');
writeFileSync(join(out, asset), packed);
copyFileSync(program, join(out, 'gbrain-engine'));
chmodSync(join(out, 'gbrain-engine'), 0o755);
console.log(`${asset}: ${statSync(program).size} bytes, packed ${packed.length}`);
