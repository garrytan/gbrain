/**
 * signal-cli, the program that is a linked Signal device. It is no part of gbrain: it is downloaded from its makers when
 * the owner links Signal, checked against the checksum pinned here before anything is unpacked, and only then run.
 */
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';

export interface Program { name: string; url: string; sha256: string; file: string; bytes: number }

export const SIGNAL_CLI: Program = {
  name: 'signal-cli-0.14.11', file: 'signal-cli', bytes: 426_837_944,
  url: 'https://github.com/AsamK/signal-cli/releases/download/v0.14.11/signal-cli-0.14.11-Linux-native.tar.gz',
  sha256: 'ec27e647a24fc308fa538bdedc5e47bb3029d4736993f3a067e5ffa3b834310a',
};
/** The makers publish the program that needs no Java for this kind of machine only. */
export const signalRunsHere = (): boolean => process.platform === 'linux' && process.arch === 'x64';

/** The one file of a tar archive that holds nothing else. */
async function* onlyFile(archive: AsyncIterable<Buffer>, { name, file, bytes }: Program): AsyncGenerator<Buffer> {
  let header: Buffer | null = Buffer.alloc(0);
  let left = bytes;
  for await (let chunk of archive) {
    if (header) {
      chunk = header = Buffer.concat([header, chunk]);
      if (chunk.length < 512) continue;
      const field = (from: number, length: number) => chunk.subarray(from, from + length).toString('utf8').replace(/\0.*$/s, '').trim();
      if (field(0, 100) !== file || parseInt(field(124, 12), 8) !== bytes) throw new Error(`The archive of ${name} does not hold what gbrain expects.`);
      chunk = chunk.subarray(512);
      header = null;
    }
    if (left) yield chunk.subarray(0, left);
    left = Math.max(0, left - chunk.length);
  }
  if (header || left) throw new Error(`The archive of ${name} is cut off.`);
}

/** Downloads, checks and unpacks the program below `root` unless it is there already; returns its path. */
export async function ensureProgram(program: Program, root: string, open: (url: string) => Promise<Response> = url => fetch(url, { signal: AbortSignal.timeout(30 * 60_000) })): Promise<string> {
  const folder = join(root, `${program.name}-${program.sha256.slice(0, 12)}`);
  const path = join(folder, program.file);
  if (existsSync(path)) return path;
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const { bavail, bsize } = statfsSync(root);
  if (bavail * bsize < program.bytes * 2) throw new Error(`${program.name} needs ${Math.ceil(program.bytes * 2 / 1e9 * 10) / 10} GB of free disk space for its download, and this machine has less.`);
  const draft = mkdtempSync(join(root, '.new-'));
  try {
    const archive = join(draft, 'archive');
    const hash = createHash('sha256');
    const response = await open(program.url);
    if (!response.ok || !response.body) throw new Error(`${new URL(program.url).host} answered ${response.status} for ${program.name}.`);
    await pipeline(Readable.fromWeb(response.body as never), async function* (chunks: AsyncIterable<Buffer>) {
      for await (const chunk of chunks) { hash.update(chunk); yield chunk; }
    }, createWriteStream(archive, { mode: 0o600 }));
    if (hash.digest('hex') !== program.sha256) throw new Error(`${program.name} is not the file gbrain expects (its checksum differs), so it was not unpacked.`);
    await pipeline(createReadStream(archive), createGunzip(), chunks => onlyFile(chunks as AsyncIterable<Buffer>, program), createWriteStream(join(draft, program.file), { mode: 0o700 }));
    rmSync(archive);
    renameSync(draft, folder);
    // The one from before an update of gbrain; a process that still runs it isn't disturbed.
    for (const name of readdirSync(root)) if (name.startsWith(`${program.file}-`) && join(root, name) !== folder) rmSync(join(root, name), { recursive: true, force: true });
  } catch (error) {
    rmSync(draft, { recursive: true, force: true });
    if (existsSync(path)) return path;
    throw error;
  }
  return path;
}
