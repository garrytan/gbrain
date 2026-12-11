/**
 * BrainEngine parity: the extract_atoms backlog count of engine-sql/atom-backlog.ts (`countAtomExtractionBacklog`), which
 * doctor, the drain and the dream cycle used to compose and run through `engine.executeRaw`. The other doctor search reads
 * of the donor file (cut 5.2) are not on master and are not ported here.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: each member returns the same answer on every engine arm (PGLite always; Postgres with DATABASE_URL; the
 *    Rust arm through test/engine-parity/harness.ts), so a doctor check reads the same finding on each.
 *  - Regression: an engine whose read drifts (or does not serve it) gives a different doctor status, message or health
 *    score per backend; a Rust brain refused every one of these reads with `raw_sql`, so the checks warned.
 *  - Why existing coverage misses it: the doctor check tests run these reads on PGLite only and never compare arms.
 *  - Seam: none. Typed methods only (no executeRaw) and the harness fixtures for sources. Page ids, timestamps and
 *    the order of an unordered read are never compared (rows are sorted, or reduced to what the check uses).
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { PageInput } from '../../src/core/types.ts';
import { createSource, parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const page = (title: string, extra: Partial<PageInput> = {}): PageInput => ({ type: 'note', title, compiled_truth: `${title} body`, timeline: '', ...extra });
const put = (engine: BrainEngine, slug: string, extra: Partial<PageInput> = {}, sourceId = 'default') =>
  engine.putPage(slug, page(slug, extra), { sourceId });


describe('doctor search reads', () => {
  parityTest(
    'countAtomExtractionBacklog counts live extractable pages with no atom of their content, by source and connector opt-out',
    { methods: ['putPage', 'getPage', 'softDeletePage', 'countAtomExtractionBacklog', 'recordHeldGenerationRow'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'mail', { kind: 'google' });
      await createSource(engine, backend, 'repo', { kind: 'checkout' });
      const long = (extra: Partial<PageInput> = {}): Partial<PageInput> => ({ compiled_truth: 'x'.repeat(600), ...extra });
      const query = (extra: Partial<Parameters<BrainEngine['countAtomExtractionBacklog']>[0]> = {}) => engine.countAtomExtractionBacklog({
        sourceId: null, types: ['note', 'email', 'source'], minChars: 500, maxInputChars: 100_000, connectorExclusion: null, ...extra });
      const empty = await query();
      await put(engine, 'notes/answered', long());
      await put(engine, 'notes/open', long({ compiled_truth: 'y'.repeat(700) }));
      await put(engine, 'notes/short', { compiled_truth: 'short' });
      await put(engine, 'notes/other-type', long({ type: 'project' }));
      await put(engine, 'notes/greenfield', long({ frontmatter: { imported_from: 'markdown-greenfield' } }));
      await put(engine, 'notes/dreamed', long({ frontmatter: { dream_generated: true } }));
      await put(engine, 'sources/raw', long({ type: 'source', frontmatter: { raw: 'r.json' } }));
      await put(engine, 'sources/plain', long({ type: 'source' }));
      await put(engine, 'mail/one', long({ type: 'email' }), 'mail');
      await put(engine, 'mail/note', long(), 'mail');
      await put(engine, 'repo/mail', long({ type: 'email' }), 'repo');
      await put(engine, 'notes/deleted', long());
      await engine.softDeletePage('notes/deleted');
      const hash = (await engine.getPage('notes/answered'))!.content_hash!;
      await put(engine, 'atoms/answered', { type: 'atom', compiled_truth: 'a', frontmatter: { source_hash: hash.slice(0, 16) } });
      const connectors = { pageTypes: ['email', 'meeting'], sourceKinds: ['google', 'github'] };
      const all = await query();
      const inDefault = await query({ sourceId: 'default' });
      const inMail = await query({ sourceId: 'mail' });
      const optedOut = await query({ connectorExclusion: connectors });
      const mailOptedOut = await query({ sourceId: 'mail', connectorExclusion: connectors });
      // A managed extraction does not answer its page.
      await put(engine, 'notes/managed', long({ compiled_truth: 'm'.repeat(800) }));
      const managedHash = (await engine.getPage('notes/managed'))!.content_hash!;
      await put(engine, 'atoms/managed', { type: 'atom', compiled_truth: 'a', frontmatter: { source_hash: managedHash.slice(0, 16), managed_extraction: true } });
      const managed = await query({ sourceId: 'default' });
      // #10270: a page held for its current input (a held atom generation whose hold id the caller names, not a partial hold) leaves the count.
      const openHash = (await engine.getPage('notes/open'))!.content_hash!;
      const hold = (holdId: string, inputPin: string, context: string) => ({ holdId, runId: null, inputPin, inputSize: null, setHash: 'set', reason: 'shrunk', context, proposal: null, proposalBytes: 0 });
      await engine.transaction(tx => tx.recordHeldGenerationRow({ sourceId: 'default', kind: 'atom', ownerKey: 'source_slug:notes/open' }, hold('hold-open', openHash, '{}')));
      await engine.transaction(tx => tx.recordHeldGenerationRow({ sourceId: 'default', kind: 'atom', ownerKey: 'source_slug:notes/managed' }, hold('hold-partial', managedHash, '{"partial":true}')));
      const holdIds = ['hold-open', 'hold-partial'];
      const held = await query({ sourceId: 'default', holdIds });
      const heldAll = await query({ holdIds });
      const heldElsewhere = await query({ sourceId: 'default', holdIds: ['hold-other'] });
      const result = { empty, all, inDefault, inMail, optedOut, mailOptedOut, managed, held, heldAll, heldElsewhere };
      expect(result).toEqual({ empty: 0, all: 5, inDefault: 2, inMail: 2, optedOut: 4, mailOptedOut: 1, managed: 3, held: 2, heldAll: 5, heldElsewhere: 3 });
      return result;
    },
  );
});

// These members must be served by the Rust store: a typed refusal on any of them fails here and in the cases.
test('the Rust arm compares every case of this file, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/doctor-search.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 1, refused: 0, diverged: 0 });
});
