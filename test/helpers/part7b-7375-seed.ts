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

const SEED_ID = 'part7b-7375-r partial attribution';
const PARTIAL_PRINCIPAL = 'part7b-r-importer';

/** The Rust arm's database import (its one door for a row a writer would not produce), with the fingerprint context a facts import needs. */
async function importRow(e: BrainEngine, relation: 'facts' | 'pages' | 'trust_proposals', row: Record<string, string>): Promise<void> {
  const store = brainOf(e);
  await store.configureSeedFingerprintContext(SEED_ID, 'en-us-v1');
  await store.importRelation(SEED_ID, relation, [row]);
}

/**
 * A fact no request has stamped, as the text of its id. `id` moves it to a chosen id (an id past 2^53 cannot come from a sequence);
 * `partial` gives it only a write principal id, with no request id and no principal kind, as a database import leaves one. A writer
 * cannot produce either, so the SQL arms update the row and the Rust arm imports it.
 */
export async function seedFact(e: BrainEngine, b: ParityBackend, spec: { sourceId: string; text: string; id?: string; partial?: boolean; context?: string }): Promise<string> {
  if (b === 'rust') {
    const id = spec.id ?? '900000001';
    await importRow(e, 'facts', { id, source_id: spec.sourceId, fact: spec.text, source: 'fixture', visibility: 'world', entity_slug: 'people/x', created_at: '2026-01-01 00:00:00+00', ...(spec.context === undefined ? {} : { context: spec.context }), ...(spec.partial ? { write_principal_id: PARTIAL_PRINCIPAL } : {}) });
    return id;
  }
  const made = (await e.insertFact({ fact: spec.text, source: 'fixture', visibility: 'world', entity_slug: 'people/x', ...(spec.context === undefined ? {} : { context: spec.context }) }, { source_id: spec.sourceId })).id;
  if (spec.id !== undefined) await e.executeRaw('UPDATE facts SET id = $2::bigint WHERE id = $1', [made, spec.id]);
  if (spec.partial) await e.executeRaw('UPDATE facts SET write_principal_id = $2 WHERE id = $1::bigint', [spec.id ?? made, PARTIAL_PRINCIPAL]);
  return spec.id ?? String(made);
}

/** A page whose revision attribution holds only a principal id, as a database import leaves one: updated on the SQL arms, imported on the Rust arm. */
export async function seedPartialPage(e: BrainEngine, b: ParityBackend, spec: { sourceId: string; slug: string; title: string }): Promise<void> {
  if (b === 'rust') {
    await importRow(e, 'pages', { id: '900000002', source_id: spec.sourceId, slug: spec.slug, type: 'note', title: spec.title, knowledge_revision: randomUUID(),
      created_at: '2026-01-01 00:00:00+00', updated_at: '2026-01-01 00:00:00+00', revision_principal_id: PARTIAL_PRINCIPAL });
    return;
  }
  await e.putPage(spec.slug, { type: 'note', title: spec.title, compiled_truth: 'body', timeline: '' }, { sourceId: spec.sourceId });
  await e.executeRaw('UPDATE pages SET revision_principal_id = $3 WHERE source_id = $1 AND slug = $2', [spec.sourceId, spec.slug, PARTIAL_PRINCIPAL]);
}

/**
 * A page with a pending proposal to forget it, the proposal moved to a chosen id (an id past 2^53 cannot come from a sequence), as the
 * text of its id; resolves the page's `knowledge_revision`. The SQL arms write both through the engine and update the proposal row;
 * the Rust arm imports both rows, the page first (an import needs a new store, and the proposal writer is not a BrainEngine member there yet).
 */
export async function seedProposalOnPage(e: BrainEngine, b: ParityBackend, spec: { sourceId: string; slug: string; title: string; id: string }): Promise<string> {
  if (b === 'rust') {
    const at = '2026-01-01 00:00:00+00';
    const pageId = '900000003';
    const revision = randomUUID();
    await importRow(e, 'pages', { id: pageId, source_id: spec.sourceId, slug: spec.slug, type: 'note', title: spec.title, knowledge_revision: revision, created_at: at, updated_at: at });
    await importRow(e, 'trust_proposals', { id: spec.id, action: 'forget', source_id: spec.sourceId, target_table: 'pages', target_id: pageId,
      before_state: '{}', after_state: '{}', proposer: 'parity', status: 'pending', created_at: at, updated_at: at });
    return revision;
  }
  const page = await e.putPage(spec.slug, { type: 'note', title: spec.title, compiled_truth: 'body', timeline: '' }, { sourceId: spec.sourceId });
  const made = await e.insertTrustProposal({ action: 'forget', sourceId: spec.sourceId, target: { table: 'pages', id: Number(page.id) }, before: {}, proposer: 'parity' });
  await e.executeRaw('UPDATE trust_proposals SET id = $2::bigint WHERE id = $1', [made.id, spec.id]);
  return page.knowledge_revision as string;
}
