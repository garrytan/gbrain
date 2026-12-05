#!/usr/bin/env bun
/**
 * Read-only Postgres Markdown export for the live-recall grep+read baseline arm.
 *
 * Exports only remote-accessible pages from the reader's source (default `default`)
 * through a guarded read-only Postgres connection (`default_transaction_read_only = on`)
 * into a confined `0700` temporary directory (`umask 077`), stripping R60 signed URLs
 * before any byte touches disk. Never reads `/data/brain` or runs `git`.
 *
 *   bun eval/runner/live-recall/grep-export.ts --dry-run-export (--fixture | --gbrain <checkout>@<commit> [--database-url-env LIVE_RECALL_DATABASE_URL])
 *     [--export-root /data/tmp] [--max-export-bytes 20GiB] [--max-disk-usage-pct 80] [--out <dry-run.json>]
 */
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { gbrainSpecFrom, importGbrain, resolveGbrainUnderTest, type GbrainUnderTest } from '../gbrain-under-test.ts';
import { ABORT_CODES, LiveRecallAbort, checkSchema, installGuards, openPostgresBrain, verifyReadOnly, type GuardCounters } from './brain.ts';
import { buildFixtureBrain } from './run.ts';

export const DEFAULT_MAX_EXPORT_BYTES = 20 * 1024 * 1024 * 1024;
export const DEFAULT_MAX_DISK_USAGE_PCT = 80;
export const DEFAULT_WINTERMUTE_EXPORT_ROOT = '/data/tmp';
export const EXPORT_DIR_PREFIX = 'live-recall-grep-';
export const REDACTED_SIGNED_URL = '[REDACTED_SIGNED_URL]';
export const EXPORT_BATCH_SIZE = 500;
const DISK_CHECK_INTERVAL_FILES = 100;
const DISK_CHECK_INTERVAL_BYTES = 16 * 1024 * 1024;

// ─── R60 signed-URL hygiene ───────────────────────────────────────────────────────────────────────────────────────

const SIGNED_QUERY_PARAMS = new Set([
  'x-amz-signature',
  'x-amz-credential',
  'x-amz-security-token',
  'x-amz-algorithm',
  'x-amz-signedheaders',
  'awsaccesskeyid',
  'x-goog-signature',
  'x-goog-credential',
  'x-goog-algorithm',
  'googleaccessid',
  'key-pair-id',
  'signature',
  'sig',
  'token',
  'access_token',
  'auth_token',
  'id_token',
  'signed_token',
  'upload_token',
  'download_token',
  'session_token',
  'refresh_token',
  'x-token',
  'api_key',
  'apikey',
  'client_secret',
  'hmac',
  'pub_secret',
]);

