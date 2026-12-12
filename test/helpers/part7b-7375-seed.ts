/**
 * Fixtures for the group r parity cases whose writers the Rust engine does not serve through BrainEngine yet (the fact, take and page
 * purge tombstones, the belief events and page lifetimes, terminal compaction): a SQL arm runs the engine member or its statement, the
 * Rust arm the store's own native of the same name. Fixtures only; every observation in a case goes through the public member.
 */
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { WriteRequest } from '../../src/core/persistence/model.ts';
import type { BeliefEventInsertRow } from '../../src/core/engine-sql/belief-ledger.ts';
import type { ParityBackend } from '../engine-parity/harness.ts';
import { COVERAGE_KEY } from '../../src/core/belief/keys.ts';

const brainOf = (engine: BrainEngine) => (engine as unknown as RustEngine).openStore('part7b-7375-r fixture').brain;

export async function seedFactPurge(e: BrainEngine, b: ParityBackend, row: { sourceId: string; visibility: string; subject: string; factHash: string; requestId: string | null; actor: string | null; reason: string | null }): Promise<void> {
  const stored = b === 'rust' ? await brainOf(e).insertFactPurge(row) : await e.insertFactPurge(row);
  if (stored !== true) throw new Error('the fact purge fixture was not stored');
}

export async function seedTakePurge(e: BrainEngine, b: ParityBackend, row: { sourceId: string; subject: string; claimHash: string; requestId: string | null }): Promise<void> {
  const stored = b === 'rust' ? await brainOf(e).insertTakePurge(row) : await e.insertTakePurge(row);
  if (stored !== true) throw new Error('the take purge fixture was not stored');
}

export async function seedPagePurge(e: BrainEngine, b: ParityBackend, row: { sourceId: string; contentHashes: string[]; slug: string; requestId: string | null }): Promise<void> {
  if (b === 'rust') await brainOf(e).upsertPagePurges(row); else await e.upsertPagePurges(row);
}

/** A terminal request's intent compacted away, as the consumer leaves a finished one (`compacted`, intent null). */
export async function compactRequest(e: BrainEngine, b: ParityBackend, row: WriteRequest): Promise<void> {
  const compaction = { id: row.id, left: 100, reservation: 4096, counterKeys: ['principal:local_cli:part7b-r-writer', 'brain'] };
  const out = b === 'rust' ? await brainOf(e).compactTerminalIntent(compaction) : await e.compactTerminalIntent(compaction);
  if (!out) throw new Error('the request to compact was not found');
}

export interface SeededEvent { eventType: string; subjectKind: string; subjectKey: string; slug?: string; pageLifetime?: string | null; claimFp?: string | null; cause?: unknown; ord?: number }

/** One belief event of the source's current incarnation, `publication_id` a fresh uuid. */
export async function seedBeliefEvent(e: BrainEngine, b: ParityBackend, sourceId: string, ev: SeededEvent): Promise<void> {
  const incarnation = b === 'rust' ? (await brainOf(e).readSourceState(sourceId)).incarnation : (await e.readSourceMembership(sourceId))!.incarnation;
  const row: BeliefEventInsertRow = {
    event_key: randomUUID().replaceAll('-', ''), source_id: sourceId, source_incarnation: incarnation, page_lifetime: ev.pageLifetime ?? null, slug: ev.slug ?? '',
    subject_kind: ev.subjectKind, subject_key: ev.subjectKey, event_type: ev.eventType, origin: 'live', trust_tier: 'operator_curated', writer_tier: null,
    tier_basis: 'row', visibility: 'world', publication_id: randomUUID(), ord: ev.ord ?? 0, source_time: null, valid_from: null, valid_until: null,
    value: '{}', value_hash: null, prior_hash: null, state_hash: 'fixture', cause: JSON.stringify(ev.cause ?? {}), claim_fp: ev.claimFp ?? null, purged: false, redacted_fields: null,
  };
  const inserted = b === 'rust' ? await brainOf(e).insertBeliefEvents([row]) : await e.insertBeliefEvents([row]);
  if (inserted !== 1) throw new Error('the belief event fixture was not stored');
}

export const coverageRestored = (cause: unknown): SeededEvent => ({ eventType: 'coverage.restored', subjectKind: 'coverage', subjectKey: COVERAGE_KEY, cause });

/** Mints an open page lifetime for a page the source holds. */
export async function seedPageLifetime(e: BrainEngine, b: ParityBackend, sourceId: string, slug: string, pageId: number): Promise<string> {
  const lifetime = randomUUID();
  if (b === 'rust') {
    const incarnation = (await brainOf(e).readSourceState(sourceId)).incarnation;
    await brainOf(e).mintBeliefLifetime({ lifetime, sourceId, incarnation, slug, pageId });
  } else {
    const incarnation = (await e.readSourceMembership(sourceId))!.incarnation;
    await e.executeRaw('INSERT INTO belief_page_lifetimes (page_lifetime, source_id, source_incarnation, slug, page_id) VALUES ($1::uuid, $2, $3::uuid, $4, $5)', [lifetime, sourceId, incarnation, slug, pageId]);
  }
  return lifetime;
}

/** Collapses a tombstone's `purged_at::text` to its shape: the instant itself differs on every engine and every run. */
export const stampShape = (at: string): string => (/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d+)?\+00$/.test(at) ? 'timestamp' : `unexpected:${at}`);
