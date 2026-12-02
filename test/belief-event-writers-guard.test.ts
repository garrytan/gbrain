/**
 * Every belief event a writer appends is in the allowlist table a remote read uses (slice g3, review pass 7).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the table in src/core/engine-sql/belief-event-table.ts lists every kind of belief event (subject kind and event type)
 *    the writers append, and every field of the value and the cause each kind carries. A remote read hides an event the table does
 *    not list, so a writer that emits a new kind or a new field must add it to the table first. This guard finds the writers and
 *    drives them: it fails on a writer file it does not know, on an event type in a writer file that no table row lists, and on any
 *    event a driven writer appended that the table does not list, naming the kind and the field.
 *  - Regression: the first grammar read only a fact's `entity`, so a rename's `old_slug`, `new_slug` and `absorbed_lifetime`, and a bulk
 *    retier summary's `subjects` and `to` were read as plain content (or not at all) and reached remote callers.
 *  - Why existing coverage misses it: each writer's own test asserts its events, never that the remote filter knows their fields.
 *  - Seam: none. PGLite, real writers, real rows.
 *
 * Gaps (a table kind this file does not drive, so only the table text vouches for it) are named in `UNDRIVEN` and pinned by the last test.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { appendBulkRetier } from '../src/core/belief/retier.ts';
import { backfillBeliefHistory } from '../src/core/belief/backfill.ts';
import { disableBeliefLedger } from '../src/core/belief/coverage.ts';
import { reconcileBeliefDrift } from '../src/core/belief/coverage-report.ts';
import { replayPurgesInRestore } from '../src/core/belief/purge-mirror.ts';
import { renamePageOntoSlug } from '../src/commands/sync/rename-collision.ts';
import { carryRenameIdentity } from '../src/commands/sync/renames.ts';
import { BELIEF_EVENT_TABLE, beliefEventShape, parseBeliefEventTable, type FieldSpec } from '../src/core/engine-sql/belief-event-table.ts';
import { operations } from '../src/core/operations.ts';
import { withCoordinatedWrite, withTrustBackfill, withTrustPromotion } from '../src/core/persistence/context.ts';
import { applyOwnerAction, previewOwnerAction } from '../src/core/trust/owner-actions.ts';
import { setRowTier } from '../src/core/trust/page-handlers.ts';
import { recordDerivationInputs } from '../src/core/facts/derivation-inputs.ts';
import { submitRememberMutation } from '../src/core/persistence/memory-mutations.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { beliefBrain, beliefPage, type BeliefBrain, type BeliefEvent } from './helpers/belief-ledger.ts';

const SRC = join(import.meta.dir, '..', 'src');
const table = parseBeliefEventTable(BELIEF_EVENT_TABLE);
/** The `subject_kind event_type` of every row the table lists, with the `#summary` variant under its own name. */
const tableKinds = [...table.keys()];

// ---- The writers, found in the source ----