const SUPABASE_SIGNED_PATH = /\/storage\/v1\/(?:object|render\/image)\/sign\//i;
const URL_START_PATTERN =
  /(?:[a-z][a-z0-9+.-]*:\/\/|\/\/(?:[^\s/@"'<>]+@)?[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+(?::\d+)?\/|\/storage\/v1\/(?:object|render\/image)\/sign\/)/.source;
const MAX_URL_INSPECT_DEPTH = 3;
const MAX_URL_DECODE_LAYERS = 2;
const MAX_QUERY_PARAMS_INSPECTED = 64;
const MAX_EMBEDDED_URLS_INSPECTED = 16;

function isUrlBoundary(ch: string): boolean {
  return ch === '' || /[\s<>"'`\]\}]/.test(ch);
}

function scanUrlEnd(text: string, start: number, stopAtWrapperDelims = false): number {
  let i = start;
  let openParens = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (isUrlBoundary(ch)) break;
    if (stopAtWrapperDelims && ch === '_' && text[i + 1] === '_' && text[i + 2] === ';') break;
    if (ch === '(') {
      openParens++;
      i++;
      continue;
    }
    if (ch === ')') {
      if (openParens === 0) break;
      openParens--;
      i++;
      continue;
    }
    i++;
  }
  while (i > start && /[.,;:]/.test(text[i - 1]!)) i--;
  return i;
}

function safeDecodeUriComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value.replace(/%(?:2[0-9a-fA-F]|3[0-9a-fA-F]|4[0-9a-fA-F]|5[0-9a-fA-F]|6[0-9a-fA-F]|7[0-9a-eA-E])/g, m => decodeURIComponent(m));
  }
}

function decodeProofpointV2(value: string): string {
  const expanded = value.replace(/_+/g, m => '/'.repeat(m.length)).replace(/-([0-9A-Fa-f]{2})/g, '%$1');
  return safeDecodeUriComponent(expanded);
}

function maybeContainsNestedUrl(value: string): boolean {
  if (value.length < 8) return false;
  return /(?:https?:|wss?:|ftp:|postgres(?:ql)?:|:\/\/|\/\/|%2f|%3a|storage\/v1\/|-3a__)/i.test(value);
}

function containsSignedNestedUrl(rawValue: string, nextDepth: number): boolean {
  if (nextDepth > MAX_URL_INSPECT_DEPTH || !maybeContainsNestedUrl(rawValue)) return false;
  const variants: string[] = [];
  const pushUnique = (s: string) => {
    if (s.length >= 8 && !variants.includes(s)) variants.push(s);
  };
  let cur = rawValue;
  pushUnique(cur);
  for (let i = 0; i < MAX_URL_DECODE_LAYERS; i++) {
    const dec = safeDecodeUriComponent(cur);
    if (dec === cur) break;
    pushUnique(dec);
    cur = dec;
  }
  if (/-3a__/i.test(rawValue)) {
    pushUnique(decodeProofpointV2(rawValue));
  }
  for (const variant of variants) {
    if (SUPABASE_SIGNED_PATH.test(variant)) return true;
    const re = new RegExp(URL_START_PATTERN, 'gi');
    let match: RegExpExecArray | null;
    let inspected = 0;
    while ((match = re.exec(variant)) !== null && inspected < MAX_EMBEDDED_URLS_INSPECTED) {
      const start = match.index;
      if (match[0].startsWith('//') && start > 0 && /[:A-Za-z0-9._~\/-]/.test(variant[start - 1]!)) continue;
      if (match[0].startsWith('/') && !match[0].startsWith('//') && start > 0 && /[A-Za-z0-9._~-]/.test(variant[start - 1]!)) continue;
      const end = scanUrlEnd(variant, start, true);
      inspected++;
      if (isSignedOrCredentialedUrl(variant.slice(start, end), nextDepth)) return true;
      re.lastIndex = end;
    }
  }
  return false;
}

function isSignedOrCredentialedUrl(rawUrl: string, depth = 0): boolean {
  if (SUPABASE_SIGNED_PATH.test(rawUrl)) return true;
  const normalized = rawUrl.replace(/&amp;/gi, '&');
  let parsed: URL;
  try {
    const parseable = normalized.startsWith('//')
      ? 'https:' + normalized
      : (normalized.startsWith('/') ? 'https://placeholder.local' + normalized : normalized);
    parsed = new URL(parseable);
  } catch {
    if (/(?:[?&](?:x-amz-signature|x-goog-signature|signature|sig|token|access_token|awsaccesskeyid|key-pair-id)=)/i.test(normalized)) {
      return true;
    }
    const q = normalized.indexOf('?');
    if (depth < MAX_URL_INSPECT_DEPTH && q >= 0 && containsSignedNestedUrl(normalized.slice(q + 1), depth + 1)) {
      return true;
    }
    return false;
  }
  if (parsed.password.length > 0) return true;
  const keys = new Set<string>();
  const values: string[] = [];
  let paramCount = 0;
  for (const [k, v] of parsed.searchParams.entries()) {
    keys.add(k.toLowerCase());
    if (paramCount < MAX_QUERY_PARAMS_INSPECTED) {
      values.push(v);
      paramCount++;
    }
  }
  for (const k of keys) {
    if (SIGNED_QUERY_PARAMS.has(k)) return true;
  }
  if (keys.has('ex') && keys.has('hm')) return true;
  if (keys.has('policy') && (keys.has('expires') || keys.has('signature') || keys.has('key-pair-id'))) return true;
  if (parsed.hostname.toLowerCase() === 'files.slack.com' && keys.has('t')) return true;

  if (depth < MAX_URL_INSPECT_DEPTH) {
    for (const v of values) {
      if (containsSignedNestedUrl(v, depth + 1)) return true;
    }
    if (parsed.pathname.length > 8 && containsSignedNestedUrl(parsed.pathname, depth + 1)) {
      return true;
    }
    if (parsed.hash.length > 8) {
      const frag = parsed.hash.slice(1);
      if (containsSignedNestedUrl(frag, depth + 1)) return true;
      if (frag.includes('=')) {
        const fragParams = new URLSearchParams(frag.startsWith('?') ? frag.slice(1) : frag);
        let fragCount = 0;
        for (const [fk, fv] of fragParams.entries()) {
          if (SIGNED_QUERY_PARAMS.has(fk.toLowerCase())) return true;
          if (fragCount < MAX_QUERY_PARAMS_INSPECTED && containsSignedNestedUrl(fv, depth + 1)) return true;
          fragCount++;
        }
      }
    }
  }
  return false;
}

/**
 * R60 signed-URL hygiene: replace query-signed storage and presigned URLs
 * (S3/R2/GCS/Supabase/Azure SAS/CloudFront/Discord/Slack/token-bearing URLs,
 * credentialed non-HTTP schemes, and mail-security redirect wrappers carrying
 * a signed URL) with `[REDACTED_SIGNED_URL]` before writing Markdown to disk.
 */
export function stripSignedUrls(text: string): { text: string; redactedCount: number } {
  if (!text) return { text, redactedCount: 0 };
  let out = '';
  let cursor = 0;
  let redactedCount = 0;
  const urlStartRe = new RegExp(URL_START_PATTERN, 'gi');
  let match: RegExpExecArray | null;
  while ((match = urlStartRe.exec(text)) !== null) {
    const start = match.index;
    if (start < cursor) continue;
    // Skip protocol-relative //host/... when preceded by a scheme colon, slash, or URL token char,
    // and skip relative /storage/v1/... when preceded by scheme/host characters.
    if (match[0].startsWith('//') && start > 0 && /[:A-Za-z0-9._~\/-]/.test(text[start - 1]!)) continue;
    if (match[0].startsWith('/') && !match[0].startsWith('//') && start > 0 && /[A-Za-z0-9._~-]/.test(text[start - 1]!)) continue;
    const end = scanUrlEnd(text, start);
    const candidate = text.slice(start, end);
    if (isSignedOrCredentialedUrl(candidate)) {
      out += text.slice(cursor, start) + REDACTED_SIGNED_URL;
      cursor = end;
      redactedCount++;
      urlStartRe.lastIndex = end;
    } else {
      urlStartRe.lastIndex = end;
    }
  }
  if (redactedCount === 0) return { text, redactedCount: 0 };
  out += text.slice(cursor);
  return { text: out, redactedCount };
}

// ─── Paths, permissions and disk checks ───────────────────────────────────────────────────────────────────────────

export function parseByteLimit(raw: string): number {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(b|k|kb|kib|m|mb|mib|g|gb|gib|t|tb|tib)?\s*$/i.exec(raw);
  if (!m) return Number.NaN;
  const n = Number(m[1]);
  const unit = (m[2] ?? 'b').toLowerCase();
  const mult: Record<string, number> = {
    b: 1,
    k: 1024, kb: 1000, kib: 1024,
    m: 1024 ** 2, mb: 1000 ** 2, mib: 1024 ** 2,
    g: 1024 ** 3, gb: 1000 ** 3, gib: 1024 ** 3,
    t: 1024 ** 4, tb: 1000 ** 4, tib: 1024 ** 4,
  };
  return Math.floor(n * (mult[unit] ?? Number.NaN));
}

export function defaultExportRoot(): string {
  try {
    if (existsSync(DEFAULT_WINTERMUTE_EXPORT_ROOT) && statSync(DEFAULT_WINTERMUTE_EXPORT_ROOT).isDirectory()) {
      return DEFAULT_WINTERMUTE_EXPORT_ROOT;
    }
  } catch {
    // Fall back to os.tmpdir() when /data/tmp is absent or unreadable.
  }
  return tmpdir();
}

const MAX_FILENAME_BYTES = 255;

export function slugToRelativeMdPath(slug: string): string {
  if (typeof slug !== 'string' || slug.length === 0 || slug.length > 512) {
    throw new LiveRecallAbort('LR_EXPORT_UNSAFE_SLUG', 'page slug is empty or too long');
  }
  if (/[\0\x00-\x1f\x7f\\]/.test(slug) || slug.startsWith('/') || slug.endsWith('/')) {
    throw new LiveRecallAbort('LR_EXPORT_UNSAFE_SLUG', 'page slug contains control characters, backslashes or leading/trailing slash');
  }
  const parts = slug.split('/');
  if (parts.some(p => p === '' || p === '.' || p === '..')) {
    throw new LiveRecallAbort('LR_EXPORT_UNSAFE_SLUG', 'page slug contains empty or traversal path segment');
  }
  for (let i = 0; i < parts.length; i++) {
    const seg = i === parts.length - 1 ? parts[i]! + '.md' : parts[i]!;
    if (Buffer.byteLength(seg, 'utf8') > MAX_FILENAME_BYTES) {
      throw new LiveRecallAbort('LR_EXPORT_UNSAFE_SLUG', 'page slug path segment exceeds 255 UTF-8 bytes');
    }
  }
  return slug + '.md';
}

function registerExportPath(relPath: string, exportedFiles: Set<string>, exportedDirs: Set<string>): void {
  if (exportedFiles.has(relPath) || exportedDirs.has(relPath)) {
    throw new LiveRecallAbort('LR_EXPORT_UNSAFE_SLUG', 'slug collides with an existing exported file or directory');
  }
  const parts = relPath.split('/');
  let prefix = '';
  for (let i = 0; i < parts.length - 1; i++) {
    prefix = prefix ? prefix + '/' + parts[i]! : parts[i]!;
    if (exportedFiles.has(prefix)) {
      throw new LiveRecallAbort('LR_EXPORT_UNSAFE_SLUG', 'slug directory prefix collides with an existing exported file');
    }
    exportedDirs.add(prefix);
  }
  exportedFiles.add(relPath);
}

export interface ExportHashEntry {
  relPath: string;
  sha256: string;
  bytes: number;
}

export const EXPORT_DIGEST_VERSION_PREFIX = 'gbrain-export-v2\0';

interface EncodedHashEntry {
  relPathBytes: Buffer;
  sha256: string;
  bytes: number;
}

function digestEncodedEntries(entries: EncodedHashEntry[]): string {
  entries.sort((a, b) =>
    Buffer.compare(a.relPathBytes, b.relPathBytes) ||
    a.bytes - b.bytes ||
    (a.sha256 < b.sha256 ? -1 : a.sha256 > b.sha256 ? 1 : 0),
  );
  const hash = createHash('sha256');
  hash.update(EXPORT_DIGEST_VERSION_PREFIX);
  for (const entry of entries) {
    hash.update(entry.relPathBytes).update('\0' + entry.bytes + '\0' + entry.sha256 + '\0');
  }
  return hash.digest('hex');
}

export function computeExportDigest(entries: readonly ExportHashEntry[]): string {
  return digestEncodedEntries(
    entries.map(entry => ({
      relPathBytes: Buffer.from(entry.relPath, 'utf8'),
      sha256: entry.sha256,
      bytes: entry.bytes,
    })),
  );
}

export interface DiskSpaceInfo {
  usedBytes: number;
  usableBytes: number;
  usedPct: number;
}

export function filesystemDiskSpace(dir: string): DiskSpaceInfo {
  let target = resolve(dir);
  while (!existsSync(target)) {
    const parent = dirname(target);
    if (parent === target) break;
    target = parent;
  }
  const st = statfsSync(target);
  const bsize = Number(st.bsize);
  const blocks = Number(st.blocks);
  const bfree = Number(st.bfree);
  const bavail = Number(st.bavail);
  const usedBlocks = blocks - bfree;
  const usableBlocks = usedBlocks + bavail;
  if (!Number.isFinite(bsize) || bsize <= 0 || !Number.isFinite(usableBlocks) || usableBlocks <= 0) {
    return { usedBytes: 0, usableBytes: 0, usedPct: 100 };
  }
  const usedBytes = Math.max(0, usedBlocks * bsize);
  const usableBytes = usableBlocks * bsize;
  return { usedBytes, usableBytes, usedPct: (usedBytes / usableBytes) * 100 };
}

export function filesystemUsagePct(dir: string): number {
  return filesystemDiskSpace(dir).usedPct;
}

function projectedDiskPct(space: DiskSpaceInfo, additionalBytes: number): number {
  if (!Number.isFinite(space.usedPct)) return 100;
  if (Number.isFinite(space.usableBytes) && space.usableBytes > 0) {
    return ((space.usedBytes + Math.max(0, additionalBytes)) / space.usableBytes) * 100;
  }
  return space.usedPct;
}

export function assertDiskUsageWithinCap(
  dir: string,
  maxDiskUsagePct = DEFAULT_MAX_DISK_USAGE_PCT,
  measure: (dir: string) => number = filesystemUsagePct,
): number {
  let pct: number;
  try {
    pct = measure(dir);
  } catch {
    throw new LiveRecallAbort('LR_DISK_USAGE_CAP', 'could not determine filesystem usage for export root');
  }
  if (!Number.isFinite(pct) || pct > maxDiskUsagePct) {
    throw new LiveRecallAbort(
      'LR_DISK_USAGE_CAP',
      'filesystem usage ' + (Number.isFinite(pct) ? pct.toFixed(1) + '%' : 'unknown') + ' exceeds ' + maxDiskUsagePct + '% limit',
    );
  }
  return pct;
}

export function deleteAndVerifyExportDir(dir: string): boolean {
  rmSync(dir, { recursive: true, force: true });
  try {
    lstatSync(dir);
    throw new LiveRecallAbort('LR_EXPORT_CLEANUP', 'export directory still exists after deletion');
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return true;
    throw e;
  }
}

export interface ConfinedExportDir {
  readonly dir: string;
  readonly rootReal: string;
  cleanup(): boolean;
  isDeleted(): boolean;
}

/**
 * Create a mode-0700 temporary directory under exportRoot with umask 077 and
 * register EXIT/SIGINT/SIGTERM cleanup traps. Call cleanup() in finally to
 * delete the directory, disarm traps and verify deletion.
 */
export interface ConfinedDirOptions {
  onSignalCleanup?: (deleted: boolean, signal: 'SIGINT' | 'SIGTERM') => void;
  /** Test hook overriding deleteAndVerifyExportDir. */
  deleteDir?: (dir: string) => boolean;
}

export function createConfinedExportDir(
  exportRoot: string = defaultExportRoot(),
  opts: ConfinedDirOptions = {},
): ConfinedExportDir {
  const prevUmask = process.umask(0o077);
  let dir = '';
  try {
    mkdirSync(exportRoot, { recursive: true, mode: 0o700 });
    dir = mkdtempSync(join(exportRoot, EXPORT_DIR_PREFIX));
    chmodSync(dir, 0o700);
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory() || (st.mode & 0o777) !== 0o700) {
      rmSync(dir, { recursive: true, force: true });
      throw new LiveRecallAbort('LR_EXPORT_CLEANUP', 'created export directory did not hold mode 0700');
    }
  } finally {
    process.umask(prevUmask);
  }
  const rootReal = realpathSync(dir);
  let deleted = false;
  let disarmed = false;

  const removeSync = (): boolean => {
    if (deleted) return true;
    try {
      rmSync(dir, { recursive: true, force: true });
      deleted = !existsSync(dir);
    } catch {
      deleted = false;
    }
    return deleted;
  };
  const onExit = () => {
    removeSync();
  };
  const handleSignal = (signal: 'SIGINT' | 'SIGTERM', exitCode: number) => {
    disarm();
    const ok = removeSync();
    try {
      opts.onSignalCleanup?.(ok, signal);
    } catch {
      // Best-effort custody flush before signal termination.
    }
    process.exit(exitCode);
  };
  const onSigInt = () => handleSignal('SIGINT', 130);
  const onSigTerm = () => handleSignal('SIGTERM', 143);
  const disarm = () => {
    if (disarmed) return;
    disarmed = true;
    process.off('exit', onExit);
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
  };

  process.on('exit', onExit);
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  return {
    dir,
    rootReal,
    isDeleted: () => deleted,
    cleanup: () => {
      const removeFn = opts.deleteDir ?? deleteAndVerifyExportDir;
      const ok = removeFn(dir);
      deleted = ok;
      if (ok) disarm();
      return ok;
    },
  };
}

