/**
 * BrainEngine parity: the unfenced-facts adopter (src/core/facts/unfenced-facts.ts) that fences every active fact row with
 * no fence row number into its entity page's `## Facts` table, as the extract_facts cycle and the v0.32.2 migration run it.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1)
 *    `planUnfencedFacts` counts and groups the same rows (no entity, no live page, no checkout here, a read-only mirror, an
 *    owned clone, a standing rule page, a row already fenced, an expired row and an ontology observation are never planned),
 *    and `planFence` numbers the adopted rows the same: above every row number the page's facts occupy (expired and
 *    conversation-extractor rows included, another source's or another page's rows not), reusing a leftover cell of the same
 *    claim, leaving a duplicate or a claim the fence codec would change as it is, and carrying the held rows of a dropped fence.
 *  - Regression: the occupied row numbers come from the typed member `listFenceRowClaims` (master read them with raw SQL,
 *    which the Rust engine refuses). An engine that answers it, or the unfenced reads beside it, differently hands out a
 *    row number another fact already holds, which the next fence reconcile reads as the user's edit and expires.
 *  - Why existing coverage misses it: facts-purge.test.ts and facts-cycle-sites.test.ts compare each member alone on the
 *    engines; no parity file runs the adopter's own planning (`planUnfencedFacts`, `planFence`, `heldFenceFactRows`,
 *    `auditUnadoptableFacts`) on all three arms, and test/unfenced-facts-sweep-read-gst3490.test.ts runs the SQL engines
 *    through `executeRaw`.
 *  - Seam: none. Facts, pages and versions go through the typed members (`insertFact`, `insertFacts`, `putPage`,
 *    `mergeOntologyFact`); sources come from the harness fixture `createSource` with a checkout directory under /var/tmp;
 *    the page files are written to that directory. Fact ids are engine-dependent, so every observable names a row by its label.
 *    The write step (`fenceUnfencedFacts`) runs on the same brain and is compared by what the page file and the rows hold afterwards.
 */
import { describe, expect } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { renderFactsTable, replaceOrInsertFactsFence, type ParsedFact } from '../../src/core/facts-fence.ts';
import {
  auditUnadoptableFacts, fenceUnfencedFacts, heldFenceFactRows, planFence, planUnfencedFacts, type UnfencedFactRow,
} from '../../src/core/facts/unfenced-facts.ts';
import { serializePageToMarkdown } from '../../src/core/markdown.ts';
import { _resetWriteThroughCacheForTest } from '../../src/core/write-through.ts';
import { archiveSource, createSource, parityArms, recordFenceRetirement } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const SCRATCH = '/var/tmp';
const note = (title: string, body: string, frontmatter: Record<string, unknown> = {}) =>
  ({ type: 'note' as const, title, compiled_truth: body, timeline: '', frontmatter });

type Fact = Partial<Parameters<BrainEngine['insertFact']>[0]> & { fact: string };

/** A checkout under /var/tmp, removed with `done`; observables name paths relative to it. */
class Checkout {
  readonly dir = mkdtempSync(join(SCRATCH, 'gbrain-unfenced-parity-'));
  write(slug: string, body: string): string {
    const path = join(this.dir, `${slug}.md`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body, 'utf-8');
    return path;
  }
  read(slug: string): string { return readFileSync(join(this.dir, `${slug}.md`), 'utf-8'); }
  /** `text` with this checkout's directory replaced, so two arms' paths compare. */
  scrub(text: string): string { return text.split(this.dir).join('<checkout>'); }
  done(): void { rmSync(this.dir, { recursive: true, force: true }); }
}

/** Insert rows one by one and name each id by `label` (ids differ across arms). */
class Seed {
  readonly names = new Map<number, string>();
  constructor(readonly engine: BrainEngine) {}

  async one(label: string, input: Fact, sourceId = 'default'): Promise<number> {
    const r = await this.engine.insertFact({ entity_slug: null, source: 'chat', visibility: 'world', ...input } as never, { source_id: sourceId });
    expect(r.status).toBe('inserted');
    this.names.set(r.id, label);
    return r.id;
  }

  /** A row that holds a fence row number on `slug`'s page. */
  async fenced(label: string, slug: string, rowNum: number, input: Fact, sourceId = 'default'): Promise<number> {
    const out = await this.engine.insertFacts([{ entity_slug: null, source: 'fence', kind: 'fact', visibility: 'world', embedding: null, ...input, row_num: rowNum, source_markdown_slug: slug }] as never, { source_id: sourceId });
    this.names.set(out.ids[0]!, label);
    return out.ids[0]!;
  }

