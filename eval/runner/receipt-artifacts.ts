#!/usr/bin/env bun
/**
 * Receipt archives kept outside git (docs/receipt-archives.md).
 *
 * A large compressed receipt (a .tgz, .jsonl.gz or .ndjson.gz over a few MiB) is published as a GitHub
 * Release asset of this repository instead of being committed. Its row in docs/receipts-manifest.json, under
 * `external_archives`, records the asset URL, its sha256 and its size, so the git history never grows by its bytes
 * and anyone can still fetch exactly the bytes the report was written from. A recount script asks for an archive by
 * id and gets a local path only after the downloaded bytes match the manifest; any mismatch is refused and the bytes
 * are deleted.
 *
 *   bun eval/runner/receipt-artifacts.ts add --id <id> --file <path> --tag <receipts-tag> --report <docs/benchmarks/x.md> --note <text>
 *   bun eval/runner/receipt-artifacts.ts publish --id <id> --file <path> --tag <receipts-tag> --report <md> --note <text>
 *   bun eval/runner/receipt-artifacts.ts verify [--id <id>]...    download (or reuse the cache) and check every archive
 *   bun eval/runner/receipt-artifacts.ts path --id <id>           print the verified local path, for shell recounts
 *
 * `add` only writes the manifest row from a local file. `publish` copies the file once into a private temporary
 * directory and works only on that copy: it hashes it, runs the receipt secret scan on it (scripts/scan-receipts.sh,
 * which refuses a file it cannot read), because a release asset is public at once, uploads that same copy with gh
 * (creating the release when it is missing), downloads it back from the public URL, checks it and then writes the row. A lock file beside
 * the manifest keeps two writers from dropping each other's row.
 * Every command takes --manifest <path> and --cache-dir <dir>; the cache defaults to eval/reports/receipt-archives/.
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { closeSync, copyFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

export const REPO = 'garrytan/gbrain-evals';
export const REPO_ROOT = resolve(import.meta.dir, '../..');
export const DEFAULT_MANIFEST = join(REPO_ROOT, 'docs/receipts-manifest.json');
export const DEFAULT_CACHE = join(REPO_ROOT, 'eval/reports/receipt-archives');
const ID = /^[a-z0-9][a-z0-9._-]{2,120}$/;
const TAG = /^receipts-[a-z0-9][a-z0-9._-]{2,100}$/;
const ASSET = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const FIELDS = ['archive_id', 'report', 'url', 'sha256', 'bytes', 'note'] as const;

export interface ExternalArchive {
  archive_id: string;
  report: string;
  url: string;
  sha256: string;
  bytes: number;
  note: string;
}

/** The release asset URL for `asset` under the receipts release `tag`; throws on a tag or asset name outside the rules. */
export function releaseAssetUrl(tag: string, asset: string): string {
  if (!TAG.test(tag)) throw new Error(`release tag ${JSON.stringify(tag)} must match ${TAG}`);
  if (!ASSET.test(asset)) throw new Error(`asset name ${JSON.stringify(asset)} must match ${ASSET}`);
  return `https://github.com/${REPO}/releases/download/${tag}/${asset}`;
}

/** The tag and asset name of a receipts release URL, or null when the URL is anything else. */
export function parseReleaseAssetUrl(url: string): { tag: string; asset: string } | null {
  const m = /^https:\/\/github\.com\/garrytan\/gbrain-evals\/releases\/download\/([^/]+)\/([^/]+)$/.exec(url);
  if (!m || !TAG.test(m[1]!) || !ASSET.test(m[2]!)) return null;
  return { tag: m[1]!, asset: m[2]! };
}

