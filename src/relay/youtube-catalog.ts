/**
 * Parent-side signed YouTube catalog refresh companion helper
 * (`gbrain relay catalog-refresh`).
 *
 * Fetches per-channel `UULF` long-form Atom RSS feeds, optionally enriches with
 * YouTube Data API `videos.list` (host-only `GBRAIN_RELAY_YOUTUBE_API_KEY` via
 * `x-goog-api-key` header), filters out Shorts / live / private / unembeddable /
 * age-restricted entries, serializes via strict RFC 8785 JCS canonical JSON,
 * signs with Ed25519 (parity with Swift CryptoKit and `src/core/apple/send-sign.ts`),
 * and stores/writes the signed catalog so kid devices hold ZERO YouTube API keys.
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto';
import {
  closeSync,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
  constants as fsConstants,
} from 'node:fs';
import { dirname } from 'node:path';
import { fetchWithSSRFGuard } from '../core/ssrf-validate.ts';
import { checkStoredCatalog } from './operations.ts';
import { sanitizePlainText } from './sanitize.ts';
import type {
  RelayCatalogVideo,
  RelaySignedCatalogEnvelope,
  RelaySignedCatalogPayload,
  RelayStore,
  RelayStoredCatalog,
  WatchSeedFetchResponse,
} from './types.ts';

const CHANNEL_ID_RE = /^UC[A-Za-z0-9_-]{22}$/;
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const ISO_DURATION_RE = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/;
const MAX_FEED_BYTES = 1024 * 1024; // 1 MiB
const MAX_VIDEOS_API_BYTES = 512 * 1024; // 512 KiB
const MAX_FEED_ENTRIES = 200;
const DEFAULT_MIN_DURATION_SECONDS = 90;
const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export class CatalogXmlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CatalogXmlError';
  }
}

export interface CatalogSigningKeyPair {
  privateKey: KeyObject;
  publicKeyB64Url: string;
  keyId: string;
}

export function channelIdToUulfPlaylistId(channelId: string): string {
  if (channelId.length !== 24 || !CHANNEL_ID_RE.test(channelId)) {
    throw new Error(`Invalid YouTube channel_id: expected /^UC[A-Za-z0-9_-]{22}$/`);
  }
  return `UULF${channelId.slice(2)}`;
}

export function parseIso8601DurationSeconds(iso: string): number | null {
  const m = ISO_DURATION_RE.exec(iso.trim());
  if (!m) return null;
  if (!m[1] && !m[2] && !m[3]) return 0;
  const h = m[1] ? Number.parseInt(m[1], 10) : 0;
  const min = m[2] ? Number.parseInt(m[2], 10) : 0;
  const s = m[3] ? Number.parseInt(m[3], 10) : 0;
  return h * 3600 + min * 60 + s;
}

/**
 * Decode ONLY the 5 XML named entities and valid non-surrogate numeric refs.
 * Never expands DTD or custom entities.
 */
function decodeSafeXmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|amp|lt|gt|quot|apos);/g, (full, entity: string) => {
    switch (entity) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
      default: {
        const codePoint = entity.startsWith('#x')
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10);
        if (
          !Number.isFinite(codePoint) ||
          codePoint < 0x20 ||
          codePoint > 0x10ffff ||
          (codePoint >= 0xd800 && codePoint <= 0xdfff)
        ) {
          return '';
        }
        return String.fromCodePoint(codePoint);
      }
    }
  });
}

function extractLinearTag(slice: string, tagName: string): string | null {
  const openToken = `<${tagName}>`;
  const closeToken = `</${tagName}>`;
  const startIdx = slice.indexOf(openToken);
  if (startIdx < 0) return null;
  const contentStart = startIdx + openToken.length;
  const endIdx = slice.indexOf(closeToken, contentStart);
  if (endIdx < 0) return null;
  return slice.slice(contentStart, endIdx);
}

/**
 * Linear, XXE-proof, ReDoS-proof YouTube Atom feed parser.
 * Hard-rejects `<!DOCTYPE` / `<!ENTITY`, verifies every entry's
 * `<yt:channelId>` matches `expectedChannelId`, and strictly validates every
 * `<yt:videoId>`.
 */
