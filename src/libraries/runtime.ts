/**
 * Brain-Host Library Runtime Coordinator.
 *
 * Ties together:
 * - Read-only storage instantiation (LocalStorage or S3Storage wrapped in ReadOnlyLibraryStorage)
 * - Backup-bucket collision guard (refuses attaching GBrain's own backup bucket/prefix)
 * - Built-in & scrubbed-env subprocess adapter loading
 * - Live cross-process grant & disconnect enforcement
 * - Indexing, searching, cold HTTP 206 citation reopening, session taint persistence,
 *   cache eviction, and clean disconnect.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { configDir, loadConfig } from '../core/config.ts';
import { embeddedSettingsRecord } from '../core/embedded-engine.ts';
import type { BrainEngine } from '../core/engine.ts';
import { rethrowCapabilityRefusal } from '../core/engine-capability-refusal.ts';
import { opError } from '../core/ops/contract.ts';
import { stripUrlSecrets } from '../core/url-redact.ts';
import { isMissingSchemaObject } from '../core/utils.ts';
import { prefixedStorage, type StorageBackend } from '../core/storage.ts';
import { LocalStorage } from '../core/storage/local.ts';
import { S3Storage } from '../core/storage/s3.ts';
import {
  disconnectLibraryRows,
  insertLibraryRow,
  reconnectLibraryRow,
  revokeLibraryGrantRow,
  selectAllLibraries,
  selectLibraryByIdOrSlug,
  selectLibraryGrants,
  selectSessionTaintsBySessionId,
  updateLibraryActiveSnapshot,
  upsertLibraryGrantRow,
} from '../core/engine-sql/libraries.ts';
import { recordLibrarySessionTaintSafe } from '../core/engine-sql/libraries.ts';
import { BUILTIN_LIBRARY_ADAPTERS } from '../core/libraries/adapters/builtin.ts';
import { parseCitationId } from '../core/libraries/citation-id.ts';
import {
  filterAuthorizedLibraryPins,
  libraryAccessFingerprint,
  resolveAuthorizedLibraries,
  resolveLibraryCaller,
  rowToLibraryRecord,
  type LibraryCallerDescriptor,
  type LibraryVisibilityScope,
} from '../core/libraries/grants.ts';
import {
  assertLibraryPrefixAllowed,
  assertNotBackupBucket,
  BACKUP_SENTINEL_PREFIXES,
  normalizeLibraryPrefix,
  ReadOnlyLibraryStorage,
  type BackupBucketCandidate,
} from '../core/libraries/storage-ro.ts';
import type {
  LibraryEvidenceBundle,
  LibraryPinToken,
  LibraryRecord,
} from '../core/libraries/types.ts';
import {
  createSubprocessAdapter,
  listInstalledAdapters,
  trustInstalledAdapter,
  wrapBuiltinAdapter,
  wrapSubprocessAdapter,
  type AsyncLibraryAdapter,
} from './adapter-ipc.ts';
export { listInstalledAdapters, trustInstalledAdapter };
import { clearLibraryCache } from './cache.ts';
import { catalogPath, openLibraryCatalog, readCatalogState } from './catalog.ts';
import { resolveLibraryCredentials, validateCredentialRef } from './creds.ts';
import {
  assertSafeLocalLibraryPath,
  getGbrainLibrariesHome,
  resolveLibrariesRoot,
  resolveLibraryDir,
  validateLibrarySlug,
  withLibraryFileLock,
} from './fs-guard.ts';
import {
  indexLibrary,
  inspectLibraryTarget,
  type IndexFaultInjection,
  type IndexLibraryResult,
  type InspectLibraryResult,
} from './indexer.ts';
import { reopenLibraryCitation, type ReopenCitationResult } from './reopen.ts';
import { searchAuthorizedLibraries } from './search-runner.ts';

function normalizePrefix(p: string | null | undefined): string {
  return (p ?? '').replace(/^\/+|\/+$/g, '');
}

function parseBucketUri(uri: string, extraPrefix?: string): {
  backend: 's3' | 'local';
  scheme: 's3' | 'b2' | 'local';
  bucket: string | null;
  localPath: string | null;
  prefix: string;
} {
  const rawTrimmed = uri.trim();
  const schemeMatch = /^(s3|b2):\/\//i.exec(rawTrimmed);
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase() as 's3' | 'b2';
    const rawRest = rawTrimmed.slice(schemeMatch[0].length);
    if (/[?#@\s]/.test(rawRest)) {
      throw opError('invalid_params', 'Invalid bucket URI: bucket/prefix must not contain embedded credentials, query strings, fragments, or whitespace.', 'Pass a clean s3://bucket/prefix or b2://bucket/prefix URI without embedded secrets.');
    }
    const slashIdx = rawRest.indexOf('/');
    const bucket = slashIdx === -1 ? rawRest : rawRest.slice(0, slashIdx);
    const uriPrefix = slashIdx === -1 ? '' : rawRest.slice(slashIdx + 1);
    const combinedPrefix = [normalizePrefix(uriPrefix), normalizePrefix(extraPrefix)].filter(Boolean).join('/');
    if (!bucket || /[?#@\s]/.test(combinedPrefix)) {
      throw opError('invalid_params', 'Invalid bucket URI: bucket/prefix must not contain embedded credentials, query strings, or fragments.', 'Pass a clean s3://bucket/prefix or b2://bucket/prefix URI without embedded secrets.');
    }
    return { backend: 's3', scheme, bucket, localPath: null, prefix: combinedPrefix };
  }
  const safeUri = stripUrlSecrets(rawTrimmed);
  const baseDir = safeUri.startsWith('file://') ? safeUri.slice('file://'.length) : safeUri;
  return { backend: 'local', scheme: 'local', bucket: null, localPath: baseDir, prefix: normalizePrefix(extraPrefix) };
}

/**
 * Open a strictly read-only `ReadOnlyLibraryStorage` handle for an archive URI or library record.
 */