// ─── Read-only SQL export ─────────────────────────────────────────────────────────────────────────────────────────

interface PageRow {
  id: number | string;
  source_id: string;
  slug: string;
  type: string;
  title: string;
  compiled_truth: string | null;
  timeline: string | null;
  frontmatter: Record<string, unknown> | null;
  body_storage?: string | null;
  body_generation?: number | string | null;
  body_bytes?: number | string | null;
}

export interface ExportStats {
  export_sha256: string;
  export_file_count: number;
  export_bytes: number;
  redacted_url_count: number;
  redacted_credential_pages: number;
  skipped_private_or_unsafe: number;
  trust_read_floor: string | null;
  disk_usage_pct: number;
  projected_disk_usage_pct: number;
  within_export_cap: boolean;
  within_disk_cap: boolean;
  max_export_bytes: number;
  max_disk_usage_pct: number;
  dry_run: boolean;
}

export interface ExportPagesOptions {
  gut: GbrainUnderTest;
  engine: any;
  sourceId?: string;
  allowNonDefaultSource?: boolean;
  exportRoot?: string;
  exportDir?: string;
  dryRun?: boolean;
  maxExportBytes?: number;
  maxDiskUsagePct?: number;
  batchSize?: number;
  diskUsagePct?: (dir: string) => number;
  diskSpace?: (dir: string) => DiskSpaceInfo;
  loadGbrainModule?: (subpath: string) => Promise<any>;
  onAfterFile?: (writtenFiles: number, totalBytes: number) => void;
}

