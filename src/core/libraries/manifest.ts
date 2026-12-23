/**
 * Portable Library Manifest schema, zero-host-leak validator, deterministic
 * content-addressed snapshot IDs, and manifest synthesis for read-only
 * manifest-free buckets (D1 / D5).
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { scanTextSpans } from '../secret-scan.ts';
import { ADAPTER_ID_RE, LIBRARY_SLUG_RE, SHA256_HEX_RE } from './citation-id.ts';
import type {
  LibraryManifest,
  LibraryManifestObject,
  LibraryObjectFraming,
  LibraryProvenanceDefaults,
  LibraryUncertainItem,
} from './types.ts';

const HOST_LEAK_PATTERNS: readonly { name: string; re: RegExp }[] = [
  { name: 'posix_abs_path', re: /(?:^|[\s'"])\/(?:home|Users|root|tmp|var|etc|mnt|srv|opt|data)\//i },
  { name: 'windows_abs_path', re: /(?:^|[\s'"])[A-Za-z]:\\/ },
  { name: 'file_uri', re: /file:\/\//i },
  { name: 'ssh_or_staging_uri', re: /\b(?:ssh|sftp|scp):\/\/|\bwhatbox\b/i },
  { name: 'signed_url_param', re: /[?&](?:X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|AWSAccessKeyId|Signature)=/i },
];

const FRAMINGS = ['raw', 'bgzf', 'gzip_members', 'bz2_multistream', 'stream_unframed'] as const;

const CoverageGapSchema = z.object({
  date: z.string().min(4).max(32).optional(),
  date_from: z.string().min(4).max(32).optional(),
  date_to: z.string().min(4).max(32).optional(),
  issue_key: z.string().min(1).max(256).optional(),
  reason: z.string().min(1).max(512),
  nearest_available: z.array(z.string().min(1).max(64)).max(16).optional(),
}).strict();

const ManifestObjectSchema = z.object({
  key: z.string().min(1).max(1024).refine(
    (k) => !k.startsWith('/') && !k.includes('\\') && !k.includes('\0')
      && !k.split('/').some((seg) => seg === '' || seg === '.' || seg === '..'),
    { message: 'Manifest object key must be a normalized relative POSIX path without .. or leading /' },
  ),
  size_bytes: z.number().int().nonnegative(),
  content_sha256: z.string().regex(SHA256_HEX_RE, 'content_sha256 must be lowercase 64-hex SHA-256'),
  framing: z.enum(FRAMINGS),
  media_type: z.string().min(1).max(128).optional(),
  etag: z.string().min(1).max(256).optional(),
  last_modified_ms: z.number().int().nonnegative().optional(),
}).strict();

export const LibraryManifestSchema = z.object({
  schema_version: z.literal(1),
  library_slug: z.string().regex(LIBRARY_SLUG_RE, 'library_slug must match ^[a-z0-9][a-z0-9-]{0,63}$'),
  title: z.string().min(1).max(256),
  adapter_id: z.string().regex(ADAPTER_ID_RE, 'adapter_id must match ^[a-z0-9][a-z0-9-]{0,63}$'),
  adapter_version: z.string().min(1).max(64),
  provenance_defaults: z.object({
    text_origin: z.string().min(1).max(64),
    evidence_kind: z.string().min(1).max(64),
    evidence_group: z.string().min(1).max(64),
    evidence_group_label: z.string().min(1).max(128),
    ocr_engine: z.string().min(1).max(128).optional(),
    license_note: z.string().min(1).max(512),
  }).strict(),
  coverage_declarations: z.object({
    inventory_complete: z.boolean(),
    date_bounds: z.object({
      min_date: z.string().min(4).max(32),
      max_date: z.string().min(4).max(32),
    }).strict().optional(),
    known_missing_issues: z.array(CoverageGapSchema).max(500).optional(),
    incomplete_ocr_issues: z.array(CoverageGapSchema).max(500).optional(),
    uncertain_items: z.array(z.object({
      key: z.string().min(1).max(1024),
      reason: z.string().min(1).max(512),
    }).strict()).max(500).optional(),
    coverage_note: z.string().min(1).max(1024).optional(),
  }).strict(),
  objects: z.array(ManifestObjectSchema).max(100_000),
  prebuilt_index_hint: z.object({ note: z.string().max(512).optional() }).strict().optional(),
}).strict();

function assertNoHostLeaksOrSecrets(value: unknown, path = '$'): void {
  if (typeof value === 'string') {
    for (const pat of HOST_LEAK_PATTERNS) {
      if (pat.re.test(value)) {
        throw new Error(`Portable manifest rejected (${pat.name}) at ${path}: host paths, staging hosts, and signed URLs are forbidden`);
      }
    }
    const secrets = scanTextSpans(value);
    if (secrets.length > 0) {
      throw new Error(`Portable manifest rejected at ${path}: secret material detected (${secrets[0]!.finding?.pattern ?? 'secret'})`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoHostLeaksOrSecrets(value[i], `${path}[${i}]`);
    }
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      assertNoHostLeaksOrSecrets(v, `${path}.${k}`);
    }
  }
}

export function validateLibraryManifest(raw: unknown): LibraryManifest {
  const parsed = LibraryManifestSchema.parse(raw);
  assertNoHostLeaksOrSecrets(parsed);
  const seenKeys = new Set<string>();
  for (const obj of parsed.objects) {
    if (seenKeys.has(obj.key)) {
      throw new Error(`Duplicate object key in manifest: ${obj.key}`);
    }
    seenKeys.add(obj.key);
  }
  return parsed;
}

/**
 * Deterministic portable snapshot ID computed strictly from sorted
 * (object.key, object.size_bytes, object.content_sha256) — NEVER backend ETag!
 */
