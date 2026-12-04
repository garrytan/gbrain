import type { BrainEngine } from '../engine.ts';
import type { Page } from '../types.ts';
import type { RawImportDecision, RawImportInput } from './source-raw-provenance.ts';
import { digest } from './digest.ts';
import { parseGoogleSourceConfig } from '../google/source-config.ts';
import { isValidRepoName } from '../github-source-config.ts';
import { googleNativeResource, githubNativeResource } from './native-raw-proof.ts';

export interface NativeRawProof { version: 1; resource: string; rawSha256: string; contentScheme: 'native-source-content-v1'; contentSha256: string; upstreamRevision?: string }
export const NATIVE_BASELINE_OP = 'native-raw-baseline';
export interface NativeBaselineHeader {
  census_ready?: boolean; census_binding_held?: number; proof_chain?: string; completion_sha256?: string;
  version: 1; source_id: string; incarnation: string; capture_id: string; config_digest: string;
  total: number; scanned: number; anchored: number; held: number; after_page_id: number;
  started_at: string; completed_at?: string; retry_at?: string; attempts: number; blocked?: string;
}
export interface NativeBaselineAnchor {
  version: 1; source_id: string; incarnation: string; capture_id: string; page_id: number;
  slug: string; origin: string | null; resource: string; canonical_hash: string;
  canonical_revision: string; proof: NativeRawProof; captured_at: string;
  original_native_origin?: string | null; stopped_canonical_sha256?: string;
}
export interface FrozenNativePage {
  page_id: number; slug: string; origin: string | null;
  native_resource?: string | null; native_origin?: string | null; canonical_sha256?: string;
}
export interface NativeSource { id: string; incarnation: string; local_path: string | null; config: Record<string, unknown>; archived: boolean }

/** Existing stored bindings only. Never infer a legacy identity from new Markdown. */
export function nativeResourceBinding(source: Pick<NativeSource, 'config' | 'local_path'>, page: Pick<Page, 'frontmatter' | 'source_path'>): string | null {
  const fm = page.frontmatter;
  if (source.config.kind === 'google') {
    const cfg = parseGoogleSourceConfig(source.config, source.local_path ?? '');
    if (typeof fm.account === 'string' && fm.account.toLowerCase() !== cfg.account.toLowerCase()) return null;
    if (cfg.services.includes('gmail') && typeof fm.account === 'string' && fm.account.toLowerCase() === cfg.account.toLowerCase() && typeof fm.thread_id === 'string' && /^[A-Za-z0-9]{1,128}$/.test(fm.thread_id)) {
      return googleNativeResource(cfg.account, 'gmail', fm.thread_id);
    }
    if (cfg.services.includes('calendar') && typeof fm.account === 'string' && fm.account.toLowerCase() === cfg.account.toLowerCase() && typeof fm.event_id === 'string' && /^[A-Za-z0-9_-]{1,1024}$/.test(fm.event_id)) {
      return googleNativeResource(cfg.account, 'calendar', fm.event_id, cfg.calendarId);
    }
    if (cfg.services.includes('contacts') && typeof fm.google_contact_id === 'string' && /^people\/[A-Za-z0-9_-]{1,128}$/.test(fm.google_contact_id)) {
      return googleNativeResource(cfg.account, 'contacts', fm.google_contact_id);
    }
  } else if (source.config.kind === 'github' && typeof fm.repo === 'string' && isValidRepoName(fm.repo)) {
    if (fm.kind === 'repo') return githubNativeResource(fm.repo, 'repo');
    const number = Number(fm.number);
    if (Number.isSafeInteger(number) && number > 0 && (fm.kind === 'issue' || fm.kind === 'pr')) return githubNativeResource(fm.repo, fm.kind, number);
  }
  return null;
}
/** Old-page identity comes only from the immutable stopped record. Current
 * metadata may confirm that binding but can never invent or replace it. */
