import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { mock } from 'bun:test';
import { fileURLToPath } from 'node:url';
import * as caller from '../src/core/facts/relink-publish.ts';
import { readFacts } from '../src/core/persistence/prepared-maintenance.ts';
const e = new PGLiteEngine(); const calls: unknown[][] = [];
try {
  await e.connect({}); await e.initSchema();
  const slug = 'people/place-caller';
  const p = await e.putPage(slug, { type: 'person', title: 'Place Caller', compiled_truth: '## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|\n<!--- gbrain:facts:end -->', timeline: '', frontmatter: {} });
  const fact = await e.insertFact({ fact: 'Place this synthetic fact', entity_slug: null, source: 'caller', kind: 'fact', visibility: 'private', context: 'synthetic context' }, { source_id: 'default' });
  const [snapshot] = await readFacts(e as never, 'default', [fact.id]);
  const pageRevision = (await e.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
  const request = { id: 'r', request_id: 'r', operation: 'relink_facts', source_id: 'default', source_incarnation: 'inc', slug, page_id: p.id, principal_kind: 'local_cli', principal_id: 'writer', authority: { remote: false }, intent: { kind: 'relink_facts', run_id: 'run', queue_conflict: false, facts: [{ id: fact.id, hash: caller.relinkFactHash(snapshot!), tier: 'private', model: null, note: 'entity relinked from mention' }] } } as never;
  mock.module(fileURLToPath(new URL('../src/core/persistence/page-prepare.ts', import.meta.url)), () => ({
    preparePageMutation: async () => ({ observedRevision: pageRevision,
      validate: async () => {}, apply: async () => ({ source_id: 'default', chunks: 1, noop: false }) }),
    prepareFileTarget: () => null, unreadPageFile: () => null, fileMatchesSnapshot: async () => false, frontmatterDriftWrite: async () => null,
    publishesDatabaseOnly: () => true, pageDatabaseOnlyPublication: () => null, databaseOnlyPublication: () => ({}), readCanonicalAsImported: (x: string) => ({ content: x, inferred: false }),
    prepareSegmentedTagMutation: async () => null, snapshotLedger: () => null, protectedLocalEdit: async () => false, labelEditFile: () => '', labelEditFit: () => '', labelEditRefused: () => null,
    fileSnapshotDifference: async () => [], preparePrivateTransition: async () => null, pageFix: () => null, pageRefusal: () => null, provenanceWriteTrust: () => undefined, keepStoredProvenance: () => {}, isNeverFiledDerivedPage: () => false, sharedOriginReceipt: () => '', segmentedTagWork: { flips: 0, hashStreams: 0 }, CALLER_CONTENT_OPERATIONS: [],
  }));
  const output = await e.transaction(async tx => {
    const prepared = await caller.prepareRelinkMutation(tx as never, request, { engine: 'pglite', embedding_disabled: true } as never);
    Object.assign(tx, {
      placeRelinkedFact: async (...args: unknown[]) => { calls.push(args); return true; },
    });
    return prepared.apply(tx as never);
  });
  console.log(`PART7_PLACE_CAPTURE:${JSON.stringify({ output, calls })}`);
} catch (error) { console.error(error); process.exitCode = 1; }
finally { await e.disconnect().catch(() => {}); setTimeout(() => process.exit(process.exitCode ?? 0), 0); }