export function parseYouTubeAtomFeed(
  xml: string,
  expectedChannelId: string,
): RelayCatalogVideo[] {
  if (!CHANNEL_ID_RE.test(expectedChannelId)) {
    throw new CatalogXmlError('Invalid expectedChannelId');
  }
  if (/<!(?:DOCTYPE|ENTITY)/i.test(xml)) {
    throw new CatalogXmlError('Refused XML containing DOCTYPE or ENTITY declaration');
  }

  const authorBlock = extractLinearTag(xml, 'author');
  const feedTitleRaw = authorBlock
    ? extractLinearTag(authorBlock, 'name') ?? extractLinearTag(xml, 'title') ?? ''
    : extractLinearTag(xml, 'title') ?? '';
  const channelTitle = sanitizePlainText(decodeSafeXmlEntities(feedTitleRaw), 80) || 'Channel';

  const videos: RelayCatalogVideo[] = [];
  const seen = new Set<string>();
  let pos = 0;

  while (videos.length < MAX_FEED_ENTRIES) {
    const entryStart = xml.indexOf('<entry>', pos);
    if (entryStart < 0) break;
    const entryEnd = xml.indexOf('</entry>', entryStart + 7);
    if (entryEnd < 0) {
      throw new CatalogXmlError('Malformed Atom feed: unterminated <entry>');
    }
    const block = xml.slice(entryStart + 7, entryEnd);
    pos = entryEnd + 8;

    const videoIdRaw = extractLinearTag(block, 'yt:videoId')?.trim() ?? '';
    const entryChannelId = extractLinearTag(block, 'yt:channelId')?.trim() ?? '';
    const titleRaw = extractLinearTag(block, 'title') ?? '';
    const publishedRaw = extractLinearTag(block, 'published')?.trim() ?? '';

    if (entryChannelId !== expectedChannelId) {
      // Drop entries whose channelId disagrees with the requested channel.
      continue;
    }
    if (!VIDEO_ID_RE.test(videoIdRaw)) continue;
    if (seen.has(videoIdRaw)) continue;
    seen.add(videoIdRaw);

    const parsedDate = Date.parse(publishedRaw);
    const publishedAt = Number.isFinite(parsedDate)
      ? new Date(parsedDate).toISOString()
      : new Date(0).toISOString();

    videos.push({
      video_id: videoIdRaw,
      channel_id: expectedChannelId,
      channel_title: channelTitle,
      title: sanitizePlainText(decodeSafeXmlEntities(titleRaw), 120) || 'Untitled video',
      published_at: publishedAt,
    });
  }

  return videos;
}

/**
 * Strict RFC 8785 JSON Canonicalization Scheme (JCS) serializer:
 *   - Object keys sorted by UTF-16 code units (standard JS string compare).
 *   - Strings NFC-normalized.
 *   - Finite numbers only (rejects NaN / Infinity).
 *   - Omits undefined object fields.
 */
export function canonicalJsonJcs(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('RFC 8785 JCS forbids non-finite numbers');
    }
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (typeof value === 'string') {
    return JSON.stringify(value.normalize('NFC'));
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      if (item === undefined) {
        parts.push('null');
      } else {
        parts.push(canonicalJsonJcs(item));
      }
    }
    return `[${parts.join(',')}]`;
  }
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec)
      .filter((k) => rec[k] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const entries: string[] = [];
    for (const k of keys) {
      entries.push(`${JSON.stringify(k.normalize('NFC'))}:${canonicalJsonJcs(rec[k])}`);
    }
    return `{${entries.join(',')}}`;
  }
  throw new Error(`Unsupported JCS value type: ${typeof value}`);
}

function keyPairFromPrivateKey(privateKey: KeyObject): CatalogSigningKeyPair {
  const jwk = createPublicKey(privateKey).export({ format: 'jwk' });
  if (typeof jwk.x !== 'string') {
    throw new Error('Not an Ed25519 private key');
  }
  const rawPub = Buffer.from(jwk.x, 'base64url');
  if (rawPub.length !== 32) {
    throw new Error('Invalid Ed25519 public key length');
  }
  const keyId = createHash('sha256').update(rawPub).digest('hex').slice(0, 16);
  return { privateKey, publicKeyB64Url: jwk.x, keyId };
}

