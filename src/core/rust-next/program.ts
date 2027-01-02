/**
 * Where the program of the opt-in Rust engine comes from. It isn't in the gbrain download: the first command that needs it fetches the one
 * of the same release, once, and checks it as the self-updater checks a new gbrain. A path that somebody configured is used as it is.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { VERSION } from '../../version.ts';
import { gbrainPath } from '../config.ts';
import { opError } from '../ops/contract.ts';
import { parseSemver, semverGt } from '../semver.ts';
import { execFileSync } from '../spawn.ts';

const NAME = 'gbrain-engine';
/** The release has a program for each of these. */
const PLATFORMS = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'];
const MOST_BYTES = 64 * 1024 * 1024;
/** What a fetch that was killed has left is older than this. */
const LEFT_MS = 3_600_000;

/** The name of the release's file for a machine, or null if there is none. */
export function engineAssetName(platform: string = process.platform, arch: string = process.arch): string | null {
  return PLATFORMS.includes(`${platform}-${arch}`) ? `${NAME}-${platform}-${arch}.zst` : null;
}
/** Where the program of a release is kept once it's fetched. */
export const enginePath = (release: string = VERSION) => gbrainPath('engines', release, NAME);

/** The program of a later release that is still here, or null. Only that one opens a brain whose format the later release raised, once its owner went back to this one. */
export function laterEngine(release: string = VERSION): string | null {
  const all = gbrainPath('engines'), ours = parseSemver(release);
  const later = (existsSync(all) ? readdirSync(all) : []).flatMap(name => {
    const its = parseSemver(name);
    return its && ours && semverGt(its, ours) && existsSync(enginePath(name)) ? [{ name, its }] : [];
  }).sort((a, b) => (semverGt(a.its, b.its) ? -1 : 1))[0];
  return later ? enginePath(later.name) : null;
}

/** The path somebody chose, or null: then gbrain takes care of the program. */
export function configuredEngine(config: object | null): string | null {
  const bin = process.env.GBRAIN_RUST_NEXT_BIN || (config as { rust_next_bin?: string } | null)?.rust_next_bin;
  if (!bin) return null;
  if (!isAbsolute(bin)) throw opError('config_error', 'The path of the gbrain-engine program isn\'t absolute.', 'Correct rust_next_bin in config.json, or GBRAIN_RUST_NEXT_BIN. Or remove it, and gbrain fetches the program of its own release.');
  return bin;
}

export interface FetchDeps extends Pick<import('../binary-self-update.ts').BinarySelfUpdateDeps, 'fetchRelease' | 'download' | 'fetchAttestation' | 'fetchTextAsset' | 'keyring'> {
  platform?: string;
  arch?: string;
  release?: string;
  say?: (line: string) => void;
}

/** The program that goes with this gbrain, fetched if it isn't here yet. */
export async function engineProgram(config: object | null, deps: FetchDeps = {}): Promise<string> {
  const configured = configuredEngine(config);
  if (configured) return configured;
  const path = enginePath(deps.release);
  return existsSync(path) ? path : fetchEngine(path, deps);
}

const cannot = (why: string, then: string) => opError('config_error', `The Rust engine's program couldn't be fetched: ${why}`, then);
const AGAIN = 'Try again when github.com can be reached. Your brain is as it was.';

