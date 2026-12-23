/**
 * In a big archive the words of any everyday question meet on some page. Such pages stay out of the answer, and the
 * agent hears once how to ask the archive by name. A question about the archive still gets its passages unasked.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Notice } from '../../src/core/agent-output.ts';
import { chanceMatches } from '../../src/core/libraries/coverage.ts';
import type { LibraryCallerDescriptor } from '../../src/core/libraries/grants.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { searchAttachedLibrariesForOp } from '../../src/core/ops/libraries.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { attachLibraryHost, indexLibraryHost, searchLibrariesHost } from '../../src/libraries/runtime.ts';
import { withEnv } from '../helpers/with-env.ts';

const OWNER: LibraryCallerDescriptor = { isTrustedLocalCli: true, isUnrestrictedLocalStdio: true, requiredPrincipalSets: [], isOwner: true, restricted: false };
const EVERYDAY = ('coming dinner friday store week pick should next appointment decide kitchen paint monday meeting action items books read summer want '
  + 'office lease reply letter street house rooms horse wagon price sale company city county board street church school train ferry water bread light coal '
  + 'morning evening family doctor weather harbor garden music dress shoes piano furniture').split(' ');
const ORDINARY = [
  'Who is coming to dinner on Friday?', 'What should I pick up at the store this week?', 'What did I decide about the kitchen paint?',
  "What were the action items from Monday's meeting?", 'Which books did I want to read this summer?', 'When is my next appointment?',
];
const ABOUT_IT: Array<[string, string]> = [
  ['What did the critics say about Caruso in Carmen at the opera?', 'opera'],
  ['Did soldiers shoot anyone for looting?', 'looting'],
  ['How many patients died at the asylum when the walls collapsed?', 'asylum'],
];

function archivePages(count: number): string[] {
  let seed = 1906;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const pages = Array.from({ length: count }, () => Array.from({ length: 14 }, () => EVERYDAY[Math.floor(next() * EVERYDAY.length)]).join(' '));
  return [
    ...pages,
    'The critics praised Caruso in Carmen at the opera house. opera',
    'Soldiers were ordered to shoot anyone caught looting. looting',
    'At the asylum the walls collapsed and sixty patients died. asylum',
  ];
}

let engine: PGLiteEngine;
let root: string;
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'gb-lib-ordinary-'));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  const archive = join(root, 'archive');
  mkdirSync(archive);
  const bytes = Buffer.from(archivePages(1500).map((text, i) => `${JSON.stringify({ doc_id: `p${i}`, issue_date: '1906-04-18', publication: 'Harbor Call', page: i, text })}\n`).join(''));
  writeFileSync(join(archive, 'pages.jsonl'), bytes);
  writeFileSync(join(archive, 'library.manifest.json'), JSON.stringify({
    schema_version: 1, library_slug: 'harbor-call', title: 'Harbor Call', adapter_id: 'newspaper-ocr-v1', adapter_version: '1.0.0',
    provenance_defaults: { text_origin: 'ocr', evidence_kind: 'contemporary_reporting', evidence_group: 'news', evidence_group_label: 'News', license_note: 'Synthetic' },
    coverage_declarations: { inventory_complete: true },
    objects: [{ key: 'pages.jsonl', size_bytes: bytes.byteLength, content_sha256: createHash('sha256').update(bytes).digest('hex'), framing: 'raw' }],
  }));
  await attachLibraryHost(engine, { librarySlug: 'harbor-call', title: 'Harbor Call', adapterId: 'newspaper-ocr-v1', backend: 'local', bucketUri: archive, configuredBackupBucket: null, gbrainHome: root });
  await indexLibraryHost(engine, { librarySlug: 'harbor-call', gbrainHome: root });
}, 120_000);
afterAll(async () => {
  await engine.disconnect();
  rmSync(root, { recursive: true, force: true });
});

const search = (query: string, extra: Record<string, unknown> = {}) =>
  searchLibrariesHost(engine, { query, caller: OWNER, explicitScope: false, gbrainHome: root, timeoutMs: 5000, ...extra });

describe('a big archive attached to a personal brain', () => {
  for (const isolateSubprocess of [false, true]) {
    test(`everyday questions get none of its pages (${isolateSubprocess ? 'served' : 'command line'})`, async () => {
      for (const query of ORDINARY) {
        const res = await search(query, { isolateSubprocess });
        expect([query, res.items.map((i) => i.excerpt), res.coverage]).toEqual([query, [], []]);
      }
    });

    test(`questions about it still get the right page unasked (${isolateSubprocess ? 'served' : 'command line'})`, async () => {
      for (const [query, word] of ABOUT_IT) {
        const res = await search(query, { isolateSubprocess });
        expect([query, res.items[0]?.excerpt]).toEqual([query, expect.stringContaining(word)]);
      }
    });
  }

  test('naming the library or quoting a phrase shows the pages as before', async () => {
    expect((await search(ORDINARY[0]!, { requestedSlugs: ['harbor-call'], explicitScope: true })).items.length).toBeGreaterThan(0);
    expect((await search('"critics praised"')).items.length).toBeGreaterThan(0);
    expect((await search('collapsed')).items.length).toBeGreaterThan(0);
  });

  test('a word with a wildcard counts the words it stands for', async () => {
    for (const isolateSubprocess of [false, true]) {
      const res = await search('patien* asylu*', { isolateSubprocess });
      expect(res.items[0]?.excerpt).toEqual(expect.stringContaining('asylum'));
    }
  });

  test('the agent hears how to ask the archive, and a library it lost meanwhile is not named', async () => {
    const notices: Notice[] = [];
    const ctx = { engine, remote: false, sourceId: 'default', config: {}, emitNotice: (n: Notice) => { notices.push(n); } } as unknown as OperationContext;
    await withEnv({ GBRAIN_HOME: root }, async () => {
      expect(await searchAttachedLibrariesForOp(ctx, {}, { queryText: ORDINARY[0]! })).toBeNull();
    });
    // No fix: an agent runs one without asking, which would fetch the pages the answer left out.
    expect(notices).toEqual([{ code: 'library_maybe_related', kind: 'info', dedupe_key: 'harbor-call', why: expect.stringContaining('libraries: ["harbor-call"]') }]);

    const lost = await search(ORDINARY[0]!, { callerNow: async () => null });
    expect([lost.items, lost.maybe_related]).toEqual([[], undefined]);
  });
});

test('chanceMatches counts the passages that would hold the same words anyway', () => {
  const w = (share: number, found = true) => ({ share, found });
  expect(chanceMatches(10_000, [w(0.1), w(0.01), w(0.04)])).toBeCloseTo(0.4);
  expect(chanceMatches(10_000, [w(0.01), w(0.01), w(0.5, false), w(0.1, false)])).toBeCloseTo(3); // any 2 of 3 words
  expect(chanceMatches(10_000, [w(0.9), w(0.001)])).toBeCloseTo(10); // the newspaper's own name says nothing
  expect(chanceMatches(10_000, [w(0.9)])).toBe(10_000);
});