function renderFallbackMarkdown(
  frontmatter: Record<string, unknown>,
  compiledTruth: string,
  timeline: string,
  meta: { slug: string; type: string; title: string; tags: string[] },
): string {
  const header: Record<string, unknown> = {
    slug: meta.slug,
    type: meta.type,
    title: meta.title,
    ...frontmatter,
  };
  if (meta.tags.length > 0) header.tags = meta.tags;
  const yamlLines = ['---'];
  for (const [k, v] of Object.entries(header)) {
    if (v === undefined) continue;
    yamlLines.push(k + ': ' + JSON.stringify(v));
  }
  yamlLines.push('---');
  const body = compiledTruth + (timeline ? '\n\n<!-- timeline -->\n\n' + timeline : '');
  return yamlLines.join('\n') + '\n\n' + body + '\n';
}

function ensureConfinedParentDir(rootReal: string, relFilePath: string): string {
  const absFile = resolve(rootReal, relFilePath);
  if (!absFile.startsWith(rootReal + sep)) {
    throw new LiveRecallAbort('LR_EXPORT_UNSAFE_SLUG', 'resolved export path escaped export root');
  }
  const relDir = dirname(relFilePath);
  if (relDir !== '.') {
    let cur = rootReal;
    for (const seg of relDir.split('/')) {
      cur = join(cur, seg);
      if (existsSync(cur)) {
        const st = lstatSync(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new LiveRecallAbort('LR_EXPORT_UNSAFE_SLUG', 'non-directory or symlink component inside export root');
        }
      } else {
        mkdirSync(cur, { mode: 0o700 });
        chmodSync(cur, 0o700);
      }
    }
  }
  return absFile;
}

async function queryPageTags(engine: any, pageIds: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (pageIds.length === 0) return out;
  const rows = await engine.executeRaw(
    'SELECT page_id::text AS page_id, tag FROM tags WHERE page_id = ANY($1::bigint[]) ORDER BY page_id ASC, tag ASC',
    [pageIds],
  ) as Array<{ page_id: string | number; tag: string }>;
  for (const r of rows) {
    const id = String(r.page_id);
    const list = out.get(id) ?? [];
    if (typeof r.tag === 'string') list.push(r.tag);
    out.set(id, list);
  }
  return out;
}

async function loadRequiredGbrainModule(
  loader: (subpath: string) => Promise<any>,
  subpath: string,
  requiredExports: readonly string[],
): Promise<any> {
  let mod: any;
  try {
    mod = await loader(subpath);
  } catch (e) {
    throw new LiveRecallAbort('LR_PRIVACY_RELAXED', 'failed to load required gbrain module ' + subpath + ': ' + (e as Error).message);
  }
  for (const exp of requiredExports) {
    if (mod?.[exp] === undefined || mod?.[exp] === null) {
      throw new LiveRecallAbort('LR_PRIVACY_RELAXED', 'loaded gbrain module ' + subpath + ' lacks required export ' + exp);
    }
  }
  return mod;
}

/**
 * Stream remote-accessible pages from a guarded read-only Postgres/PGLite engine
 * inside a single consistent REPEATABLE READ snapshot using gbrain's exact remote
 * visibility, trust-floor, fence-overlay, private-key redaction, and R60 signed-URL
 * stripping rules.
 *
 * When dryRun is true, measures exact file count, UTF-8 bytes, deterministic
 * sha256, projected disk usage and cap compliance without writing a single file.
 */