/** Every problem with the manifest's `external_archives` list; an empty list means it is valid. A missing key counts as an empty list. */
export function archiveProblems(manifest: unknown): string[] {
  const list = (manifest as { external_archives?: unknown } | null)?.external_archives;
  if (list === undefined) return [];
  if (!Array.isArray(list)) return ['external_archives must be an array'];
  const problems: string[] = [];
  const ids = new Set<string>();
  const urls = new Set<string>();
  list.forEach((raw, i) => {
    const at = `external_archives[${i}]`;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) { problems.push(`${at} must be an object`); return; }
    const e = raw as Record<string, unknown>;
    const extra = Object.keys(e).filter(k => !(FIELDS as readonly string[]).includes(k));
    if (extra.length) problems.push(`${at} has unknown field(s) ${extra.join(', ')}`);
    if (typeof e.archive_id !== 'string' || !ID.test(e.archive_id)) problems.push(`${at}.archive_id must match ${ID}`);
    else if (ids.has(e.archive_id)) problems.push(`${at}.archive_id ${e.archive_id} is listed twice`);
    else ids.add(e.archive_id);
    if (typeof e.report !== 'string' || !/^docs\/[^\s]+\.md$/.test(e.report) || e.report.includes('..')) problems.push(`${at}.report must be a docs/ Markdown path`);
    if (typeof e.url !== 'string' || !parseReleaseAssetUrl(e.url)) problems.push(`${at}.url must be https://github.com/${REPO}/releases/download/receipts-<name>/<asset>`);
    else if (urls.has(e.url)) problems.push(`${at}.url is listed twice`);
    else urls.add(e.url);
    if (typeof e.sha256 !== 'string' || !SHA256.test(e.sha256)) problems.push(`${at}.sha256 must be 64 lowercase hex digits`);
    if (typeof e.bytes !== 'number' || !Number.isSafeInteger(e.bytes) || e.bytes <= 0) problems.push(`${at}.bytes must be a positive integer`);
    if (typeof e.note !== 'string' || e.note.trim().length < 10) problems.push(`${at}.note must say what the archive holds`);
  });
  return problems;
}

/** The manifest's external archives, validated; throws naming every problem. */
export function externalArchives(manifest: unknown): ExternalArchive[] {
  const problems = archiveProblems(manifest);
  if (problems.length) throw new Error(`docs/receipts-manifest.json external_archives: ${problems.join('; ')}`);
  return ((manifest as { external_archives?: ExternalArchive[] }).external_archives ?? []).slice();
}

function readManifest(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

/** The archive `id` in the manifest at `manifestPath`; throws when it is not listed. */
export function findArchive(id: string, manifestPath = DEFAULT_MANIFEST): ExternalArchive {
  const found = externalArchives(readManifest(manifestPath)).find(a => a.archive_id === id);
  if (!found) throw new Error(`receipt archive ${id} is not listed in ${manifestPath} external_archives`);
  return found;
}

/** The sha256 and size of a local file, streamed so a multi-GiB archive never sits in memory. */
export async function hashFile(path: string): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
    bytes += (chunk as Buffer).length;
  }
  return { sha256: hash.digest('hex'), bytes };
}

export class ReceiptArchiveMismatch extends Error {
  constructor(readonly archive: ExternalArchive, readonly got: { sha256: string; bytes: number }, where: string) {
    super(`RECEIPT_ARCHIVE_MISMATCH: ${archive.archive_id} from ${where} has sha256 ${got.sha256} and ${got.bytes} bytes; the manifest pins ${archive.sha256} and ${archive.bytes} bytes. The bytes were deleted; do not recount from them.`);
  }
}

/** Refuses unless the file at `path` has exactly the archive's sha256 and size. */
export async function verifyArchiveFile(archive: ExternalArchive, path: string, where = path): Promise<void> {
  const got = await hashFile(path);
  if (got.sha256 !== archive.sha256 || got.bytes !== archive.bytes) throw new ReceiptArchiveMismatch(archive, got, where);
}

export interface FetchOptions {
  manifestPath?: string;
  cacheDir?: string;
  fetch?: (url: string) => Promise<Response>;
}

/**
 * The local path of a verified copy of archive `id`. A cached copy is re-hashed before it is returned and deleted
 * when it no longer matches; a download goes to a temporary file in the cache, is hashed, and is renamed into place
 * only when it matches the manifest. A mismatched download is deleted and refused with RECEIPT_ARCHIVE_MISMATCH.
 */
export async function fetchReceiptArchive(id: string, o: FetchOptions = {}): Promise<string> {
  const archive = findArchive(id, o.manifestPath ?? DEFAULT_MANIFEST);
  return fetchArchive(archive, o);
}