export function generateCatalogSigningKeyPair(): CatalogSigningKeyPair {
  const { privateKey } = generateKeyPairSync('ed25519');
  return keyPairFromPrivateKey(privateKey);
}

/**
 * Load an existing mode-0600 Ed25519 PKCS#8 DER signing key or create one
 * atomically with `O_CREAT | O_EXCL` mode 0600 inside a mode-0700 directory.
 */
export function ensureCatalogSigningKey(keyPath: string): CatalogSigningKeyPair {
  const parentDir = dirname(keyPath);
  if (!existsSync(parentDir)) {
    mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  }
  const parentStat = lstatSync(parentDir);
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory() || (parentStat.mode & 0o077) !== 0) {
    throw new Error(`Refusing unsafe signing key directory: ${parentDir}`);
  }

  if (existsSync(keyPath)) {
    const fd = openSync(keyPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    try {
      const st = fstatSync(fd);
      const uid = typeof process.getuid === 'function' ? process.getuid() : null;
      if (!st.isFile() || (st.mode & 0o077) !== 0 || (uid !== null && st.uid !== uid)) {
        throw new Error(`Refusing unsafe signing key permissions: ${keyPath}`);
      }
      const der = readFileSync(fd);
      const privateKey = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
      return keyPairFromPrivateKey(privateKey);
    } finally {
      closeSync(fd);
    }
  }

  const kp = generateCatalogSigningKeyPair();
  const der = kp.privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer;
  const fd = openSync(keyPath, 'wx', 0o600);
  try {
    fchmodSync(fd, 0o600);
    writeSync(fd, der);
  } finally {
    closeSync(fd);
  }
  return kp;
}

export function signCatalogPayload(
  payload: RelaySignedCatalogPayload,
  keyPair: CatalogSigningKeyPair,
): RelaySignedCatalogEnvelope {
  const payloadJcs = canonicalJsonJcs(payload);
  const rawBytes = Buffer.from(payloadJcs, 'utf8');
  const sigBytes = sign(null, rawBytes, keyPair.privateKey);
  const signatureB64Url = sigBytes.toString('base64url');

  const envelope: RelaySignedCatalogEnvelope = {
    schema: 'bobochang.signed_catalog.v1',
    key_id: keyPair.keyId,
    public_key_b64url: keyPair.publicKeyB64Url,
    signature_b64url: signatureB64Url,
    payload_jcs: payloadJcs,
  };

  // Self-verify before persisting or serving.
  const verified = verifySignedCatalogEnvelope(envelope, keyPair.publicKeyB64Url, {
    skipExpiryCheck: true,
  });
  if (!verified.ok) {
    throw new Error(`Ed25519 self-verification failed: ${verified.reason}`);
  }
  return envelope;
}

/**
 * Verify an Ed25519-signed catalog envelope over raw `payload_jcs` bytes BEFORE
 * parsing JSON, enforcing pinned public key, expiry, rollback guard, and strict
 * ID regexes on every entry.
 */