export async function exportRemoteAccessiblePages(opts: ExportPagesOptions): Promise<ExportStats> {
  const sourceId = opts.sourceId ?? 'default';
  if (sourceId !== 'default' && opts.allowNonDefaultSource !== true) {
    throw new LiveRecallAbort('LR_NON_DEFAULT_SOURCE', 'grep export only authorizes source default, got ' + sourceId);
  }
  const dryRun = opts.dryRun === true;
  const maxExportBytes = opts.maxExportBytes ?? DEFAULT_MAX_EXPORT_BYTES;
  const maxDiskUsagePct = opts.maxDiskUsagePct ?? DEFAULT_MAX_DISK_USAGE_PCT;
  const batchSize = Math.max(1, Math.min(2000, Math.floor(opts.batchSize ?? EXPORT_BATCH_SIZE)));

  const measureSpace = (dir: string): DiskSpaceInfo => {
    if (opts.diskSpace) return opts.diskSpace(dir);
    if (opts.diskUsagePct) {
      const pct = opts.diskUsagePct(dir);
      return { usedBytes: 0, usableBytes: 0, usedPct: pct };
    }
    return filesystemDiskSpace(dir);
  };

  if (!Number.isFinite(maxExportBytes) || maxExportBytes <= 0) {
    throw new LiveRecallAbort('LR_EXPORT_CAP', 'max_export_bytes must be positive');
  }
  if (!Number.isFinite(maxDiskUsagePct) || maxDiskUsagePct <= 0 || maxDiskUsagePct > 100) {
    throw new LiveRecallAbort('LR_DISK_USAGE_CAP', 'max_disk_usage_pct must be between 1 and 100');
  }

  // Always re-verify read-only session and transaction support before reading any row.
  await verifyReadOnly(opts.engine);
  if (typeof opts.engine?.transaction !== 'function') {
    throw new LiveRecallAbort('LR_READONLY_UNVERIFIED', 'engine lacks transaction() required for single-snapshot export');
  }

  const diskTarget = dryRun ? (opts.exportRoot ?? defaultExportRoot()) : (opts.exportDir ?? opts.exportRoot ?? defaultExportRoot());
  let diskInfo: DiskSpaceInfo;
  if (dryRun) {
    try {
      diskInfo = measureSpace(diskTarget);
    } catch {
      diskInfo = { usedBytes: 0, usableBytes: 0, usedPct: 100 };
    }
  } else {
    try {
      diskInfo = measureSpace(diskTarget);
    } catch {
      throw new LiveRecallAbort('LR_DISK_USAGE_CAP', 'could not determine filesystem usage for export root');
    }
    if (!Number.isFinite(diskInfo.usedPct) || diskInfo.usedPct > maxDiskUsagePct) {
      throw new LiveRecallAbort(
        'LR_DISK_USAGE_CAP',
        'filesystem usage ' + (Number.isFinite(diskInfo.usedPct) ? diskInfo.usedPct.toFixed(1) + '%' : 'unknown') + ' exceeds ' + maxDiskUsagePct + '% limit',
      );
    }
  }

  let rootReal = '';
  if (!dryRun) {
    if (!opts.exportDir) throw new LiveRecallAbort('LR_EXPORT_CLEANUP', 'exportDir is required when dryRun is false');
    const st = lstatSync(opts.exportDir);
    if (st.isSymbolicLink() || !st.isDirectory() || (st.mode & 0o777) !== 0o700) {
      throw new LiveRecallAbort('LR_EXPORT_CLEANUP', 'export directory must be a real mode-0700 directory');
    }
    rootReal = realpathSync(opts.exportDir);
  }

  // Fail closed if ANY privacy, eligibility, credential-projection, or body module is missing.
  const loader = opts.loadGbrainModule ?? ((subpath: string) => importGbrain<any>(opts.gut, subpath));
  const [
    visibility,
    remoteBody,
    credentialProj,
    fenceOverlay,
    quarantine,
    ingest,
    pageSizePolicy,
    eligibilityPolicy,
    eligibilitySql,
    eligibilityStamp,
    trustTier,
    markdownMod,
  ] = await Promise.all([
    loadRequiredGbrainModule(loader, 'src/core/search/private-visibility.ts', ['privatePagesFilterFragment', 'isPrivatePage', 'isPrivatePageForCaller']),
    loadRequiredGbrainModule(loader, 'src/core/remote-body.ts', ['sanitizeRemoteBody']),
    loadRequiredGbrainModule(loader, 'src/core/credential-projection.ts', ['credentialSafeProjection']),
    loadRequiredGbrainModule(loader, 'src/core/eligibility/fence-overlay.ts', ['loadFenceChunkOverlay']),
    loadRequiredGbrainModule(loader, 'src/core/quarantine.ts', ['isQuarantined']),
    loadRequiredGbrainModule(loader, 'src/core/page-body/ingest.ts', ['materializeSegmentedBody']),
    loadRequiredGbrainModule(loader, 'src/core/page-size-policy.ts', ['PAGE_MAX_BYTES']),
    loadRequiredGbrainModule(loader, 'src/core/eligibility/policy.ts', ['resolveReadEligibility']),
    loadRequiredGbrainModule(loader, 'src/core/eligibility/sql.ts', ['pageEligibleSql', 'rederiveHiddenSql']),
    loadRequiredGbrainModule(loader, 'src/core/eligibility/stamp.ts', ['loadPageTrust']),
    loadRequiredGbrainModule(loader, 'src/core/trust/tier.ts', ['admitsTrust']),
    loadRequiredGbrainModule(loader, 'src/core/markdown.ts', ['serializeMarkdown']),
  ]);

  const pageMaxBytes = Number(pageSizePolicy.PAGE_MAX_BYTES);
  if (!Number.isFinite(pageMaxBytes) || pageMaxBytes <= 0) {
    throw new LiveRecallAbort('LR_PRIVACY_RELAXED', 'loaded gbrain PAGE_MAX_BYTES is invalid');
  }
  if (typeof opts.engine?.readFenceOverlayRows !== 'function') {
    throw new LiveRecallAbort('LR_PRIVACY_RELAXED', 'engine lacks readFenceOverlayRows required for fence-overlay redaction');
  }

  const runUnbound = <T>(fn: () => T): T =>
    typeof visibility.withoutCallerAccess === 'function' ? visibility.withoutCallerAccess(fn) : fn();

  const baselineUsedBytes = diskInfo.usedBytes;
  const effectiveProjectedPct = (space: DiskSpaceInfo, writtenBytes: number, pendingBytes: number): number => {
    if (!Number.isFinite(space.usedPct)) return 100;
    if (Number.isFinite(space.usableBytes) && space.usableBytes > 0) {
      const effectiveUsed = Math.max(space.usedBytes, baselineUsedBytes + Math.max(0, writtenBytes));
      return ((effectiveUsed + Math.max(0, pendingBytes)) / space.usableBytes) * 100;
    }
    return space.usedPct;
  };
  const assertProjectedDisk = (pendingBytes: number, forceRefresh = false) => {
    const projected = effectiveProjectedPct(diskInfo, totalBytes, pendingBytes);
    if (forceRefresh || projected > maxDiskUsagePct) {
      try {
        diskInfo = measureSpace(diskTarget);
      } catch {
        throw new LiveRecallAbort('LR_DISK_USAGE_CAP', 'could not determine filesystem usage for export root');
      }
      filesSinceDiskCheck = 0;
      bytesSinceDiskCheck = 0;
      const freshProjected = effectiveProjectedPct(diskInfo, totalBytes, pendingBytes);
      if (!Number.isFinite(diskInfo.usedPct) || diskInfo.usedPct > maxDiskUsagePct || !Number.isFinite(freshProjected) || freshProjected > maxDiskUsagePct) {
        throw new LiveRecallAbort(
          'LR_DISK_USAGE_CAP',
          'filesystem usage ' + freshProjected.toFixed(1) + '% (current ' + diskInfo.usedPct.toFixed(1) + '%) exceeds ' + maxDiskUsagePct + '% limit',
        );
      }
    }
  };

  const hashEntries: EncodedHashEntry[] = [];
  const exportedFiles = new Set<string>();
  const exportedDirs = new Set<string>();
  let fileCount = 0;
  let totalBytes = 0;
  let redactedUrlCount = 0;
  let redactedCredentialPages = 0;
  let skippedPrivateOrUnsafe = 0;
  let trustReadFloor: string | null = null;
  let bytesSinceDiskCheck = 0;
  let filesSinceDiskCheck = 0;

  const prevUmask = dryRun ? null : process.umask(0o077);
  try {
    await opts.engine.transaction(async (tx: any) => {
      await tx.executeRaw("SET LOCAL transaction_isolation = 'repeatable read'");
      const isoRows = await tx.executeRaw('SHOW transaction_isolation') as Array<{ transaction_isolation?: string }>;
      if (String(isoRows[0]?.transaction_isolation ?? '').toLowerCase() !== 'repeatable read') {
        throw new LiveRecallAbort('LR_READONLY_UNVERIFIED', 'export transaction did not pin REPEATABLE READ isolation');
      }

      // Fail closed on relaxed remote privacy or disabled privacy aliases INSIDE this snapshot.
      const policyRelaxed = typeof visibility.readRemotePolicyNow === 'function'
        ? (await visibility.readRemotePolicyNow(tx)).privacyRelaxed
        : (typeof visibility.remotePrivacyRelaxed === 'function' ? await visibility.remotePrivacyRelaxed(tx) : true);
      if (policyRelaxed !== false) {
        throw new LiveRecallAbort('LR_PRIVACY_RELAXED', 'search.remote_private_pages relaxes remote private-page visibility');
      }
      const aliasesKey = visibility.HONOR_ALIASES_KEY ?? 'visibility.honor_aliases';
      const aliasesVal = await tx.getConfig(aliasesKey).then((v: unknown) => String(v ?? '').trim().toLowerCase(), () => 'unreadable');
      if (['false', '0', 'off', 'no', 'unreadable'].includes(aliasesVal)) {
        throw new LiveRecallAbort('LR_PRIVACY_RELAXED', 'visibility.honor_aliases is off or unreadable');
      }

      // Resolve effective read eligibility (trust.read_policy=filter -> floor='unknown') INSIDE this snapshot.
      const eligibility = await eligibilityPolicy.resolveReadEligibility({ engine: tx });
      trustReadFloor = eligibility?.floor ?? null;

      const [colRows, tableCheck] = await Promise.all([
        tx.executeRaw(
          "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'pages' AND column_name IN ('body_storage', 'body_generation', 'body_bytes')",
        ) as Promise<Array<{ column_name: string }>>,
        tx.executeRaw(
          "SELECT to_regclass('public.tags') IS NOT NULL AS has_tags, to_regclass('public.needs_rederive') IS NOT NULL AS has_rederive",
        ) as Promise<Array<{ has_tags: boolean; has_rederive: boolean }>>,
      ]);
      const colNames = new Set(colRows.map(r => r.column_name));
      if (tableCheck[0]?.has_rederive !== true) {
        throw new LiveRecallAbort('LR_PRIVACY_RELAXED', 'database lacks needs_rederive table required for remote eligibility');
      }
      if (tableCheck[0]?.has_tags !== true) {
        throw new LiveRecallAbort('LR_SCHEMA_MISMATCH', 'database lacks tags table');
      }
      const hasBodyStorage = colNames.has('body_storage');
      const hasBodyGeneration = colNames.has('body_generation');
      const hasBodyBytes = colNames.has('body_bytes');
      if (hasBodyStorage && (!hasBodyGeneration || !hasBodyBytes)) {
        throw new LiveRecallAbort('LR_SCHEMA_MISMATCH', 'pages table has body_storage without body_generation/body_bytes');
      }

      const visClause = runUnbound(() => String(visibility.privatePagesFilterFragment('p')));
      const eligClause = String(eligibilitySql.pageEligibleSql('p', eligibility));
      const rederiveClause = String(eligibilitySql.rederiveHiddenSql('pages', 'p'));
      const segCols = hasBodyStorage ? ', p.body_storage, p.body_generation, p.body_bytes' : '';
      const batchSelect =
        'SELECT p.id::text AS id, p.source_id, p.slug, p.type, p.title, p.compiled_truth, p.timeline, p.frontmatter' +
        segCols +
        ' FROM pages p WHERE p.source_id = $1 AND p.deleted_at IS NULL AND (' +
        visClause +
        ') AND (' +
        eligClause +
        ') AND (' +
        rederiveClause +
        ')';
      const firstBatchSql = batchSelect + ' ORDER BY p.id ASC LIMIT $2';
      const nextBatchSql = batchSelect + ' AND p.id > $2::bigint ORDER BY p.id ASC LIMIT $3';

      let lastIdBig: bigint | null = null;

      while (true) {
        const rows = (
          lastIdBig === null
            ? await tx.executeRaw(firstBatchSql, [sourceId, batchSize])
            : await tx.executeRaw(nextBatchSql, [sourceId, lastIdBig.toString(), batchSize])
        ) as PageRow[];
        if (rows.length === 0) break;

        const batchIds = rows.map(r => String(r.id));
        const tagsById = await queryPageTags(tx, batchIds);
        const trustById = eligibility?.floor
          ? (await eligibilityStamp.loadPageTrust(
              tx,
              rows.map(r => ({ page_id: Number(r.id), source_id: r.source_id, slug: String(r.slug) })),
            )).byId
          : null;

        for (const row of rows) {
          const rowId = String(row.id);
          const slug = String(row.slug);
          if (!/^-?\d+$/.test(rowId)) {
            throw new LiveRecallAbort('LR_SCHEMA_MISMATCH', 'pages.id returned non-integer value: ' + rowId);
          }
          const rowIdBig = BigInt(rowId);
          if (lastIdBig !== null && rowIdBig <= lastIdBig) {
            throw new LiveRecallAbort('LR_SCHEMA_MISMATCH', 'pages.id cursor did not advance past ' + lastIdBig.toString() + ' (got ' + rowId + ')');
          }
          lastIdBig = rowIdBig;
          const frontmatter = (row.frontmatter && typeof row.frontmatter === 'object' ? row.frontmatter : {}) as Record<string, unknown>;

          // Belt-and-suspenders JS visibility and trust-floor check matching gbrain's unbound remote caller.
          const isPriv = runUnbound(() =>
            visibility.isPrivatePage({ type: row.type, frontmatter }) === true ||
            visibility.isPrivatePageForCaller({ type: row.type, frontmatter, source_id: row.source_id, slug: row.slug }) === true,
          );
          if (isPriv) {
            skippedPrivateOrUnsafe++;
            continue;
          }
          if (eligibility?.floor) {
            const fields = trustById?.get(Number(row.id));
            if (!fields || !trustTier.admitsTrust(fields.trust_tier, eligibility.floor)) {
              skippedPrivateOrUnsafe++;
              continue;
            }
          }

          const relPath = slugToRelativeMdPath(slug);
          registerExportPath(relPath, exportedFiles, exportedDirs);

          let compiledTruth = String(row.compiled_truth ?? '');
          let timeline = String(row.timeline ?? '');

          if (quarantine.isQuarantined(frontmatter) === true) {
            compiledTruth = '';
            timeline = '';
          } else if (row.body_storage === 'segmented') {
            const gen = Number(row.body_generation);
            const segBytes = Number(row.body_bytes);
            if (!Number.isInteger(gen) || gen < 0) {
              throw new LiveRecallAbort('LR_PRIVACY_RELAXED', 'segmented page missing valid body_generation');
            }
            if (!Number.isFinite(segBytes) || segBytes < 0) {
              throw new LiveRecallAbort('LR_EXPORT_CAP', 'segmented page missing valid body_bytes');
            }
            if (segBytes > pageMaxBytes) {
              throw new LiveRecallAbort(
                'LR_EXPORT_CAP',
                'segmented page body_bytes (' + segBytes + ') exceeds single-string ceiling (' + pageMaxBytes + ')',
              );
            }
            const mat = await ingest.materializeSegmentedBody(tx, Number(row.id), sourceId, { generation: gen, bodyBytes: segBytes });
            compiledTruth = String(mat?.compiled_truth ?? '');
            timeline = String(mat?.timeline ?? '');
          }

          const overlay = await runUnbound(() =>
            fenceOverlay.loadFenceChunkOverlay(
              tx,
              { sourceId: row.source_id, slug, compiled_truth: compiledTruth, timeline },
              { hideHeld: true },
            ),
          );
          if (overlay !== undefined && !(overlay?.omit instanceof Set)) {
            throw new LiveRecallAbort('LR_PRIVACY_RELAXED', 'loadFenceChunkOverlay returned an invalid overlay');
          }
          let omitRows: Set<number> | undefined = overlay?.omit ? new Set<number>(overlay.omit) : undefined;
          if (eligibility?.floor && overlay?.demote instanceof Map) {
            for (const [rowNum, rowTier] of overlay.demote.entries()) {
              if (!trustTier.admitsTrust(rowTier, eligibility.floor)) {
                (omitRows ??= new Set<number>()).add(Number(rowNum));
              }
            }
          }
          const sanitizeOpts = { includeWithdrawn: true, keepMaterializedMarkers: false, ...(omitRows ? { omitRows } : {}) };
          compiledTruth = remoteBody.sanitizeRemoteBody(compiledTruth, sanitizeOpts);
          timeline = remoteBody.sanitizeRemoteBody(timeline, sanitizeOpts);

          // Apply gbrain's private-key redaction projection matching remote reads/chunkers.
          const projectedTruth = credentialProj.credentialSafeProjection(compiledTruth);
          const projectedTimeline = credentialProj.credentialSafeProjection(timeline);
          let pageRedactedCred = projectedTruth !== compiledTruth || projectedTimeline !== timeline;
          compiledTruth = projectedTruth;
          timeline = projectedTimeline;

          const tags = tagsById.get(rowIdBig.toString()) ?? [];
          const rawMarkdown = typeof markdownMod.serializeMarkdown === 'function'
            ? markdownMod.serializeMarkdown({ ...frontmatter, slug }, compiledTruth, timeline, { type: row.type || 'note', title: row.title || slug, tags })
            : renderFallbackMarkdown(frontmatter, compiledTruth, timeline, { slug, type: row.type || 'note', title: row.title || slug, tags });

          // Idempotent backstop covering frontmatter/title private-key spans as well.
          const credSafeMarkdown = credentialProj.credentialSafeProjection(rawMarkdown);
          if (credSafeMarkdown !== rawMarkdown) pageRedactedCred = true;
          if (pageRedactedCred) redactedCredentialPages++;

          // R60: strip signed storage / presigned URLs before hashing or writing to disk.
          const stripped = stripSignedUrls(credSafeMarkdown);
          redactedUrlCount += stripped.redactedCount;
          const buf = Buffer.from(stripped.text, 'utf8');

          if (!dryRun && totalBytes + buf.length > maxExportBytes) {
            throw new LiveRecallAbort(
              'LR_EXPORT_CAP',
              'export reached ' + (totalBytes + buf.length) + ' bytes after ' + fileCount + ' files, exceeding --max-export-bytes ' + maxExportBytes,
            );
          }

          if (!dryRun) {
            const needPeriodicRefresh = filesSinceDiskCheck >= DISK_CHECK_INTERVAL_FILES || bytesSinceDiskCheck >= DISK_CHECK_INTERVAL_BYTES;
            assertProjectedDisk(buf.length, needPeriodicRefresh);
            const absFile = ensureConfinedParentDir(rootReal, relPath);
            try {
              writeFileSync(absFile, buf, { mode: 0o600, flag: 'wx' });
            } catch (err) {
              if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
                throw new LiveRecallAbort('LR_EXPORT_UNSAFE_SLUG', 'exported file already exists on filesystem: ' + relPath);
              }
              throw err;
            }
            chmodSync(absFile, 0o600);
            filesSinceDiskCheck++;
            bytesSinceDiskCheck += buf.length;
          }

          hashEntries.push({
            relPathBytes: Buffer.from(relPath, 'utf8'),
            sha256: createHash('sha256').update(buf).digest('hex'),
            bytes: buf.length,
          });
          fileCount++;
          totalBytes += buf.length;
          opts.onAfterFile?.(fileCount, totalBytes);
        }

        if (rows.length < batchSize) break;
      }
    }, { readOnly: true });

    // Re-measure actual post-write disk usage after the final write completes.
    if (!dryRun) {
      assertProjectedDisk(0, true);
    }
  } finally {
    if (prevUmask !== null) process.umask(prevUmask);
  }

  const finalProjectedPct = dryRun ? projectedDiskPct(diskInfo, totalBytes) : diskInfo.usedPct;
  return {
    export_sha256: digestEncodedEntries(hashEntries),
    export_file_count: fileCount,
    export_bytes: totalBytes,
    redacted_url_count: redactedUrlCount,
    redacted_credential_pages: redactedCredentialPages,
    skipped_private_or_unsafe: skippedPrivateOrUnsafe,
    trust_read_floor: trustReadFloor,
    disk_usage_pct: Math.round(diskInfo.usedPct * 100) / 100,
    projected_disk_usage_pct: Math.round(finalProjectedPct * 100) / 100,
    within_export_cap: totalBytes <= maxExportBytes,
    within_disk_cap: Number.isFinite(diskInfo.usedPct) && diskInfo.usedPct <= maxDiskUsagePct && Number.isFinite(finalProjectedPct) && finalProjectedPct <= maxDiskUsagePct,
    max_export_bytes: maxExportBytes,
    max_disk_usage_pct: maxDiskUsagePct,
    dry_run: dryRun,
  };
}