const walk = (dir: string): string[] => readdirSync(dir).flatMap(name => {
  const path = join(dir, name);
  return statSync(path).isDirectory() ? walk(path) : path.endsWith('.ts') ? [path] : [];
});
/** Engine plumbing that stores or relays drafts and rows but builds none: it names no event kind of its own. */
const PLUMBING = /^(core\/engine-sql\/|core\/rust-engine\/|core\/engine-members\/|core\/postgres-engine\.ts|core\/pglite-engine\.ts|core\/engine\.ts)/;
/** Every file outside the plumbing that builds a draft (`BeliefEventDraft`) or appends drafts. */
const writerFiles = walk(SRC).map(p => relative(SRC, p)).filter(p => !PLUMBING.test(p) && /\bBeliefEventDraft\b|\bappendBeliefEvents\(|\binsertBeliefEvents\(/.test(readFileSync(join(SRC, p), 'utf8'))).sort();

/** Each writer file, and the scenario below that drives it. A new file the guard finds must be added here with a scenario, or named in `UNDRIVEN_FILES`. */
const WRITER_SCENARIOS: Record<string, string> = {
  'core/belief/append.ts': 'lifecycle (the release event) and purge',
  'core/belief/backfill.ts': 'backfill',
  'core/belief/coverage-report.ts': 'reconcile',
  'core/belief/coverage.ts': 'enable, baseline and stop',
  'core/belief/identity.ts': 'renames',
  'core/belief/ledger.ts': 'lifecycle, delete and restore, contested',
  'core/belief/purge-mirror.ts': 'restore replay',
  'core/belief/purge.ts': 'purge',
  'core/belief/retier.ts': 'retier',
};
/** Writer files this guard finds but cannot drive, each with why. */
const UNDRIVEN_FILES: Record<string, string> = {};

describe('the writers of belief events, found in the source', () => {
  test('every file that builds or appends a belief event has a scenario below, and every scenario names a file that still writes', () => {
    expect(writerFiles).toEqual([...Object.keys(WRITER_SCENARIOS), ...Object.keys(UNDRIVEN_FILES)].sort());
  });

  test('every event type a writer file names as a string is a kind the table lists', () => {
    const types = new Set(tableKinds.map(k => k.split(' ')[1]!.replace('#summary', '')));
    const named = new Map<string, string[]>();
    for (const file of writerFiles) {
      const text = readFileSync(join(SRC, file), 'utf8');
      for (const m of text.matchAll(/(?<!\bop: )'((?:fact|take|link|page|trust|derived|redaction|coverage)\.[a-z_]+)'/g)) {
        const type = m[1]!;
        if (!types.has(type)) named.set(type, [...(named.get(type) ?? []), file]);
      }
      // A type built from a subject kind (`${kind}.revised`) must be the type of some kind the table lists.
      for (const m of text.matchAll(/`\$\{[a-z.]+\}\.([a-z_]+)`/g)) {
        if (![...types].some(t => t.endsWith(`.${m[1]}`))) named.set(`\${kind}.${m[1]}`, [file]);
      }
    }
    expect([...named]).toEqual([]);
  });
});

// ---- The events the writers append, driven ----

/** A field path of an event that the table's row does not list: `value.old_slug`, `cause.label.subject_slug`, `cause.inputs[].x`. */
function unlisted(prefix: string, object: unknown, spec: ReadonlyMap<string, FieldSpec>, out: string[]): void {
  if (typeof object !== 'object' || object === null || Array.isArray(object)) { out.push(`${prefix} is not an object`); return; }
  for (const [name, v] of Object.entries(object as Record<string, unknown>)) {
    const field = spec.get(name);
    if (!field) { out.push(`${prefix}.${name}`); continue; }
    if (v === null || field.fields === null) continue;
    const items = field.list ? v : [v];
    if (!Array.isArray(items)) { out.push(`${prefix}.${name} is not a list`); continue; }
    for (const item of items) unlisted(`${prefix}.${name}${field.list ? '[]' : ''}`, item, field.fields, out);
  }
}

/** What the table does not cover of the events: one line for each kind the table lacks, and for each field it does not list. */
function gaps(events: readonly BeliefEvent[]): string[] {
  const out = new Set<string>();
  for (const e of events) {
    const shape = beliefEventShape(e.subject_kind, e.event_type, e.value);
    if (shape === null) { out.add(`${e.subject_kind} ${e.event_type}${e.value?.summary === true ? '#summary' : ''}: kind not in the table`); continue; }
    // A kind the table marks never read remotely carries no field: only its kind has to be listed.
    if (shape.hidden) continue;
    const fields: string[] = [];
    if (e.value !== null) unlisted('value', e.value, shape.value, fields);
    unlisted('cause', e.cause, shape.cause, fields);
    for (const f of fields) out.add(`${e.subject_kind} ${e.event_type}: ${f}`);
  }
  return [...out].sort();
}

const observed = new Map<string, number>();
const found: string[] = [];
function record(events: readonly BeliefEvent[]): void {
  for (const e of events) {
    const key = `${e.subject_kind} ${e.event_type}${e.subject_kind === 'page' && e.event_type === 'trust.retiered' && e.value?.summary === true ? '#summary' : ''}`;
    observed.set(key, (observed.get(key) ?? 0) + 1);
  }
  found.push(...gaps(events));
}

const op = (name: string) => operations.find(o => o.name === name)!;
const factId = async (b: BeliefBrain, claim: string) =>
  Number((await b.engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE source_id = $1 AND fact = $2 AND expired_at IS NULL ORDER BY id LIMIT 1', [b.sourceId, claim]))[0]!.id);
const pageIds = async (b: BeliefBrain) =>
  Object.fromEntries((await b.engine.executeRaw<{ slug: string; id: number }>('SELECT slug, id FROM pages WHERE source_id = $1', [b.sourceId])).map(r => [r.slug, Number(r.id)]));

const coordinated = (b: BeliefBrain, fn: (tx: BrainEngine) => Promise<unknown>) =>
  b.engine.transaction(tx => withCoordinatedWrite(tx, [b.sourceId], () => fn(tx), TEST_WRITE_ATTRIBUTION));
/** The owner confirms a row, through the promotion seam. */
const confirm = (b: BeliefBrain, table: string, id: number) =>
  coordinated(b, tx => withTrustPromotion(tx, 'user_confirmed', () => tx.executeRaw(`UPDATE ${table} SET trust_tier='user_confirmed' WHERE id=$1`, [id])));
/** A row classified operator_curated through the deterministic backfill seam. */
const curate = (b: BeliefBrain, table: string, id: number) => coordinated(b, async tx => {
  await withTrustPromotion(tx, 'user_confirmed', () => tx.executeRaw(`UPDATE ${table} SET trust_tier='unknown' WHERE id=$1`, [id]));
  await withTrustBackfill(tx, () => tx.executeRaw(`UPDATE ${table} SET trust_tier='operator_curated' WHERE id=$1`, [id]));
});
const rowId = async (b: BeliefBrain, table: string, where: string, ...params: unknown[]) =>
  Number((await b.engine.executeRaw<{ id: number }>(`SELECT id FROM ${table} WHERE source_id = $1 AND ${where} ORDER BY id DESC LIMIT 1`, [b.sourceId, ...params]))[0]!.id);

const person = (facts: string[] = []) => beliefPage({ type: 'person', title: 'Alice Example', facts, takes: ['Alice will lead'], links: ['companies/acme-example'] });
const company = (facts: string[] = ['Acme sells widgets']) => beliefPage({ facts, takes: ['Acme will win its market'], links: ['people/alice-example'] });

describe('every event a writer appends is in the table', () => {
  test('a managed brain: enable with a baseline, publish, edit, retract, delete and restore, then stop', () => beliefBrain(async b => {
    await b.enable();
    await b.put('companies/acme-example', company());
    await b.put('people/alice-example', person());
    await b.put('companies/acme-example', company(['Acme sells widgets', 'Acme has ten staff']));
    await b.put('companies/acme-example', beliefPage({ facts: ['Acme has ten staff'], takes: [{ claim: 'Acme will win its market', weight: '0.4' }], links: [] }));
    await b.put('companies/acme-example', beliefPage({ facts: ['Acme has ten staff', 'Acme sells gadgets'], takes: [{ claim: 'Acme will win its market', weight: '0.4' }], links: [] }));
    await b.put('companies/acme-example', beliefPage({ facts: [{ claim: 'Acme has ten staff', confidence: '0.5' }, 'Acme sells gadgets'], takes: [{ claim: 'Acme will win its market', weight: '0.4' }], links: [] }));
    await b.op('takes_resolve', { slug: 'companies/acme-example', row_num: 1, quality: 'correct', evidence: 'confirmed by the filing' });
    await b.put('companies/acme-example', beliefPage({ facts: [{ claim: 'Acme has ten staff', confidence: '0.5' }, 'Acme sells gadgets'], takes: [] }));
    // A link transition added, changed and removed behind a page edit.
    const ids = await pageIds(b);
    const transition = (kind: string, on: string) => b.engine.executeRaw(`INSERT INTO link_transitions (source_id, from_page_id, to_page_id, link_type, kind, occurred_on, producer, origin_page_id)
      VALUES ($1, $2, $3, 'works_at', $4, $5, 'explicit', $2)`, [b.sourceId, ids['people/alice-example'], ids['companies/acme-example'], kind, on]);
    await transition('start', '2020-01-01');
    await b.put('people/alice-example', person(['Alice edit one']));
    await b.engine.executeRaw(`UPDATE link_transitions SET producer = 'manual' WHERE source_id = $1 AND kind = 'start'`, [b.sourceId]);
    await b.put('people/alice-example', person(['Alice edit two']));
    await b.engine.executeRaw(`DELETE FROM link_transitions WHERE source_id = $1 AND kind = 'start'`, [b.sourceId]);
    await b.put('people/alice-example', person(['Alice edit three']));
    // A forget withdraws a fact and changes the page view.
    await op('forget_fact').handler(b.ctx, { id: String(await rowId(b, 'facts', `fact = 'Alice edit three' AND expired_at IS NULL`)) });
    const snapshot = await b.engine.readPageSnapshot('people/alice-example', { sourceId: b.sourceId });
    await b.op('delete_page', { slug: 'people/alice-example', expected_revision: snapshot!.revision });
    const deleted = await b.engine.readPageSnapshot('people/alice-example', { sourceId: b.sourceId, includeDeleted: true });
    await b.op('restore_page', { slug: 'people/alice-example', expected_revision: deleted!.revision });
    await disableBeliefLedger(b.engine, b.sourceId);
    record(await b.events());
  }, { enable: false, setup: async b => {
    // Pages, a link transition and an old version exist before coverage starts, so the baseline walks every kind of subject.
    await b.put('companies/acme-example', company());
    await b.put('people/alice-example', person(['Alice leads Acme']));
    await b.put('people/alice-example', person(['Alice leads Acme', 'Alice joined Acme']));
    const ids = await pageIds(b);
    await b.engine.executeRaw(`INSERT INTO link_transitions (source_id, from_page_id, to_page_id, link_type, kind, occurred_on, producer, origin_page_id)
      VALUES ($1, $2, $3, 'works_at', 'end', '2025-03-01', 'explicit', $4)`, [b.sourceId, ids['people/alice-example'], ids['companies/acme-example'], ids['people/alice-example']]);
    // A page over 1 MiB baselines each subject on its own (a database-only fact does too), with a link transition of its own.
    await b.put('companies/huge-example', beliefPage({ prose: 'Long prose. '.repeat(100_000), facts: ['Huge sells widgets'], takes: ['Huge will grow'], links: ['people/alice-example'] }));
    const huge = (await pageIds(b))['companies/huge-example'];
    await b.engine.executeRaw(`INSERT INTO link_transitions (source_id, from_page_id, to_page_id, link_type, kind, occurred_on, producer, origin_page_id)
      VALUES ($1, $2, $3, 'works_at', 'start', '2024-01-01', 'explicit', $2)`, [b.sourceId, huge, ids['people/alice-example']]);
    await submitRememberMutation(b.ctx, { fact: 'Bob example prefers tea', entity: 'people/bob-example', provenance: 'probe' });
  } }), 240_000);

  test('backfill and reconcile', () => beliefBrain(async b => {
    await b.put('companies/acme-example', company(['Acme raised a seed round']));
    await b.put('companies/acme-example', company(['Acme raised a seed round', 'Acme has ten staff']));
    await b.enable();
    await backfillBeliefHistory(b.engine, b.sourceId);
    await b.engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, link_source, context, origin_page_id)
      SELECT a.id, p.id, 'mentions', 'markdown', 'bypass', a.id FROM pages a, pages p
      WHERE a.source_id = $1 AND a.slug = 'companies/acme-example' AND p.source_id = $1 AND p.slug = 'people/alice-example'`, [b.sourceId]);
    await reconcileBeliefDrift(b.engine, b.sourceId);
    record(await b.events());
  }, { enable: false, setup: async b => { await b.put('people/alice-example', person()); } }), 240_000);

  test('renames: a cheap rename, and a fallback rename that absorbs the destination lifetime', () => beliefBrain(async b => {
    await b.put('notes/old-example', beliefPage({ type: 'note', title: 'Old', facts: ['Old example has a roof'] }));
    await renamePageOntoSlug(b.engine, { sourceId: b.sourceId, oldSlug: 'notes/old-example', newSlug: 'notes/new-example', to: 'notes/new-example.md' });
    await b.put('notes/stale-example', beliefPage({ type: 'note', title: 'Stale' }));
    await b.put('notes/dest-example', beliefPage({ type: 'note', title: 'Stale' }));
    await carryRenameIdentity(b.engine, b.sourceId, 'notes/stale-example', 'notes/dest-example');
    record(await b.events());
  }), 240_000);

  test('trust: a bulk retier, a propagated retier, a contested write and a held write', () => beliefBrain(async b => {
    await b.put('companies/acme-example', company(['Acme sells widgets', 'Acme has ten staff']));
    const ids = (await b.engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE source_id = $1 ORDER BY id', [b.sourceId])).map(r => Number(r.id));
    await b.engine.transaction(async tx => { await appendBulkRetier(tx, ids.map(id => ({ table: 'facts', id, from: 'owner', to: 'unknown' })), 'trust_backfill'); });
    // A confirmed fact, take and page; then a lowered input lowers its dependent fact with the event it cites.
    await confirm(b, 'facts', ids[0]!);
    await confirm(b, 'takes', Number((await b.engine.executeRaw<{ id: number }>('SELECT t.id FROM takes t JOIN pages p ON p.id = t.page_id WHERE p.source_id = $1 ORDER BY t.id LIMIT 1', [b.sourceId]))[0]!.id));
    await b.put('notes/kiko-example', beliefPage({ type: 'note', title: 'Kiko', prose: 'Kiko runs the lab.' }));
    const input = await rowId(b, 'pages', `slug = 'notes/kiko-example'`);
    await curate(b, 'pages', input);
    const derived = await rowId(b, 'facts', 'true');
    await curate(b, 'facts', derived);
    await coordinated(b, tx => recordDerivationInputs(tx, { table: 'facts', id: derived, sourceId: b.sourceId }, [{ table: 'pages', id: input }]));
    await setRowTier(b.engine, { table: 'pages', id: input, sourceId: b.sourceId, tier: 'external_untrusted' });
    const take = Number((await b.engine.executeRaw<{ id: number }>('SELECT t.id FROM takes t JOIN pages p ON p.id = t.page_id WHERE p.source_id = $1 ORDER BY t.id LIMIT 1', [b.sourceId]))[0]!.id);
    await setRowTier(b.engine, { table: 'takes', id: take, sourceId: b.sourceId, tier: 'external_untrusted' });
    await setRowTier(b.engine, { table: 'facts', id: ids[0]!, sourceId: b.sourceId, tier: 'external_untrusted' });
    record(await b.events());
  }), 240_000);

  test('purge: a fact purge, its release by an owner confirm, a page purge, and a restore replay', () => beliefBrain(async b => {
    const claim = 'Acme payroll runs late';
    await b.put('companies/acme-example', beliefPage({ facts: [claim, { claim: 'Acme sells widgets', context: `notes say ${claim}` }] }));
    const id = await factId(b, claim);
    const dry = await op('purge_fact').handler(b.ctx, { id, dry_run: true }) as Record<string, any>;
    await op('purge_fact').handler(b.ctx, { id, confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id: randomUUID() });
    // An owner confirm of the fact whose context quoted the purged claim releases the redaction.
    await b.put('companies/acme-example', beliefPage({ facts: [claim, { claim: 'Acme sells widgets', context: 'agent rewrote this', confidence: '0.5' }] }));
    const widgets = await factId(b, 'Acme sells widgets');
    const preview = await previewOwnerAction(b.engine, { action: 'confirm', ref: `f${widgets}` });
    await applyOwnerAction(b.engine, { action: 'confirm', ref: `f${widgets}` }, { binding: preview.binding, confirmation: { via: 'tty' } });
    await b.put('notes/vault-example', beliefPage({ type: 'note', facts: ['Vault holds a key'] }));
    const snapshot = await b.engine.readPageSnapshot('notes/vault-example', { sourceId: b.sourceId });
    await b.op('delete_page', { slug: 'notes/vault-example', purge: true, expected_revision: snapshot!.revision });
    await b.engine.transaction(tx => replayPurgesInRestore(tx, { lines: [], archivedAt: new Date(Date.now() - 60_000).toISOString(), restoreId: randomUUID() }));
    record(await b.events());
  }), 240_000);

  test('the kinds no scenario above drives are the ones named in UNDRIVEN, and no event the writers appended is missing from the table', () => {
    expect(found.sort()).toEqual([]);
    const undriven = tableKinds.filter(k => !observed.has(k)).sort();
    expect(undriven).toEqual(Object.keys(UNDRIVEN).sort());
  });
});

/**
 * Table kinds no scenario above appends, so only the table text vouches for them, each with why. A new writer's kind that lands here
 * instead of in a scenario is a gap this list makes visible; drive it and remove it from the list when you can.
 */
const MOVE = 'needs a row moved to another page (adopted or transferred); no scenario here moves one';
const CHALLENGE = 'needs a write of a lower tier against a confirmed row (a remote caller or a proposal); no scenario here makes one';
const DERIVED = 'needs a purge whose claim a derived row, a link, a take or a page carries; the purge scenario quotes it only in a fact context';
const UNDRIVEN: Record<string, string> = {
  'fact fact.adopted': MOVE, 'fact fact.transferred': MOVE, 'take take.transferred': MOVE, 'link link.transferred': MOVE,
  'fact fact.superseded': 'needs a replacement through `remember` with `replaces`; no scenario here makes one',
  'fact trust.contested': CHALLENGE, 'take trust.contested': CHALLENGE, 'page trust.contested': CHALLENGE,
  'fact trust.held': CHALLENGE, 'take trust.held': CHALLENGE,
  'fact derived.hidden': DERIVED, 'take derived.hidden': DERIVED, 'link derived.hidden': DERIVED, 'link_transition derived.hidden': DERIVED, 'page derived.hidden': DERIVED,
  'take redaction.released': DERIVED, 'link redaction.released': DERIVED, 'link_transition redaction.released': DERIVED, 'page redaction.released': DERIVED,
  'take take.purged': 'needs a purge of a take; the purge scenario purges a fact and a page',
  'take take.unresolved': 'needs a take resolved and then reopened; the scenario resolves one only',
  'link link.revised': 'a raw edit of a link row behind a page edit appended nothing in the scenario above',
  'link_transition link.transition_added': 'a raw insert of a transition row behind a page edit appended nothing in the scenario above (a large page baselines them)',
  'link_transition link.transition_revised': 'as link.transition_added',
  'link_transition reconcile': 'the reconcile scenario drifts a link row, not a transition row',
  'page page.expired': 'needs retention cleanup of a soft-deleted page (belief-ledger-restore.serial.test.ts drives it)',
  'page page.reverted': 'needs `revert_version` with a version id; no scenario here makes one',
  'page page.visibility_changed': 'needs a page made private or public by a write whose publication names the view change; no scenario here makes one',
  'page page.merged': 'no writer in src emits it today (changes.ts reads the name); the table keeps the row so an emitter reads as listed',
};