export function verifySignedCatalogEnvelope(
  envelope: RelaySignedCatalogEnvelope,
  expectedPublicKeyB64Url: string,
  opts: { nowMs?: number; minCatalogVersion?: string; skipExpiryCheck?: boolean } = {},
): { ok: true; payload: RelaySignedCatalogPayload } | { ok: false; reason: string } {
  if (envelope.schema !== 'bobochang.signed_catalog.v1') {
    return { ok: false, reason: 'schema_mismatch' };
  }
  if (envelope.public_key_b64url !== expectedPublicKeyB64Url) {
    return { ok: false, reason: 'public_key_mismatch' };
  }
  if (typeof envelope.payload_jcs !== 'string' || envelope.payload_jcs.length === 0) {
    return { ok: false, reason: 'empty_payload' };
  }

  let pubKey: KeyObject;
  let sigBytes: Buffer;
  try {
    const rawPub = Buffer.from(expectedPublicKeyB64Url, 'base64url');
    if (rawPub.length !== 32) return { ok: false, reason: 'invalid_public_key_length' };
    pubKey = createPublicKey({
      key: Buffer.concat([SPKI_ED25519_PREFIX, rawPub]),
      format: 'der',
      type: 'spki',
    });
    sigBytes = Buffer.from(envelope.signature_b64url, 'base64url');
    if (sigBytes.length !== 64) return { ok: false, reason: 'invalid_signature_length' };
  } catch {
    return { ok: false, reason: 'malformed_crypto_material' };
  }

  const verified = verify(null, Buffer.from(envelope.payload_jcs, 'utf8'), pubKey, sigBytes);
  if (!verified) {
    return { ok: false, reason: 'invalid_signature' };
  }

  let payload: RelaySignedCatalogPayload;
  try {
    payload = JSON.parse(envelope.payload_jcs) as RelaySignedCatalogPayload;
  } catch {
    return { ok: false, reason: 'invalid_payload_json' };
  }

  if (payload.schema !== 'bobochang.signed_catalog.v1') {
    return { ok: false, reason: 'payload_schema_mismatch' };
  }
  if (!opts.skipExpiryCheck) {
    const nowMs = opts.nowMs ?? Date.now();
    const expMs = Date.parse(payload.expires_at);
    if (!Number.isFinite(expMs) || expMs <= nowMs) {
      return { ok: false, reason: 'catalog_expired' };
    }
  }
  if (opts.minCatalogVersion && payload.catalog_version < opts.minCatalogVersion) {
    return { ok: false, reason: 'catalog_version_rollback' };
  }
  for (const ch of payload.allowed_channel_ids) {
    if (!CHANNEL_ID_RE.test(ch)) return { ok: false, reason: 'invalid_allowed_channel_id' };
  }
  for (const ch of payload.blocked_channel_ids) {
    if (!CHANNEL_ID_RE.test(ch)) return { ok: false, reason: 'invalid_blocked_channel_id' };
  }
  for (const v of payload.videos) {
    if (!VIDEO_ID_RE.test(v.video_id) || !CHANNEL_ID_RE.test(v.channel_id)) {
      return { ok: false, reason: 'invalid_video_entry' };
    }
  }
  return { ok: true, payload };
}

export type CatalogFetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface CatalogFetchOptions {
  fetchImpl?: CatalogFetchFn;
  timeoutMs?: number;
}