export interface ExportHandle {
  readonly dir: string;
  readonly rootReal: string;
  readonly stats: ExportStats;
  cleanup(): boolean;
  isDeleted(): boolean;
}

/**
 * Create a confined 0700 temp directory and populate it strictly via read-only SQL.
 * If export fails (cap exceeded, disk full, privacy error), the directory is
 * deleted and verified gone before rethrowing.
 */
export interface OpenExportedBrainOptions extends Omit<ExportPagesOptions, 'dryRun' | 'exportDir'> {
  onBeforeExport?: (dir: string) => void;
  onSignalCleanup?: (deleted: boolean, signal: 'SIGINT' | 'SIGTERM') => void;
  deleteDir?: (dir: string) => boolean;
}

export async function openExportedBrain(opts: OpenExportedBrainOptions): Promise<ExportHandle> {
  const sourceId = opts.sourceId ?? 'default';
  if (sourceId !== 'default' && opts.allowNonDefaultSource !== true) {
    throw new LiveRecallAbort('LR_NON_DEFAULT_SOURCE', 'grep export only authorizes source default, got ' + sourceId);
  }
  const exportRoot = opts.exportRoot ?? defaultExportRoot();
  const measureDisk = opts.diskSpace ? (d: string) => opts.diskSpace!(d).usedPct : (opts.diskUsagePct ?? filesystemUsagePct);
  const maxDiskUsagePct = opts.maxDiskUsagePct ?? DEFAULT_MAX_DISK_USAGE_PCT;
  assertDiskUsageWithinCap(exportRoot, maxDiskUsagePct, measureDisk);
  const handle = createConfinedExportDir(exportRoot, { onSignalCleanup: opts.onSignalCleanup, deleteDir: opts.deleteDir });
  try {
    opts.onBeforeExport?.(handle.dir);
    const stats = await exportRemoteAccessiblePages({ ...opts, dryRun: false, exportRoot, exportDir: handle.dir });
    return {
      dir: handle.dir,
      rootReal: handle.rootReal,
      stats,
      cleanup: () => handle.cleanup(),
      isDeleted: () => handle.isDeleted(),
    };
  } catch (err) {
    try {
      handle.cleanup();
    } catch (cleanupErr) {
      const origMsg = err instanceof Error ? err.message : String(err);
      const cleanMsg = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
      const combined = new LiveRecallAbort(
        'LR_EXPORT_CLEANUP',
        'failed to clean up partial export directory ' + handle.dir + ' (' + cleanMsg + ') after export failure: ' + origMsg,
      );
      (combined as Error & { cause?: unknown }).cause = err;
      throw combined;
    }
    throw err;
  }
}