function buildLocalForbiddenRoots(gbrainHome?: string): Array<{ path: string; label: string }> {
  const forbiddenRoots: Array<{ path: string; label: string }> = [
    { path: join(homedir(), '.gbrain'), label: '~/.gbrain' },
  ];
  if (process.env.HOME?.trim()) {
    forbiddenRoots.push({ path: join(process.env.HOME.trim(), '.gbrain'), label: '$HOME/.gbrain' });
  }
  const activeConfigDir = configDir();
  if (activeConfigDir) {
    forbiddenRoots.push({ path: activeConfigDir, label: 'configDir()' });
  }
  if (gbrainHome) {
    forbiddenRoots.push({ path: join(gbrainHome, '.gbrain'), label: 'gbrainHome/.gbrain' });
    if (gbrainHome.endsWith('/.gbrain') || gbrainHome.endsWith('\\.gbrain')) {
      forbiddenRoots.push({ path: gbrainHome, label: 'gbrainHome' });
    }
  }
  if (process.env.GBRAIN_HOME?.trim()) {
    const gh = process.env.GBRAIN_HOME.trim();
    forbiddenRoots.push({ path: join(gh, '.gbrain'), label: '$GBRAIN_HOME/.gbrain' });
    if (gh.endsWith('/.gbrain') || gh.endsWith('\\.gbrain')) {
      forbiddenRoots.push({ path: gh, label: '$GBRAIN_HOME' });
    }
  }
  const cfg = loadConfig() as unknown as Record<string, unknown> | null;
  const storage = (cfg?.storage ?? {}) as Record<string, unknown>;
  if (typeof storage.localPath === 'string' && storage.localPath.trim()) {
    forbiddenRoots.push({ path: storage.localPath.trim(), label: 'config.storage.localPath' });
  }
  if (typeof cfg?.database_path === 'string' && cfg.database_path.trim()) {
    forbiddenRoots.push({ path: dirname(cfg.database_path.trim()), label: 'config.database_path' });
  }
  return forbiddenRoots;
}

export function openReadOnlyLibraryStorage(input: {
  backend: 's3' | 'b2' | 'local';
  bucketUri?: string;
  bucket?: string | null;
  localPath?: string | null;
  prefix?: string;
  endpoint?: string | null;
  region?: string | null;
  credentialRef?: string | null;
  gbrainHome?: string;
  storageOverride?: StorageBackend;
}): ReadOnlyLibraryStorage {
  const parsed = input.bucketUri
    ? parseBucketUri(input.bucketUri, input.prefix)
    : {
        backend: (input.backend === 'local' ? 'local' : 's3') as 's3' | 'local',
        scheme: input.backend,
        bucket: input.bucket ?? null,
        localPath: input.localPath ?? null,
        prefix: normalizePrefix(input.prefix),
      };
  const effectiveBackend = input.backend === 'b2' || parsed.scheme === 'b2' ? 'b2' : parsed.backend;

  if (input.storageOverride) {
    const wrapped = parsed.prefix ? prefixedStorage(input.storageOverride, parsed.prefix) : input.storageOverride;
    return new ReadOnlyLibraryStorage(wrapped, { bucket: parsed.bucket, endpoint: input.endpoint, credentialRef: input.credentialRef });
  }

  if (effectiveBackend === 'local') {
    if (!parsed.localPath || !parsed.localPath.trim()) {
      throw opError('invalid_params', 'Local reference library requires a non-empty localPath.', 'Pass a dedicated local directory path.');
    }
    const safePrefix = normalizeLibraryPrefix(parsed.prefix);
    const canonicalLocalPath = assertSafeLocalLibraryPath(parsed.localPath, buildLocalForbiddenRoots(input.gbrainHome));
    if (!existsSync(canonicalLocalPath) || !statSync(canonicalLocalPath).isDirectory()) {
      throw opError(
        'library_storage_unreachable',
        `Local reference library directory does not exist or is not a directory: ${canonicalLocalPath}`,
        'Verify the local archive directory is mounted and readable before running read-only library commands.',
      );
    }
    const raw = new LocalStorage(canonicalLocalPath);
    return new ReadOnlyLibraryStorage(safePrefix ? prefixedStorage(raw, safePrefix) : raw, {
      bucket: null,
    });
  }

  if (effectiveBackend === 'b2' && (!input.endpoint || !input.endpoint.trim())) {
    throw opError(
      'invalid_params',
      'Backblaze B2 libraries require an explicit --endpoint (e.g. https://s3.us-west-004.backblazeb2.com) so B2 credentials are never sent to AWS S3.',
      'Pass --endpoint https://s3.<region>.backblazeb2.com --region <region>.',
    );
  }

  const creds = resolveLibraryCredentials(input.credentialRef ?? '');
  const s3 = new S3Storage({
    backend: 's3',
    bucket: parsed.bucket!,
    region: input.region ?? 'us-east-1',
    ...(input.endpoint ? { endpoint: input.endpoint } : {}),
    accessKeyId: creds.accessKeyId,
    secretAccessKey: creds.secretAccessKey,
    ...(creds.sessionToken ? { sessionToken: creds.sessionToken } : {}),
  });
  return new ReadOnlyLibraryStorage(parsed.prefix ? prefixedStorage(s3, parsed.prefix) : s3, {
    bucket: parsed.bucket,
    endpoint: input.endpoint,
    credentialRef: input.credentialRef,
    secrets: [creds.accessKeyId, creds.secretAccessKey, ...(creds.sessionToken ? [creds.sessionToken] : [])],
  });
}

/**
 * Backup-bucket collision guard (Plan §2 / D1): refuse attaching any bucket+prefix that overlaps
 * GBrain's configured backup storage destination.
 */
export interface LibraryRuntimeKnobs {
  allowedPrefixes?: string[];
  defaultSearch: boolean;
  searchTimeoutMs?: number;
  reopenMaxBytes?: number;
  reopenStreamMaxBytes?: number;
  cacheMaxBytes?: number;
}