  name = (id: number | string) => this.names.get(Number(id)) ?? '<unknown-id>';
  label = (rows: Array<{ id: number | string }>) => rows.map((r) => this.name(r.id));
}

/** A fence row as a page file carries it. */
const cell = (rowNum: number, claim: string, extra: Partial<ParsedFact> = {}): ParsedFact => ({
  rowNum, active: true, claim, kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium', source: 'chat', ...extra,
});
const pageBody = (title: string, cells: ParsedFact[] | null) =>
  cells === null ? `# ${title}\n\nProse about ${title}.\n` : replaceOrInsertFactsFence(`# ${title}\n\nProse about ${title}.\n`, renderFactsTable(cells));

/** The plan, as stable data: the groups by label, the file each group would write, and the outcome with paths scrubbed. */
function viewPlan(plan: Awaited<ReturnType<typeof planUnfencedFacts>>, seed: Seed, checkouts: Checkout[]) {
  const scrub = (text: string) => checkouts.reduce((t, c) => c.scrub(t), text);
  const rel = (path: string) => scrub(path);
  return {
    managed: plan.managed,
    groups: [...plan.groups].map(([key, rows]) => [key.replace('\0', ' | '), seed.label(rows)] as const),
    files: [...plan.filePaths].map(([key, path]) => [key.replace('\0', ' | '), rel(path)] as const),
    databaseOnly: [...plan.databaseOnly].map(([key, reason]) => [key.replace('\0', ' | '), reason] as const),
    outcome: { ...plan.outcome, missing_files: plan.outcome.missing_files.map(scrub) },
  };
}

type Planned = Awaited<ReturnType<typeof planFence>>;
/** What `planFence` decided for a group, as stable data. */
function viewFence(fence: Planned, seed: Seed) {
  if ('warnings' in fence) return { warnings: fence.warnings };
  return {
    assignments: fence.assignments.map((a) => ({ id: seed.name(a.id), row_num: a.row_num, fact: a.fact })),
    rejected: fence.rejected.map((r) => ({ id: seed.name(r.fact_id), source_id: r.source_id, slug: r.slug, reason: r.reason, class: r.class })),
    body: fence.body,
  };
}

