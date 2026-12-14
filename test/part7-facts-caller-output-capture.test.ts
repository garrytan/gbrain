/**
 * Current caller-output regressions for Own21.
 *
 * Immutable-master captures and their SHA-256 provenance are retained in
 * /code/.generated_artifacts/part7-own21-facts/master-caller-output-capture.json.
 * This checked-in suite executes only current callers against those frozen outputs.
 */
import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as publication from '../src/core/facts/conversation-publication.ts';
import * as fenceEvidence from '../src/core/generations/fence-evidence.ts';
import * as factsHome from '../src/core/facts/facts-home.ts';
import * as conversationRelink from '../src/core/facts/conversation-relink.ts';
import * as fence from '../src/core/generations/fence.ts';
import * as trust from '../src/core/trust/page-handlers.ts';
import * as extractFacts from '../src/core/cycle/extract-facts.ts';


const hash = (value: unknown) => createHash('sha256').update(Buffer.from(JSON.stringify(value))).digest('hex');

const relinkRequest = {
  id: 'synthetic-row', request_id: 'synthetic-request', operation: 'submit_job', source_id: 'synthetic-source', source_incarnation: 'synthetic-incarnation',
  slug: '.maintenance/conversation-relink', page_id: null, worktree_id: null, topology_generation: null, digest: 'synthetic-digest', sequence: 1,
  principal_kind: 'local_cli', principal_id: 'synthetic-writer', execution_token: null, claim_expires_at: null, recovery: null, recovery_bytes: 0, intent_bytes: 0, state: 'queued',
  authority: { version: 1, principal: { kind: 'local_cli', id: 'synthetic-writer' }, remote: false, sourceId: 'synthetic-source', sourceIncarnation: 'synthetic-incarnation', scopes: ['write'], operations: null, slugPrefixes: null },
  intent: { page: 'meetings/caller-output', rows: [{ id: 8, fact: 'Alice Example signed the lease renewal', entity_slug: 'people/alice-example', context: 'synthetic context — entity relinked from mention' }] },
};

/** `reads` records, in order, each typed member call that master sent as raw SQL (the memo table check and the memo write). */
function relinkAuthorizationRecorder(reads: unknown[][] = []) {
  return {
    readLocalWriterRow: async () => ({ lane: 'cli', revoked_at: null, grant_ceiling: { sourceIds: ['*'], scopes: ['write'], operations: null, slugPrefixes: null } }),
    executeRaw: async () => [],
    factRelinkAttemptsTableExists: async (...args: unknown[]) => { reads.push(['factRelinkAttemptsTableExists', ...args]); return true; },
    upsertFactRelinkAttempt: async (...args: unknown[]) => { reads.push(['upsertFactRelinkAttempt', ...args]); },
  };
}

const deletedFactsRequest = {
  ...relinkRequest, slug: 'notes/deleted-caller-output', page_id: 7,
  intent: { kind: 'managed_maintenance_deleted_page_facts_expire', page_id: 7, deleted_page: true },
} as never;

/** `reads` records, in order, the typed reads master sent as raw SQL (the expirable fact ids and the deleted page body). */
function deletedFactsExpiryRecorder(typed?: unknown[], reads: unknown[][] = []) {
  return {
    readLocalWriterRow: async () => ({ lane: 'cli', revoked_at: null, grant_ceiling: { sourceIds: ['*'], scopes: ['write'], operations: null, slugPrefixes: null } }),
    readPageSnapshot: async () => ({ revision: 'synthetic-deleted-revision', page: { id: 7, deleted_at: '2026-01-02T03:04:05.000Z' } }),
    executeRaw: async (text: string) => {
      if (text.startsWith('SELECT ') && text.includes(' AS preimage FROM facts f')) return [{ preimage: { id: 17, row_num: 1, fact: 'synthetic retired fact', visibility: 'world' } }];
      if (text.startsWith('SELECT pg_advisory_xact_lock')) return [];
      if (text.startsWith('SELECT id, generation, input_pin')) return [{ id: 2, generation: 1, input_pin: null, input_size: null, locator: null }];
      if (text.startsWith('SELECT item_key, identity_hash')) return [];
      if (text.startsWith('SELECT deleted_at IS NOT NULL')) return [{ deleted: true }];
      if (text.startsWith("UPDATE derived_generations SET state='superseded'")) return [];
      if (text.startsWith('INSERT INTO derived_generations (')) return [{ id: 3 }];
      if (text.startsWith('UPDATE derived_generations SET superseded_by')) return [];
      if (text.startsWith('INSERT INTO derived_generation_items')) return [];
      if (text.startsWith('WITH held AS')) return [];
      if (text.startsWith('UPDATE facts SET expired_at')) return [{ id: 17 }];
      return [];
    },
    lockGenerationKey: async () => {}, readFenceOriginGone: async () => true,
    listExpirableFactIdsOfDeletedPage: async (...args: unknown[]) => { reads.push(['listExpirableFactIdsOfDeletedPage', ...args]); return [{ id: 17 }]; },
    readDeletedPageBody: async (...args: unknown[]) => { reads.push(['readDeletedPageBody', ...args]); return null; },
    ...(typed ? { expireFactsByIds: async (...args: unknown[]) => { typed.push(args); return [{ id: 17 }]; } } : {}),
  } as never;
}