async function fetchGuardedText(
  url: string,
  opts: { maxBytes: number; timeoutMs: number; headers?: Record<string, string>; fetchImpl?: CatalogFetchFn },
): Promise<string> {
  if (opts.fetchImpl) {
    const res = await opts.fetchImpl(url, {
      method: 'GET',
      redirect: 'error',
      headers: opts.headers,
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`Upstream HTTP ${res.status}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > opts.maxBytes) {
      throw new Error(`Response exceeded ${opts.maxBytes} bytes`);
    }
    return buf.toString('utf8');
  }

  const guarded = await fetchWithSSRFGuard(url, {
    method: 'GET',
    headers: opts.headers,
    maxRedirects: 0,
    timeoutMs: opts.timeoutMs,
    maxBytes: opts.maxBytes,
    sameOrigin: true,
  });
  if (guarded.status < 200 || guarded.status >= 300) {
    throw new Error(`Upstream HTTP ${guarded.status}`);
  }
  return guarded.body.toString('utf8');
}

export async function fetchUulfFeedVideos(
  channelId: string,
  opts: CatalogFetchOptions = {},
): Promise<RelayCatalogVideo[]> {
  const playlistId = channelIdToUulfPlaylistId(channelId);
  const url = `https://www.youtube.com/feeds/videos.xml?playlist_id=${encodeURIComponent(playlistId)}`;
  const xml = await fetchGuardedText(url, {
    maxBytes: MAX_FEED_BYTES,
    timeoutMs: opts.timeoutMs ?? 10_000,
    fetchImpl: opts.fetchImpl,
  });
  return parseYouTubeAtomFeed(xml, channelId);
}

interface YouTubeVideoApiItem {
  id?: string;
  snippet?: { title?: string; liveBroadcastContent?: string };
  contentDetails?: { duration?: string; contentRating?: { ytRating?: string } };
  status?: { privacyStatus?: string; embeddable?: boolean; madeForKids?: boolean };
}

export interface EnrichVideosOptions {
  apiKey: string;
  ageBand: string;
  requireMadeForKids?: boolean;
  minDurationSeconds?: number;
  fetchImpl?: CatalogFetchFn;
  timeoutMs?: number;
}

/**
 * Enrich & filter UULF videos through YouTube Data API `videos.list`
 * (batches of 50, `x-goog-api-key` header, never `?key=`).
 */
export async function enrichVideosWithYoutubeApi(
  videos: RelayCatalogVideo[],
  opts: EnrichVideosOptions,
): Promise<RelayCatalogVideo[]> {
  const minDuration = opts.minDurationSeconds ?? DEFAULT_MIN_DURATION_SECONDS;
  const metadataById = new Map<string, YouTubeVideoApiItem>();

  for (let i = 0; i < videos.length; i += 50) {
    const batch = videos.slice(i, i + 50);
    const ids = batch.map((v) => v.video_id).join(',');
    const url = `https://www.googleapis.com/youtube/v3/videos?part=contentDetails,status,snippet&id=${encodeURIComponent(ids)}`;
    const body = await fetchGuardedText(url, {
      maxBytes: MAX_VIDEOS_API_BYTES,
      timeoutMs: opts.timeoutMs ?? 6000,
      headers: {
        'x-goog-api-key': opts.apiKey,
        accept: 'application/json',
      },
      fetchImpl: opts.fetchImpl,
    });
    const parsed = JSON.parse(body) as { items?: YouTubeVideoApiItem[] };
    for (const item of parsed.items ?? []) {
      if (typeof item.id === 'string' && VIDEO_ID_RE.test(item.id)) {
        metadataById.set(item.id, item);
      }
    }
  }

  const kept: RelayCatalogVideo[] = [];
  for (const video of videos) {
    const meta = metadataById.get(video.video_id);
    if (!meta) continue;
    if (meta.snippet?.liveBroadcastContent && meta.snippet.liveBroadcastContent !== 'none') continue;
    if (meta.status?.privacyStatus !== 'public') continue;
    if (meta.status?.embeddable === false) continue;
    if (meta.contentDetails?.contentRating?.ytRating === 'ytAgeRestricted') continue;

    const durationSec = meta.contentDetails?.duration
      ? parseIso8601DurationSeconds(meta.contentDetails.duration)
      : null;
    if (durationSec === null || durationSec < minDuration) continue;

    const madeForKids = meta.status?.madeForKids === true;
    if (opts.requireMadeForKids && !madeForKids) continue;

    kept.push({
      ...video,
      title: meta.snippet?.title
        ? sanitizePlainText(meta.snippet.title, 120) || video.title
        : video.title,
      duration_seconds: durationSec,
      made_for_kids: madeForKids,
      age_bands: [opts.ageBand],
    });
  }

  return kept;
}

export interface RefreshSignedCatalogOptions {
  childId: string;
  ageBand: string;
  allowedChannelIds: string[];
  blockedChannelIds?: string[];
  blockedKeywords?: string[];
  dailyLimitMinutes: number;
  keyPair: CatalogSigningKeyPair;
  catalogVersion?: string;
  ttlSeconds?: number;
  youtubeApiKey?: string;
  requireMadeForKids?: boolean;
  minDurationSeconds?: number;
  outPath?: string;
  store?: RelayStore;
  fetchImpl?: CatalogFetchFn;
  nowMs?: number;
}

export interface RefreshSignedCatalogResult {
  catalog_version: string;
  child_id: string;
  age_band: string;
  video_count: number;
  key_id: string;
  public_key_b64url: string;
  summary: WatchSeedFetchResponse;
  envelope: RelaySignedCatalogEnvelope;
  out_path?: string;
}

function writeAtomicPrivateFile(destPath: string, content: string): void {
  const parentDir = dirname(destPath);
  if (!existsSync(parentDir)) {
    mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  }
  const tmpPath = `${destPath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  const fd = openSync(tmpPath, 'wx', 0o600);
  try {
    fchmodSync(fd, 0o600);
    writeSync(fd, Buffer.from(content, 'utf8'));
  } finally {
    closeSync(fd);
  }
  renameSync(tmpPath, destPath);
}

function tryOpenExclusiveLock(lockPath: string): { fd: number } | { busy: true } | { error: unknown } {
  try {
    return { fd: openSync(lockPath, 'wx', 0o600) };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') return { busy: true };
    return { error: err };
  }
}

function withOutPublishLock<T>(outPath: string, fn: () => T): T {
  const parentDir = dirname(outPath);
  if (!existsSync(parentDir)) {
    mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  }
  const lockPath = `${outPath}.lock`;
  let lockFd: number | null = null;
  const deadline = Date.now() + 5000;
  while (lockFd === null) {
    const attempt = tryOpenExclusiveLock(lockPath);
    if ('fd' in attempt) {
      lockFd = attempt.fd;
      break;
    }
    if ('error' in attempt) {
      throw attempt.error;
    }
    try {
      const st = lstatSync(lockPath);
      if (Date.now() - st.mtimeMs > 30_000) unlinkSync(lockPath);
    } catch { // silent-read-ok: concurrent lock release
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for catalog publication lock: ${lockPath}`);
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
  }
  try {
    return fn();
  } finally {
    try {
      if (lockFd !== null) closeSync(lockFd);
      unlinkSync(lockPath);
    } catch { // silent-read-ok: best-effort lock cleanup
    }
  }
}

/**
 * Build, optionally enrich, Ed25519-sign, and persist a per-age-band YouTube
 * watch catalog for a child so kid devices hold ZERO YouTube API keys.
 */
export async function refreshSignedCatalog(
  opts: RefreshSignedCatalogOptions,
): Promise<RefreshSignedCatalogResult> {
  if (!opts.youtubeApiKey) {
    if (opts.requireMadeForKids === true) {
      throw new Error(
        'GBRAIN_RELAY_YOUTUBE_API_KEY is required when --require-mfk is enabled; refusing to sign unverified feed',
      );
    }
    if (opts.minDurationSeconds !== undefined && opts.minDurationSeconds > 0) {
      throw new Error(
        'GBRAIN_RELAY_YOUTUBE_API_KEY is required to enforce --min-duration > 0; refusing to sign unverified feed',
      );
    }
  }
  const nowMs = opts.nowMs ?? Date.now();
  const ttlSeconds = opts.ttlSeconds ?? 24 * 3600;
  const generatedAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + ttlSeconds * 1000).toISOString();

  const blockedSet = new Set(opts.blockedChannelIds ?? []);
  const allowedChannels = opts.allowedChannelIds.filter((id) => {
    if (!CHANNEL_ID_RE.test(id)) {
      throw new Error(`Invalid allowed_channel_id: ${id}`);
    }
    return !blockedSet.has(id);
  });
  for (const b of blockedSet) {
    if (!CHANNEL_ID_RE.test(b)) {
      throw new Error(`Invalid blocked_channel_id: ${b}`);
    }
  }
  if (!Number.isInteger(opts.dailyLimitMinutes) || opts.dailyLimitMinutes < 5 || opts.dailyLimitMinutes > 240) {
    throw new Error('dailyLimitMinutes must be an integer between 5 and 240');
  }

  let videos: RelayCatalogVideo[] = [];
  for (const ch of allowedChannels) {
    const chVideos = await fetchUulfFeedVideos(ch, { fetchImpl: opts.fetchImpl });
    videos.push(...chVideos);
  }

  if (opts.youtubeApiKey && videos.length > 0) {
    videos = await enrichVideosWithYoutubeApi(videos, {
      apiKey: opts.youtubeApiKey,
      ageBand: opts.ageBand,
      requireMadeForKids: opts.requireMadeForKids,
      minDurationSeconds: opts.minDurationSeconds,
      fetchImpl: opts.fetchImpl,
    });
  }

  const blockedKeywords = (opts.blockedKeywords ?? [])
    .map((kw) => sanitizePlainText(kw, 64))
    .filter(Boolean);
  if (blockedKeywords.length > 0) {
    const lowerKw = blockedKeywords.map((kw) => kw.toLowerCase());
    videos = videos.filter((v) => {
      const hay = `${v.title} ${v.channel_title}`.toLowerCase();
      return !lowerKw.some((kw) => hay.includes(kw));
    });
  }

  // Deterministic ordering by published_at desc, then video_id asc
  videos.sort((a, b) => {
    if (a.published_at !== b.published_at) return a.published_at < b.published_at ? 1 : -1;
    return a.video_id < b.video_id ? -1 : a.video_id > b.video_id ? 1 : 0;
  });

  const contentHash = createHash('sha256')
    .update(
      canonicalJsonJcs({
        child_id: opts.childId,
        age_band: opts.ageBand,
        allowed_channel_ids: allowedChannels,
        blocked_channel_ids: [...blockedSet].sort(),
        blocked_keywords: blockedKeywords,
        daily_limit_minutes: opts.dailyLimitMinutes,
        videos,
      }),
    )
    .digest('hex')
    .slice(0, 8);
  const catalogVersion =
    opts.catalogVersion ?? `v${generatedAt.replace(/[-:TZ.]/g, '').slice(0, 17)}-${contentHash}`;

  const payload: RelaySignedCatalogPayload = {
    schema: 'bobochang.signed_catalog.v1',
    catalog_version: catalogVersion,
    age_band: opts.ageBand,
    child_id: opts.childId,
    generated_at: generatedAt,
    expires_at: expiresAt,
    allowed_channel_ids: allowedChannels,
    blocked_channel_ids: [...blockedSet],
    blocked_keywords: blockedKeywords,
    daily_limit_minutes: opts.dailyLimitMinutes,
    videos,
  };

  const envelope = signCatalogPayload(payload, opts.keyPair);
  const envelopeJson = JSON.stringify(envelope);

  const summary: WatchSeedFetchResponse = {
    catalog_version: catalogVersion,
    allowed_channel_ids: allowedChannels,
    blocked_channel_ids: [...blockedSet],
    ...(blockedKeywords.length > 0 ? { blocked_keywords: blockedKeywords } : {}),
    daily_limit_minutes: opts.dailyLimitMinutes,
  };

  const stored: RelayStoredCatalog = {
    child_id: opts.childId,
    age_band: opts.ageBand,
    catalog_version: catalogVersion,
    summary,
    signed_envelope_json: envelopeJson,
    generated_at: generatedAt,
    expires_at: expiresAt,
  };

  // Validate with the exact same gate the MCP server uses before serving, so
  // outbound-blocked titles or malformed summaries fail loudly at refresh time.
  if (!checkStoredCatalog(stored, opts.childId)) {
    throw new Error(
      `Refused catalog for ${opts.childId}: failed outbound safety or contract validation`,
    );
  }

  // Serialize SQLite publication and --out rename under the destination lock so
  // concurrent refreshes cannot invert SQLite vs published file state.
  const publish = (): void => {
    if (opts.store) {
      const applied = opts.store.putCatalog(stored);
      if (!applied) {
        throw new Error(
          `Refused stale or conflicting catalog write for ${opts.childId}: a newer or differing catalog version is already stored`,
        );
      }
    }
    if (opts.outPath) {
      writeAtomicPrivateFile(opts.outPath, `${JSON.stringify(envelope, null, 2)}\n`);
    }
  };
  if (opts.outPath) {
    withOutPublishLock(opts.outPath, publish);
  } else {
    publish();
  }

  return {
    catalog_version: catalogVersion,
    child_id: opts.childId,
    age_band: opts.ageBand,
    video_count: videos.length,
    key_id: opts.keyPair.keyId,
    public_key_b64url: opts.keyPair.publicKeyB64Url,
    summary,
    envelope,
    ...(opts.outPath ? { out_path: opts.outPath } : {}),
  };
}