async function fetchEngine(path: string, deps: FetchDeps): Promise<string> {
  const { platform = process.platform, arch = process.arch, release = VERSION, say = line => { process.stderr.write(`${line}\n`); } } = deps;
  const asset = engineAssetName(platform, arch);
  if (!asset) throw cannot(`there is none for ${platform} on ${arch}.`, 'It runs on Mac and Linux, on Intel and ARM. Use a pglite or postgres brain here.');
  const update = await import('../binary-self-update.ts');
  const tag = `v${release}`;
  const found = await (deps.fetchRelease ?? (() => update.fetchReleaseByTag(tag)))();
  if (!found || found.tag !== tag) throw cannot(`GitHub didn't say what is in release ${tag}.`, AGAIN);
  const files = found.assets.filter(a => a.name === asset);
  if (files.length !== 1) throw cannot(`release ${tag} has none for ${platform} on ${arch}.`, 'Run gbrain upgrade. The Rust engine comes with later releases.');
  const signed = await update.readSignedManifest(found, deps.keyring ?? { enforcedFromVersion: update.MLDSA65_ENFORCED_FROM_VERSION, keys: update.RELEASE_MLDSA65_KEYRING, endorsements: update.RELEASE_MLDSA65_ENDORSEMENTS },
    deps.fetchTextAsset ?? update.defaultFetchTextAsset, release);
  if (!signed.ok) throw cannot(`the signature of release ${tag} isn't right (${signed.reason}).`, 'Run gbrain upgrade. If it stays, tell us at https://github.com/garrytan/gbrain/issues.');

  const all = gbrainPath('engines');
  mkdirSync(all, { recursive: true, mode: 0o700 });
  const making = mkdtempSync(join(all, '.new-'));
  try {
    say(`Fetching the Rust engine of gbrain ${release}.`);
    const packed = join(making, asset);
    try {
      await (deps.download ?? ((url, to) => update.defaultDownload(url, to, MOST_BYTES)))(files[0]!.url, packed);
    } catch (e) { throw cannot(`the download stopped (${(e as Error).message}).`, AGAIN); }
    // Before anything of it is unpacked or run.
    const checked = await update.verifyStagedAsset({ filePath: packed, assetName: asset, computeDigest: update.defaultComputeDigest, fetchAttestation: deps.fetchAttestation ?? update.defaultFetchAttestation, verifiedManifest: signed.manifest });
    if (!checked.ok) {
      throw checked.reason === 'integrity_unavailable' ? cannot('GitHub didn\'t confirm that it is the one we built, so it wasn\'t used.', 'Try again in an hour: GitHub answers only so many questions from one address.')
        : cannot(`what came isn't what we built (${checked.reason}), so it was thrown away.`, 'Try again. If it stays, tell us at https://github.com/garrytan/gbrain/issues.');
    }
    const program = join(making, NAME);
    const file = openSync(program, 'wx', 0o700);
    try {
      writeFileSync(file, Bun.zstdDecompressSync(readFileSync(packed)));
      fsyncSync(file);
    } finally { closeSync(file); }
    rmSync(packed);
    let is: { name?: string; release?: string };
    try {
      is = JSON.parse(execFileSync(program, ['version'], { encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] }));
    } catch (e) {
      throw cannot(`it doesn't start on this machine (${(e as Error).message.trim().split('\n').at(-1)}).`, platform === 'linux' ? 'It needs a Linux with glibc 2.28 or later, so not Alpine. Use a pglite or postgres brain here.' : 'Tell us at https://github.com/garrytan/gbrain/issues.');
    }
    if (is.name !== NAME || is.release !== release) throw cannot(`it says that it is of release ${is.release}, not ${release}.`, 'Tell us at https://github.com/garrytan/gbrain/issues.');
    try {
      renameSync(making, join(all, release));
    } catch (e) {
      // Another command was faster.
      if (!existsSync(path)) throw e;
    }
  } finally { rmSync(making, { recursive: true, force: true }); }
  tidy(all, release);
  return path;
}

/** Keeps the program before this one: a gbrain that is still running may need it, or somebody who goes back to that release. */
function tidy(all: string, release: string): void {
  const age = (name: string) => { try { return Date.now() - statSync(join(all, name)).mtimeMs; } catch { return 0; } }; // silent-read-ok: another command removed it
  const names = readdirSync(all);
  const before = names.filter(n => !n.startsWith('.') && n !== release).sort((a, b) => age(a) - age(b)).slice(1);
  for (const name of [...before, ...names.filter(n => n.startsWith('.new-') && age(n) > LEFT_MS)]) rmSync(join(all, name), { recursive: true, force: true });
}
