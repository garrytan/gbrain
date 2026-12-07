/**
 * The Rust arm's own check (test/engine-parity/harness.ts `checkRustArm`) must not let a case pass for the wrong reason.
 * These tests feed it fabricated outcomes: the honest ones pass, and the false passes earlier versions allowed (a
 * refusal caught earlier excusing an unrelated failure, a divergence row excusing any thrown error, and a refusal
 * accepted before the declared target ran) now fail.
 */
import { existsSync, readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, test } from 'bun:test';
import { assertSetupRefusalsObserved, checkRustArm, type RustCase, type RustTally } from './engine-parity/harness.ts';
import {
  DIVERGENCE_NORMALIZERS, readDivergences, readSetupRefused, rustMemberCapability, rustRefusal, UNPROVEN_SETUP_CEILING, type SetupRefusedRow,
} from './engine-parity/rust-arm.ts';

// A member the store serves, and one it does not (its capability is what a refusal must name). The refused member is
// raw SQL, which the Rust store never serves, so a lane that adds a capability does not move it.
const SERVED = 'getPage';
const FILE = 'test/engine-parity/x.test.ts';
const REFUSED = 'executeRaw';

function refusal(capability: string): Error {
  return Object.assign(new Error(`refused: ${capability}`), { code: 'engine_capability_missing', reason: capability });
}

function tally(): RustTally { return { compared: 0, refused: 0, setupRefused: 0, diverged: 0 }; }

function rustCase<T>(over: Partial<RustCase<T>> & { run: () => Promise<T> }): RustCase<T> {
  return {
    name: 'case', opts: { methods: [SERVED] as never }, calls: new Set([SERVED]), refusals: [], raisedBy: () => undefined,
    reference: { backend: 'pglite', value: undefined as T }, divergence: undefined, file: FILE,
    setupRefused: { rows: [], ceiling: UNPROVEN_SETUP_CEILING }, ...over,
  };
}

const row = (normalizer: string) => ({ file: 'f', name: 'case', normalizer, reason: 'why' });

