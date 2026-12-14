import { expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { wrapShadowEngine } from '../../src/shadow/wrapper.ts';
import { newMirrorCounters } from '../../src/shadow/mirror.ts';
import { createWriteSampler } from '../../src/shadow/write-capture.ts';
import { writeFamily } from '../../src/shadow/write-compare.ts';
import { memberKind } from '../../src/shadow/write-map.ts';
import { followerEffect } from './shadow-follower-effect.ts';
import { tallyOn } from '../helpers/shadow-write-compare-scenarios.ts';
import { mkdtempSync, rmSync } from 'node:fs';
/** Authoring gate: raw DELETE parity, all carried cascades, transaction routing, held no-call and strict native void. */
import { parityArms, basisEmbedding, createSource } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { deleteCanonicalTakeRows as nativeDelete } from '../../src/core/rust-engine/store-members/takes.ts';
import { DELETE_TAKE_ROWS_SQL } from '../../src/core/engine-sql/takes.ts';
const { arms, resetArm, parityTest } = parityArms(testBackends());
const SQL = 'DELETE FROM takes WHERE page_id=$1 AND row_num=ANY($2::integer[])';
type Lane = BrainEngine & { deleteCanonicalTakeRows(id: number, rows: readonly number[]): Promise<unknown[]> };

test('canonical take delete preserves raw followerEffect and writeFamily/tally for empty and non-empty deletes', async () => {
  for (const rows of [[], [1, 3]]) {
    const results = [];
    for (const member of ['executeRaw', 'deleteCanonicalTakeRows']) {
      const batches: any[] = [], lines: any[] = [];
      const writes = createWriteSampler({ rate: 1, active: () => true, send(line) { lines.push(JSON.parse(line)); return true; } });
      const wrapped = wrapShadowEngine({ executeRaw: async () => [], deleteCanonicalTakeRows: async () => [] } as never,
        { counters: newMirrorCounters(), offer() {}, active: () => true } as never,
        { sampleRate: 0, writes, follow: { sink: { publish: b => batches.push(b) } } });
      const args = member === 'executeRaw' ? [SQL, [1, rows]] : [1, rows];
      await (wrapped as any)[member](...args);
      await new Promise(resolve => setImmediate(resolve));
      expect(writeFamily(member, member === 'executeRaw' ? [SQL] : undefined, args)).toBe('takes');
      expect(lines.map(({ op, ...rest }) => rest)).toEqual([{ t: 'write', outcome: 'capability_missing', family: 'takes' }]);
      const dir = mkdtempSync('/var/tmp/canonical-take-tally-');
      try {
        const { tally, counts } = tallyOn(dir);
        for (const line of lines) tally.note(line.outcome, line.family, 1);
        expect(tally.save()).toBe(true);
        const c = counts();
        results.push({ effect: await followerEffect(batches, { takes: ['takes'], marks: ['owner_only_marks'], both: ['takes', 'owner_only_marks'] }),
          tally: { comparable: c.comparable, uncomparable: c.uncomparable, unexplained: c.unexplained_difference, missing: c.capability_missing, families: c.capability_missing_by_family } });
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
    expect(results[1]).toEqual(results[0]);
    expect(results[0]!.tally).toEqual({ comparable: 0, uncomparable: 0, unexplained: 0, missing: 1, families: { takes: 1 } });
  }
  expect(memberKind('deleteCanonicalTakeRows')).toBe('mapped');
});

parityTest('canonical take delete returns the raw empty rows and keeps other pages and unselected rows', {
  methods: ['putPage', 'addTakesBatch', 'listTakes', 'deleteCanonicalTakeRows'],
}, async e => {
  const page = await e.putPage('notes/delete', { type: 'note', title: 'Delete', compiled_truth: 'Body.' });
  const other = await e.putPage('notes/control', { type: 'note', title: 'Control', compiled_truth: 'Body.' });
  for (const page_id of [page.id, other.id]) await e.addTakesBatch([1, 2].map(row_num => ({ page_id, row_num, claim: `claim ${row_num}`, kind: 'take', holder: 'world' })));
  expect(await e.deleteCanonicalTakeRows(page.id, [])).toEqual([]);
  expect(await e.deleteCanonicalTakeRows(page.id, [1, 1, 999])).toEqual([]);
  const answer = { left: (await e.listTakes({ page_id: page.id })).map(t => t.row_num).sort((a, b) => a - b), control: (await e.listTakes({ page_id: other.id })).map(t => t.row_num).sort((a, b) => a - b) };
  expect(answer).toEqual({ left: [2], control: [1, 2] });
  return answer;
});

test('canonical take native adapter accepts only null and reports storage failures loudly', async () => {
  for (const result of [undefined, [], {}, false, 0, '']) {
    await expect(nativeDelete({ deleteTakeRows: async () => result } as never, 1, [2])).rejects.toMatchObject({ code: 'store_corrupt' });
  }
  expect(await nativeDelete({ deleteTakeRows: async () => null } as never, 1, [])).toEqual([]);
  await expect(nativeDelete({ deleteTakeRows: async () => { throw Object.assign(new Error('disk failed'), { code: 'store_io' }); } } as never, 1, [2])).rejects.toMatchObject({ code: 'rust_store_unreadable' });
});

for (const backend of [...testBackends(), ...(process.env.GBRAIN_TEST_RUST_ARM === '1' ? ['rust'] : [])]) {
  test(`take delete transaction executor and synchronous pipeline ${backend}`, async () => {
    const arm = arms().find(a => a.backend === backend)!; await resetArm(arm);
    await arm.engine.transaction(async tx => {
      const page = await tx.putPage('notes/tx-delete', { type: 'note', title: 'Tx', compiled_truth: 'Body.' });
      await tx.addTakesBatch([{ page_id: page.id, row_num: 1, claim: 'tx take', kind: 'take', holder: 'world' }]);
      const { pipelined } = await import('../../src/core/page-state/transactions.ts');
      const sent: string[] = [];
      const handle = tx as any;
      if (backend === 'rust') {
        const { brain } = (tx as RustEngine).openStore('take-delete-test'); const original = brain.deleteTakeRows;
        brain.deleteTakeRows = (...args: unknown[]) => { sent.push('delete'); return original.apply(brain, args); };
        try { await pipelined(tx, [() => { sent.push('checkTakes'); return Promise.resolve([]); }, () => tx.deleteCanonicalTakeRows(page.id, [1])]); }
        finally { brain.deleteTakeRows = original; }
      } else {
        const descriptor = Object.getOwnPropertyDescriptor(tx, 'engineSql'), auto = Object.getOwnPropertyDescriptor(tx, 'autocommitSql');
        const executor = handle.engineSql; const seen: unknown[] = [];
        Object.defineProperty(tx, 'engineSql', { configurable: true, get: () => new Proxy(executor, { get(target, key) {
          if (key === 'executeRaw') return (sql: string, args: unknown[]) => { sent.push('delete'); seen.push([sql, args]); return target.executeRaw(sql, args); };
          const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value;
        } }) });
        Object.defineProperty(tx, 'autocommitSql', { configurable: true, get() { throw new Error('autocommit forbidden'); } });
        try {
          await pipelined(tx, [() => { sent.push('checkTakes'); return Promise.resolve([]); }, () => tx.deleteCanonicalTakeRows(page.id, [1])]);
          expect(seen).toEqual([[SQL, [page.id, [1]]]]);
        } finally {
          if (descriptor) Object.defineProperty(tx, 'engineSql', descriptor); else delete handle.engineSql;
          if (auto) Object.defineProperty(tx, 'autocommitSql', auto); else delete handle.autocommitSql;
        }
      }
      expect(sent).toEqual(['checkTakes', 'delete']);
      expect(await tx.listTakes({ page_id: page.id })).toEqual([]);
    });
  }, 60_000);
}

// The catalog does not carry drift_decisions or take_domain_assignments on Rust (pre-existing limit).
// Synthesis evidence is observed without rewriting it: a synthesis page with evidence has no raw-provenance gap.
for (const backend of [...testBackends(), ...(process.env.GBRAIN_TEST_RUST_ARM === '1' ? ['rust'] : [])]) {
  test(`take cascade differential ${backend}: evidence horizon vector and owner-only mark survive by relation`, async () => {
    const arm = arms().find(a => a.backend === backend)!;
    const run = async (raw: boolean) => {
      await resetArm(arm); const e = arm.engine;
      await createSource(e, backend as never, 'private-origin', { owner_only: true });
      const page = await e.putPage('notes/origin', { type: 'note', title: 'Origin', compiled_truth: 'Body.' }, { sourceId: 'private-origin' });
      const control = await e.putPage('notes/control', { type: 'note', title: 'Control', compiled_truth: 'Body.' });
      const synths = [];
      for (const n of [1, 2]) synths.push(await e.putPage(`notes/synth-${n}`, { type: 'synthesis', title: 'Synthesis', compiled_truth: 'Body.' }));
      await e.addTakesBatch([1, 2].map(row_num => ({ page_id: page.id, row_num, claim: `cascade ${row_num}`, kind: 'take', holder: 'world' })));
      await e.addTakesBatch([{ page_id: control.id, row_num: 1, claim: 'control', kind: 'take', holder: 'world' }]);
      const takes = (await e.listTakes({ page_id: page.id })).sort((a, b) => a.row_num - b.row_num);
      for (const [i, take] of takes.entries()) {
        await e.upsertTakeHorizon({ takeId: take.id, claimSha256: 'a'.repeat(64), horizonDate: '2027-01-01', basis: 'owner' });
        await e.addSynthesisEvidence([{ synthesis_page_id: synths[i]!.id, take_page_id: page.id, take_row_num: take.row_num, citation_index: i }]);
      }
      await e.updateTakeEmbeddings(takes.map((t, i) => ({ take_id: t.id, embedding: basisEmbedding(i), claim: t.claim, model: 'embed-test' })));
      // A derived open page needs a durable owner-only mark after its private input disappears.
      await e.recordDerivationEdges({ table: 'pages', id: String(control.id) }, 'default', [{ table: 'takes', id: String(takes[0]!.id) }]);
      const brain = backend === 'rust' ? (e as RustEngine).openStore('cascade observations').brain : null;
      const gaps = async () => brain ? await brain.readRawProvenanceGaps() : await (await import('../../src/core/engine-sql/doctor-pages.ts')).readRawProvenanceGaps(e.executeRaw.bind(e));
      expect(await gaps()).toEqual({ count: 0, slugs: [] });
      expect((await e.listTakeHorizons(takes.map(t => t.id))).length).toBe(2);
      expect((await e.getTakeEmbeddings(takes.map(t => t.id))).size).toBe(2);
      if (brain) {
        expect(await brain.hasTable({ table: 'drift_decisions' })).toBe(false);
        expect(await brain.hasTable({ table: 'take_domain_assignments' })).toBe(false);
      } else {
        for (const t of takes) {
          await e.executeRaw('INSERT INTO drift_decisions(take_id,page_id,row_num,recommended_weight) VALUES($1,$2,$3,0.5)', [t.id, page.id, t.row_num]);
          await e.executeRaw("INSERT INTO take_domain_assignments(take_id,domain,pack) VALUES($1,'fixture','fixture')", [t.id]);
        }
      }
      const remove = (id: number, rows: readonly number[]) => raw ? e.executeRaw(SQL, [id, rows]) : e.deleteCanonicalTakeRows(id, rows);
      expect(await remove(page.id, [])).toEqual([]);
      expect(await remove(page.id, [1, 1, 999])).toEqual([]);
      const answer = {
        rows: (await e.listTakes({ page_id: page.id })).map(t => t.row_num),
        control: (await e.listTakes({ page_id: control.id })).map(t => t.row_num),
        horizons: (await e.listTakeHorizons(takes.map(t => t.id))).map(h => takes.find(t => t.id === h.take_id)!.row_num),
        vectors: [...(await e.getTakeEmbeddings(takes.map(t => t.id))).keys()].map(id => takes.find(t => t.id === id)!.row_num),
        evidence: await gaps(),
      };
      expect(answer).toEqual({ rows: [2], control: [1], horizons: [2], vectors: [2], evidence: { count: 1, slugs: ['notes/synth-1'] } });
      if (brain) {
        expect((await brain.readWhoCanReadRows('notes/control', 'default', 'fn'))[0].owner_only).toBe(true);
        expect((await e.ownerOnlyMarkTriggers()).held).toBe(true);
      } else {
        const marks = await e.executeRaw('SELECT row_table,row_id FROM owner_only_marks WHERE row_table=$1 AND row_id=$2', ['pages', String(control.id)]);
        expect(marks).toEqual([{ row_table: 'pages', row_id: String(control.id) }]);
        for (const table of ['drift_decisions', 'take_domain_assignments']) {
          const rows = await e.executeRaw<{ take_id: string | number }>(`SELECT take_id FROM ${table} ORDER BY take_id`);
          expect(rows.map(r => takes.find(t => t.id === Number(r.take_id))!.row_num)).toEqual([2]);
        }
      }
      return answer;
    };
    const typed = await run(false);
    if (backend !== 'rust') expect(await run(true)).toEqual(typed);
  }, 90_000);
}

for (const backend of testBackends()) test(`canonical projection ${backend}: held makes no delete call, parsed deletion follows checkTakes synchronously`, async () => {
  const arm = arms().find(a => a.backend === backend)!;
  const { parseMarkdown } = await import('../../src/core/markdown.ts');
  const { prepareCanonicalProjections } = await import('../../src/core/persistence/canonical-projections.ts');
  const fence = (rows: string) => `<!--- gbrain:takes:begin -->\n| # | claim | kind | who | weight | since | source |\n|---|---|---|---|---|---|---|\n${rows}\n<!--- gbrain:takes:end -->`;
  for (const held of [true, false]) {
    await resetArm(arm); const e = arm.engine;
    const prior = parseMarkdown(`---\ntype: note\ntitle: Pipeline\n---\n${fence('| 1 | original | take | brain | 0.5 | 2025-01 | notes |')}`, 'notes/pipeline');
    const page = await e.putPage('notes/pipeline', prior);
    await e.addTakesBatch([{ page_id: page.id, row_num: 1, claim: 'original', kind: 'take', holder: 'brain' }]);
    const snapshot = (await e.readPageSnapshot('notes/pipeline', { sourceId: 'default' }))!;
    const next = parseMarkdown(`---\ntype: note\ntitle: Pipeline\n---\n${held ? 'Fence absent.' : fence('')}`, 'notes/pipeline');
    const project = await prepareCanonicalProjections(e, next, 'notes/pipeline', 'default', snapshot, 'editing');
    await e.transaction(async tx => {
      const seen: string[] = [];
      const check = tx.matchTakeRows.bind(tx), remove = tx.deleteCanonicalTakeRows.bind(tx), raw = tx.executeRaw.bind(tx);
      // A pending collision read proves deletion sends before its promise settles, not in a later pipeline.
      const checked = Promise.withResolvers<number[]>();
      tx.matchTakeRows = (id, rows, limit) => { seen.push('check'); void check(id, rows, limit).then(checked.resolve, checked.reject); return checked.promise; };
      tx.deleteCanonicalTakeRows = (id, rows) => { seen.push('delete'); expect(seen).toEqual(['check', 'delete']); expect(rows).toEqual([1]); return remove(id, rows); };
      tx.executeRaw = ((sql: string, params: unknown[]) => { if (sql.startsWith('DELETE FROM takes')) throw new Error('canonical raw DELETE forbidden'); return raw(sql, params); }) as typeof tx.executeRaw;
      try { await project(tx, page.id); } finally { tx.matchTakeRows = check; tx.deleteCanonicalTakeRows = remove; tx.executeRaw = raw; }
      expect(seen).toEqual(held ? ['check'] : ['check', 'delete']);
      expect((await tx.listTakes({ page_id: page.id })).map(t => t.row_num)).toEqual(held ? [1] : []);
    });
  }
}, 60_000);