function parsePositiveIntKnob(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  if (typeof raw === 'string' && raw.trim()) {
    const n = Number(raw.trim());
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  return undefined;
}

function parseStringListKnob(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (Array.isArray(raw)) {
    if (raw.some((v) => typeof v !== 'string')) {
      throw opError(
        'invalid_params',
        'libraries.allowed_prefixes must be an array of strings.',
        'Provide a string array such as ["archives/1906"].',
      );
    }
    return raw.map((v) => v.trim()).filter((v) => v.length > 0);
  }
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (!t) {
      throw opError(
        'invalid_params',
        'libraries.allowed_prefixes cannot be blank or whitespace.',
        'Unset libraries.allowed_prefixes to remove allowlist confinement, or provide valid prefixes such as ["archives/1906"].',
      );
    }
    if (t.startsWith('[')) {
      let arr: unknown;
      try {
        arr = JSON.parse(t);
      } catch {
        throw opError(
          'invalid_params',
          'Malformed JSON array in libraries.allowed_prefixes.',
          'Provide a valid JSON string array (e.g. ["archives/1906"]) or comma-separated list of prefixes.',
        );
      }
      if (!Array.isArray(arr) || arr.some((v) => typeof v !== 'string')) {
        throw opError(
          'invalid_params',
          'libraries.allowed_prefixes JSON must be an array of strings.',
          'Provide a JSON string array such as ["archives/1906"].',
        );
      }
      return arr.map((v) => v.trim()).filter((v) => v.length > 0);
    }
    const parts = t.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
    if (parts.length === 0) {
      throw opError(
        'invalid_params',
        'libraries.allowed_prefixes must contain at least one non-empty prefix.',
        'Provide a comma-separated list of prefixes or a JSON string array such as ["archives/1906"].',
      );
    }
    return parts;
  }
  throw opError(
    'invalid_params',
    'libraries.allowed_prefixes must be a string array or comma-separated string.',
    'Provide a string array such as ["archives/1906"] or unset the key.',
  );
}

export async function readLibraryRuntimeKnobs(
  engine?: Pick<BrainEngine, 'executeRaw'> & { getConfig?: (key: string) => Promise<string | null> },
  opts?: { parseAllowedPrefixes?: boolean },
): Promise<LibraryRuntimeKnobs> {
  let fileLibs: Record<string, unknown> = {};
  const cfg = loadConfig() as unknown as Record<string, unknown> | null;
  if (cfg && typeof cfg.libraries === 'object' && cfg.libraries !== null) {
    fileLibs = cfg.libraries as Record<string, unknown>;
  }

  const readDb = async (key: string): Promise<string | null> => {
    if (!engine?.getConfig) return null;
    try {
      return await engine.getConfig(key);
    } catch (e) {
      rethrowCapabilityRefusal(e);
      if (isMissingSchemaObject(e, 'table', ['config'])) return null;
      throw e;
    }
  };

  const parseAllowed = opts?.parseAllowedPrefixes !== false;
  const [dbAllowed, dbDefaultSearch, dbTimeout, dbReopenMax, dbStreamMax, dbCacheMax] = await Promise.all([
    parseAllowed ? readDb('libraries.allowed_prefixes') : Promise.resolve(null),
    readDb('libraries.default_search'),
    readDb('libraries.search_timeout_ms'),
    readDb('libraries.reopen_max_bytes'),
    readDb('libraries.reopen_stream_max_bytes'),
    readDb('libraries.cache_max_bytes'),
  ]);

  const rawDefaultSearch = dbDefaultSearch ?? fileLibs.default_search;
  const defaultSearch = !(rawDefaultSearch === false || rawDefaultSearch === 'false' || rawDefaultSearch === '0');

  return {
    allowedPrefixes: parseAllowed ? parseStringListKnob(dbAllowed ?? fileLibs.allowed_prefixes) : undefined,
    defaultSearch,
    searchTimeoutMs: parsePositiveIntKnob(dbTimeout ?? fileLibs.search_timeout_ms),
    reopenMaxBytes: parsePositiveIntKnob(dbReopenMax ?? fileLibs.reopen_max_bytes),
    reopenStreamMaxBytes: parsePositiveIntKnob(dbStreamMax ?? fileLibs.reopen_stream_max_bytes),
    cacheMaxBytes: parsePositiveIntKnob(dbCacheMax ?? fileLibs.cache_max_bytes),
  };
}

export function assertNotBackupBucketCollision(input: {
  bucketUri: string;
  prefix?: string;
  endpoint?: string | null;
  configuredBackupBucket?: string | null;
  configuredBackupPrefix?: string | null;
  engine?: object;
  extraBackupBuckets?: readonly BackupBucketCandidate[];
}): void {
  const parsed = parseBucketUri(input.bucketUri, input.prefix);
  if (parsed.backend === 'local') return;

  const candidates: BackupBucketCandidate[] = [...(input.extraBackupBuckets ?? [])];
  if (typeof input.configuredBackupBucket === 'string' && input.configuredBackupBucket.trim()) {
    candidates.push({ bucket: input.configuredBackupBucket.trim(), sourceLabel: 'configuredBackupBucket' });
  } else if (input.configuredBackupBucket === undefined) {
    if (input.engine) {
      const embSto = embeddedSettingsRecord(input.engine)?.storage as Record<string, unknown> | undefined;
      if (typeof embSto?.bucket === 'string' && embSto.bucket.trim()) {
        candidates.push({
          bucket: embSto.bucket.trim(),
          endpoint: typeof embSto.endpoint === 'string' ? embSto.endpoint : null,
          sourceLabel: 'embedded.settings.storage.bucket',
        });
      }
    }
    const cfg = loadConfig() as unknown as Record<string, unknown> | null;
    const storage = (cfg?.storage ?? {}) as Record<string, unknown>;
    const backup = (cfg?.backup ?? {}) as Record<string, unknown>;
    if (typeof backup.bucket === 'string' && backup.bucket.trim()) {
      candidates.push({
        bucket: backup.bucket.trim(),
        endpoint: typeof backup.endpoint === 'string' ? backup.endpoint : null,
        sourceLabel: 'config.backup.bucket',
      });
    }
    if (typeof storage.bucket === 'string' && storage.bucket.trim()) {
      candidates.push({
        bucket: storage.bucket.trim(),
        endpoint: typeof storage.endpoint === 'string' ? storage.endpoint : null,
        sourceLabel: 'config.storage.bucket',
      });
    }
    if (process.env.GBRAIN_BACKUP_BUCKET?.trim()) {
      candidates.push({ bucket: process.env.GBRAIN_BACKUP_BUCKET.trim(), sourceLabel: 'env.GBRAIN_BACKUP_BUCKET' });
    }
    if (process.env.GBRAIN_S3_BUCKET?.trim()) {
      candidates.push({ bucket: process.env.GBRAIN_S3_BUCKET.trim(), sourceLabel: 'env.GBRAIN_S3_BUCKET' });
    }
  }
  if (candidates.length === 0) return;

  assertNotBackupBucket(
    {
      backend: parsed.backend,
      bucket: parsed.bucket,
      endpoint: input.endpoint ?? null,
      prefix: parsed.prefix,
    },
    candidates,
  );
}