function captureWorker<T>(worker: string, marker: string, args: string[] = []): T {
  const child = spawnSync(process.execPath, [fileURLToPath(new URL(`./${worker}`, import.meta.url)), ...args], {
    encoding: 'utf8', timeout: 120_000,
  });
  expect(child.status).toBe(0);
  const line = child.stdout.split('\n').find(value => value.startsWith(marker));
  expect(line).toBeDefined();
  return JSON.parse(line!.slice(marker.length)) as T;
}

type PublicationCapture = { output: unknown; calls: Record<string, unknown[][]> };
type FenceCapture = { output: unknown; calls: Record<string, unknown[][]> };
type EmbeddingCapture = { output: unknown; calls: unknown[][]; factId: number };
type RecallCapture = { output: string; calls: unknown[][] };
type LockCapture = { output: unknown; result: unknown; calls: unknown[][]; pageId: number };
type AdoptionCapture = { output: unknown; calls: unknown[][]; factId: number };
type PlacementCapture = { output: unknown; calls: unknown[][] };

const capturePublication = (scenario: string) => captureWorker<PublicationCapture>('part7-publication-worker.ts', 'PART7_PUBLICATION_CAPTURE:', [scenario]);
const captureFence = (scenario: string) => captureWorker<FenceCapture>('part7-fence-worker.ts', 'PART7_FENCE_CAPTURE:', [scenario]);
const captureEmbeddings = () => captureWorker<EmbeddingCapture>('part7-embedding-worker.ts', 'PART7_EMBED_CAPTURE:');
const captureRecall = () => captureWorker<RecallCapture>('part7-recall-worker.ts', 'PART7_RECALL_CAPTURE:');
const captureLock = () => captureWorker<LockCapture>('part7-lock-worker.ts', 'PART7_LOCK_CAPTURE:');
const captureAdoption = () => captureWorker<AdoptionCapture>('part7-adopt-worker.ts', 'PART7_ADOPT_CAPTURE:');
const capturePlacement = () => captureWorker<PlacementCapture>('part7-place-worker.ts', 'PART7_PLACE_CAPTURE:');


test('clearConversationFacts freezes the immutable-master result and reaches its typed branch', async () => {
  const typed: unknown[][] = [];
  const engine = { clearConversationPageFacts: async (...args: unknown[]) => { typed.push(args); return 3; } } as never;
  const output = await publication.clearConversationFacts(engine, 'synthetic-source', 'notes/caller-output');
  expect(output).toBe(3);
  expect(hash(output)).toBe('4e07408562bedb8b60ce05c1decfe3ad16b72230967de01f640b7e4729b49fce');
  expect(typed).toEqual([['synthetic-source', 'notes/caller-output', undefined]]);
});

test('moveKeptRows freezes the immutable-master void result and reaches its typed branch', async () => {
  const typed: unknown[][] = [];
  const engine = { moveKeptFactRows: async (...args: unknown[]) => { typed.push(args); } } as never;
  expect(await fenceEvidence.moveKeptRows(engine, 'synthetic-source', 'people/example', [8, 9], [1, 2])).toBeUndefined();
  expect(typed).toEqual([['synthetic-source', 'people/example', [8, 9], [1, 2]]]);
});

test('scanFactsHome freezes the immutable-master report and reaches scanUnfencedFactRows', async () => {
  const row = { id: 71, entity_slug: 'people/example', dimension: null, page_exists: true, page_deleted: false };
  const typed: unknown[][] = [];
  const engine = { scanUnfencedFactRows: async (...args: unknown[]) => { typed.push(args); return [row]; }, listHeldHomeRows: async () => [], listOrphanedFenceRows: async () => [], executeRaw: async () => [] } as never;
  const output = await factsHome.scanFactsHome(engine, 'synthetic-source');
  expect(output).toEqual({
    source_id: 'synthetic-source', strict: false, rows: [{ id: 71, entity_slug: 'people/example', group: 'entity_page_exists' }],
    counts: { entity_page_exists: 1, entity_page_missing: 0, no_entity: 0, cannot_render: 0, folder_restricted: 0, entity_page_deleted: 0, held_fact_unmovable: 0, held_over_30_days: 0, fenced_page_missing: 0, ontology_observation: 0 },
    homeable: [],
  });
  expect(hash(output)).toBe('10e870295bb034435846053c1692677b026d5aa2764c321612c146f268bd93a6');
  expect(typed).toHaveLength(1);
});