export function computeSnapshotId(
  objects: ReadonlyArray<Pick<LibraryManifestObject, 'key' | 'size_bytes' | 'content_sha256'>>,
): string {
  const sorted = [...objects].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const hash = createHash('sha256');
  for (const o of sorted) {
    hash.update(`${o.key}\0${o.size_bytes}\0${o.content_sha256}\n`);
  }
  return `snap_${hash.digest('hex').slice(0, 16)}`;
}

export function computeManifestSha256(manifest: LibraryManifest): string {
  return createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
}

/**
 * Synthesize a portable LibraryManifest during single-pass streaming indexing
 * when attaching a read-only corpus bucket that does not contain library.manifest.json.
 * Defaults inventory_complete to false (so undeclared coverage reports unknown_inventory).
 */
export function synthesizeManifestFromObjects(input: {
  librarySlug: string;
  title: string;
  adapterId: string;
  adapterVersion: string;
  provenanceDefaults: LibraryProvenanceDefaults;
  objects: LibraryManifestObject[];
  inventoryComplete?: boolean;
  uncertainItems?: LibraryUncertainItem[];
}): LibraryManifest {
  const sortedObjects = [...input.objects].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return validateLibraryManifest({
    schema_version: 1,
    library_slug: input.librarySlug,
    title: input.title,
    adapter_id: input.adapterId,
    adapter_version: input.adapterVersion,
    provenance_defaults: input.provenanceDefaults,
    coverage_declarations: {
      inventory_complete: input.inventoryComplete ?? false,
      coverage_note: input.inventoryComplete
        ? 'Inventory declared complete.'
        : 'Manifest synthesized during manifest-free read-only indexing; coverage outside indexed files is undeclared.',
      ...(input.uncertainItems?.length ? { uncertain_items: input.uncertainItems } : {}),
    },
    objects: sortedObjects,
  });
}

export function inferObjectFraming(key: string): LibraryObjectFraming {
  const lower = key.toLowerCase();
  if (lower.endsWith('.bgzf') || lower.endsWith('.bgz')) return 'bgzf';
  if (lower.endsWith('.jsonl.gz') || lower.endsWith('.ndjson.gz') || lower.endsWith('.gz')) return 'gzip_members';
  if (lower.endsWith('.bz2')) return 'bz2_multistream';
  return 'raw';
}