describe('the Rust arm check', () => {
  test('unlisted target refusals fail even after the declared target ran', async () => {
    await expect(checkRustArm(rustCase({ opts: { methods: [REFUSED] as never }, calls: new Set([REFUSED]), raisedBy: () => REFUSED,
      run: async () => { throw refusal(rustMemberCapability(REFUSED)!); } }), tally())).rejects.toThrow('unlisted refusal');
  });
  test('unknown_flag and raw_sql refusals cannot pass', async () => {
    for (const code of ['unknown_flag', 'raw_sql']) await expect(checkRustArm(rustCase({ run: async () => { throw Object.assign(new Error(code), { code }); } }), tally())).rejects.toThrow();
  });
  test('listed setup cannot hide a mismatched capability or earlier refusal', async () => {
    const rows = { rows: [{ file: FILE, name: 'case', call: REFUSED, reason: 'documented raw SQL setup' }], ceiling: 13 };
    await expect(checkRustArm(rustCase({ setupRefused: rows, opts: { methods: [SERVED] as never }, calls: new Set([REFUSED]), raisedBy: () => REFUSED,
      run: async () => { throw refusal('pages'); } }), tally())).rejects.toThrow();
    await expect(checkRustArm(rustCase({ setupRefused: rows, opts: { methods: [SERVED] as never }, calls: new Set([REFUSED]), raisedBy: () => REFUSED,
      refusals: [Object.assign(new Error('earlier'), { code: 'unknown_flag' })], run: async () => { throw refusal('raw_sql'); } }), tally())).rejects.toThrow();
  });
  test('a skipped or removed setup case leaves a stale runtime row', () => {
    expect(() => assertSetupRefusalsObserved(FILE, [{ file: FILE, name: 'skipped', call: REFUSED, reason: 'named gap' }], new Set())).toThrow('unobserved');
  });
  test('the capability names the tests rely on exist', () => {
    expect(rustRefusal(SERVED)).toBeNull();
    expect(rustRefusal(REFUSED)).not.toBeNull();
  });

  test('an equal answer passes and is counted equal', async () => {
    const t = tally();
    await checkRustArm(rustCase({ run: async () => ({ a: 1 }), reference: { backend: 'pglite', value: { a: 1 } } }), t);
    expect(t).toEqual({ compared: 1, refused: 0, setupRefused: 0, diverged: 0 });
  });

  test('a different answer without a row fails', async () => {
    await expect(checkRustArm(rustCase({ run: async () => ({ a: 2 }), reference: { backend: 'pglite', value: { a: 1 } } }), tally())).rejects.toThrow();
  });

  test('target refusal is not excused by declaring more methods', async () => {
    await expect(checkRustArm(rustCase({ opts: { methods: [REFUSED, SERVED] as never }, calls: new Set([REFUSED]), raisedBy: () => REFUSED,
      run: async () => { throw refusal(rustMemberCapability(REFUSED)!); } }), tally())).rejects.toThrow('unlisted refusal');
  });

  test('RATCHET: a refusal raised before the target ran stays unproven and fails', async () => {
    // SERVED is the target; a setup step (REFUSED, not declared) refused first, so SERVED never ran.
    const t = tally();
    await expect(checkRustArm(rustCase({
      opts: { methods: [SERVED] as never }, calls: new Set([REFUSED]), raisedBy: () => REFUSED,
      run: async () => { throw refusal(rustMemberCapability(REFUSED)!); },
    }), t)).rejects.toThrow('declaredButNotCalled');
    expect(t).toEqual({ compared: 0, refused: 0, setupRefused: 0, diverged: 0 });
  });

  test('an undeclared helper refusal after the target is still unlisted', async () => {
    await expect(checkRustArm(rustCase({ calls: new Set([SERVED, REFUSED]), raisedBy: () => REFUSED,
      run: async () => { throw refusal(rustMemberCapability(REFUSED)!); } }), tally())).rejects.toThrow('unlisted refusal');
  });

  test('an undeclared member that refuses while a declared member has not run leaves the case unproven', async () => {
    const t = tally();
    await expect(checkRustArm(rustCase({
      opts: { methods: [SERVED, 'listPages'] as never }, calls: new Set([SERVED, REFUSED]), raisedBy: () => REFUSED,
      run: async () => { throw refusal(rustMemberCapability(REFUSED)!); },
    }), t)).rejects.toThrow('declaredButNotCalled');
    expect(t).toEqual({ compared: 0, refused: 0, setupRefused: 0, diverged: 0 });
  });

  test('FALSE PASS 1: a refusal caught earlier no longer excuses a different failure', async () => {
    const capability = rustMemberCapability(REFUSED)!;
    const t = tally();
    await expect(checkRustArm(rustCase({
      opts: { methods: [REFUSED] as never }, calls: new Set([REFUSED]),
      refusals: [refusal(capability)], // the case caught this one and carried on ...
      run: async () => { throw new Error('something unrelated broke'); }, // ... and then failed for another reason
    }), t)).rejects.toThrow('something unrelated broke');
    expect(t).toEqual({ compared: 0, refused: 0, setupRefused: 0, diverged: 0 });
  });

  test('FALSE PASS 3: a refusal from a step before the target no longer passes as refused', async () => {
    // The case declares SERVED as its target, but a setup step (raw SQL) refuses first, so SERVED never runs.
    const t = tally();
    await expect(checkRustArm(rustCase({
      opts: { methods: [SERVED] as never }, calls: new Set([REFUSED]),
      run: async () => { throw refusal(rustMemberCapability(REFUSED)!); },
    }), t)).rejects.toThrow('declaredButNotCalled');
    expect(t).toEqual({ compared: 0, refused: 0, setupRefused: 0, diverged: 0 });
  });

  test('FALSE PASS 4: the capability of a declared member that never ran no longer excuses a refusal', async () => {
    // Nothing reached the engine, yet the refusal names the declared member's capability.
    const t = tally();
    await expect(checkRustArm(rustCase({
      opts: { methods: [REFUSED] as never }, calls: new Set<string>(),
      run: async () => { throw refusal(rustMemberCapability(REFUSED)!); },
    }), t)).rejects.toThrow('declaredButNotCalled');
    expect(t).toEqual({ compared: 0, refused: 0, setupRefused: 0, diverged: 0 });
  });

  test('a case that caught a refusal and then returned a value does not pass either', async () => {
    // a served member declined one option (the refusal names its own capability), and the case carried on
    const capability = rustMemberCapability(SERVED)!;
    await expect(checkRustArm(rustCase({
      refusals: [refusal(capability)],
      run: async () => 'ok', reference: { backend: 'pglite', value: 'ok' },
    }), tally())).rejects.toThrow();
  });

  test('a divergence row passes only when both answers are equal after its normaliser, and they still differ raw', async () => {
    const ours = [{ slug: 'b', score: 0.9 }, { slug: 'a', score: 0.1 }];
    const theirs = [{ slug: 'a', score: 3 }, { slug: 'b', score: 2 }];
    const t = tally();
    await checkRustArm(rustCase({ run: async () => ours, reference: { backend: 'pglite', value: theirs }, divergence: row('ranking-order-and-score') }), t);
    expect(t).toEqual({ compared: 0, refused: 0, setupRefused: 0, diverged: 1 });
  });

  test('FALSE PASS 2: a divergence row no longer excuses a thrown error', async () => {
    const t = tally();
    await expect(checkRustArm(rustCase({
      run: async () => { throw new Error('rust blew up'); },
      reference: { backend: 'pglite', value: [] }, divergence: row('ranking-order-and-score'),
    }), t)).rejects.toThrow('rust blew up');
    expect(t.diverged).toBe(0);
  });

  test('a divergence row does not excuse a different set of rows', async () => {
    await expect(checkRustArm(rustCase({
      run: async () => [{ slug: 'a', score: 1 }], reference: { backend: 'pglite', value: [{ slug: 'a', score: 2 }, { slug: 'b', score: 1 }] },
      divergence: row('ranking-order-and-score'),
    }), tally())).rejects.toThrow();
  });

  test('a stale divergence row (the answers now match) fails', async () => {
    await expect(checkRustArm(rustCase({
      run: async () => [{ slug: 'a', score: 1 }], reference: { backend: 'pglite', value: [{ slug: 'a', score: 1 }] },
      divergence: row('ranking-order-and-score'),
    }), tally())).rejects.toThrow('remove the row');
  });

  test('a divergence row that names no normaliser, or an unknown one, fails', async () => {
    await expect(checkRustArm(rustCase({
      run: async () => 1, reference: { backend: 'pglite', value: 2 }, divergence: row('nope'),
    }), tally())).rejects.toThrow('does not exist');
  });

  test('every row of test/rust-expected-divergence/ names a normaliser that exists', () => {
    for (const r of readDivergences()) expect(Object.keys(DIVERGENCE_NORMALIZERS)).toContain(r.normalizer);
  });
});