export function resolveAdapterById(
  adapterId: string,
  gbrainHome: string,
  extraAdapters?: readonly AsyncLibraryAdapter[],
): AsyncLibraryAdapter {
  const installedAdapters = listInstalledAdapters(gbrainHome).map((info) =>
    wrapSubprocessAdapter(createSubprocessAdapter(info)),
  );
  const all: AsyncLibraryAdapter[] = [
    ...(extraAdapters ?? []),
    ...BUILTIN_LIBRARY_ADAPTERS.map(wrapBuiltinAdapter),
    ...installedAdapters,
  ];
  const found = all.find((a) => a.id === adapterId);
  if (!found) {
    throw opError(
      'library_adapter_not_found',
      `Library adapter "${adapterId}" is not installed (built-ins: ${BUILTIN_LIBRARY_ADAPTERS.map((a) => a.id).join(', ')}).`,
      'Run gbrain library list or pick a built-in adapter (newspaper-ocr-v1 or wiki-revision-v1).',
    );
  }
  return found;
}

export async function inspectLibraryHost(input: {
  backend: 's3' | 'b2' | 'local';
  bucketUri: string;
  prefix?: string;
  endpoint?: string | null;
  region?: string | null;
  credentialRef?: string | null;
  adapterId?: string | null;
  localManifestPath?: string | null;
  gbrainHome?: string;
  sampleLimit?: number;
  librarySlugHint?: string;
  storageOverride?: StorageBackend;
  extraAdapters?: readonly AsyncLibraryAdapter[];
}): Promise<InspectLibraryResult> {
  const gbrainHome = getGbrainLibrariesHome(input.gbrainHome);
  const ro = openReadOnlyLibraryStorage({ ...input, gbrainHome });
  const installed = listInstalledAdapters(gbrainHome)
    .filter((info) => info.trusted === true)
    .map((info) => wrapSubprocessAdapter(createSubprocessAdapter(info)));
  const selected = input.adapterId
    ? [resolveAdapterById(input.adapterId, gbrainHome, input.extraAdapters)]
    : [...(input.extraAdapters ?? []), ...installed];
  return inspectLibraryTarget({
    storage: ro,
    adapters: selected,
    localManifestPath: input.localManifestPath,
    sampleLimit: input.sampleLimit,
    librarySlugHint: input.librarySlugHint,
  });
}