export async function fetchArchive(archive: ExternalArchive, o: Omit<FetchOptions, 'manifestPath'> = {}): Promise<string> {
  const { asset } = parseReleaseAssetUrl(archive.url)!;
  const dir = join(o.cacheDir ?? DEFAULT_CACHE, archive.sha256);
  const dest = join(dir, asset);
  if (existsSync(dest)) {
    try {
      await verifyArchiveFile(archive, dest, `the cache (${dest})`);
      return dest;
    } catch (e) {
      rmSync(dest, { force: true });
      if (!(e instanceof ReceiptArchiveMismatch)) throw e;
    }
  }
  mkdirSync(dir, { recursive: true });
  const res = await (o.fetch ?? ((url: string) => fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(30 * 60_000) })))(archive.url);
  if (!res.ok || !res.body) throw new Error(`RECEIPT_ARCHIVE_DOWNLOAD: ${archive.url} answered HTTP ${res.status}`);
  const stage = mkdtempSync(join(dir, '.stage-'));
  const part = join(stage, asset);
  try {
    const writer = Bun.file(part).writer();
    let bytes = 0;
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      bytes += chunk.length;
      if (bytes > archive.bytes) {
        await writer.end();
        throw new ReceiptArchiveMismatch(archive, { sha256: 'not computed (download ran past the pinned size)', bytes }, archive.url);
      }
      writer.write(chunk);
    }
    await writer.end();
    await verifyArchiveFile(archive, part, archive.url);
    renameSync(part, dest);
    return dest;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/** A manifest row for a local file to publish under the receipts release `tag`; the asset keeps the file's name. */
export async function archiveEntry(a: { id: string; file: string; tag: string; report: string; note: string }): Promise<ExternalArchive> {
  const { sha256, bytes } = await hashFile(a.file);
  const entry: ExternalArchive = { archive_id: a.id, report: a.report, url: releaseAssetUrl(a.tag, basename(a.file)), sha256, bytes, note: a.note };
  const problems = archiveProblems({ external_archives: [entry] });
  if (problems.length) throw new Error(problems.join('; '));
  return entry;
}

/** Adds `entry` to the manifest at `manifestPath`, refusing a repeated id or URL; the file keeps its two-space layout. */
export function addArchive(entry: ExternalArchive, manifestPath = DEFAULT_MANIFEST): void {
  const lock = `${manifestPath}.lock`;
  try { closeSync(openSync(lock, 'wx')); } catch { throw new Error(`${lock} exists: another add or publish is writing the manifest; rerun once it finishes, or delete the lock if none is running`); }
  try {
    const manifest = readManifest(manifestPath);
    const list = externalArchives(manifest);
    if (list.some(a => a.archive_id === entry.archive_id)) throw new Error(`receipt archive ${entry.archive_id} is already listed`);
    if (list.some(a => a.url === entry.url)) throw new Error(`${entry.url} is already listed`);
    manifest.external_archives = [...list, entry];
    const problems = archiveProblems(manifest);
    if (problems.length) throw new Error(problems.join('; '));
    const tmp = `${manifestPath}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(manifest, null, 2)}\n`);
    renameSync(tmp, manifestPath);
  } finally {
    rmSync(lock, { force: true });
  }
}

function gh(args: string[], allowFail = false): { ok: boolean; out: string } {
  const r = spawnSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.status !== 0 && !allowFail) throw new Error(`gh ${args.join(' ')} failed: ${(r.stderr ?? '').trim() || `exit ${r.status}`}`);
  return { ok: r.status === 0, out: r.stdout ?? '' };
}

function flags(argv: string[]): { values: Map<string, string[]>; command: string | undefined } {
  const values = new Map<string, string[]>();
  const [command, ...rest] = argv;
  for (let i = 0; i < rest.length; i++) {
    const m = /^--([a-z-]+)(?:=(.*))?$/.exec(rest[i]!);
    if (!m) throw new Error(`unexpected argument ${rest[i]}`);
    const value = m[2] ?? rest[++i];
    if (value === undefined) throw new Error(`--${m[1]} needs a value`);
    values.set(m[1]!, [...(values.get(m[1]!) ?? []), value]);
  }
  return { values, command };
}

