/**
 * Receipt coverage (wave 9 follow-ups, Decision 10): every coordinated write
 * site, each with the guarded tables it changes and whether its rows commit
 * with a receipt.
 *
 * Protects: on a managed brain, facts and takes change only inside the
 * coordinator's publication of an admitted request (a receipt in the same
 * transaction). Fails when a new `withCoordinatedWrite` site appears without
 * an entry here, when a listed site disappears or moves, or when an entry
 * writing facts or takes is not receipted (the one listed exception names
 * its TODO). The pages, timeline and alias writers are listed with their
 * TODO: they still commit as coordinated maintenance without a request.
 * Runtime enforcement lives in the managed-connector contract harness
 * (test/helpers/managed-connector-job-contract.ts); production fail-closed
 * enforcement is a TODO.
 */
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

type GuardedTable = 'pages' | 'tags' | 'slug_aliases' | 'page_aliases' | 'facts' | 'takes' | 'timeline_entries' | 'sources';
type Coverage =
  /** Runs inside the coordinator's publication of an admitted request (or a topology receipt). */
  | { sites: number; receipted: string }
  /** Commits coordinated maintenance without a request; `todo` names the follow-up. */
  | { sites: number; tables: GuardedTable[]; todo: string }
  /** Changes no knowledge rows of a guarded table (unguarded tables, physical columns, the source freshness stamp). */
  | { sites: number; tables: GuardedTable[]; other: string };