// ─── Standalone CLI (--dry-run-export) ────────────────────────────────────────────────────────────────────────────

function flag(argv: string[], name: string): string | undefined {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
}

export async function main(argv: string[]): Promise<number> {
  const dryRun = argv.includes('--dry-run-export');
  if (!dryRun) {
    console.error('usage: grep-export.ts --dry-run-export (--fixture | --gbrain <checkout>@<commit> [--database-url-env LIVE_RECALL_DATABASE_URL]) [--export-root <dir>] [--max-export-bytes <bytes>] [--max-disk-usage-pct <pct>] [--out <json>]');
    return 2;
  }
  const fixture = argv.includes('--fixture');
  const databaseUrlEnv = flag(argv, '--database-url-env') ?? 'LIVE_RECALL_DATABASE_URL';
  const exportRoot = flag(argv, '--export-root') ?? defaultExportRoot();
  const maxExportBytes = flag(argv, '--max-export-bytes') ? parseByteLimit(flag(argv, '--max-export-bytes')!) : DEFAULT_MAX_EXPORT_BYTES;
  const maxDiskUsagePct = flag(argv, '--max-disk-usage-pct') ? Number(flag(argv, '--max-disk-usage-pct')) : DEFAULT_MAX_DISK_USAGE_PCT;
  const outPath = flag(argv, '--out');
  const gut = resolveGbrainUnderTest(gbrainSpecFrom(argv));

  delete process.env.GBRAIN_REMOTE_PRIVATE_PAGES;
  const counters: GuardCounters = { refusals: {} };
  let engine: any;
  let close: () => Promise<void>;
  try {
    if (fixture) {
      const b = await buildFixtureBrain(gut, join(resolve(import.meta.dir, '../../..'), 'eval/data/live-recall-v1/phase2-pages'));
      engine = b.engine;
      close = b.close;
      installGuards(engine, counters);
      await verifyReadOnly(engine);
      await checkSchema(engine, gut);
    } else {
      const b = await openPostgresBrain(gut, databaseUrlEnv, counters);
      engine = b.engine;
      close = b.close;
    }
    try {
      const visibility = await importGbrain<any>(gut, 'src/core/search/private-visibility.ts');
      const relaxed = typeof visibility.readRemotePolicyNow === 'function' ? (await visibility.readRemotePolicyNow(engine)).privacyRelaxed : await visibility.remotePrivacyRelaxed(engine);
      if (relaxed !== false) throw new LiveRecallAbort('LR_PRIVACY_RELAXED', 'search.remote_private_pages relaxes remote private-page visibility');
      const aliases = await engine.getConfig(visibility.HONOR_ALIASES_KEY ?? 'visibility.honor_aliases').then((v: unknown) => String(v ?? '').trim().toLowerCase(), () => 'unreadable');
      if (['false', '0', 'off', 'no', 'unreadable'].includes(aliases)) throw new LiveRecallAbort('LR_PRIVACY_RELAXED', 'visibility.honor_aliases is off or unreadable');
      const caller = await loadRequiredGbrainModule(p => importGbrain<any>(gut, p), 'src/core/access/caller.ts', ['remoteCallerAccess']);
      const bound = String((await engine.getConfig(caller.STDIO_MEMBER_KEY ?? 'mcp.stdio_member').catch(() => 'unreadable')) ?? '').trim();
      const access = await caller.remoteCallerAccess(engine, undefined, undefined, 'stdio');
      const wider = !access || ('owner' in access && access.owner !== false) || access.hidePrivate !== true || [access.identity, access.audienceIdentities, access.privateReadableSources].some(l => !Array.isArray(l) || l.length > 0);
      if (bound || wider) throw new LiveRecallAbort('LR_PRIVACY_RELAXED', 'stdio session is bound to a member or reads as the brain owner');
      const server = await importGbrain<any>(gut, 'src/mcp/server.ts');
      const scope = await server.resolveMcpStdioSourceScope(engine);
      const sourceId = String(scope?.sourceId ?? 'default');
      if (sourceId !== 'default') {
        throw new LiveRecallAbort('LR_NON_DEFAULT_SOURCE', 'grep export only authorizes source default, got ' + sourceId);
      }
      const stats = await exportRemoteAccessiblePages({ gut, engine, sourceId, exportRoot, dryRun: true, maxExportBytes, maxDiskUsagePct });
      const summary = {
        ...stats,
        source_scope_default: sourceId === 'default',
        guard_refusals: counters.refusals,
      };
      if (outPath) writeFileSync(outPath, JSON.stringify(summary, null, 2) + '\n', { mode: 0o600 });
      console.log(JSON.stringify(summary, null, 2));
      return stats.within_export_cap && stats.within_disk_cap ? 0 : 3;
    } finally {
      await close();
    }
  } catch (e) {
    if (e instanceof LiveRecallAbort) {
      console.error('ABORT ' + e.code + ': ' + e.detail);
      console.error('fix: ' + ABORT_CODES[e.code]);
      return 3;
    }
    throw e;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