export async function main(argv: string[]): Promise<number> {
  const { command, values } = flags(argv);
  const one = (name: string) => {
    const v = values.get(name);
    if (!v?.length) throw new Error(`${command} needs --${name}`);
    if (v.length > 1) throw new Error(`--${name} given twice`);
    return v[0]!;
  };
  const manifestPath = resolve(values.get('manifest')?.[0] ?? DEFAULT_MANIFEST);
  const cacheDir = resolve(values.get('cache-dir')?.[0] ?? DEFAULT_CACHE);
  switch (command) {
    case 'add':
    case 'publish': {
      const source = resolve(one('file'));
      if (!existsSync(source) || !statSync(source).isFile()) throw new Error(`${source} is not a file`);
      const snapshot = command === 'publish' ? mkdtempSync(join(tmpdir(), 'receipt-publish-')) : null;
      try {
        const file = snapshot ? join(snapshot, basename(source)) : source;
        if (snapshot) copyFileSync(source, file);
        const entry = await archiveEntry({ id: one('id'), file, tag: one('tag'), report: one('report'), note: one('note') });
        if (externalArchives(readManifest(manifestPath)).some(a => a.archive_id === entry.archive_id || a.url === entry.url)) {
          throw new Error(`receipt archive ${entry.archive_id} or ${entry.url} is already listed`);
        }
        if (command === 'publish') {
          const { tag, asset } = parseReleaseAssetUrl(entry.url)!;
          const scan = spawnSync('bash', [join(REPO_ROOT, 'scripts/scan-receipts.sh'), file], { stdio: ['ignore', 'inherit', 'inherit'] });
          if (scan.status !== 0) throw new Error(`the receipt secret scan (scripts/scan-receipts.sh) refused ${source}, so nothing was uploaded: a release asset is public at once`);
          if (!gh(['release', 'view', tag, '--repo', REPO, '--json', 'tagName'], true).ok) {
            gh(['release', 'create', tag, '--repo', REPO, '--latest=false', '--title', `Receipt archives: ${entry.report}`, '--notes', `Compressed receipts for ${entry.report}, kept out of git. docs/receipts-manifest.json pins each file's sha256 and size; bun eval/runner/receipt-artifacts.ts verify checks them.`]);
          }
          const listed = JSON.parse(gh(['release', 'view', tag, '--repo', REPO, '--json', 'assets']).out) as { assets: Array<{ name: string }> };
          if (listed.assets.some(a => a.name === asset)) throw new Error(`release ${tag} already has an asset named ${asset}; publish never replaces one`);
          gh(['release', 'upload', tag, file, '--repo', REPO]);
          const scratch = mkdtempSync(join(tmpdir(), 'receipt-archive-'));
          try {
            await fetchArchive(entry, { cacheDir: scratch });
          } catch (e) {
            throw new Error(`${(e as Error).message}\nThe asset is uploaded but did not download back intact, so no manifest row was written. If the release asset is the right file, rerun with add instead of publish and the same flags, then run verify --id ${entry.archive_id}; if it is wrong, delete the asset (gh release delete-asset ${tag} ${asset} --repo ${REPO}) and publish again.`);
          } finally {
            rmSync(scratch, { recursive: true, force: true });
          }
          console.log(`PUBLISHED: ${entry.url} sha256 ${entry.sha256} ${entry.bytes} bytes (downloaded back and verified)`);
        }
        addArchive(entry, manifestPath);
        console.log(`ADDED: ${entry.archive_id} to ${manifestPath}`);
      } finally {
        if (snapshot) rmSync(snapshot, { recursive: true, force: true });
      }
      return 0;
    }
    case 'verify': {
      const all = externalArchives(readManifest(manifestPath));
      const ids = values.get('id') ?? all.map(a => a.archive_id);
      let failed = 0;
      for (const id of ids) {
        try {
          const path = await fetchReceiptArchive(id, { manifestPath, cacheDir });
          console.log(`OK ${id} ${path}`);
        } catch (e) {
          failed++;
          console.error(`FAIL ${id}: ${(e as Error).message}`);
        }
      }
      console.log(`VERIFIED: ${ids.length - failed} of ${ids.length} receipt archive(s)`);
      return failed ? 1 : 0;
    }
    case 'path':
      console.log(await fetchReceiptArchive(one('id'), { manifestPath, cacheDir }));
      return 0;
    default:
      console.error('usage: bun eval/runner/receipt-artifacts.ts add|publish --id <id> --file <path> --tag <receipts-tag> --report <md> --note <text> | verify [--id <id>]... | path --id <id>  [--manifest <path>] [--cache-dir <dir>]');
      return 2;
  }
}

if (import.meta.main) {
  try {
    process.exit(await main(process.argv.slice(2)));
  } catch (e) {
    console.error(`receipt-artifacts: ${(e as Error).message}`);
    process.exit(1);
  }
}