export async function attachLibraryHost(
  engine: Pick<BrainEngine, 'executeRaw'> & { getConfig?: (key: string) => Promise<string | null> },
  input: {
    librarySlug: string;
    title: string;
    adapterId: string;
    adapterVersion?: string;
    backend: 's3' | 'b2' | 'local';
    bucketUri: string;
    prefix?: string;
    endpoint?: string | null;
    region?: string | null;
    credentialRef?: string | null;
    manifestPath?: string | null;
    visibilityScope?: LibraryVisibilityScope;
    gbrainHome?: string;
    configuredBackupBucket?: string | null;
    configuredBackupPrefix?: string | null;
    allowedPrefixes?: readonly string[];
    storageOverride?: StorageBackend;
    extraAdapters?: readonly AsyncLibraryAdapter[];
  },
): Promise<LibraryRecord> {
  validateLibrarySlug(input.librarySlug);
  const safeCredRef = input.credentialRef !== null && input.credentialRef !== undefined && input.credentialRef !== ''
    ? validateCredentialRef(input.credentialRef)
    : null;

  assertNotBackupBucketCollision({
    bucketUri: input.bucketUri,
    prefix: input.prefix,
    endpoint: input.endpoint,
    configuredBackupBucket: input.configuredBackupBucket,
    configuredBackupPrefix: input.configuredBackupPrefix,
    engine,
  });

  const gbrainHome = getGbrainLibrariesHome(input.gbrainHome);
  const adapter = resolveAdapterById(input.adapterId, gbrainHome, input.extraAdapters);
  const parsed = parseBucketUri(input.bucketUri, input.prefix);
  if ((parsed.scheme === 'b2' || input.backend === 'b2') && !input.storageOverride && (!input.endpoint || !input.endpoint.trim())) {
    throw opError(
      'invalid_params',
      'Backblaze B2 libraries require an explicit --endpoint (e.g. https://s3.us-west-004.backblazeb2.com) so B2 credentials are never sent to AWS S3.',
      'Pass --endpoint https://s3.<region>.backblazeb2.com --region <region>.',
    );
  }
  const knobs = await readLibraryRuntimeKnobs(engine);

  if (parsed.backend === 'local') {
    parsed.prefix = normalizeLibraryPrefix(parsed.prefix);
    parsed.localPath = assertSafeLocalLibraryPath(parsed.localPath ?? '', buildLocalForbiddenRoots(gbrainHome));
  } else {
    const effectiveAllowlist = input.allowedPrefixes ?? knobs.allowedPrefixes;
    assertLibraryPrefixAllowed(parsed.prefix, effectiveAllowlist);
  }

  const existing = await selectLibraryByIdOrSlug(engine, input.librarySlug);
  if (existing && existing.status === 'attached') {
    throw opError(
      'library_attach_conflict',
      `Library "${input.librarySlug}" is already attached.`,
      'Disconnect the existing library first (gbrain library disconnect) or choose a distinct --slug.',
    );
  }

  // Statically block any backup/secret-store sentinel segment in prefix (root or nested)
  const matchedSentinelSeg = parsed.prefix
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .map((s) => s.trim().toLowerCase())
    .find((s) => s.length > 0 && (BACKUP_SENTINEL_PREFIXES as readonly string[]).includes(s));
  if (matchedSentinelSeg) {
    throw opError(
      'library_backup_bucket_forbidden',
      `Refusing to attach target prefix "${parsed.prefix}": matches reserved GBrain backup/secret-store sentinel "${matchedSentinelSeg}/".`,
      'Point the library at a dedicated read-only reference archive outside GBrain backups and $GBRAIN_HOME.',
    );
  }

  // Probe target for GBrain backup/secret-store sentinel prefixes whenever target storage is reachable.
  // For prefix-scoped least-privilege S3 IAM policies and B2 namePrefix keys, a 403 on bucket-root
  // sentinel prefixes is accepted ONLY after confirming the configured target prefix itself is readable
  // and contains no sentinel prefixes.
  let probeStorage: ReadOnlyLibraryStorage | null = null;
  let prefixProbeStorage: ReadOnlyLibraryStorage | null = null;
  if (input.storageOverride) {
    probeStorage = openReadOnlyLibraryStorage({
      backend: input.backend,
      bucket: parsed.bucket,
      localPath: parsed.localPath,
      prefix: '',
      endpoint: input.endpoint,
      region: input.region,
      credentialRef: safeCredRef,
      storageOverride: input.storageOverride,
    });
    if (parsed.prefix) {
      prefixProbeStorage = openReadOnlyLibraryStorage({
        backend: input.backend,
        bucket: parsed.bucket,
        localPath: parsed.localPath,
        prefix: parsed.prefix,
        endpoint: input.endpoint,
        region: input.region,
        credentialRef: safeCredRef,
        storageOverride: input.storageOverride,
      });
    }
  } else if (parsed.backend === 'local' && parsed.localPath && existsSync(parsed.localPath)) {
    probeStorage = openReadOnlyLibraryStorage({
      backend: 'local',
      localPath: parsed.localPath,
      prefix: '',
      gbrainHome,
    });
    if (parsed.prefix) {
      prefixProbeStorage = openReadOnlyLibraryStorage({
        backend: 'local',
        localPath: parsed.localPath,
        prefix: parsed.prefix,
        gbrainHome,
      });
    }
  } else if (parsed.backend !== 'local' && safeCredRef) {
    const keyVar = `GBRAIN_LIB_CRED_${safeCredRef}_ACCESS_KEY_ID`;
    const secretVar = `GBRAIN_LIB_CRED_${safeCredRef}_SECRET_ACCESS_KEY`;
    if (process.env[keyVar]?.trim() && process.env[secretVar]?.trim()) {
      probeStorage = openReadOnlyLibraryStorage({
        backend: input.backend,
        bucket: parsed.bucket,
        prefix: '',
        endpoint: input.endpoint,
        region: input.region,
        credentialRef: safeCredRef,
      });
      if (parsed.prefix) {
        prefixProbeStorage = openReadOnlyLibraryStorage({
          backend: input.backend,
          bucket: parsed.bucket,
          prefix: parsed.prefix,
          endpoint: input.endpoint,
          region: input.region,
          credentialRef: safeCredRef,
        });
      }
    }
  }
  if (probeStorage) {
    if (prefixProbeStorage) {
      await prefixProbeStorage.assertNoBackupSentinels();
    }
    try {
      await probeStorage.assertNoBackupSentinels();
    } catch (err) {
      if (prefixProbeStorage && (err as { code?: string })?.code === 'library_storage_auth_failed') {
        await prefixProbeStorage.listWithMeta('', { maxPages: 1, maxKeys: 1, includeDirectoryMarkers: true });
      } else {
        throw err;
      }
    }
  }

  const safeEndpoint = input.endpoint ? stripUrlSecrets(input.endpoint) : null;
  const safeBucketUri = stripUrlSecrets(input.bucketUri);
  const metaJson: Record<string, unknown> = {
    adapter_version: input.adapterVersion ?? adapter.version,
    visibility_scope: input.visibilityScope ?? 'private',
    bucket_uri: safeBucketUri,
    sentinel_verified: Boolean(probeStorage),
  };

  mkdirSync(resolveLibrariesRoot(gbrainHome), { recursive: true, mode: 0o700 });

  let row;
  if (existing) {
    const reconnected = await reconnectLibraryRow(engine, {
      libraryId: existing.library_id,
      librarySlug: input.librarySlug,
      title: input.title,
      backend: parsed.backend,
      endpoint: safeEndpoint,
      region: input.region ?? null,
      bucket: parsed.bucket,
      prefix: parsed.prefix,
      localPath: parsed.localPath,
      credentialRef: safeCredRef,
      adapterId: adapter.id,
      manifestPath: input.manifestPath ?? null,
      metadataJson: metaJson,
    });
    if (!reconnected) {
      throw opError(
        'library_attach_conflict',
        `Library "${input.librarySlug}" is already attached.`,
        'Disconnect the existing library first (gbrain library disconnect) or choose a distinct --slug.',
      );
    }
    row = reconnected;
  } else {
    row = await insertLibraryRow(engine, {
        libraryId: `lib_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
        librarySlug: input.librarySlug,
        title: input.title,
        backend: parsed.backend,
        endpoint: safeEndpoint,
        region: input.region ?? null,
        bucket: parsed.bucket,
        prefix: parsed.prefix,
        localPath: parsed.localPath,
        credentialRef: safeCredRef,
        adapterId: adapter.id,
      manifestPath: input.manifestPath ?? null,
      metadataJson: metaJson,
    });
  }

  return rowToLibraryRecord(row);
}

export async function indexLibraryHost(
  engine: Pick<BrainEngine, 'executeRaw'>,
  input: {
    librarySlug: string;
    gbrainHome?: string;
    dryRun?: boolean;
    rebuild?: boolean;
    dropHistory?: boolean;
    maxEgressBytes?: number;
    maxRequests?: number;
    maxUncompressedBytes?: number;
    maxIndexBytes?: number;
    fragmentSizeDocs?: number;
    storageOverride?: StorageBackend;
    extraAdapters?: readonly AsyncLibraryAdapter[];
    faultInjection?: IndexFaultInjection;
  },
): Promise<IndexLibraryResult> {
  validateLibrarySlug(input.librarySlug);
  const row = await selectLibraryByIdOrSlug(engine, input.librarySlug);
  if (!row || row.status !== 'attached') {
    throw opError('library_not_found', `Library "${input.librarySlug}" is not attached.`, 'Attach the library first with gbrain library attach.');
  }
  const lib = rowToLibraryRecord(row);
  const gbrainHome = getGbrainLibrariesHome(input.gbrainHome);
  const adapter = resolveAdapterById(lib.adapter_id, gbrainHome, input.extraAdapters);
  const ro = openReadOnlyLibraryStorage({
    backend: lib.backend,
    bucket: lib.bucket,
    localPath: lib.local_path,
    prefix: lib.prefix,
    endpoint: lib.endpoint,
    region: lib.region,
    credentialRef: lib.credential_ref,
    gbrainHome,
    storageOverride: input.storageOverride,
  });

  if (lib.metadata_json?.sentinel_verified !== true) {
    if (lib.prefix) {
      await ro.assertNoBackupSentinels();
    }
    const rootProbe = openReadOnlyLibraryStorage({
      backend: lib.backend,
      bucket: lib.bucket,
      localPath: lib.local_path,
      prefix: '',
      endpoint: lib.endpoint,
      region: lib.region,
      credentialRef: lib.credential_ref,
      gbrainHome,
      storageOverride: input.storageOverride,
    });
    try {
      await rootProbe.assertNoBackupSentinels();
    } catch (err) {
      if (lib.prefix && (err as { code?: string })?.code === 'library_storage_auth_failed') {
        await ro.listWithMeta('', { maxPages: 1, maxKeys: 1, includeDirectoryMarkers: true });
      } else {
        throw err;
      }
    }
  }

  return indexLibrary({
    gbrainHome,
    library: lib,
    storage: ro,
    adapter,
    localManifestPath: lib.manifest_path,
    dryRun: input.dryRun,
    rebuild: input.rebuild,
    dropHistory: input.dropHistory,
    maxEgressBytes: input.maxEgressBytes,
    maxRequests: input.maxRequests,
    maxUncompressedBytes: input.maxUncompressedBytes,
    maxIndexBytes: input.maxIndexBytes,
    fragmentSizeDocs: input.fragmentSizeDocs,
    faultInjection: input.faultInjection,
    checkStillAttached: async () => {
      const fresh = await selectLibraryByIdOrSlug(engine, lib.library_id);
      return {
        attached: fresh?.status === 'attached',
        disconnectEpoch: fresh ? Number(fresh.disconnect_epoch) : -1,
      };
    },
    onPublished: async (snapshotId, metaPatch) => {
      const updated = await updateLibraryActiveSnapshot(
        engine,
        lib.library_id,
        snapshotId,
        lib.disconnect_epoch,
        { ...(metaPatch ?? {}), sentinel_verified: true },
      );
      if (!updated) {
        const latest = await selectLibraryByIdOrSlug(engine, lib.library_id);
        const libDir = resolveLibraryDir(gbrainHome, lib.library_id);
        if ((!latest || latest.status !== 'attached') && existsSync(libDir)) {
          rmSync(libDir, { recursive: true, force: true });
        }
        throw opError(
          'library_index_interrupted',
          `Library "${lib.library_slug}" was disconnected or reattached during indexing; publish aborted.`,
          'Re-run gbrain library index after verifying the attached library state.',
          { reason: 'concurrent_disconnect' },
        );
      }
    },
  });
}

export async function searchLibrariesHost(
  engine: Pick<BrainEngine, 'executeRaw'>,
  input: {
    query: string;
    caller: LibraryCallerDescriptor;
    /** Works the caller out again for the check before delivery; null when the request no longer stands. Without it only grants and libraries are re-read. */
    callerNow?: () => Promise<LibraryCallerDescriptor | null>;
    gbrainHome?: string;
    requestedSlugs?: readonly string[];
    since?: string | null;
    until?: string | null;
    libraryPins?: readonly LibraryPinToken[];
    explicitScope: boolean;
    limitPerLibrary?: number;
    timeoutMs?: number;
    isolateSubprocess?: boolean;
    sessionId?: string | null;
    onBeforeDeliveryCheck?: () => Promise<void>;
  },
): Promise<LibraryEvidenceBundle> {
  const authorized = await resolveAuthorizedLibraries(engine, input.caller, {
    requestedSlugs: input.requestedSlugs,
  });
  if (authorized.length === 0) {
    return { groups: [], items: [], coverage: [], pins: [] };
  }

  const validPins = filterAuthorizedLibraryPins(input.libraryPins, authorized);
  const gbrainHome = getGbrainLibrariesHome(input.gbrainHome);
  const knobs = await readLibraryRuntimeKnobs(
    engine as Pick<BrainEngine, 'executeRaw'> & { getConfig?: (k: string) => Promise<string | null> },
    { parseAllowedPrefixes: false },
  );

  const bundle = await searchAuthorizedLibraries({
    gbrainHome,
    query: input.query,
    libraries: authorized,
    since: input.since,
    until: input.until,
    libraryPins: validPins,
    explicitScope: input.explicitScope,
    limitPerLibrary: input.limitPerLibrary,
    timeoutMs: input.timeoutMs ?? knobs.searchTimeoutMs,
    isolateSubprocess: input.isolateSubprocess,
    recheckAuthorizedSlugs: async () => {
      if (input.onBeforeDeliveryCheck) await input.onBeforeDeliveryCheck();
      const caller = input.callerNow ? await input.callerNow() : input.caller;
      const fresh = !caller ? [] : await resolveAuthorizedLibraries(engine, caller, {
        requestedSlugs: input.requestedSlugs,
      });
      const expectedBySlug = new Map(authorized.map((l) => [l.library_slug, { libraryId: l.library_id, disconnectEpoch: l.disconnect_epoch }]));
      return new Set(
        fresh
          .filter((l) => {
            const exp = expectedBySlug.get(l.library_slug);
            return Boolean(exp && exp.libraryId === l.library_id && exp.disconnectEpoch === l.disconnect_epoch);
          })
          .map((l) => l.library_slug),
      );
    },
  });

  if (input.sessionId && (bundle.items.length > 0 || bundle.coverage.length > 0 || (bundle.degraded?.length ?? 0) > 0)) {
    const distinctSlugs = [
      ...new Set([
        ...bundle.items.map((it) => it.library_slug),
        ...bundle.coverage.map((c) => c.library_slug),
        ...(bundle.degraded ?? []).map((d) => d.library_slug).filter((s): s is string => typeof s === 'string' && s.length > 0),
      ]),
    ];
    await Promise.all(
      distinctSlugs.map((slug) => recordLibrarySessionTaintSafe(engine, input.sessionId!, slug)),
    );
  }

  return bundle;
}

export async function reopenCitationHost(
  engine: Pick<BrainEngine, 'executeRaw'>,
  input: {
    citationId: string;
    caller: LibraryCallerDescriptor;
    /** Works the caller out again for the check before delivery; null when the request no longer stands. Without it only grants and libraries are re-read. */
    callerNow?: () => Promise<LibraryCallerDescriptor | null>;
    gbrainHome?: string;
    sessionId?: string | null;
    storageOverride?: StorageBackend;
    extraAdapters?: readonly AsyncLibraryAdapter[];
    onBeforeDeliveryCheck?: () => Promise<void>;
  },
): Promise<ReopenCitationResult> {
  const parsed = parseCitationId(input.citationId);
  if (!parsed) {
    throw opError(
      'invalid_params',
      `Malformed citation ID: "${input.citationId}".`,
      'Pass a cit:v1 citation ID returned by a library search.',
    );
  }

  const authorized = await resolveAuthorizedLibraries(engine, input.caller, {
    requestedSlugs: [parsed.librarySlug],
  });
  const lib = authorized[0];
  if (!lib || !lib.active_snapshot_id) {
    throw opError('library_citation_not_found', 'No authorized reference library citation matched that ID.', 'Run library_list or repeat your search.');
  }

  const assertStillAuthorized = async (): Promise<void> => {
    if (input.onBeforeDeliveryCheck) await input.onBeforeDeliveryCheck();
    const caller = input.callerNow ? await input.callerNow() : input.caller;
    const fresh = !caller ? [] : await resolveAuthorizedLibraries(engine, caller, {
      requestedSlugs: [lib.library_slug],
    });
    if (
      fresh.length === 0
      || fresh[0]!.library_id !== lib.library_id
      || !fresh[0]!.active_snapshot_id
      || fresh[0]!.disconnect_epoch !== lib.disconnect_epoch
    ) {
      throw opError('library_citation_not_found', 'No authorized reference library citation matched that ID.', 'Run library_list or repeat your search.');
    }
  };

  let reopened: ReopenCitationResult;
  try {
    const gbrainHome = getGbrainLibrariesHome(input.gbrainHome);
    const adapter = resolveAdapterById(lib.adapter_id, gbrainHome, input.extraAdapters);
    const ro = openReadOnlyLibraryStorage({
      backend: lib.backend,
      bucket: lib.bucket,
      localPath: lib.local_path,
      prefix: lib.prefix,
      endpoint: lib.endpoint,
      region: lib.region,
      credentialRef: lib.credential_ref,
      gbrainHome,
      storageOverride: input.storageOverride,
    });

    const knobs = await readLibraryRuntimeKnobs(
      engine as Pick<BrainEngine, 'executeRaw'> & { getConfig?: (k: string) => Promise<string | null> },
      { parseAllowedPrefixes: false },
    );
    reopened = await reopenLibraryCitation({
      gbrainHome,
      libraryId: lib.library_id,
      citationId: input.citationId,
      storage: ro,
      adapter,
      expectedDisconnectEpoch: lib.disconnect_epoch,
      maxRangeBytes: knobs.reopenMaxBytes,
      maxStreamBytes: knobs.reopenStreamMaxBytes,
      cacheMaxBytes: knobs.cacheMaxBytes,
      assertStillAuthorized,
    });
  } catch (err) {
    // An error can name the archive's files and their sizes, so it goes out only to a caller who still has access.
    if ((err as { code?: string })?.code !== 'library_citation_not_found') await assertStillAuthorized();
    throw err;
  }

  if (input.sessionId) {
    await recordLibrarySessionTaintSafe(engine, input.sessionId, lib.library_slug);
  }
  return reopened;
}

export async function grantLibraryHost(
  engine: Pick<BrainEngine, 'executeRaw'>,
  librarySlug: string,
  principal: string,
  grantedBy = 'cli',
): Promise<{ library_slug: string; principal: string; access_epoch: number }> {
  validateLibrarySlug(librarySlug);
  const row = await selectLibraryByIdOrSlug(engine, librarySlug);
  if (!row || row.status !== 'attached') {
    throw opError('library_not_found', `Library "${librarySlug}" is not attached.`, 'Attach the library first.');
  }
  const granted = await upsertLibraryGrantRow(engine, row.library_id, principal, grantedBy);
  if (!granted) {
    throw opError('library_not_found', `Library "${librarySlug}" is not attached.`, 'Attach the library first.');
  }
  return { library_slug: row.library_slug, principal, access_epoch: granted.accessEpoch };
}

export async function revokeLibraryHost(
  engine: Pick<BrainEngine, 'executeRaw'>,
  librarySlug: string,
  principal: string,
  revokedBy = 'cli',
): Promise<{ library_slug: string; principal: string; access_epoch: number }> {
  validateLibrarySlug(librarySlug);
  const row = await selectLibraryByIdOrSlug(engine, librarySlug);
  if (!row) {
    throw opError('library_not_found', `Library "${librarySlug}" is not found.`, 'Check gbrain library list.');
  }
  const { accessEpoch } = await revokeLibraryGrantRow(engine, row.library_id, principal, revokedBy);
  return { library_slug: row.library_slug, principal, access_epoch: accessEpoch };
}

export async function disconnectLibraryHost(
  engine: Pick<BrainEngine, 'executeRaw'>,
  librarySlug: string,
  opts?: { gbrainHome?: string; actor?: string },
): Promise<{ library_slug: string; disconnected: true; local_files_removed: boolean }> {
  validateLibrarySlug(librarySlug);
  const row = await selectLibraryByIdOrSlug(engine, librarySlug);
  if (!row) {
    return { library_slug: librarySlug, disconnected: true, local_files_removed: false };
  }
  await disconnectLibraryRows(engine, row.library_id, opts?.actor ?? 'cli');
  const gbrainHome = getGbrainLibrariesHome(opts?.gbrainHome);
  const libDir = resolveLibraryDir(gbrainHome, row.library_id);
  let removed = false;
  if (existsSync(libDir)) {
    await withLibraryFileLock(libDir, async () => {
      const fresh = await selectLibraryByIdOrSlug(engine, row.library_id);
      if (!fresh || fresh.status !== 'attached') {
        rmSync(libDir, { recursive: true, force: true });
        removed = true;
      }
    }, { timeoutMs: 250 }).catch(() => { // silent-read-ok: active indexer holds lock and cleans up after DB disconnect_epoch bump
    });
  }
  return { library_slug: librarySlug, disconnected: true, local_files_removed: removed };
}

export async function evictLibraryCacheHost(
  engine: Pick<BrainEngine, 'executeRaw'>,
  librarySlug: string,
  opts?: { gbrainHome?: string },
): Promise<{ library_slug: string; removed_entries: number; freed_bytes: number }> {
  validateLibrarySlug(librarySlug);
  const row = await selectLibraryByIdOrSlug(engine, librarySlug);
  if (!row) {
    return { library_slug: librarySlug, removed_entries: 0, freed_bytes: 0 };
  }
  const gbrainHome = getGbrainLibrariesHome(opts?.gbrainHome);
  const libDir = resolveLibraryDir(gbrainHome, row.library_id);
  if (!existsSync(catalogPath(libDir))) {
    return { library_slug: librarySlug, removed_entries: 0, freed_bytes: 0 };
  }
  return withLibraryFileLock(libDir, async () => {
    if (!existsSync(catalogPath(libDir))) {
      return { library_slug: librarySlug, removed_entries: 0, freed_bytes: 0 };
    }
    const db = openLibraryCatalog(libDir);
    try {
      const state = readCatalogState(db);
      if (state.library_id !== row.library_id) {
        return { library_slug: librarySlug, removed_entries: 0, freed_bytes: 0 };
      }
      const res = clearLibraryCache(libDir, db);
      return { library_slug: librarySlug, removed_entries: res.clearedEntries, freed_bytes: res.clearedBytes };
    } finally {
      db.close();
    }
  });
}

export async function listLibraryGrantsHost(
  engine: Pick<BrainEngine, 'executeRaw'>,
  librarySlug: string,
) {
  validateLibrarySlug(librarySlug);
  const row = await selectLibraryByIdOrSlug(engine, librarySlug);
  if (!row) return [];
  return selectLibraryGrants(engine, row.library_id, { includeRevoked: true });
}

export async function listAllAttachedLibrariesHost(engine: Pick<BrainEngine, 'executeRaw'>): Promise<LibraryRecord[]> {
  const rows = await selectAllLibraries(engine);
  return rows.map(rowToLibraryRecord);
}

export function buildContextEngineLibraryAuthChecker(
  engine: Pick<BrainEngine, 'executeRaw'>,
  caller: LibraryCallerDescriptor,
): (sessionId: string) => Promise<{
  authorizedSlugs: Set<string>;
  dbTaintedSlugs: string[];
  accessFingerprint: string;
}> {
  return async (sessionId: string) => {
    const [authorized, taintRows] = await Promise.all([
      resolveAuthorizedLibraries(engine, caller),
      sessionId ? selectSessionTaintsBySessionId(engine, sessionId).catch((e) => { rethrowCapabilityRefusal(e); if (isMissingSchemaObject(e, 'table', ['library_session_taint'])) return []; throw e; }) : Promise.resolve([]), // silent-read-ok: pre-v359 brains lack library_session_taint
    ]);
    return {
      authorizedSlugs: new Set(authorized.map((l) => l.library_slug)),
      dbTaintedSlugs: taintRows.map((t) => t.library_slug),
      accessFingerprint: libraryAccessFingerprint(authorized),
    };
  };
}

export { resolveLibraryCaller };
