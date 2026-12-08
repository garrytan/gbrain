import { expect, test } from 'bun:test';
import { parseStubAllowlist, readStubTree, stubFindings, type StubRule } from './stubguard.ts';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

type Files = Map<string, string | null>;
const catalog = 'src/core/rust-engine/store-members/catalog.ts';
const native = 'rust/crates/gbrain-store/src/trust/write_gate.rs';
const typed = 'src/core/rust-engine/store-members/trust-write-gate.ts';
const rule = (changes: Partial<StubRule> = {}): StubRule => ({
  id: 'holds', kind: 'catalog-null', file: catalog, selector: 'TABLE_CAPABILITY/write_gate_holds',
  tables: ['write_gate_holds'], rustFiles: [native], nativeWriters: ['upsert_write_gate_hold'],
  typedWriters: ['upsertWriteGateHold'], reason: 'Only an actually absent hold store may answer absent.', ...changes,
});
const fixture = (): Files => new Map([[catalog, 'const TABLE_CAPABILITY = { write_gate_holds: null };']]);
const codes = (f: Files, rules = [rule()]) => stubFindings(f, rules).map(x => x.code);

test('absent table with specific named reason is the only allowed catalog stub', () => {
  expect(codes(fixture())).toEqual([]);
});
test('fail-first: same catalog source becomes invalid when the native writer moves', () => {
  const f = fixture();
  f.set(native, 'impl Store { pub fn upsert_write_gate_hold(&self) {} }');
  expect(codes(f)).toContain('writer-backed-stub');
});
test('moving the named native writer to another module does not reopen an absent-store waiver', () => {
  const f = fixture();
  f.set('rust/crates/gbrain-store/src/new_writer.rs', 'impl Store { pub fn upsert_write_gate_hold(&self) {} }');
  expect(codes(f)).toContain('writer-backed-stub');
});
test('fail-first: schema table alone closes an absent-table waiver', () => {
  const f = fixture();
  f.set('rust/crates/gbrain-store/src/schema.rs', 'const HOLDS: TableDefinition<u64, str> = TableDefinition::new("write_gate_holds");');
  expect(codes(f)).toContain('writer-backed-stub');
});
test('fail-first: a typed Rust writer alone closes a waiver', () => {
  const f = fixture();
  f.set(typed, 'export const upsertWriteGateHold = (brain, input) => storeCall({}, () => brain.upsertWriteGateHold(input));');
  expect(codes(f)).toContain('writer-backed-stub');
});
test('comments, suffix substrings, and test files are not writer evidence', () => {
  const f = fixture();
  f.set(native, '// pub fn upsert_write_gate_hold(&self) {}\nfn upsert_write_gate_hold_fixture() {}');
  f.set('rust/crates/gbrain-store/tests/holds.rs', 'pub fn upsert_write_gate_hold() {}');
  expect(codes(f)).toEqual([]);
});
test('no reason/table row cannot authorize a discovered catalog null', () => {
  expect(codes(fixture(), [])).toContain('unclassified-stub');
  expect(() => parseStubAllowlist('id\tkind\tfile\tselector\ttables\trust_files\tnative_writers\ttyped_writers\treason\nx\tcatalog-null\tx.ts\tx/y\t-\t-\t-\t-\twhy')).toThrow();
});
test('unknown catalog nulls are detected, not silently covered by an existing row', () => {
  const f = fixture(); f.set(catalog, 'const TABLE_CAPABILITY = { write_gate_holds: null, new_real_table: null };');
  expect(codes(f)).toContain('unclassified-stub');
});
for (const empty of ['[]', 'null', '0']) test(`fail-first: Rust-only ${empty} must have reason and tables and cannot outlive its writer`, () => {
  const file = 'src/core/ops/example.ts';
  const f: Files = new Map([[file, `export function read(engine) { if (engine.kind === 'rust') return ${empty}; return engine.executeRaw('SELECT * FROM write_gate_holds'); }`]]);
  expect(codes(f, [])).toContain('unclassified-stub');
  const r = rule({ id: 'generic', kind: 'empty-return', file, selector: 'read' });
  expect(codes(f, [r])).toEqual([]);
  f.set(native, 'impl Store { pub fn upsert_write_gate_hold(&self) {} }');
  expect(codes(f, [r])).toContain('writer-backed-stub');
});
test('an uncalled nested callback empty return is not the outer reader answer', () => {
  const f: Files = new Map([['src/core/ops/example.ts', "function read(engine) { if(engine.kind === 'rust') { const optional = () => { return []; }; return engine.listFacts(); } return rows; }"]]);
  expect(codes(f, [])).toEqual([]);
});
test('optional question-mode null is not a reader-empty result', () => {
  const f: Files = new Map([['src/core/ops/example.ts', 'function read(engine) { const question = !lacksRawSql(engine) ? text : null; return engine.listFacts(question); }']]);
  expect(codes(f, [])).toEqual([]);
});
test('ordinary empty-input validation and unrelated engine kinds are not Rust stubs', () => {
  const f: Files = new Map([['src/core/ops/example.ts', "function read(engine, xs) { if (!xs.length) return []; if (engine.kind === 'postgres') return null; return engine.readRows(); }"]]);
  expect(codes(f, [])).toEqual([]);
});
test('trust explain executeRaw(to_regclass) fails even if a typed reader follows it', () => {
  const file = 'src/core/trust/review.ts';
  const f: Files = new Map([[file, "async function gateReceipts(engine) { const [x] = await engine.executeRaw(`SELECT to_regclass('write_gate_receipts')`); if(!x) return []; return engine.listWriteGateReceiptsFor(); }"]]);
  const r = rule({ kind: 'raw-catalog', file, selector: 'gateReceipts' });
  expect(codes(f, [r])).toContain('raw-catalog-reader');
  f.set(file, 'async function gateReceipts(engine) { return []; }');
  expect(codes(f, [r])).toContain('unproved-catalog-reader');
  f.set(file, 'async function gateReceipts(engine) { return engine.listWriteGateReceiptsFor(); }');
  f.set(typed, 'export const listWriteGateReceiptsFor = (brain) => brain.listWriteGateReceiptsFor();');
  f.set(native, 'impl Store { pub fn list_write_gate_receipts_for(&self) { self.read_rows() } }');
  expect(codes(f, [r])).toEqual([]);
});
test('only the named trust-explain site permits one master SQL probe after a Rust typed branch', () => {
  const file = 'src/core/trust/review.ts';
  const split = `async function gateReceipts(engine) {
    if (engine.kind === 'rust') { const rows = await engine.listWriteGateReceiptsFor(); return rows; }
    const [x] = await engine.executeRaw(\`SELECT to_regclass('write_gate_receipts')\`); return x;
  }`;
  const r = rule({ id: 'trust-explain-regclass', kind: 'raw-catalog', file, selector: 'gateReceipts' });
  const f: Files = new Map([[file, split]]);
  expect(codes(f, [r])).toEqual([]);
  f.set(file, split.replace("engine.kind === 'rust'", "engine.kind === 'pglite'"));
  expect(codes(f, [r])).toContain('raw-catalog-reader');
  f.set(file, split.replace('gateReceipts', 'otherReader'));
  expect(codes(f, [r])).toContain('missing-reader-selector');
  f.set(file, `${split}\nasync function standingPreferences(engine) { return engine.executeRaw(\`SELECT to_regclass('write_gate_receipts')\`); }`);
  const elsewhere = rule({ id: 'other-raw-reader', kind: 'raw-catalog', file, selector: 'standingPreferences' });
  expect(codes(f, [elsewhere])).toContain('raw-catalog-reader');
  const otherFile = 'src/core/trust/other.ts';
  f.set(otherFile, "async function gateReceipts(engine) { return engine.executeRaw(`SELECT to_regclass('write_gate_receipts')`); }");
  expect(codes(f, [rule({ id: 'other-file-raw-reader', kind: 'raw-catalog', file: otherFile, selector: 'gateReceipts' })])).toContain('raw-catalog-reader');
});
test('catalog reader may reach storage through two same-crate private helpers', () => {
  const f: Files = new Map([['src/core/trust/review.ts', 'async function gateReceipts(engine) { return engine.listWriteGateReceiptsFor(); }'],
    [typed, 'export const listWriteGateReceiptsFor = (brain) => brain.listWriteGateReceiptsFor();'],
    [native, 'impl Store { pub fn list_write_gate_receipts_for(&self) { receipts_of(); } } fn receipts_of() { stored_receipts(); } fn stored_receipts() { scan_prefix(); }']]);
  expect(codes(f, [rule({ kind: 'raw-catalog', file: 'src/core/trust/review.ts', selector: 'gateReceipts' })])).toEqual([]);
});
test('catalog reader helper traversal rejects public, constant, and over-depth helper chains', () => {
  const r = rule({ kind: 'raw-catalog', file: 'src/core/trust/review.ts', selector: 'gateReceipts' });
  const f: Files = new Map([['src/core/trust/review.ts', 'async function gateReceipts(engine) { return engine.listWriteGateReceiptsFor(); }'],
    [typed, 'export const listWriteGateReceiptsFor = (brain) => brain.listWriteGateReceiptsFor();'],
    [native, 'impl Store { pub fn list_write_gate_receipts_for(&self) { first(); } } fn first() { return; }']]);
  expect(codes(f, [r])).toContain('unproved-catalog-reader');
  f.set(native, 'impl Store { pub fn list_write_gate_receipts_for(&self) { first(); } } pub fn first() { scan_prefix(); }');
  expect(codes(f, [r])).toContain('unproved-catalog-reader');
  f.set(native, 'impl Store { pub fn list_write_gate_receipts_for(&self) { first(); } } fn first() { /* scan_prefix() */ }');
  expect(codes(f, [r])).toContain('unproved-catalog-reader');
  f.set(native, 'impl Store { pub fn list_write_gate_receipts_for(&self) { first(); } } fn first() { second(); } fn second() { third(); } fn third() { scan_prefix(); }');
  expect(codes(f, [r])).toContain('unproved-catalog-reader');
  f.set(native, 'impl Store { pub fn list_write_gate_receipts_for(&self) { first(); } } fn first() { list_write_gate_receipts_for(); scan_prefix(); }');
  expect(codes(f, [r])).toContain('unproved-catalog-reader');
});
function slots(skip = true): { f: Files; r: StubRule } {
  const file = 'src/core/search/slot-ends.ts';
  const r = rule({ kind: 'skipped-reader', file, selector: 'applySlotEnds', tables: ['facts'],
    rustFiles: ['rust/crates/gbrain-store/src/facts.rs'], nativeWriters: ['insert_facts'], typedWriters: ['insertFacts'] });
  const f: Files = new Map([
    [file, `async function applySlotEnds(engine) { let unslottedRows = []; ${skip ? 'if (!lacksRawSql(engine)) {' : ''} unslottedRows = await readUnslottedTransitionRows(engine); ${skip ? '}' : ''} return unslottedRows; }`],
    ['src/core/search/fact-relevance.ts', "async function readUnslottedTransitionRows(engine) { return engine.executeRaw('SELECT * FROM facts'); }"],
    ['rust/crates/gbrain-store/src/facts.rs', 'impl Store { pub fn insert_facts(&self) {} }'],
  ]);
  return { f, r };
}
test('skipped unslotted transition reader fails when facts are writable; divergent seeded parity is not closure', () => {
  const { f, r } = slots();
  f.set('test/engine-parity/slot-ends-unslotted-gap.test.ts', "await engine.insertFacts([transition]); expect(got).toEqual(backend === 'rust' ? dayD : dayC);");
  expect(codes(f, [r])).toContain('writer-backed-stub');
});
test('an early Rust return of existing rows is a skipped transition reader, not closure', () => {
  const { f, r } = slots(false);
  f.set(r.file, f.get(r.file)!.replace('let unslottedRows = [];', 'if(lacksRawSql(engine)) return rows; let unslottedRows = [];'));
  expect(codes(f, [r])).toContain('writer-backed-stub');
});
test('removing skip alone is not a fix: remaining raw helper still fails', () => {
  const { f, r } = slots(false);
  expect(codes(f, [r])).toContain('raw-transition-reader');
});
test('real typed nonempty-capable reader is accepted, fake typed [] reader is rejected', () => {
  const { f, r } = slots(false);
  f.set('src/core/search/fact-relevance.ts', 'async function readUnslottedTransitionRows(engine) { return engine.listTransitionRows(); }');
  const impl = 'src/core/rust-engine/store-members/transitions.ts';
  f.set(impl, 'export const listTransitionRows = (brain) => storeCall({}, () => brain.listTransitionRows());');
  f.set('rust/crates/gbrain-store/src/transitions.rs', 'impl Store { pub fn list_transition_rows(&self) { scan_prefix(&self.tx, PREFIX) } }');
  expect(codes(f, [r])).toEqual([]);
  f.set(impl, 'export const listTransitionRows = async () => [];');
  expect(codes(f, [r])).toContain('unproved-transition-reader');
});
test('an empty native reader cannot launder a typed delegate into real-reader closure', () => {
  const { f, r } = slots(false);
  f.set('src/core/search/fact-relevance.ts', 'async function readUnslottedTransitionRows(engine) { return engine.listTransitionRows(); }');
  f.set('src/core/rust-engine/store-members/transitions.ts', 'export const listTransitionRows = (brain) => brain.listTransitionRows();');
  f.set('rust/crates/gbrain-store/src/transitions.rs', 'impl Store { pub fn list_transition_rows(&self) { Ok(Vec::new()) } }');
  expect(codes(f, [r])).toContain('unproved-transition-reader');
});
// AO's actual supported shape: an empty *input* guard, decoding the native result, and the
// facts/recall admitted -> super::source_rows -> rows_under stored-row chain (not names alone).
function admittedReaderFixture() {
  const { f, r } = slots(false);
  f.set('src/core/search/fact-relevance.ts', 'async function readUnslottedTransitionRows(engine) { return engine.readUnslottedTransitionRows(q); }');
  f.set('src/core/rust-engine/store-members/facts-recall.ts', `
    const rows = (list) => list.map(row => withDates(row, POOL_DATES));
    export const readUnslottedTransitionRows = async (brain, q) => {
      const { entities, floor, limit } = unslottedTransitionBounds(q);
      if (!entities.length) return [];
      const found = await storeCall({ member }, () => brain.readUnslottedTransitionRows({ entities: entities.map(e => e), limit }));
      return rows(found);
    };`);
  f.set('src/core/engine-sql/facts-recall.ts', 'export function unslottedTransitionBounds(q) { const entities = q.entities; return { entities }; }');
  f.set('rust/crates/gbrain-store/src/facts/recall.rs', `
    use super::{FactRecord, source_rows};
    fn admitted(store: &Store, op: &str, args: &PoolArgs) -> Result<Vec<FactRecord>> {
      let read = store.read()?;
      let pool = Pool::new(op, args, store.env.now_micros())?;
      let mut out = Vec::new();
      for source in &pool.sources {
        for row in source_rows(&*read, source)? {
          if pool.admits(&*read, &row, &mut owner_only)? { out.push(row); }
        }
      }
      Ok(out)
    }
    impl Store { pub fn read_unslotted_transition_rows(&self, args: &TransitionArgs) -> Result<Vec<Value>> {
      let mut rows: Vec<FactRecord> = admitted(self, OP, &pool)?.into_iter().filter(|f| f.active).collect();
      let mut kept: Vec<FactRecord> = Vec::new();
      for row in rows { if run <= limit { kept.push(row); } }
      Ok(kept.iter().map(|f| json!({ "id": f.id })).collect())
    } }`);
  f.set('rust/crates/gbrain-store/src/facts.rs', `
    pub(crate) fn source_rows(read: &dyn KvRead, source_id: &str) -> Result<Vec<FactRecord>> {
      rows_under(read, &text_key(BY_SOURCE, &[source_id]))
    }
    fn rows_under(read: &dyn KvRead, prefix: &[u8]) -> Result<Vec<FactRecord>> {
      let mut out = Vec::new();
      for id in ids_under(read, prefix)? { if let Some(row) = read_fact(read, id)? { out.push(row); } }
      Ok(out)
    }
    fn ids_under(read: &dyn KvRead, prefix: &[u8]) -> Result<Vec<u64>> {
      let mut ids = Vec::new();
      scan_prefix(read, prefix, false, &mut |k, _| { if let Some(id) = k.last() { ids.push(id); } true })?;
      Ok(ids)
    }
    pub(crate) fn read_fact(read: &dyn KvRead, id: u64) -> Result<Option<FactRecord>> { get_json(read, &fact_key(id)) }
  `);
  return { f, r };
}
test('AO legitimate empty-input guard and admitted -> source_rows chain returns stored rows', () => {
  const { f, r } = admittedReaderFixture();
  expect(codes(f, [r])).toEqual([]);
});
test('actual-tree reader includes the shared AO bounds dependency, not only modeled maps', () => {
  const { f, r } = admittedReaderFixture(), root = mkdtempSync(join(tmpdir(), 'stubguard-ao-tree-'));
  try {
    for (const [p, text] of f) { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), text!); }
    expect(codes(readStubTree(root), [r])).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
for (const broken of ['admitted', 'source_rows', 'rows_under', 'ids_under', 'read_fact']) test(`AO chain rejects constant native helper ${broken}, including after a dead real read`, () => {
  const { f, r } = admittedReaderFixture();
  const path = broken === 'admitted' ? 'rust/crates/gbrain-store/src/facts/recall.rs' : 'rust/crates/gbrain-store/src/facts.rs';
  // Body replacement keeps the exact helper symbol and every unrelated real reader in the source.
  const text = f.get(path)!; const at = text.indexOf('fn ' + broken + '('), open = text.indexOf('{', at);
  let end = open + 1, depth = 1; while (depth) { if (text[end] === '{') depth++; if (text[end] === '}') depth--; end++; }
  f.set(path, text.slice(0, open + 1) + ' let _unused = get_json(read, key)?; Ok(Vec::new()) ' + text.slice(end - 1));
  expect(codes(f, [r])).toContain('unproved-transition-reader');
});
test('AO native result cannot be discarded for constant Vec even after the genuine admitted read', () => {
  const { f, r } = admittedReaderFixture(), path = 'rust/crates/gbrain-store/src/facts/recall.rs';
  f.set(path, f.get(path)!.replace('Ok(kept.iter().map(|f| json!({ "id": f.id })).collect())', 'Ok(Vec::new())'));
  expect(codes(f, [r])).toContain('unproved-transition-reader');
});
test('AO typed read result cannot be discarded for [] or guarded by a non-input condition', () => {
  const { f, r } = admittedReaderFixture(), path = 'src/core/rust-engine/store-members/facts-recall.ts', text = f.get(path)!;
  f.set(path, text.replace('return rows(found);', 'return [];'));
  expect(codes(f, [r])).toContain('unproved-transition-reader');
  f.set(path, text.replace('!entities.length', 'engine.kind === "rust"'));
  expect(codes(f, [r])).toContain('unproved-transition-reader');
});
test('AO normalization and decoder cannot hide constant empty collections behind real names', () => {
  const { f, r } = admittedReaderFixture(), path = 'src/core/engine-sql/facts-recall.ts';
  f.set(path, 'export function unslottedTransitionBounds(q) { const entities = []; return { entities }; }');
  expect(codes(f, [r])).toContain('unproved-transition-reader');
  const next = admittedReaderFixture(), typedPath = 'src/core/rust-engine/store-members/facts-recall.ts';
  next.f.set(typedPath, next.f.get(typedPath)!.replace('list.map(row => withDates(row, POOL_DATES))', '[]'));
  expect(codes(next.f, [next.r])).toContain('unproved-transition-reader');
});
test('AO chain names in an unrelated module or a comment do not prove stored reading', () => {
  const { f, r } = admittedReaderFixture(), path = 'rust/crates/gbrain-store/src/facts.rs';
  f.set('rust/crates/gbrain-store/src/unrelated.rs', f.get(path)!);
  f.set(path, '// ' + f.get(path)!.replaceAll('\n', '\n// '));
  expect(codes(f, [r])).toContain('unproved-transition-reader');
});
test('a misleading raw_sql/rust comment cannot manufacture an engine guard', () => {
  const f: Files = new Map([['src/core/ops/example.ts', 'function read(engine) { /* engine.kind === rust */ if (!input.length) return []; return rows; }']]);
  expect(codes(f, [])).toEqual([]);
});
test('malformed and duplicate reasons fail closed', () => {
  const head = 'id\tkind\tfile\tselector\ttables\trust_files\tnative_writers\ttyped_writers\treason\n';
  const row = 'x\tcatalog-null\tx.ts\tT/t\tt\t-\t-\t-\tActual absent store.\n';
  expect(parseStubAllowlist(head + row)).toHaveLength(1);
  expect(() => parseStubAllowlist(head + row + row)).toThrow();
  expect(() => parseStubAllowlist(head + row.replace('Actual absent store.', 'TODO'))).toThrow();
});
