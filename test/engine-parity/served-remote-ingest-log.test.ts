/**
 * BrainEngine parity: the ingestion log as a remote caller's get_ingest_log reaches it, over the served wire (getIngestLog).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) getIngestLog, called by a
 *    remote caller with no identity and by the remote member alice-example, answers what PGLite answers in process for the
 *    same caller, with the options the get_ingest_log operation passes (a limit, and the caller's source list when the
 *    grant names one): every row newest first, a limit of 1 and of 0, one source, a source list, an empty source list, a
 *    source no row belongs to, and an empty log. Rows name open, private, readers-only and other-source pages in
 *    pages_updated and source_ref, and one row names no page.
 *  - Regression: a served answer that differs from the in-process one (a row dropped, reordered or taken from the wrong source,
 *    pages_updated returned as text, a limit ignored) fails the harness comparison; a refusal fails the case.
 *  - Why existing coverage misses it: stats.test.ts calls getIngestLog on the arm's own engine, and no served case calls it with
 *    a remote caller (internal/docs/research/served-remote-proof-inventory.tsv).
 *  - Seam: none. Rows are written with logIngest; the reads run inside withRemoteCaller. The member itself answers every row of the
 *    sources it is given: the get_ingest_log operation, not the engine, drops the rows that name a page the caller may not
 *    read (src/core/ops/ingest-log.ts), so the private and readers-only rows are in both answers here. The log belongs to the
 *    brain, not to a page, so the open / private / readers split does not apply to the call. Ids and times are per arm, so
 *    answers carry the source, type, reference, pages and summary; rows are logged 20 ms apart so newest-first order is the same on
 *    every arm.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { seedEntityBrain } from '../helpers/served-remote-brain.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { createSource, parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());

/** A remote caller with no identity, and the member alice-example (a named reader of the `readable_by` pages); privacy on for both. */
const asWorld = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: [], hidePrivate: true }, fn));
const asAlice = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, fn));
type As = typeof asWorld;

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

parityTest('a remote caller reads the ingest log of open, private, readers-only, other-source and empty sources as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'logIngest', 'getIngestLog'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  // The log is empty before any row is written.
  const before = { world: await asWorld(() => engine.getIngestLog()), alice: await asAlice(() => engine.getIngestLog({ limit: 20, sourceIds: ['default'] })) };
  expect(before).toEqual({ world: [], alice: [] });
  await seedEntityBrain(engine);
  await createSource(engine, backend, 'second');
  await createSource(engine, backend, 'quiet');
  await engine.putPage('people/jane-doe', { type: 'person', title: 'Jane Doe', compiled_truth: 'Twin.', timeline: '', frontmatter: {} }, { sourceId: 'second' });
  const rows: Array<{ source_id?: string; source_type: string; source_ref: string; pages_updated: string[]; summary: string }> = [
    { source_type: 'markdown', source_ref: 'people/jane-doe', pages_updated: ['people/jane-doe'], summary: 'open page' },
    { source_type: 'markdown', source_ref: 'people/jane-zqprivmark', pages_updated: ['people/jane-zqprivmark'], summary: 'private page' },
    { source_type: 'markdown', source_ref: 'people/jane-zqreadersmark', pages_updated: ['people/jane-zqreadersmark'], summary: 'readers-only page' },
    { source_type: 'git', source_ref: 'repo@abc123', pages_updated: ['companies/acme', 'people/jane-zqprivmark'], summary: 'open and private pages' },
    { source_id: 'second', source_type: 'markdown', source_ref: 'people/jane-doe', pages_updated: ['people/jane-doe'], summary: 'twin in the other source' },
    { source_id: 'second', source_type: 'sync', source_ref: '/srv/brain', pages_updated: [], summary: 'no page' },
    { source_type: 'markdown', source_ref: 'notes/none', pages_updated: ['notes/none'], summary: 'missing page' },
  ];
  for (const row of rows) {
    await engine.logIngest(row);
    await delay(20);
  }
  const view = (entries: Awaited<ReturnType<BrainEngine['getIngestLog']>>) => entries.map(e => {
    expect(new Date(e.created_at).getTime()).toBeGreaterThan(0);
    return { source_id: e.source_id, source_type: e.source_type, source_ref: e.source_ref, pages_updated: e.pages_updated, summary: e.summary };
  });
  const read = async (as: As) => ({
    all: view(await as(() => engine.getIngestLog())),
    opsLimit: view(await as(() => engine.getIngestLog({ limit: 20 }))),
    one: view(await as(() => engine.getIngestLog({ limit: 1 }))),
    zero: view(await as(() => engine.getIngestLog({ limit: 0 }))),
    defaultSource: view(await as(() => engine.getIngestLog({ limit: 20, sourceIds: ['default'] }))),
    secondSource: view(await as(() => engine.getIngestLog({ limit: 20, sourceIds: ['second'] }))),
    sourceList: view(await as(() => engine.getIngestLog({ limit: 3, sourceIds: ['default', 'second'] }))),
    emptyList: view(await as(() => engine.getIngestLog({ limit: 20, sourceIds: [] }))),
    quietSource: view(await as(() => engine.getIngestLog({ limit: 20, sourceIds: ['quiet'] }))),
    nowhere: view(await as(() => engine.getIngestLog({ limit: 20, sourceIds: ['nowhere'] }))),
  });
  const answer = { before, world: await read(asWorld), alice: await read(asAlice) };
  expect(answer.world.all.map(e => e.summary)).toEqual([...rows].reverse().map(r => r.summary));
  expect(answer.world.one.map(e => e.summary)).toEqual(['missing page']);
  expect(answer.world.secondSource.map(e => e.summary)).toEqual(['no page', 'twin in the other source']);
  expect(answer.world.quietSource).toEqual([]);
  return answer;
});