const RECEIPT_COVERAGE: Record<string, Coverage> = {
  'src/core/persistence/coordinator.ts': { sites: 2, receipted: 'the publication of an admitted request: every maintenance intent and forget/forget_fact (one door commit across every page carrying the fact; conversation facts, fence reconcile, deleted-page expiry, takes reextract, take reprojection) applies here; a writeback import\'s folded pass stamp (afterEffects, #6712 PR 4b) runs inside that same receipted publication' },
  'src/core/persistence/page-move.ts': { sites: 1, receipted: 'the publication of an admitted page move request, over both sources: the page, its facts, takes and timeline go to the target source in the transaction that records the receipt' },
  'src/core/persistence/kept-orders.ts': { sites: 1, receipted: 'an admitted delete_page purge whose page a cleanup erased first: hiding what was made from that page commits ahead of the request\'s terminal receipt under the same request_id, and a rerun resumes it' },
  'src/core/persistence/group-publish.ts': { sites: 1, receipted: 'the grouped publication of admitted requests; each member is the attributed actor' },
  'src/core/repair/segmented-mirror.ts': { sites: 1, receipted: 'repair segmented-mirror: admitWriteInTransaction admits each page\'s repair request and completeWrite records its terminal receipt in the same transaction' },
  'src/core/facts/purge.ts': { sites: 1, receipted: 'purge_fact: admitWriteInTransaction admits the request and completeWrite records its terminal receipt in the same transaction' },
  'src/core/facts/owner-correction-write.ts': { sites: 1, receipted: 'the owner\'s confirmed scoped correction and its undo: admitWriteInTransaction admits the request and completeWrite records its terminal receipt in the same transaction' },
  'src/core/shared-skills/publication.ts': { sites: 1, receipted: 'shared-skill revision pruning inside an admitted skill publication' },
  'src/core/persistence/source-lifecycle.ts': { sites: 2, receipted: 'source add/claim/remove under a persistence_topology_changes receipt; the remove/purge page batches (#7702/#8905) commit ahead of it under the same request_id, which a rerun resumes and the final transaction receipts' },
  'src/core/persistence/topology-recovery.ts': { sites: 1, receipted: 'topology recovery under its persistence_topology_changes receipt' },
  'src/core/page-state/materialize.ts': { sites: 1, tables: ['pages'], todo: 'TODO(receipts): derived page materialization should publish as a maintenance intent' },
  'src/core/timeline-extract.ts': { sites: 1, tables: ['timeline_entries'], todo: 'TODO(receipts): timeline retraction should publish like managed_maintenance_timeline_extract' },
  'src/commands/reindex-aliases.ts': { sites: 1, tables: ['page_aliases', 'slug_aliases'], todo: 'TODO(receipts): reindex --aliases should publish per page as a maintenance intent' },
  'src/core/contact-page-apply.ts': { sites: 1, tables: ['slug_aliases'], todo: 'TODO(receipts): the rename record of a contact whose page moved (#13325) commits in withCoordinatedWrite before the connector retires the old page; publish it with the page move as one request' },
  'src/core/repair/aliases.ts': { sites: 1, tables: ['page_aliases', 'slug_aliases'], todo: 'TODO(receipts): gbrain repair aliases (#6619) deletes alias rows whose target page no longer exists (no page, no content column) in withCoordinatedWrite as explicit-only maintenance without a request; publish each item as a maintenance intent' },
  'src/core/repair/timeline-comments.ts': { sites: 1, tables: ['timeline_entries'], todo: 'TODO(receipts): gbrain repair timeline-comments row cleanup should publish per page as a maintenance intent' },
  'src/core/mentions/pass.ts': { sites: 1, tables: ['page_aliases'], todo: 'TODO(receipts): derived alias rows should publish per page as a maintenance intent' },
  'src/core/bootstrap/verify.ts': { sites: 1, tables: ['facts'], todo: 'TODO(receipts): bootstrap verify deletes its own probe facts without a request; publish the cleanup as a maintenance intent' },
  'src/core/trust/held-removals.ts': { sites: 1, tables: ['takes', 'timeline_entries'], todo: 'TODO(receipts): the owner accept of a held take or timeline removal (W1 #6783 §12 (a)) re-projects that row in withCoordinatedWrite as maintenance without a request when the page no longer carries it as stored; publish the accept as an owner request (a fence-carried take already reruns as a receipted takes_remove)' },
  'src/core/facts/retire.ts': { sites: 1, tables: ['facts'], todo: 'TODO(receipts): when a connector page is edited or deleted upstream, a fact that another live page states too names that page from now on (#13291), in withCoordinatedWrite as attributed maintenance without a request; text and readers stay. Record it with the retirement of the other facts (retire_connector_facts).' },
  'src/core/facts/withdrawal-files.ts': { sites: 1, tables: ['facts'], todo: 'TODO(receipts): sync loads the withdrawals committed in .gbrain/withdrawals/ and ends the active facts they cover in withCoordinatedWrite as attributed maintenance without a request; the committed file is the record, so a rebuild reads it again; publish each loaded file as a maintenance intent' },
  'src/core/sync-identity-downgrades.ts': { sites: 1, tables: ['facts'], todo: 'TODO(receipts): sync gives the facts no file holds the entity_slug of their renamed page (no content column) in withCoordinatedWrite as attributed maintenance without a request; publish it with the rename as one request' },
  'src/core/trust/owner-actions.ts': { sites: 1, tables: ['facts'], todo: 'TODO(receipts): the owner release of a held fact inserts it in withCoordinatedWrite as maintenance without a request; publish the release as an owner request' },
  'src/core/trust/supersede-handlers.ts': { sites: 1, tables: ['facts'], todo: 'TODO(receipts): the owner accept of a held share (GST-2897 B) widens the held fact\'s visibility in withCoordinatedWrite as maintenance without a request; publish it as an owner request' },
  'src/core/trust/page-handlers.ts': { sites: 1, tables: ['pages', 'facts', 'takes', 'timeline_entries'], todo: 'TODO(receipts): owner tier decisions (confirm/lower) change only trust_tier/write_origin in withCoordinatedWrite as maintenance without a request; publish them as owner requests' },
  'src/core/trust/backfill.ts': { sites: 2, tables: ['pages', 'facts', 'takes', 'timeline_entries'], todo: 'TODO(receipts): gbrain trust backfill and claim-sources --relower (#6533) set legacy trust_tier/write_origin (no content column) as attributed coordinated maintenance without a request; publish each batch as a maintenance intent' },
  'src/core/embedding-release.ts': { sites: 1, tables: ['pages'], todo: 'TODO(receipts): an embed run takes the outdated size markers GBrain itself set off pages.frontmatter (no content column, never in a file) in withCoordinatedWrite as attributed maintenance without a request; publish each portion as a maintenance intent' },
  'src/core/repair/frontmatter-keys.ts': { sites: 1, tables: ['pages'], todo: 'TODO(receipts): gbrain repair frontmatter-keys (#6454) strips the four parser-reserved keys from pages.frontmatter (no content column) in withCoordinatedWrite batches as explicit-only maintenance without a request; publish each batch as a maintenance intent' },
  'src/core/repair/long-numbers.ts': { sites: 1, tables: ['pages', 'facts'], todo: 'TODO(receipts): gbrain repair long-numbers puts previewed digits back into rounded frontmatter numbers and moves the facts\' content-hash bookmark with them (no fact text), in withCoordinatedWrite as explicit-only maintenance without a request, with its own ledger of every change; publish each batch as a maintenance intent' },
  'src/core/repair/secret-spans.ts': { sites: 2, tables: ['pages', 'facts', 'takes', 'timeline_entries'], todo: 'TODO(receipts): gbrain repair secret-spans (GST-327) replaces credential spans in preview-approved pages, their facts, takes and timeline rows in withCoordinatedWrite as explicit-only maintenance without a request, with its own per-page op_checkpoints receipt, and a publish redaction (GST-2988 redactPageForPublish) gives a redacted file page the same markers; publish each page as a maintenance intent' },
  'src/core/secret-store/restore.ts': { sites: 1, tables: ['pages', 'facts', 'takes', 'timeline_entries'], todo: 'TODO(receipts): gbrain secrets restore (GST-2988) puts a preview-approved false positive back at the places repair secret-spans recorded, in withCoordinatedWrite as explicit-only maintenance without a request; publish each page as a maintenance intent' },
  'src/core/repair/segmented-tiling.ts': { sites: 1, tables: ['pages'], todo: 'TODO(receipts): gbrain repair segmented-tiling (GST-1209) republishes the body of a preview-approved page from its file at HEAD in withCoordinatedWrite as explicit-only maintenance without a request, with its own per-page op_checkpoints receipt; publish each page as a maintenance intent' },
  'src/core/brain-copy/bring-close.ts': { sites: 1, tables: ['pages', 'facts', 'sources'], todo: 'TODO(receipts): the way back from the Rust engine marks rows private (no claim or text), gives a fact its subject, adds an older version and adds or removes a source, in withCoordinatedWrite as attributed maintenance without a request, on a brain closed to every other writer; publish each step as a maintenance intent' },
  'src/core/brain-copy/bring-back.ts': { sites: 1, tables: ['pages', 'facts', 'takes', 'timeline_entries'], todo: 'TODO(receipts): a page that was moved to another source on the Rust engine is moved here too, with its facts, takes and timeline (no content column), in withCoordinatedWrite as attributed maintenance without a request, on a brain closed to every other writer; publish it as a page move request that writes no file' },
  'src/core/cycle/concept-publication.ts': { sites: 1, tables: [], other: 'concept provenance links (links is not a guarded table)' },
  'src/core/persistence/links-maintenance.ts': { sites: 1, tables: [], other: 'derived links and the pages attendance-blocked stamp (a physical column the guard exempts)' },
  'src/core/persistence/checkout-copy.ts': { sites: 1, tables: ['pages'], todo: 'TODO(receipts): gbrain sources set-path on a copied or moved folder (#7671) gives each page whose file differs a new knowledge_revision (no content column), so sync holds the file instead of importing older text, in withCoordinatedWrite as the owner\'s attributed maintenance without a request; publish it as an owner request' },
  'src/core/persistence/database-write.ts': { sites: 1, tables: [], other: 'manual links and chronicle ontology observations (unguarded tables)' },
  'src/core/shared-skills/retention.ts': { sites: 1, tables: [], other: 'shared-skill revision retention (unguarded table)' },
  'src/core/persistence/lost-owner.ts': { sites: 1, tables: ['sources'], other: 'sources writer release --lost-owner clears local_path of the sources a lost computer owned (source registration, not knowledge)' },
  'src/core/persistence/connector-path.ts': { sites: 1, tables: ['sources'], other: 'clears an unbound connector source local_path (source registration, not knowledge)' },
  'src/commands/sync/plain-directory.ts': { sites: 1, tables: ['sources'], other: 'the plain-directory sync freshness stamp on its own source row (#7973)' },
  'src/core/persistence/connector-sync.ts': { sites: 1, tables: ['sources'], other: 'the connector lease freshness stamp on its own source row' },
  'src/core/persistence/sync-run.ts': { sites: 1, tables: ['sources'], other: 'the managed sync freshness heartbeat on its own source row' },
  'src/core/persistence/sync-pass-run.ts': { sites: 2, tables: ['sources'], other: 'the pass\'s up-to-date and no-checkpoint freshness stamps (#6712 PR 4b) on its own source row, with the pass row' },
  'src/core/page-body/ingest.ts': { sites: 1, tables: [], other: 'segmentWriteScope: staged segment texts and manifest rows of an unpublished generation, and segment GC sweeps (page_segment_texts and page_body_manifest are guarded but hold no live body until the publication flips the generation)' },
};

