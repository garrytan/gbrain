/**
 * Outside programs a collector needs, downloaded the first time the app is connected and never part of gbrain itself.
 * Every file is checked against the SHA-512 pinned in our code before anything is unpacked, no install script runs, and
 * a set only appears under its name once it is complete.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { bunSpawn } from '../spawn.ts';

export interface PackageSet {
  name: string;
  /** The module to import, below the set's folder. */
  entry: string;
  /** Makes `entry` out of this module and all it imports: a compiled gbrain finds no packages by their name. */
  bundle?: string;
  /** Folder in the set, address, `sha512-…` integrity. */
  packages: ReadonlyArray<readonly [path: string, url: string, integrity: string]>;
  /** Changes to the unpacked files. Each `find` has to occur exactly once. */
  patches: ReadonlyArray<{ file: string; find: string; replace: string }>;
}

export type FetchBytes = (url: string) => Promise<Uint8Array>;

const fetchBytes: FetchBytes = async url => {
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`${new URL(url).host} answered ${response.status} for ${new URL(url).pathname}`);
  return new Uint8Array(await response.arrayBuffer());
};

export function checkIntegrity(bytes: Uint8Array, integrity: string, what: string): void {
  if (`sha512-${createHash('sha512').update(bytes).digest('base64')}` !== integrity) {
    throw new Error(`${what} is not the file gbrain expects (its checksum differs), so it was not unpacked.`);
  }
}

const field = (block: Uint8Array, from: number, length: number) => Buffer.from(block.subarray(from, from + length)).toString('utf8').replace(/\0.*$/s, '');

/** The regular files of an npm package archive, by their path below `package/`. */
export function* packageFiles(archive: Uint8Array): Generator<[path: string, content: Uint8Array]> {
  const tar = gunzipSync(archive);
  let longPath: string | null = null;
  for (let at = 0; at + 512 <= tar.length;) {
    const header = tar.subarray(at, at + 512);
    if (header.every(byte => byte === 0)) return;
    const size = parseInt(field(header, 124, 12).trim() || '0', 8);
    if (!Number.isSafeInteger(size) || at + 512 + size > tar.length) throw new Error('The package archive is damaged.');
    const content = tar.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
    const type = field(header, 156, 1) || '0';
    if (type === 'x') { longPath = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(Buffer.from(content).toString('utf8'))?.[1] ?? null; continue; }
    const prefix = field(header, 345, 155);
    const full = longPath ?? (prefix ? `${prefix}/${field(header, 0, 100)}` : field(header, 0, 100));
    longPath = null;
    if (type === 'g' || type === '5') continue;
    if (type !== '0') throw new Error(`The package archive holds a link or device (${full}), which gbrain does not unpack.`);
    const path = full.split('/').slice(1).join('/');
    if (!path || full.startsWith('/') || full.split('/').some(part => part === '..' || part === '.')) throw new Error(`The package archive holds an unsafe path (${full}).`);
    yield [path, content];
  }
}

/** Runs Bun's bundler, which only reads the files; with `BUN_BE_BUN` a compiled gbrain is Bun too. */
async function bundle(folder: string, from: string, to: string): Promise<void> {
  const child = bunSpawn([process.execPath, 'build', from, '--target=bun', `--outfile=${to}`], { cwd: folder, env: { BUN_BE_BUN: '1', PATH: process.env.PATH ?? '', TMPDIR: folder }, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' });
  const said = await new Response(child.stderr).text();
  if (await child.exited !== 0) throw new Error(`${from} could not be bundled: ${said.trim().slice(-500)}`);
}

/** Downloads, checks and unpacks a set below `root` unless it is there already; returns its folder. */
export async function ensurePackages(set: PackageSet, root: string, fetcher: FetchBytes = fetchBytes): Promise<string> {
  const digest = createHash('sha256').update(JSON.stringify([set.packages, set.patches, set.entry, set.bundle])).digest('hex');
  const target = join(root, `${set.name}-${digest.slice(0, 12)}`);
  if (existsSync(target)) return target;
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const draft = mkdtempSync(join(root, '.new-'));
  try {
    const queue = [...set.packages];
    const work = async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const [path, url, integrity] = next;
        const archive = await fetcher(url);
        checkIntegrity(archive, integrity, path);
        for (const [file, content] of packageFiles(archive)) {
          const to = join(draft, path, file);
          mkdirSync(dirname(to), { recursive: true });
          writeFileSync(to, content, { mode: 0o600 });
        }
      }
    };
    await Promise.all(Array.from({ length: 6 }, work));
    for (const { file, find, replace } of set.patches) {
      const at = join(draft, file);
      const parts = readFileSync(at, 'utf8').split(find);
      if (parts.length !== 2) throw new Error(`${file} of ${set.name} does not look as expected, so gbrain does not use it.`);
      writeFileSync(at, parts.join(replace));
    }
    if (set.bundle) await bundle(draft, set.bundle, set.entry);
    if (!existsSync(join(draft, set.entry))) throw new Error(`${set.name} has no ${set.entry}.`);
    renameSync(draft, target);
  } catch (error) {
    rmSync(draft, { recursive: true, force: true });
    if (existsSync(target)) return target;
    throw error;
  }
  return target;
}