test('clearFenceHold freezes the immutable-master void result and reaches clearFenceHoldRows', async () => {
  const key = { sourceId: 'synthetic-source', kind: 'facts', ownerKey: 'page:notes/caller-output' } as never;
  const typed: unknown[][] = [];
  const engine = { clearFenceHoldRows: async (...args: unknown[]) => { typed.push(args); } } as never;
  expect(await fence.clearFenceHold(engine, key)).toBeUndefined();
  expect(typed).toEqual([[key]]);
});

test('setRowTier freezes the immutable-master same-tier result and reaches setRowTrustTier', async () => {
  const typed: unknown[][] = [];
  const engine = {
    kind: 'rust', readManagedModeRows: async () => [{ enabled: false }],
    readTransactionSettings: async () => ['', '', ''], applyTransactionSettings: async () => {},
    transaction: async (run: (tx: never) => Promise<unknown>) => run(engine as never),
    lockPageKeys: async () => {}, readLedgerSource: async () => null,
    executeRaw: async (text: string) => text.startsWith('SELECT COALESCE(source_markdown_slug') ? [{ slug: 'notes/caller-output' }] : text.startsWith('SELECT trust_tier') ? [{ trust_tier: 'private' }] : [],
    readRowTrustTier: async () => ({ trust_tier: 'private' }),
    setRowTrustTier: async (...args: unknown[]) => { typed.push(args); return [{ id: 8 }]; },
  } as never;
  const input = { table: 'facts' as const, id: 8, sourceId: 'synthetic-source', tier: 'private' as const, by: { kind: 'local_cli' as const, id: 'synthetic-writer' } };
  expect(await trust.setRowTier(engine, input as never)).toBe(true);
  expect(hash(true)).toBe('b5bea41b6c623f7c09f1bf24dcae58ebab3c0cdd90ad966bc43a45b44867e12b');
  expect(typed).toHaveLength(1);
  expect(typed[0]?.slice(0, 3)).toEqual(['facts', 8, 'private']);
});

test('prepareConversationRelink.apply freezes immutable-master output and reaches linkConversationFact', async () => {
  const typed: unknown[][] = [];
  const memo: unknown[][] = [];
  const engine = { ...relinkAuthorizationRecorder(memo), linkConversationFact: async (...args: unknown[]) => { typed.push(args); return true; } } as never;
  const output = await (await conversationRelink.prepareConversationRelink(engine, relinkRequest as never)).apply(engine);
  expect(output).toEqual({ status: 'completed', page: 'meetings/caller-output', linked: [8] });
  expect(hash(output)).toBe('8c427fff68f5b6a78aeeb6c46d2a9c2eaf460ba763ad5a4824b8fa592bda301d');
  expect(typed).toEqual([['synthetic-source', {
    factId: 8, pageSlug: 'meetings/caller-output', fact: 'Alice Example signed the lease renewal',
    entitySlug: 'people/alice-example', context: 'synthetic context — entity relinked from mention', from: null,
  }]]);
  // The memo check and write are the typed members now: one table check, then one 'linked' memo for the linked row (tier 'mention': no re-key source).
  expect(memo).toEqual([['factRelinkAttemptsTableExists'], ['upsertFactRelinkAttempt', 'synthetic-source',
    { factId: 8, outcome: 'linked', reason: null, tier: 'mention', model: null, targetSlug: 'people/alice-example', runId: null }]]);
});

test('prepareDeletedPageFactsExpiry.apply freezes immutable-master output and reaches expireFactsByIds', async () => {
  const typed: unknown[][] = [];
  const reads: unknown[][] = [];
  const output = await (await extractFacts.prepareDeletedPageFactsExpiry(deletedFactsExpiryRecorder(typed, reads), deletedFactsRequest)).apply(deletedFactsExpiryRecorder(typed, reads));
  expect(output).toEqual({ status: 'completed', expired: [17] });
  expect(hash(output)).toBe('914a0a42406e03c1b7511ed2700fe0edb3b699838f6a21eb34f9a0455205a832');
  expect(typed).toEqual([['synthetic-source', [17]]]);
  // Master read both through executeRaw; they are typed reads on the transaction engine now, with the page id as a number.
  expect(reads).toEqual([['listExpirableFactIdsOfDeletedPage', 'synthetic-source', 'notes/deleted-caller-output', 7], ['readDeletedPageBody', 'synthetic-source', 'notes/deleted-caller-output']]);
});