// A case that stops on a setup refusal: it declares SERVED as its target, but a setup step (raw SQL) refuses first.
function setupRefusedCase(rows: readonly SetupRefusedRow[], name = 'case'): RustCase<unknown> {
  return rustCase({
    name, opts: { methods: [SERVED] as never }, calls: new Set([REFUSED]), raisedBy: () => REFUSED,
    run: async () => { throw refusal(rustMemberCapability(REFUSED)!); }, setupRefused: { rows, ceiling: UNPROVEN_SETUP_CEILING },
  });
}
const listedRow = (name: string, call = REFUSED): SetupRefusedRow => ({ file: FILE, name, call, reason: 'why' });
const others = (n: number) => Array.from({ length: n }, (_, i) => listedRow(`other case ${i}`));

describe('setup refused: the second ratchet', () => {
  test('SETUP CEILING (c): a listed setup refusal is counted setup refused and does not fail the run', async () => {
    const t = tally();
    await checkRustArm(setupRefusedCase([...others(UNPROVEN_SETUP_CEILING - 1), listedRow('case')]), t);
    expect(t).toEqual({ compared: 0, refused: 0, setupRefused: 1, diverged: 0 });
  });

  test('SETUP CEILING (a): a setup refusal over UNPROVEN_SETUP_CEILING fails the run, even when it is listed', async () => {
    const t = tally();
    await expect(checkRustArm(setupRefusedCase([...others(UNPROVEN_SETUP_CEILING), listedRow('case')]), t)).rejects.toThrow('UNPROVEN_SETUP_CEILING');
    expect(t).toEqual({ compared: 0, refused: 0, setupRefused: 0, diverged: 0 });
  });

  test('SETUP CEILING (b): an unlisted setup refusal fails the run, even with the count under the ceiling', async () => {
    const t = tally();
    await expect(checkRustArm(setupRefusedCase(others(3)), t)).rejects.toThrow('not listed in test/rust-setup-refused.tsv');
    expect(t).toEqual({ compared: 0, refused: 0, setupRefused: 0, diverged: 0 });
  });

  test('a listed case that refuses from a different call fails as unproven', async () => {
    await expect(checkRustArm(setupRefusedCase([listedRow('case', 'readLedgerSource')]), tally())).rejects.toThrow('is unproven');
  });

  test('a listed case that no longer stops on a setup refusal fails until its row is removed', async () => {
    const rows = { rows: [listedRow('case')], ceiling: UNPROVEN_SETUP_CEILING };
    await expect(checkRustArm(rustCase({ run: async () => ({ a: 1 }), reference: { backend: 'pglite', value: { a: 1 } }, setupRefused: rows }), tally()))
      .rejects.toThrow('remove the row');
    await expect(checkRustArm(rustCase({
      opts: { methods: [REFUSED] as never }, calls: new Set([REFUSED]), raisedBy: () => REFUSED, setupRefused: rows,
      run: async () => { throw refusal(rustMemberCapability(REFUSED)!); },
    }), tally())).rejects.toThrow('remove the row');
  });

  test('test/rust-setup-refused.tsv holds at most UNPROVEN_SETUP_CEILING rows, each once, each in a parity file that exists', () => {
    const rows = readSetupRefused();
    expect(rows.length).toBeLessThanOrEqual(UNPROVEN_SETUP_CEILING);
    expect(new Set(rows.map((r) => `${r.file}\t${r.name}`)).size).toBe(rows.length);
    for (const r of rows) {
      expect({ file: r.file, exists: existsSync(r.file) }).toEqual({ file: r.file, exists: true });
      const source = ts.createSourceFile(r.file, readFileSync(r.file, 'utf8'), ts.ScriptTarget.Latest, true);
      let registered = false;
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'parityTest'
          && node.arguments[0] && ts.isStringLiteral(node.arguments[0]) && node.arguments[0].text === r.name) {
          let parent: ts.Node | undefined = node.parent;
          let skipped = false;
          while (parent) {
            if (ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression)
              && ['skip', 'todo', 'skipIf', 'todoIf'].includes(parent.expression.name.text)) skipped = true;
            parent = parent.parent;
          }
          if (!skipped) registered = true;
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
      expect({ file: r.file, case: r.name, activeParityRegistration: registered }).toEqual({ file: r.file, case: r.name, activeParityRegistration: true });
    }
  });
});