describe('engine parity: unfenced facts, planning and fence row numbers', () => {
  parityTest('an empty brain plans nothing, and a brain whose rows are all fenced, expired or ontology plans nothing', {
    methods: ['countUnfencedFactGroups', 'listSourceRoutingRows', 'mergeOntologyFact', 'expireFact'],
  }, async (engine, backend) => {
    const vault = new Checkout();
    try {
      await createSource(engine, backend, 'vault', {}, vault.dir);
      const seed = new Seed(engine);
      const empty = viewPlan(await planUnfencedFacts(engine), seed, [vault]);
      expect(empty.outcome).toMatchObject({ scanned: 0, fenced: 0, skipped_no_entity: 0, skipped_no_page: 0, pages_touched: 0, failed_pages: [], unadoptable_rows: [] });
      expect(empty.groups).toEqual([]);

      await engine.putPage('people/alice', note('Alice', 'Alice.'), { sourceId: 'vault' });
      vault.write('people/alice', pageBody('Alice', null));
      await seed.fenced('fenced-1', 'people/alice', 1, { fact: 'Alice is fenced', entity_slug: 'people/alice' }, 'vault');
      const expired = await seed.one('expired', { fact: 'Alice was expired', entity_slug: 'people/alice' }, 'vault');
      expect(await engine.expireFact(expired)).toBe(true);
      await engine.mergeOntologyFact({ entitySlug: 'people/alice', dimension: 'role', value: 'advisor', source: 'people/alice', validFrom: '2026-01-01', visibility: 'world', status: 'active' } as never);
      const none = viewPlan(await planUnfencedFacts(engine), seed, [vault]);
      expect(none.outcome.scanned).toBe(0);
      expect(none.groups).toEqual([]);
      expect(await planUnfencedFacts(engine, { sourceId: 'vault' }).then((p) => p.outcome.scanned)).toBe(0);
      return { empty, none };
    } finally { vault.done(); }
  });

  parityTest('planUnfencedFacts counts every row it cannot fence by its reason, and groups the rest per source and page', {
    methods: ['countUnfencedFactGroups', 'listUnfencedFactRows', 'listSourceRoutingRows', 'readPageFileOrigin', 'getSource'],
  }, async (engine, backend) => {
    const vault = new Checkout();
    const mirror = new Checkout();
    const clone = new Checkout();
    const old = new Checkout();
    const all = [vault, mirror, clone, old];
    try {
      _resetWriteThroughCacheForTest();
      await createSource(engine, backend, 'vault', {}, vault.dir);
      await createSource(engine, backend, 'nocheckout', {});
      await createSource(engine, backend, 'mirror', { mirror_read_only: true }, mirror.dir);
      await createSource(engine, backend, 'clone', { managed_clone: true }, clone.dir);
      await createSource(engine, backend, 'old', {}, old.dir);
      await archiveSource(engine, backend, 'old');
      const seed = new Seed(engine);
      const page = (slug: string, sourceId: string, extra: Record<string, unknown> = {}) =>
        engine.putPage(slug, { ...note(slug, `${slug}.`), ...extra } as never, { sourceId });
      await page('people/alice', 'default');
      await page('people/alice', 'vault');
      vault.write('people/alice', pageBody('Alice', null));
      await page('people/bob', 'vault', { source_path: 'people/bob.md' });
      await page('people/carol', 'vault', { source_path: 'people/carol.md' });
      await page('rules/me/no-cto', 'vault', { type: 'rule' });
      vault.write('rules/me/no-cto', pageBody('Rule', null));
      await page('people/alice', 'nocheckout');
      await page('people/alice', 'mirror');
      mirror.write('people/alice', pageBody('Alice', null));
      await page('people/alice', 'clone');
      clone.write('people/alice', pageBody('Alice', null));
      await page('people/alice', 'old');
      old.write('people/alice', pageBody('Alice', null));
      await page('people/gone', 'vault');
      await engine.softDeletePage('people/gone', { sourceId: 'vault' } as never);

      await seed.one('default-alice', { fact: 'Alice in default', entity_slug: 'people/alice' });
      await seed.one('default-loose', { fact: 'A loose claim' });
      await seed.one('noent', { fact: 'No entity here' }, 'vault');
      await seed.one('nopage', { fact: 'Entity with no page', entity_slug: 'people/nobody' }, 'vault');
      await seed.one('gone', { fact: 'Entity page was deleted', entity_slug: 'people/gone' }, 'vault');
      await seed.one('alice-2', { fact: 'Alice second', entity_slug: 'people/alice' }, 'vault');
      await seed.one('alice-1', { fact: 'Alice first', entity_slug: 'people/alice' }, 'vault');
      await seed.one('bob-1', { fact: 'Bob has no file', entity_slug: 'people/bob' }, 'vault');
      await seed.one('carol-1', { fact: 'Carol file is elsewhere', entity_slug: 'people/carol' }, 'vault');
      await seed.one('rule-1', { fact: 'A rule claim', entity_slug: 'rules/me/no-cto' }, 'vault');
      await seed.one('nocheckout-1', { fact: 'No checkout', entity_slug: 'people/alice' }, 'nocheckout');
      await seed.one('mirror-1', { fact: 'Mirror claim', entity_slug: 'people/alice' }, 'mirror');
      await seed.one('clone-1', { fact: 'Clone claim', entity_slug: 'people/alice' }, 'clone');
      await seed.one('old-1', { fact: 'Archived source claim', entity_slug: 'people/alice' }, 'old');
      await seed.fenced('fenced-1', 'people/alice', 1, { fact: 'Already fenced', entity_slug: 'people/alice' }, 'vault');

      const everywhere = viewPlan(await planUnfencedFacts(engine), seed, all);
      const onlyVault = viewPlan(await planUnfencedFacts(engine, { sourceId: 'vault' }), seed, all);
      const onlyMirror = viewPlan(await planUnfencedFacts(engine, { sourceId: 'mirror' }), seed, all);
      const nowhere = viewPlan(await planUnfencedFacts(engine, { sourceId: 'elsewhere' }), seed, all);
      expect(everywhere.outcome).toMatchObject({
        scanned: 14, skipped_no_entity: 2, skipped_no_local_path: 2, skipped_mirror_read_only: 1, skipped_url_clone: 1,
        skipped_archived: 0, skipped_rule_page: 1, skipped_no_page: 4, unbound_refused: [], failed_pages: [],
      });
      // bob has no recorded origin and carol records one, but neither file is on this host: both name the canonical path.
      expect(everywhere.outcome.missing_files.map((m) => m.split(' (')[0])).toEqual(['people/bob', 'people/carol']);
      expect(everywhere.outcome.missing_files[0]).toContain('canonical file <checkout>/people/bob.md does not exist on this host');
      // Group order is the byte order of source, entity, then id: the planned rows keep their insert order.
      expect(everywhere.groups.map(([key]) => key)).toContain('old | people/alice');
      expect(everywhere.groups.find(([key]) => key === 'vault | people/alice')![1]).toEqual(['alice-2', 'alice-1']);
      expect(onlyVault.outcome.scanned).toBe(8);
      expect(onlyMirror.outcome).toMatchObject({ scanned: 1, skipped_mirror_read_only: 1 });
      expect(nowhere.outcome.scanned).toBe(0);
      expect(nowhere.groups).toEqual([]);
      return { everywhere, onlyVault, onlyMirror, nowhere };
    } finally { all.forEach((c) => c.done()); }
  });

  /** The plan of `vault`, then `planFence` over each group against the page file the write path would read. */
  async function planAndFence(engine: BrainEngine, seed: Seed, vault: Checkout, sourceId = 'vault') {
    const plan = await planUnfencedFacts(engine, { sourceId });
    const fences: Record<string, ReturnType<typeof viewFence>> = {};
    for (const [key, group] of plan.groups) {
      const [source, slug] = key.split('\0');
      fences[`${source} | ${slug}`] = viewFence(await planFence(engine, source!, slug!, vault.read(slug!), group as UnfencedFactRow[]), seed);
    }
    return { plan: viewPlan(plan, seed, [vault]), fences };
  }

  parityTest('planFence numbers adopted rows above every row number the page holds, expired and conversation rows included, another source\'s or page\'s not', {
    methods: ['listFenceRowClaims', 'listUnfencedFactRows', 'insertFact', 'insertFacts'],
  }, async (engine, backend) => {
    const vault = new Checkout();
    try {
      await createSource(engine, backend, 'vault', {}, vault.dir);
      await createSource(engine, backend, 'other', {});
      const seed = new Seed(engine);
      await engine.putPage('people/alice', note('Alice', 'Alice.'), { sourceId: 'vault' });
      vault.write('people/alice', pageBody('Alice', [cell(1, 'Alice lives in Lima'), cell(2, 'Alice keeps bees')]));
      await seed.fenced('lima', 'people/alice', 1, { fact: 'Alice lives in Lima' }, 'vault');
      await seed.fenced('bees', 'people/alice', 2, { fact: 'Alice keeps bees' }, 'vault');
      const expired = await seed.fenced('expired-5', 'people/alice', 5, { fact: 'Alice rode horses' }, 'vault');
      expect(await engine.expireFact(expired)).toBe(true);
      await seed.fenced('conversation-7', 'people/alice', 7, { fact: 'Alice said hello', source: 'cli:extract-conversation-facts:segment' }, 'vault');
      // Neither another source's page of the same slug nor another page of this source holds a number of this page.
      await seed.fenced('other-source-20', 'people/alice', 20, { fact: 'Alice elsewhere' }, 'other');
      await seed.fenced('other-page-30', 'people/bob', 30, { fact: 'Bob row' }, 'vault');
      await seed.one('plain', { fact: 'Alice sings opera', entity_slug: 'people/alice', visibility: 'world' }, 'vault');
      await seed.one('typed', {
        fact: 'Alice raised the round', entity_slug: 'people/alice', visibility: 'private', kind: 'event', notability: 'high', confidence: 0.8,
        context: 'board deck', valid_from: new Date('2026-03-01T00:00:00Z'), valid_until: new Date('2026-09-30T12:30:00Z'),
        claim_metric: 'arr', claim_value: 1.5, claim_unit: 'USD', claim_period: 'year', attributed_to: 'user',
      } as never, 'vault');
      const out = await planAndFence(engine, seed, vault);
      const fence = out.fences['vault | people/alice'] as { assignments: Array<{ id: string; row_num: number }>; body: string };
      expect(fence.assignments.map((a) => `${a.id}:${a.row_num}`)).toEqual(['plain:8', 'typed:9']);
      expect(fence.body).toContain('| 8 | Alice sings opera | fact | 1.0 | world | medium |');
      expect(fence.body).toContain('| 9 | Alice raised the round | event | 0.8 | private | high | 2026-03-01 | 2026-09-30T12:30:00Z | chat | board deck | arr | 1.5 | USD | year | user |');
      return out;
    } finally { vault.done(); }
  });

  parityTest('planFence reuses a leftover cell of the same claim, leaves duplicates and keeps a private row private', {
    methods: ['listFenceRowClaims', 'listUnfencedFactRows', 'insertFact', 'insertFacts'],
  }, async (engine, backend) => {
    const vault = new Checkout();
    try {
      await createSource(engine, backend, 'vault', {}, vault.dir);
      const seed = new Seed(engine);
      await engine.putPage('people/alice', note('Alice', 'Alice.'), { sourceId: 'vault' });
      // 3: a leftover cell no row owns. 4: a cell its own row owns. 5: a cell whose number another claim holds.
      // 6: a leftover world cell, 7: a leftover private cell.
      vault.write('people/alice', pageBody('Alice', [
        cell(3, 'Leftover claim'), cell(4, 'Kept claim'), cell(5, 'Moved claim'), cell(6, 'Widened claim'), cell(7, 'Hidden claim', { visibility: 'private' }),
      ]));
      await seed.fenced('kept', 'people/alice', 4, { fact: 'Kept claim', source: 'chat' }, 'vault');
      await seed.fenced('squatter', 'people/alice', 5, { fact: 'Another claim at five' }, 'vault');
      await seed.one('leftover', { fact: 'Leftover claim', entity_slug: 'people/alice' }, 'vault');
      await seed.one('kept-again', { fact: 'Kept claim', entity_slug: 'people/alice' }, 'vault');
      await seed.one('moved', { fact: 'Moved claim', entity_slug: 'people/alice' }, 'vault');
      await seed.one('widened', { fact: 'Widened claim', entity_slug: 'people/alice', visibility: 'private' }, 'vault');
      await seed.one('hidden', { fact: 'Hidden claim', entity_slug: 'people/alice', visibility: 'world' }, 'vault');
      await seed.one('twin-world', { fact: 'Twin text', entity_slug: 'people/alice', visibility: 'world' }, 'vault');
      await seed.one('twin-private', { fact: 'Twin text', entity_slug: 'people/alice', visibility: 'private' }, 'vault');
      await seed.one('twin-world-copy', { fact: 'Twin text', entity_slug: 'people/alice', visibility: 'world' }, 'vault');
      const out = await planAndFence(engine, seed, vault);
      const fence = out.fences['vault | people/alice'] as { assignments: Array<{ id: string; row_num: number }>; rejected: Array<{ id: string; class: string }> };
      expect(fence.assignments.map((a) => `${a.id}:${a.row_num}`)).toEqual([
        'leftover:3', 'moved:8', 'widened:6', 'hidden:9', 'twin-world:10', 'twin-private:11',
      ]);
      expect(fence.rejected.map((r) => `${r.id}:${r.class}`)).toEqual(['kept-again:duplicate_claim', 'twin-world-copy:duplicate_claim']);
      return out;
    } finally { vault.done(); }
  });

  parityTest('planFence leaves a claim the fence codec would change as it is, and adopts a claim that differs by whitespace alone', {
    methods: ['listUnfencedFactRows', 'insertFact'],
  }, async (engine, backend) => {
    const vault = new Checkout();
    try {
      await createSource(engine, backend, 'vault', {}, vault.dir);
      const seed = new Seed(engine);
      await engine.putPage('people/alice', note('Alice', 'Alice.'), { sourceId: 'vault' });
      vault.write('people/alice', pageBody('Alice', null));
      const rows: Array<[string, string]> = [
        ['padded', '  Alice likes tea  '], ['crlf', 'Alice likes\r\ncoffee'], ['struck', '~~Alice quit~~'], ['empty', '   '],
        ['break', 'Alice<br>Bob'], ['plain', 'Alice paints'], ['pipe', 'Alice | Bob'],
      ];
      for (const [label, fact] of rows) await seed.one(label, { fact, entity_slug: 'people/alice' }, 'vault');
      const out = await planAndFence(engine, seed, vault);
      const fence = out.fences['vault | people/alice'] as { assignments: Array<{ id: string; row_num: number; fact: string }>; rejected: Array<{ id: string; class: string }> };
      expect(fence.assignments).toEqual([
        { id: 'padded', row_num: 1, fact: 'Alice likes tea' }, { id: 'crlf', row_num: 2, fact: 'Alice likes\ncoffee' },
        { id: 'plain', row_num: 3, fact: 'Alice paints' }, { id: 'pipe', row_num: 4, fact: 'Alice | Bob' },
      ]);
      expect(fence.rejected.map((r) => `${r.id}:${r.class}`)).toEqual(['struck:struck', 'empty:empty', 'break:line_break_markup']);
      // The audit reports the same rows by location only, from the same plan and files.
      const audit = await auditUnadoptableFacts(engine, await planUnfencedFacts(engine, { sourceId: 'vault' }));
      expect(audit.complete).toBe(true);
      const stopped = await auditUnadoptableFacts(engine, await planUnfencedFacts(engine, { sourceId: 'vault' }), { deadline: Date.now() - 1 });
      expect(stopped).toEqual({ records: [], complete: false });
      return { out, audit: { complete: audit.complete, records: audit.records.map((r) => ({ ...r, fact_id: seed.name(r.fact_id) })) } };
    } finally { vault.done(); }
  });

  parityTest('heldFenceFactRows and planFence carry the live rows a dropped facts fence held, and number new rows above them', {
    methods: ['listHeldFenceFactRows', 'listFenceRowClaims', 'listUnfencedFactRows', 'createVersion', 'listRecordedFenceItemKeys', 'listFenceVersionBodies', 'hasBodylessPageVersion'],
  }, async (engine, backend) => {
    const vault = new Checkout();
    try {
      await createSource(engine, backend, 'vault', {}, vault.dir);
      const seed = new Seed(engine);
      const held = [cell(1, 'Alice lives in Lima'), cell(2, 'Alice keeps bees', { visibility: 'private', confidence: 0.5 }), cell(3, 'Alice rode horses'), cell(6, 'Alice paints')];
      await engine.putPage('people/alice', note('Alice', pageBody('Alice', held)), { sourceId: 'vault' });
      await engine.createVersion('people/alice', { sourceId: 'vault' });
      // The rewrite that dropped the fence: rows 1 and 2 stay live and were held; row 3 was withdrawn; 4 was never in a fence;
      // 5 belongs to the conversation extractor, whose replay owns it; row 6 is stored private where the fence held it as world.
      await engine.putPage('people/alice', note('Alice', pageBody('Alice', null)), { sourceId: 'vault' });
      vault.write('people/alice', pageBody('Alice', null));
      await seed.fenced('lima', 'people/alice', 1, { fact: 'Alice lives in Lima', kind: 'event', context: 'in 2020', valid_from: new Date('2020-01-01T00:00:00Z'), notability: 'high' } as never, 'vault');
      await seed.fenced('bees', 'people/alice', 2, { fact: 'Alice keeps bees', visibility: 'private', confidence: 0.5 } as never, 'vault');
      const horses = await seed.fenced('horses', 'people/alice', 3, { fact: 'Alice rode horses' }, 'vault');
      expect(await engine.expireFact(horses)).toBe(true);
      await seed.fenced('never-held', 'people/alice', 4, { fact: 'Alice never held this' }, 'vault');
      await seed.fenced('conversation', 'people/alice', 5, { fact: 'Alice said hello', source: 'cli:extract-conversation-facts:segment' }, 'vault');
      await seed.fenced('narrowed', 'people/alice', 6, { fact: 'Alice paints', visibility: 'private' }, 'vault');
      await seed.fenced('other-source', 'people/alice', 9, { fact: 'Alice lives in Lima' }, 'default');
      await seed.one('new', { fact: 'Alice sings opera', entity_slug: 'people/alice' }, 'vault');

      const cells = await heldFenceFactRows(engine, 'vault', 'people/alice');
      expect(cells.map((c) => `${c.rowNum}:${c.claim}`)).toEqual(['1:Alice lives in Lima', '2:Alice keeps bees']);
      expect(cells[0]).toMatchObject({ active: true, kind: 'event', visibility: 'world', notability: 'high', validFrom: '2020-01-01', context: 'in 2020', confidence: 1 });
      expect(cells[1]).toMatchObject({ visibility: 'private', confidence: 0.5, notability: 'medium' });
      expect(await heldFenceFactRows(engine, 'default', 'people/alice')).toEqual([]);
      expect(await heldFenceFactRows(engine, 'vault', 'people/nobody')).toEqual([]);

      const out = await planAndFence(engine, seed, vault);
      const fence = out.fences['vault | people/alice'] as { assignments: Array<{ id: string; row_num: number }>; body: string };
      // Occupied rows run to 6, so the new row takes 7 and the held rows keep their own numbers in the section.
      expect(fence.assignments.map((a) => `${a.id}:${a.row_num}`)).toEqual(['new:7']);
      expect(fence.body.match(/^\| \d+ \| [^|]+/gm)?.map((l) => l.trimEnd())).toEqual(['| 1 | Alice lives in Lima', '| 2 | Alice keeps bees', '| 7 | Alice sings opera']);
      return { cells: cells.map((c) => ({ ...c })), out };
    } finally { vault.done(); }
  });

  parityTest('planFence stops with the repeated-marker warning and leaves the page and the rows alone', {
    methods: ['listUnfencedFactRows', 'insertFact'],
  }, async (engine, backend) => {
    const vault = new Checkout();
    try {
      await createSource(engine, backend, 'vault', {}, vault.dir);
      const seed = new Seed(engine);
      await engine.putPage('people/alice', note('Alice', 'Alice.'), { sourceId: 'vault' });
      const fence = renderFactsTable([cell(1, 'Alice lives in Lima')]);
      vault.write('people/alice', `# Alice\n\n## Facts\n\n${fence}\n\n## More\n\n${fence}\n`);
      await seed.one('row', { fact: 'Alice sings opera', entity_slug: 'people/alice' }, 'vault');
      const out = await planAndFence(engine, seed, vault);
      const view = out.fences['vault | people/alice'] as { warnings: string[] };
      expect(view.warnings).toHaveLength(1);
      expect(view.warnings[0]).toMatch(/repeated|REPEATED/);
      return out;
    } finally { vault.done(); }
  });

  parityTest('fenceUnfencedFacts writes the planned fence into the page file, stamps the rows, and leaves a page whose file drifted alone', {
    methods: ['listUnfencedFactRows', 'listFenceRowClaims', 'adoptFactIntoFence', 'readLiveStoredBody', 'getPage'],
  }, async (engine, backend) => {
    const vault = new Checkout();
    try {
      _resetWriteThroughCacheForTest();
      await createSource(engine, backend, 'vault', {}, vault.dir);
      const seed = new Seed(engine);
      const page = async (slug: string, title: string, cells: ParsedFact[] | null) => {
        await engine.putPage(slug, note(title, pageBody(title, cells)), { sourceId: 'vault' });
        const stored = (await engine.getPage(slug, { sourceId: 'vault' }))!;
        vault.write(slug, serializePageToMarkdown(stored, []));
      };
      await page('people/alice', 'Alice', [cell(1, 'Alice lives in Lima')]);
      await page('people/bob', 'Bob', null);
      await page('people/drift', 'Drift', null);
      writeFileSync(join(vault.dir, 'people/drift.md'), `${vault.read('people/drift')}\nEdited on disk after the last sync.\n`, 'utf-8');
      await seed.fenced('lima', 'people/alice', 1, { fact: 'Alice lives in Lima', source: 'chat' }, 'vault');
      await seed.fenced('conversation-4', 'people/alice', 4, { fact: 'Alice said hello', source: 'cli:extract-conversation-facts:segment' }, 'vault');
      await seed.one('alice-a', { fact: 'Alice sings opera', entity_slug: 'people/alice' }, 'vault');
      await seed.one('alice-b', { fact: '  Alice paints  ', entity_slug: 'people/alice', kind: 'preference', visibility: 'private' }, 'vault');
      await seed.one('alice-struck', { fact: '~~Alice quit~~', entity_slug: 'people/alice' }, 'vault');
      await seed.one('bob-a', { fact: 'Bob plays chess', entity_slug: 'people/bob' }, 'vault');
      await seed.one('drift-a', { fact: 'Drift is unchanged', entity_slug: 'people/drift' }, 'vault');

      const plan = await planUnfencedFacts(engine, { sourceId: 'vault' });
      const outcome = await fenceUnfencedFacts(engine, plan);
      const claims = async (slug: string) => (await engine.listFenceRowClaims('vault', slug))
        .map((r) => `${Number(r.row_num)}:${r.fact}:${r.source}`).sort();
      const after = await planUnfencedFacts(engine, { sourceId: 'vault' });
      const result = {
        outcome: { ...outcome, missing_files: [], unadoptable_rows: outcome.unadoptable_rows.map((r) => ({ ...r, fact_id: seed.name(r.fact_id) })) },
        files: { alice: vault.read('people/alice'), bob: vault.read('people/bob'), drift: vault.read('people/drift') },
        rows: { alice: await claims('people/alice'), bob: await claims('people/bob'), drift: await claims('people/drift') },
        remaining: viewPlan(after, seed, [vault]).groups,
        rescanned: after.outcome.scanned,
      };
      expect(result.outcome).toMatchObject({ fenced: 3, pages_touched: 2, fenced_slugs: ['people/alice', 'people/bob'], write_errors: 0 });
      expect(result.outcome.failed_pages).toHaveLength(2);
      expect(result.outcome.failed_pages.some((f) => f.startsWith('people/alice (fence_unrenderable: 1 row(s), struck)'))).toBe(true);
      expect(result.rows.alice).toEqual([
        '1:Alice lives in Lima:chat', '4:Alice said hello:cli:extract-conversation-facts:segment', '5:Alice sings opera:chat', '6:Alice paints:chat',
      ]);
      expect(result.rows.bob).toEqual(['1:Bob plays chess:chat']);
      expect(result.rows.drift).toEqual([]);
      expect(result.files.alice).toContain('| 5 | Alice sings opera |');
      expect(result.files.alice).toContain('| 6 | Alice paints | preference | 1.0 | private |');
      expect(result.files.drift).not.toContain('Drift is unchanged');
      return result;
    } finally { vault.done(); _resetWriteThroughCacheForTest(); }
  });

  parityTest('planUnfencedFacts keeps a page database-only when write-through is off, or when the unbound-source policy allows it', {
    methods: ['setConfig', 'getConfig', 'listUnfencedFactRows', 'readPageFileOrigin', 'readSourceRow'],
  }, async (engine, backend) => {
    const vault = new Checkout();
    try {
      _resetWriteThroughCacheForTest();
      await createSource(engine, backend, 'vault', {}, vault.dir);
      const seed = new Seed(engine);
      await engine.putPage('people/alice', note('Alice', 'Alice.'), { sourceId: 'vault' });
      vault.write('people/alice', pageBody('Alice', null));
      await engine.putPage('people/bob', note('Bob', 'Bob.'), { sourceId: 'vault' });
      await seed.one('alice-1', { fact: 'Alice sings', entity_slug: 'people/alice' }, 'vault');
      await seed.one('bob-1', { fact: 'Bob plays', entity_slug: 'people/bob' }, 'vault');
      const inspect = async () => viewPlan(await planUnfencedFacts(engine, { sourceId: 'vault' }), seed, [vault]);
      const normal = await inspect();
      await engine.setConfig('persistence.unbound_write', 'database_only');
      const unbound = await inspect();
      await engine.setConfig('sync.write_through', 'off');
      _resetWriteThroughCacheForTest();
      const off = await inspect();
      expect(normal.files).toEqual([['vault | people/alice', '<checkout>/people/alice.md']]);
      // A page with no recorded origin and no file: a multi-process engine (Postgres) refuses its rows until the policy allows
      // a database-only fence (#6608); a single-process engine (PGLite, Rust) claims the source, so the file is just missing there.
      // That difference is by design (autoClaimsUnboundSource), so it is asserted per engine and not compared.
      if (backend === 'postgres') {
        expect(normal.outcome.unbound_refused).toEqual([{ source_id: 'vault', slug: 'people/bob', rows: 1 }]);
        expect(unbound.databaseOnly.map(([key, reason]) => `${key}:${reason}`)).toEqual(['vault | people/bob:unbound_source']);
      } else {
        expect(normal.outcome.unbound_refused).toEqual([]);
        expect(unbound.databaseOnly).toEqual([]);
        expect(unbound.outcome.skipped_no_page).toBe(1);
      }
      expect(off.files).toEqual([]);
      expect(off.databaseOnly.map(([key, reason]) => `${key}:${reason}`)).toContain('vault | people/alice:disabled_by_config');
      return { aliceFile: normal.files, off: off.databaseOnly.filter(([key]) => key === 'vault | people/alice'), offOutcome: { scanned: off.outcome.scanned, fenced: off.outcome.fenced } };
    } finally { vault.done(); _resetWriteThroughCacheForTest(); }
  });
});