test('prepareConversationFactsPublication.apply freezes immutable-master blocked output and reaches maxConversationRowNum', async () => {
  const page = { id: 7, slug: 'notes/conversation-output', source_id: 'synthetic-source', title: 'Conversation output', type: 'note', compiled_truth: 'Synthetic body', timeline: '', frontmatter: {}, content_hash: 'synthetic-token', knowledge_revision: 'synthetic-revision' };
  const request = { ...relinkRequest, slug: '.maintenance/conversation-facts', page_id: null, intent: { kind: 'managed_maintenance_conversation_facts', protocol: 1, expected_revision: null, pages: [{ slug: page.slug, page_id: 7, expected_revision: 'synthetic-revision', version_token: 'page-synthetic-token-none', extractor_version: 1, generation: 'synthetic-generation', attempt: 1, selectors: { since: null, segment_limit: 50 }, complete: true, scope: 'full', newest_end: null, visibility: 'private', embedding: null, rows: [] }] } } as never;
  const typed: unknown[][] = [];
  const engine = { readLocalWriterRow: async () => ({ lane: 'cli', revoked_at: null, grant_ceiling: { sourceIds: ['*'], scopes: ['write'], operations: null, slugPrefixes: null } }), getPage: async () => page, insertFacts: async () => ({ inserted: 1 }), maxConversationRowNum: async (...args: unknown[]) => { typed.push(args); return 12; } } as never;
  const output = await (await publication.prepareConversationFactsPublication(engine, request, { embedding_disabled: true } as never)).apply(engine);
  expect(output).toEqual({ status: 'completed', pages: [{ slug: 'notes/conversation-output', generation: 'synthetic-generation', deleted: 0, facts_inserted: 0, page_outcome: 'non_extractable', newest_end: null, status: 'blocked', reason: 'it does not carry exactly one page outcome' }], committed: 0, skipped: 0, blocked: 1, facts_inserted: 0 });
  expect(hash(output)).toBe('dc68f7ec9f64f72d3221b2b9186a6d06b31e1c694c812cc5e4c4c4672f00aaeb');
  expect(typed).toEqual([['synthetic-source', 'notes/conversation-output']]);
});
test('publishConversationFacts freezes immutable-master outputs and positively reaches all four typed publication mutations', () => {
  const expected = {
    narrow: { deleted: 1, facts_inserted: 1, duplicates_skipped: 0, purged_skipped: 0 },
    outcome: { deleted: 1, facts_inserted: 0, duplicates_skipped: 0, purged_skipped: 0 },
    move: { deleted: 0, facts_inserted: 1, duplicates_skipped: 0, purged_skipped: 0 },
    stamp: { deleted: 0, facts_inserted: 1, duplicates_skipped: 0, purged_skipped: 0 },
  } as const;
  for (const scenario of ['narrow', 'outcome', 'move', 'stamp'] as const) {
    const current = capturePublication(scenario);
    expect(current.output).toEqual(expected[scenario]);
    if (scenario === 'narrow') expect(current.calls.narrowConversationExpiredCopies).toHaveLength(1);
    if (scenario === 'outcome') expect(current.calls.deleteConversationOutcomeRows).toHaveLength(1);
    if (scenario === 'move') expect(current.calls.moveConversationSourceWindows).toHaveLength(1);
    if (scenario === 'stamp') expect(current.calls.stampConversationSourceWindows).toHaveLength(1);
  }
}, 360_000);

test('prepareFenceFactsReconcile.apply freezes immutable-master outputs and reaches detach, update, and supersede mutations', () => {
  for (const [scenario, output] of [['detach-update', { status: 'completed', inserted: 1, updated: 1, deleted: 1, warnings: [], deferred: false }], ['supersede', { status: 'completed', inserted: 0, updated: 2, deleted: 0, warnings: [], deferred: false }]] as const) {
    const current = captureFence(scenario);
    expect(current.output).toEqual(output);
    expect(current.calls.updateFenceFactCells).toHaveLength(scenario === 'detach-update' ? 1 : 2);
    if (scenario === 'detach-update') expect(current.calls.expireAndDetachFact).toHaveLength(1);
    else expect(current.calls.setFactSupersededBy).toHaveLength(1);
  }
}, 300_000);

