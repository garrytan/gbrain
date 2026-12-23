/**
 * Versioned NDJSON-over-stdio subprocess adapter protocol (`library-adapter-v1`, D4).
 *
 * Security & trust model (explicit & honest):
 * - Third-party adapters are owner-installed local executables under
 *   `$GBRAIN_HOME/.gbrain/library-adapters/<adapter_id>/` (NEVER downloaded from buckets,
 *   NEVER configurable over remote MCP).
 * - Each installed adapter must pass ancestor-ownership checks (`isTrustedDotfile`) AND
 *   match a pinned SHA-256 digest in `trusted-adapters.json` recorded via
 *   `gbrain library adapters trust <id>` (fails closed with `library_adapter_untrusted`).
 * - Spawned with `LIBRARY_ADAPTER_ENV_ALLOWLIST` (PATH, LANG, LC_ALL, TZ, TMPDIR ONLY —
 *   zero HOME, zero SSH_AUTH_SOCK, zero GBRAIN_LIB_CRED_*, zero DATABASE_URL, zero API keys).
 *   Note: without an OS filesystem sandbox (bwrap/sandbox-exec), same-user OS processes
 *   remain owner-trusted local executables; the content-hash pin enforces owner approval.
 * - Host owns all storage I/O and SQLite writes; adapter receives bounded object bytes
 *   via base64 NDJSON on stdin and emits validated JSON responses on stdout under a
 *   hard SIGKILL watchdog timeout.
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { opError } from '../core/ops/contract.ts';
import { isTrustedDotfile, relativeEscapesRoot } from '../core/path-confine.ts';
import { bunSpawn } from '../core/spawn.ts';
import { ADAPTER_ID_RE, formatLocatorCanonical } from '../core/libraries/citation-id.ts';
import type {
  LibraryAdapter,
  LibraryAdapterDetectInput,
  LibraryAdapterDetectResult,
  LibraryAdapterParseObjectInput,
  LibraryDocumentInput,
  LibraryLocator,
  LibraryObjectFraming,
} from '../core/libraries/types.ts';

export const LIBRARY_ADAPTER_ENV_ALLOWLIST: readonly string[] = [
  'PATH',
  'LANG',
  'LC_ALL',
  'TZ',
  'TMPDIR',
];

const DEFAULT_ADAPTER_TIMEOUT_MS = 30_000;
const MAX_IPC_STDOUT_BYTES = 64 * 1024 * 1024;
const MAX_IPC_STDERR_BYTES = 256 * 1024;

const AdapterDetectResponseSchema = z.object({
  matched: z.boolean(),
  confidence: z.number().min(0).max(1),
  framing: z.enum(['raw', 'gzip_members', 'bgzf', 'bz2_multistream', 'stream_unframed']),
  notes: z.string().optional(),
});

const AdapterParseDocSchema = z.object({
  doc_canonical_key: z.string().min(1),
  title: z.string(),
  body: z.string(),
  doc_date: z.string().nullable().optional(),
  doc_type: z.string().min(1),
  text_origin: z.string().min(1),
  evidence_group: z.string().min(1),
  evidence_group_label: z.string().min(1),
  evidence_kind: z.string().min(1),
  ocr_status: z.enum(['not_applicable', 'complete', 'partial', 'missing_text_layer']),
  frame_start: z.number().int().nonnegative(),
  frame_end: z.number().int().nonnegative(),
  inner_start: z.number().int().nonnegative(),
  inner_end: z.number().int().nonnegative(),
  slice_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  locator: z.object({
    mode: z.enum(['raw_bytes', 'frame_bytes', 'stream_prefix']),
    rawStart: z.number().int().nonnegative().optional(),
    rawEnd: z.number().int().nonnegative().optional(),
    frameStart: z.number().int().nonnegative().optional(),
    frameEnd: z.number().int().nonnegative().optional(),
    innerStart: z.number().int().nonnegative().optional(),
    innerEnd: z.number().int().nonnegative().optional(),
    streamByteLimit: z.number().int().nonnegative().optional(),
    sliceSha256_16: z.string().regex(/^[0-9a-f]{16}$/),
    page: z.string().optional(),
    ocrEngine: z.string().optional(),
    section: z.string().optional(),
    timeRange: z.string().optional(),
  }),
  locator_canonical: z.string().optional(),
}).passthrough();

const AdapterExtractResponseSchema = z.object({
  text: z.string(),
});

const AdapterDescriptorSchema = z.object({
  protocol_version: z.literal('library-adapter-v1'),
  adapter_id: z.string().regex(ADAPTER_ID_RE),
  version: z.string().min(1).max(64),
  description: z.string().min(1).max(512),
  default_evidence_group: z.string().min(1).max(64),
  default_evidence_group_label: z.string().min(1).max(128),
  command: z.array(z.string().min(1)).min(1).max(8),
  entrypoint: z.string().min(1).max(256),
}).strict();

export type InstalledAdapterDescriptor = z.infer<typeof AdapterDescriptorSchema>;

export interface TrustedAdapterRecord {
  adapter_id: string;
  version: string;
  digest_sha256: string;
  trusted_at: string;
}

export interface InstalledAdapterInfo {
  descriptor: InstalledAdapterDescriptor;
  dir: string;
  entrypointAbs: string;
  digestSha256: string;
  trusted: boolean;
  trustedDigest: string | null;
}

export function resolveAdaptersRoot(gbrainHome: string): string {
  return join(resolve(gbrainHome), '.gbrain', 'library-adapters');
}

function trustStorePath(gbrainHome: string): string {
  return join(resolveAdaptersRoot(gbrainHome), 'trusted-adapters.json');
}

function assertTrustedAdapterPath(targetPath: string, kind: 'dir' | 'file', label: string): void {
  const st = lstatSync(targetPath);
  if (st.isSymbolicLink() || (kind === 'dir' ? !st.isDirectory() : !st.isFile())) {
    throw opError('library_adapter_untrusted', `Refusing symlink or invalid ${label}: ${targetPath}`, 'Inspect the adapter directory and trust the adapter before running it.');
  }
  if (!isTrustedDotfile(st)) {
    throw opError('library_adapter_untrusted', `${label} failed POSIX ownership check: ${targetPath}`, 'Inspect the adapter directory and trust the adapter before running it.');
  }
}

export function readTrustedAdapters(gbrainHome: string): Record<string, TrustedAdapterRecord> {
  const root = resolveAdaptersRoot(gbrainHome);
  if (existsSync(root)) assertTrustedAdapterPath(root, 'dir', 'library-adapters root');
  const p = trustStorePath(gbrainHome);
  if (!existsSync(p)) return {};
  assertTrustedAdapterPath(p, 'file', 'trusted-adapters.json');
  const raw = JSON.parse(readFileSync(p, 'utf8')) as unknown;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return raw as Record<string, TrustedAdapterRecord>;
}

export function buildScrubbedAdapterEnv(
  sourceEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const key of LIBRARY_ADAPTER_ENV_ALLOWLIST) {
    const val = sourceEnv[key];
    if (typeof val === 'string' && val.length > 0) {
      clean[key] = val;
    }
  }
  return clean;
}

export function computeAdapterDigest(adapterJsonBytes: Buffer, entrypointBytes: Buffer): string {
  return createHash('sha256')
    .update(adapterJsonBytes)
    .update('\0')
    .update(entrypointBytes)
    .digest('hex');
}

export function inspectInstalledAdapterDir(
  adapterDir: string,
  gbrainHome: string,
): InstalledAdapterInfo {
  const absDir = resolve(adapterDir);
  if (existsSync(absDir)) {
    assertTrustedAdapterPath(absDir, 'dir', 'adapter directory');
  }
  const manifestPath = join(absDir, 'adapter.json');
  if (!existsSync(manifestPath)) {
    throw opError('library_adapter_not_found', `Missing adapter.json in ${absDir}`, 'Run gbrain library adapters list or install a compatible adapter.');
  }
  const st = lstatSync(manifestPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw opError('library_adapter_untrusted', `Refusing symlink or non-file adapter.json: ${manifestPath}`, 'Inspect the adapter directory and trust the adapter before running it.');
  }
  if (!isTrustedDotfile(st)) {
    throw opError('library_adapter_untrusted', `Adapter manifest failed POSIX ownership check: ${manifestPath}`, 'Inspect the adapter directory and trust the adapter before running it.');
  }
  const adapterJsonBytes = readFileSync(manifestPath);
  const descriptor = AdapterDescriptorSchema.parse(JSON.parse(adapterJsonBytes.toString('utf8')));

  const canonicalDir = realpathSync(absDir);
  const entryAbs = resolve(canonicalDir, descriptor.entrypoint);
  const rel = relative(canonicalDir, entryAbs);
  if (!rel || relativeEscapesRoot(rel) || !existsSync(entryAbs)) {
    throw opError('library_adapter_untrusted', `Invalid or escaping adapter entrypoint: ${descriptor.entrypoint}`, 'Inspect the adapter directory and trust the adapter before running it.');
  }
  const relSegs = rel.split(/[\\/]+/).filter(Boolean);
  let curDir = canonicalDir;
  for (let i = 0; i < relSegs.length - 1; i++) {
    curDir = join(curDir, relSegs[i]!);
    const segStat = lstatSync(curDir);
    if (segStat.isSymbolicLink() || !segStat.isDirectory() || !isTrustedDotfile(segStat)) {
      throw opError('library_adapter_untrusted', `Refusing symlink or untrusted intermediate directory in adapter entrypoint: ${descriptor.entrypoint}`, 'Inspect the adapter directory and trust the adapter before running it.');
    }
  }
  const entryStat = lstatSync(entryAbs);
  if (entryStat.isSymbolicLink() || !entryStat.isFile()) {
    throw opError('library_adapter_untrusted', `Refusing symlink or non-file adapter entrypoint: ${entryAbs}`, 'Inspect the adapter directory and trust the adapter before running it.');
  }
  if (!isTrustedDotfile(entryStat)) {
    throw opError('library_adapter_untrusted', `Adapter entrypoint failed POSIX ownership check: ${entryAbs}`, 'Inspect the adapter directory and trust the adapter before running it.');
  }
  const realEntryAbs = realpathSync(entryAbs);
  const realRel = relative(canonicalDir, realEntryAbs);
  if (!realRel || relativeEscapesRoot(realRel)) {
    throw opError('library_adapter_untrusted', `Adapter entrypoint escapes canonical directory after realpath resolution: ${descriptor.entrypoint}`, 'Inspect the adapter directory and trust the adapter before running it.');
  }

  const entrypointBytes = readFileSync(realEntryAbs);
  const digestSha256 = computeAdapterDigest(adapterJsonBytes, entrypointBytes);
  const trustMap = readTrustedAdapters(gbrainHome);
  const pinned = trustMap[descriptor.adapter_id] ?? null;

  return {
    descriptor,
    dir: canonicalDir,
    entrypointAbs: realEntryAbs,
    digestSha256,
    trusted: pinned !== null && pinned.digest_sha256 === digestSha256,
    trustedDigest: pinned?.digest_sha256 ?? null,
  };
}

export function trustInstalledAdapter(adapterDirOrId: string, gbrainHome: string): TrustedAdapterRecord {
  const root = resolveAdaptersRoot(gbrainHome);
  const candidateDir = existsSync(join(resolve(adapterDirOrId), 'adapter.json'))
    ? resolve(adapterDirOrId)
    : join(root, adapterDirOrId);
  const info = inspectInstalledAdapterDir(candidateDir, gbrainHome);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const trustMap = readTrustedAdapters(gbrainHome);
  const rec: TrustedAdapterRecord = {
    adapter_id: info.descriptor.adapter_id,
    version: info.descriptor.version,
    digest_sha256: info.digestSha256,
    trusted_at: new Date().toISOString(),
  };
  trustMap[info.descriptor.adapter_id] = rec;
  writeFileSync(trustStorePath(gbrainHome), JSON.stringify(trustMap, null, 2) + '\n', { mode: 0o600 });
  return rec;
}

export function listInstalledAdapters(gbrainHome: string): InstalledAdapterInfo[] {
  const root = resolveAdaptersRoot(gbrainHome);
  if (!existsSync(root)) return [];
  const results: InstalledAdapterInfo[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const dir = join(root, entry.name);
    if (!existsSync(join(dir, 'adapter.json'))) continue;
    try {
      results.push(inspectInstalledAdapterDir(dir, gbrainHome));
    } catch {
      // Skip malformed directories in listing; check command reports exact diagnostics
    }
  }
  return results;
}

async function invokeAdapterSubprocess<TResp>(
  info: InstalledAdapterInfo,
  request: Record<string, unknown>,
  opts?: { timeoutMs?: number; sourceEnv?: Readonly<Record<string, string | undefined>> },
): Promise<TResp> {
  if (!info.trusted) {
    throw opError(
      'library_adapter_untrusted',
      `Adapter "${info.descriptor.adapter_id}" is not trusted or its digest changed (current=${info.digestSha256.slice(0, 12)}).`,
      `Run gbrain library adapters trust ${info.descriptor.adapter_id} after inspecting it.`,
    );
  }
  const argv = info.descriptor.command.map((arg) => (arg === '{entrypoint}' ? info.entrypointAbs : arg));
  const env = buildScrubbedAdapterEnv(opts?.sourceEnv ?? process.env);
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_ADAPTER_TIMEOUT_MS;

  const proc = bunSpawn(argv, {
    cwd: info.dir,
    env,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { proc.kill('SIGKILL'); } catch {}
  }, timeoutMs);

  const readBoundedStream = async (
    stream: ReadableStream<Uint8Array>,
    maxBytes: number,
    onOverflow: () => void,
  ): Promise<{ buf: Buffer; overflowed: boolean }> => {
    const reader = stream.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    let overflowed = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          total += value.byteLength;
          if (total > maxBytes) {
            overflowed = true;
            onOverflow();
            await reader.cancel().catch(() => {});
            break;
          }
          chunks.push(Buffer.from(value));
        }
      }
    } catch {
      // Process killed on timeout or cap overflow
    } finally {
      reader.releaseLock();
    }
    return { buf: Buffer.concat(chunks), overflowed };
  };

  try {
    proc.stdin.write(JSON.stringify(request) + '\n');
    proc.stdin.end();

    const [stdoutRes, stderrRes, exitCode] = await Promise.all([
      readBoundedStream(proc.stdout, MAX_IPC_STDOUT_BYTES, () => { try { proc.kill('SIGKILL'); } catch {} }),
      readBoundedStream(proc.stderr, MAX_IPC_STDERR_BYTES, () => {}),
      proc.exited,
    ]);

    if (timedOut) {
      throw opError('library_index_interrupted', `Adapter subprocess "${info.descriptor.adapter_id}" timed out after ${timeoutMs}ms and was terminated.`, 'Inspect the adapter error and retry indexing to resume.');
    }
    if (stdoutRes.overflowed) {
      throw opError('library_index_interrupted', `Adapter subprocess "${info.descriptor.adapter_id}" exceeded stdout IPC cap (${MAX_IPC_STDOUT_BYTES} bytes).`, 'Inspect the adapter error and retry indexing to resume.');
    }
    if (exitCode !== 0) {
      const stderrText = stderrRes.buf.toString('utf8');
      throw new Error(`Adapter subprocess "${info.descriptor.adapter_id}" exited with code ${exitCode}: ${stderrText.trim().slice(0, 400)}`);
    }
    const line = stdoutRes.buf.toString('utf8').split('\n').find((l) => l.trim().length > 0);
    if (!line) {
      throw new Error(`Adapter subprocess "${info.descriptor.adapter_id}" emitted empty stdout.`);
    }
    const parsed = JSON.parse(line) as { ok?: boolean; error?: string; result?: TResp };
    if (!parsed.ok) {
      throw new Error(`Adapter subprocess "${info.descriptor.adapter_id}" error: ${parsed.error ?? 'unknown error'}`);
    }
    return parsed.result as TResp;
  } finally {
    clearTimeout(timer);
  }
}

export interface SubprocessLibraryAdapter {
  readonly info: InstalledAdapterInfo;
  readonly id: string;
  readonly version: string;
  readonly description: string;
  readonly defaultEvidenceGroup: string;
  readonly defaultEvidenceGroupLabel: string;
  detect(input: LibraryAdapterDetectInput): Promise<LibraryAdapterDetectResult>;
  parseObject(input: LibraryAdapterParseObjectInput): Promise<LibraryDocumentInput[]>;
  extractSlice(sliceBytes: Buffer, locator: LibraryLocator): Promise<string>;
}

export function createSubprocessAdapter(
  info: InstalledAdapterInfo,
  opts?: { timeoutMs?: number },
): SubprocessLibraryAdapter {
  return {
    info,
    id: info.descriptor.adapter_id,
    version: info.descriptor.version,
    description: info.descriptor.description,
    defaultEvidenceGroup: info.descriptor.default_evidence_group,
    defaultEvidenceGroupLabel: info.descriptor.default_evidence_group_label,

    async detect(input: LibraryAdapterDetectInput): Promise<LibraryAdapterDetectResult> {
      const sampleB64: Record<string, string> = {};
      if (input.sampleContents) {
        for (const [k, v] of Object.entries(input.sampleContents)) {
          sampleB64[k] = v.subarray(0, Math.min(v.byteLength, 65_536)).toString('base64');
        }
      }
      const raw = await invokeAdapterSubprocess<unknown>(info, {
        protocol_version: 'library-adapter-v1',
        op: 'detect',
        keys: [...input.keys],
        sample_contents_b64: sampleB64,
      }, opts);
      return AdapterDetectResponseSchema.parse(raw);
    },

    async parseObject(input: LibraryAdapterParseObjectInput): Promise<LibraryDocumentInput[]> {
      const raw = await invokeAdapterSubprocess<unknown>(info, {
        protocol_version: 'library-adapter-v1',
        op: 'parse_object',
        library_slug: input.librarySlug,
        object_key: input.objectKey,
        object_sha256: input.objectSha256,
        framing: input.framing,
        bytes_b64: input.bytes.toString('base64'),
        // Identity-only byte offset for doc_canonical_key/fallback labels; emitted locator offsets remain slice-relative.
        base_byte_offset: input.baseByteOffset ?? 0,
        provenance_defaults: input.provenanceDefaults ?? {},
      }, opts);
      const rawDocs = z.array(AdapterParseDocSchema).parse(raw) as unknown as LibraryDocumentInput[];
      return rawDocs.map((d) => ({
        ...d,
        locator_canonical: formatLocatorCanonical(d.locator),
      }));
    },

    async extractSlice(sliceBytes: Buffer, locator: LibraryLocator): Promise<string> {
      const raw = await invokeAdapterSubprocess<unknown>(info, {
        protocol_version: 'library-adapter-v1',
        op: 'extract_slice',
        slice_b64: sliceBytes.toString('base64'),
        locator,
      }, opts);
      return AdapterExtractResponseSchema.parse(raw).text;
    },
  };
}

/** Uniform async facade wrapping either a built-in pure adapter or an installed subprocess adapter. */
export interface AsyncLibraryAdapter {
  readonly id: string;
  readonly version: string;
  readonly description: string;
  readonly defaultEvidenceGroup: string;
  readonly defaultEvidenceGroupLabel: string;
  readonly source: 'builtin' | 'subprocess';
  detect(input: LibraryAdapterDetectInput): Promise<LibraryAdapterDetectResult>;
  parseObject(input: LibraryAdapterParseObjectInput): Promise<LibraryDocumentInput[]>;
  extractSlice?(sliceBytes: Buffer, locator: LibraryLocator): Promise<string>;
}

export function wrapBuiltinAdapter(adapter: LibraryAdapter): AsyncLibraryAdapter {
  return {
    id: adapter.id,
    version: adapter.version,
    description: adapter.description,
    defaultEvidenceGroup: adapter.defaultEvidenceGroup,
    defaultEvidenceGroupLabel: adapter.defaultEvidenceGroupLabel,
    source: 'builtin',
    detect: async (input) => adapter.detect(input),
    parseObject: async (input) => adapter.parseObject(input),
    ...(adapter.extractSlice ? { extractSlice: async (b, l) => adapter.extractSlice!(b, l) } : {}),
  };
}

export function wrapSubprocessAdapter(adapter: SubprocessLibraryAdapter): AsyncLibraryAdapter {
  return {
    id: adapter.id,
    version: adapter.version,
    description: adapter.description,
    defaultEvidenceGroup: adapter.defaultEvidenceGroup,
    defaultEvidenceGroupLabel: adapter.defaultEvidenceGroupLabel,
    source: 'subprocess',
    detect: (input) => adapter.detect(input),
    parseObject: (input) => adapter.parseObject(input),
    extractSlice: (b, l) => adapter.extractSlice(b, l),
  };
}

export type { LibraryObjectFraming };