export function frozenNativeResourceBinding(source: NativeSource, old: FrozenNativePage, page: Page | null): string | null {
  if (!page || page.id !== old.page_id || page.slug !== old.slug || page.source_path !== old.origin ||
      page.deleted_at || typeof old.native_resource !== 'string' || !old.native_resource ||
      old.native_origin === undefined || (page.source_uri ?? null) !== old.native_origin) return null;
  return nativeResourceBinding(source, page) === old.native_resource ? old.native_resource : null;
}
export async function nativeBaselineHeader(engine: BrainEngine, sourceId: string, incarnation: string): Promise<NativeBaselineHeader | null> {
  const [row] = await engine.executeRaw<{ record: NativeBaselineHeader }>('SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op=$1 AND fingerprint=$2',
    [NATIVE_BASELINE_OP, `${sourceId}:${incarnation}`]);
  return row?.record ?? null;
}
export async function nativeAnchorForResource(engine: BrainEngine, sourceId: string, incarnation: string, resource: string): Promise<NativeBaselineAnchor | null> {
  const [row] = await engine.executeRaw<{ record: NativeBaselineAnchor }>('SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op=$1 AND fingerprint=$2',
    [`${NATIVE_BASELINE_OP}-resource`, `${sourceId}:${incarnation}:${digest(resource)}`]);
  return row?.record ?? null;
}
/** Before background capture starts, prove newness from the complete local stopped
 * census only. Unknown/missing old bindings fail closed; no provider reads run. */