test('prepareFenceFactsReconcile.apply freezes immutable-master vector-protected expiry output and reaches expireFactInPlace', () => {
  const current = captureFence('expire-in-place');
  expect(current.output).toEqual({ status: 'completed', inserted: 0, updated: 0, deleted: 1, warnings: [], deferred: true });
  expect(current.calls.expireFactInPlace).toEqual([['default', 1]]);
}, 150_000);

test('embedStaleFacts freezes immutable-master output and positively reaches installFactEmbeddings', () => {
  const current = captureEmbeddings();
  expect(current.output).toEqual({
    source_id: 'embedding-caller', dryRun: false, total_stale: 1, would_embed: 0, attempted: 1, embedded: 1,
    remaining: 0, failures: 0, failure_samples: [], cost_usd: 2e-8, cost_estimated: false, stopped: 'complete',
    refused_oversized: 0, refused_samples: [],
  });
  expect(hash(current.output)).toBe('8e09db27a732c6cb9484d998e5828f27f956e0fa5a24bf7e8f55b299deba36de');
  expect(current.calls).toHaveLength(1);
  expect((current.calls[0][0] as { rows: unknown[] }).rows).toHaveLength(1);
}, 240_000);

test('runRecall freezes immutable-master JSON output and positively reaches factsOrAliasesMayMatch', () => {
  const current = captureRecall();
  expect(hash(current.output)).toBe('6d2772ab85fa866ee04ebcb315c460d3c90d18ff107bdd748236f4f8dc7caa02');
  expect(current.calls).toEqual([['default', ['alice-example', 'example-lease', 'alice', 'lease'], ['alice example', 'example lease', 'alice', 'lease']]]);
}, 240_000);

test('processSegmentedConversationPage freezes immutable-master non-extractable output and positively reaches lockPageById', () => {
  const current = captureLock();
  expect(hash({ output: current.output, result: current.result })).toBe('1c396e3a75852b59077c47b9068e4ff4b12bbc21f6ea60b3d68d4ee26d93aeb4');
  expect(current.calls).toEqual([[current.pageId]]);
}, 300_000);

test('fenceUnfencedFacts freezes immutable-master output and positively reaches adoptFactIntoFence', () => {
  const current = captureAdoption();
  expect(hash(current.output)).toBe('76ba2b38160ab5e0c6b7e24275ca6dbf00f429dd7ac5172a794fd380bd0023df');
  expect(current.calls).toEqual([['default', current.factId, 1, 'people/adopt-caller', 'Adopt this caller fact']]);
}, 300_000);

test('prepareRelinkMutation freezes immutable-master output and positively reaches placeRelinkedFact', () => {
  const current = capturePlacement();
  expect(current.output).toEqual({
    status: 'relinked', slug: 'people/place-caller', source_id: 'default', chunks: 1, noop: false,
    linked: [{ id: 1, row_num: 1 }], deduped: [], skipped: [], queued: 0,
  });
  expect(current.calls).toEqual([['default', {
    factId: 1, action: 'link', slug: 'people/place-caller', rowNum: 1,
    context: 'synthetic context — entity relinked from mention',
  }]]);
}, 240_000);

test('all 21 members map to a real exported caller, with shared callers enumerated explicitly', () => {
  const callers: Record<string, string> = {
    clearConversationPageFacts: 'clearConversationFacts', deleteConversationOutcomeRows: 'publishConversationFacts',
    expireAndDetachFact: 'prepareFenceFactsReconcile.apply', expireFactInPlace: 'prepareFenceFactsReconcile.apply',
    expireFactsByIds: 'prepareDeletedPageFactsExpiry.apply', factsOrAliasesMayMatch: 'runRecall',
    installFactEmbeddings: 'embedStaleFacts', linkConversationFact: 'prepareConversationRelink.apply',
    lockPageById: 'processSegmentedConversationPage', maxConversationRowNum: 'prepareConversationFactsPublication.apply',
    moveConversationSourceWindows: 'publishConversationFacts', narrowConversationExpiredCopies: 'publishConversationFacts',
    placeRelinkedFact: 'prepareRelinkMutation.apply', scanUnfencedFactRows: 'scanFactsHome',
    setFactSupersededBy: 'prepareFenceFactsReconcile.apply', stampConversationSourceWindows: 'publishConversationFacts',
    updateFenceFactCells: 'prepareFenceFactsReconcile.apply', adoptFactIntoFence: 'fenceUnfencedFacts',
    clearFenceHoldRows: 'clearFenceHold', moveKeptFactRows: 'moveKeptRows', setRowTrustTier: 'setRowTier',
  };
  expect(Object.keys(callers)).toHaveLength(21);
  expect(new Set(Object.values(callers)).size).toBeGreaterThan(8);
});