/** Facts/takes writers allowed without a receipt this wave, each with its TODO above. */
const RECEIPT_EXCEPTIONS = new Set(['src/core/facts/retire.ts', 'src/core/bootstrap/verify.ts', 'src/core/brain-copy/bring-back.ts', 'src/core/brain-copy/bring-close.ts', 'src/core/facts/withdrawal-files.ts', 'src/core/repair/long-numbers.ts', 'src/core/repair/secret-spans.ts', 'src/core/secret-store/restore.ts', 'src/core/sync-identity-downgrades.ts', 'src/core/trust/backfill.ts', 'src/core/trust/held-removals.ts', 'src/core/trust/owner-actions.ts', 'src/core/trust/page-handlers.ts', 'src/core/trust/supersede-handlers.ts']);

const ROOT = join(import.meta.dir, '..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sourceFiles(path) : path.endsWith('.ts') ? [path] : [];
  });
}

function callSites(): Map<string, number> {
  const sites = new Map<string, number>();
  for (const path of sourceFiles(join(ROOT, 'src'))) {
    const count = readFileSync(path, 'utf8').split('\n')
      .filter(line => /\b(withCoordinatedWrite|withDerivedFactsWrite)\(/.test(line) && !/export (async )?function /.test(line)).length;
    if (count) sites.set(relative(ROOT, path), count);
  }
  return sites;
}

test('every coordinated write site is listed with its receipt status', () => {
  const sites = callSites();
  const unlisted = [...sites.keys()].filter(file => !(file in RECEIPT_COVERAGE));
  expect(unlisted).toEqual([]);
  const moved = Object.entries(RECEIPT_COVERAGE).filter(([file, entry]) => sites.get(file) !== entry.sites).map(([file]) => file);
  expect(moved).toEqual([]);
});

test('facts and takes change only with a receipt; every other guarded writer names its TODO', () => {
  const unreceipted = Object.entries(RECEIPT_COVERAGE)
    .filter(([file, entry]) => !('receipted' in entry) && entry.tables.some(table => table === 'facts' || table === 'takes') && !RECEIPT_EXCEPTIONS.has(file))
    .map(([file]) => file);
  expect(unreceipted).toEqual([]);
  for (const [file, entry] of Object.entries(RECEIPT_COVERAGE)) {
    if ('todo' in entry) expect({ file, todo: entry.todo.startsWith('TODO(receipts): ') }).toEqual({ file, todo: true });
    if ('other' in entry) expect({ file, guardedKnowledge: entry.tables.filter(t => t !== 'sources') }).toEqual({ file, guardedKnowledge: [] });
  }
  for (const file of RECEIPT_EXCEPTIONS) expect('todo' in RECEIPT_COVERAGE[file]!).toBe(true);
});

test('the managed derived-facts write API is gone: no facts writer bypasses the coordinator', () => {
  expect([...callSites().keys()].filter(file => readFileSync(join(ROOT, file), 'utf8').includes('withDerivedFactsWrite('))).toEqual([]);
});