async function newResourceOutsideStoppedCensus(engine: BrainEngine, source: NativeSource, resource: string, total: number): Promise<boolean> {
  let after = 0, seen = 0;
  for (;;) {
    const rows = await engine.executeRaw<{ old: FrozenNativePage; page: Page | null }>(
      `SELECT c.completed_keys->0 AS old,to_jsonb(p) AS page FROM op_checkpoints c
       LEFT JOIN pages p ON p.id=(c.completed_keys->0->>'page_id')::bigint AND p.source_id=$1
       WHERE c.op='incremental-embedding-baseline-page' AND c.fingerprint LIKE $2
       AND (c.completed_keys->0->>'page_id')::bigint>$3 ORDER BY (c.completed_keys->0->>'page_id')::bigint LIMIT 100`,
      [source.id, `${source.id}:${source.incarnation}:%`, after]);
    if (!rows.length) return seen === total;
    for (const row of rows) {
      const page = row.page;
      const binding = frozenNativeResourceBinding(source, row.old, page);
      if (!binding || binding === resource) return false;
      seen++; after = row.old.page_id;
    }
  }
}
export async function classifyNativeRawImport(engine: BrainEngine, input: RawImportInput): Promise<RawImportDecision | null> {
  const proof = input.nativeRawProof;
  if (!proof) return null;
  const held = (reason: 'unknown_legacy_origin' | 'origin_mismatch' | 'missing_source_baseline' | 'same_raw_bytes', prior: string | null = null): RawImportDecision => ({ status: 'held', reason, prior });
  if (proof.version !== 1 || !proof.resource || !/^[a-f0-9]{64}$/.test(proof.rawSha256) ||
      proof.contentScheme !== 'native-source-content-v1' || !/^[a-f0-9]{64}$/.test(proof.contentSha256)) return held('unknown_legacy_origin');
  const [source] = await engine.executeRaw<NativeSource>('SELECT id,incarnation,local_path,config,archived FROM sources WHERE id=$1', [input.sourceId]);
  if (!source || source.archived || source.incarnation !== input.incarnation) return held('origin_mismatch');
  const header = await nativeBaselineHeader(engine, source.id, source.incarnation);
  const [stopped] = await engine.executeRaw<{ record: { capture_id: string; pages: number } }>('SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op=$1 AND fingerprint=$2',
    ['incremental-embedding-baseline', `${source.id}:${source.incarnation}`]);
  if (!stopped) return held('missing_source_baseline');
  if (header && (header.config_digest !== digest(source.config) || header.capture_id !== stopped.record.capture_id)) return held('missing_source_baseline');
  const anchor = await nativeAnchorForResource(engine, source.id, source.incarnation, proof.resource);
  if (!input.page) {
    // The immutable stopped census, not partial provider enumeration, proves newness.
    const [known] = await engine.executeRaw('SELECT 1 FROM op_checkpoints WHERE op=$1 AND fingerprint=$2',
      [`${NATIVE_BASELINE_OP}-known`, `${source.id}:${source.incarnation}:${digest(proof.resource)}`]);
    if (known || anchor || (!header?.census_ready && !await newResourceOutsideStoppedCensus(engine, source, proof.resource, stopped.record.pages))) return held('missing_source_baseline');
    return { status: 'allowed', reason: 'new_file', prior: null };
  }
  const [oldPage] = await engine.executeRaw<{ record: FrozenNativePage }>('SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op=$1 AND fingerprint=$2',
    ['incremental-embedding-baseline-page', `${source.id}:${source.incarnation}:${input.page.id}`]);
  if (oldPage && !header?.completed_at) return held('missing_source_baseline');
  if (oldPage && (frozenNativeResourceBinding(source, oldPage.record, input.page) !== proof.resource ||
      anchor?.original_native_origin !== oldPage.record.native_origin ||
      anchor?.stopped_canonical_sha256 !== oldPage.record.canonical_sha256)) return held('origin_mismatch');
  const page = input.page;
  if (!anchor || anchor.capture_id !== stopped.record.capture_id || page.source_id !== source.id || page.id !== anchor.page_id || page.slug !== anchor.slug ||
      anchor.origin !== page.source_path || page.source_path !== input.origin || nativeResourceBinding(source, page) !== proof.resource ||
      page.content_hash !== anchor.canonical_hash || page.knowledge_revision !== anchor.canonical_revision) return held('origin_mismatch');
  if (anchor.proof.contentScheme !== proof.contentScheme || !/^[a-f0-9]{64}$/.test(anchor.proof.contentSha256)) return held('unknown_legacy_origin');
  return proof.rawSha256 === anchor.proof.rawSha256 || proof.contentSha256 === anchor.proof.contentSha256
    ? held('same_raw_bytes', anchor.proof.rawSha256) : { status: 'allowed', reason: 'raw_delta', prior: anchor.proof.rawSha256 };
}
/** Runs only in the same guarded transaction as genuine canonical publication. */
export async function recordNativeRawImport(tx: BrainEngine, input: RawImportInput, page: Page): Promise<void> {
  const [source] = await tx.executeRaw<NativeSource>('SELECT id,incarnation,local_path,config,archived FROM sources WHERE id=$1', [input.sourceId]);
  if (!source || source.archived || source.incarnation !== input.incarnation || !input.nativeRawProof || page.source_id !== input.sourceId ||
      nativeResourceBinding(source, page) !== input.nativeRawProof.resource) {
    throw new Error('Native publication lost its original provider resource binding.');
  }
  const header = await nativeBaselineHeader(tx, input.sourceId, input.incarnation);
  const [stopped] = await tx.executeRaw<{ record: { capture_id: string } }>('SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op=$1 AND fingerprint=$2',
    ['incremental-embedding-baseline', `${input.sourceId}:${input.incarnation}`]);
  if (!stopped || header && header.capture_id !== stopped.record.capture_id) throw new Error('Native publication lost its stopped source baseline.');
  const [oldPage] = await tx.executeRaw<{ record: FrozenNativePage }>('SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op=$1 AND fingerprint=$2',
    ['incremental-embedding-baseline-page', `${input.sourceId}:${input.incarnation}:${page.id}`]);
  if (oldPage && frozenNativeResourceBinding(source, oldPage.record, page) !== input.nativeRawProof.resource) throw new Error('Native publication lost its frozen old resource identity.');
  const record: NativeBaselineAnchor = { version: 1, source_id: input.sourceId, incarnation: input.incarnation, capture_id: stopped.record.capture_id,
    page_id: page.id, slug: page.slug, origin: page.source_path ?? null, resource: input.nativeRawProof.resource, canonical_hash: page.content_hash!,
    canonical_revision: page.knowledge_revision!, proof: input.nativeRawProof, captured_at: new Date().toISOString(),
    ...(oldPage ? { original_native_origin: oldPage.record.native_origin, stopped_canonical_sha256: oldPage.record.canonical_sha256 } : {}) };
  await tx.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES($1,$2,$3::text::jsonb)
    ON CONFLICT(op,fingerprint) DO UPDATE SET completed_keys=EXCLUDED.completed_keys,updated_at=now()`,
    [`${NATIVE_BASELINE_OP}-resource`, `${input.sourceId}:${input.incarnation}:${digest(record.resource)}`, JSON.stringify([record])]);
}

/** Metadata/revision-only response changes advance raw truth without canonical work. */
export async function observeNativeRawImport(engine: BrainEngine, input: RawImportInput): Promise<boolean> {
  if (!input.page || !input.nativeRawProof) return false;
  return engine.transaction(async tx => {
    await tx.lockPageKeys([{ sourceId: input.sourceId, slug: input.page!.slug }]);
    const live = await tx.readPageSnapshot(input.page!.slug, { sourceId: input.sourceId, includeDeleted: true });
    if (!live || live.sourceIncarnation !== input.incarnation || live.page.id !== input.page!.id || live.revision !== input.page!.knowledge_revision) return false;
    const decision = await classifyNativeRawImport(tx, { ...input, page: live.page });
    if (decision?.status !== 'held' || decision.reason !== 'same_raw_bytes') return false;
    if (decision.prior !== input.nativeRawProof!.rawSha256) await recordNativeRawImport(tx, input, live.page);
    return true;
  });
}
