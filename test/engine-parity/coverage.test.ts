/**
 * BrainEngine parity coverage list stays current.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: test/engine-parity/coverage.tsv equals the generator output,
 *    so the parity number (covered N/198) in review is real.
 *  - Regression: a new parity case, a new or renamed BrainEngine method, or
 *    a hand edit of the list that leaves the checked-in number stale.
 *  - Why existing coverage misses it: test/engine-surface-coverage.test.ts
 *    asks "is the method called anywhere in test/", not "is it compared
 *    across engine arms".
 *    Also pins that every parity file selects its arms with `testBackends()`
 *    and has a row in test/postgres-unit-arms.txt, so its Postgres arm runs
 *    in CI (the unit lanes unset DATABASE_URL and run only the PGLite arm).
 *    Also self-tests test/engine-parity/arm-capabilities.ts: no arm lacks
 *    raw_sql yet, so the harness's refusal check has no live caller until the
 *    Rust arm lands, and these assertions keep it honest meanwhile.
 *    Also holds test/engine-parity/served-proof-baseline.txt: the census counts
 *    only surviving `methods:` lists, so a member whose last case lost it
 *    would read `no 0` and pass; a listed member must keep a parity case
 *    unless it is removed with a reason line or leaves BrainEngine. Each of
 *    the 971 members frozen in served-proof-cut.txt stays listed, removed by
 *    its own name with a reason, or out of BrainEngine; a removal line must
 *    name a cut member that no case covers.
 *  - Seam: none (pure file generation).
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  assertProofBaselineHeld, buildCoverage, COVERAGE_FILE, FAMILIES, interfaceMethods, parityDeclarations, parseProofBaseline,
  PROOF_BASELINE_FILE, proofBaselineLosses, readProofBaseline, renderProofBaseline, type ParityDeclaration,
} from './coverage.ts';
import { DOCTOR_MEMBERS } from '../../src/core/rust-engine/members/doctor.ts';
import { armCapabilities, isCapabilityRefusal, missingCapability, PARITY_ARMS } from './arm-capabilities.ts';

/** Every parity case, with `member` taken out of each `methods` list (a case left with none is dropped). */
function withoutMember(member: string): ParityDeclaration[] {
  return parityDeclarations()
    .map((decl) => ({ ...decl, methods: decl.methods.filter((m) => m !== member) }))
    .filter((decl) => decl.methods.length > 0);
}

/** The members with parity proof when the baseline was cut, frozen apart from the baseline that regeneration writes. */
const PROOF_BASELINE_CUT_FILE = join(import.meta.dir, 'served-proof-cut.txt');
const PROOF_BASELINE_CUT = 971;
const PROOF_BASELINE_CUT_SHA256 = '8805a3d26c7ad47c501d400f0240778359450b51e71303162c397704f98653bd';

function readProofBaselineCut(): string[] {
  return readFileSync(PROOF_BASELINE_CUT_FILE, 'utf8').split('\n').filter((line) => line !== '' && !line.startsWith('#'));
}

/**
 * Each cut member must be listed, removed by its own name with a reason, or out of BrainEngine. Each removal line must
 * name a cut member that no parity case covers. Returns one problem per breach, empty when the baseline holds.
 */
function proofBaselineCutProblems(report: Pick<ReturnType<typeof buildCoverage>, 'methods' | 'covered'>,
  baseline: ReturnType<typeof readProofBaseline>, cut = readProofBaselineCut()): string[] {
  const listed = new Set(baseline.members), methods = new Set(report.methods), covered = new Set(report.covered);
  const cutSet = new Set(cut), problems: string[] = [];
  for (const m of cut) {
    if (!listed.has(m) && !baseline.removed.has(m) && methods.has(m)) problems.push(`${m}: line deleted with no removal line`);
  }
  for (const m of baseline.removed.keys()) {
    if (!cutSet.has(m)) problems.push(`-${m}: not one of the ${PROOF_BASELINE_CUT} cut members`);
    else if (covered.has(m)) problems.push(`-${m}: a parity case still covers it`);
  }
  return problems;
}

/** The checks the committed baseline must pass at every head. */
function committedBaselineGate(report: ReturnType<typeof buildCoverage>, baseline: ReturnType<typeof readProofBaseline>): void {
  expect(() => assertProofBaselineHeld(report, baseline)).not.toThrow();
  expect(baseline.members).toContain('getCalibrationCurve');
  expect(proofBaselineCutProblems(report, baseline)).toEqual([]);
}

/** The committed baseline text with the `getScorecard` line deleted, plus `extra`. */
function withoutScorecardLine(extra: string): string {
  const committed = readFileSync(PROOF_BASELINE_FILE, 'utf8');
  expect(committed.split('\n')).toContain('getScorecard');
  return `${committed.split('\n').filter((line) => line !== 'getScorecard').join('\n')}${extra}`;
}

describe('served-proof baseline: a served member cannot lose its last parity case quietly', () => {
  test('NEGATIVE: a baseline member dropped from every parity case fails the check, by name', () => {
    const check = () => assertProofBaselineHeld(
      buildCoverage(undefined, withoutMember('getCalibrationCurve')), readProofBaseline());
    expect(check).toThrow('1 member lost its last parity case: getCalibrationCurve');
  });

  test('control: the same member, still declared and called by its takes case, passes the check', () => {
    const report = buildCoverage(undefined, parityDeclarations());
    expect(report.covered).toContain('getCalibrationCurve');
    const takes = readFileSync(join(import.meta.dir, 'takes.test.ts'), 'utf8');
    expect(takes).toContain("'resolveTake', 'getCalibrationCurve'] }");
    expect(takes).toContain('await engine.getCalibrationCurve(');
    expect(() => assertProofBaselineHeld(report, readProofBaseline())).not.toThrow();
  });

  test('the committed baseline holds at this head and lists every member covered when it was cut', () => {
    committedBaselineGate(buildCoverage(), readProofBaseline());
  });

  test('a documented removal (delete the line, add "-<member><TAB><reason>") passes the whole gate', () => {
    const baseline = parseProofBaseline(withoutScorecardLine('-getScorecard\tmoved to e2e\n'));
    expect(baseline.members.length).toBe(PROOF_BASELINE_CUT - 1);
    expect(baseline.members).not.toContain('getScorecard');
    expect(baseline.removed.get('getScorecard')).toBe('moved to e2e');
    const report = buildCoverage(undefined, withoutMember('getScorecard'));
    expect(report.covered).not.toContain('getScorecard');
    expect(() => renderProofBaseline(report, baseline)).not.toThrow();
    committedBaselineGate(report, baseline);
  });

  test('NEGATIVE: an unexplained loss at 970 still fails the gate, whether or not the member keeps its case', () => {
    const bare = parseProofBaseline(withoutScorecardLine(''));
    expect(bare.members.length).toBe(PROOF_BASELINE_CUT - 1);
    expect(bare.removed.size).toBe(0);
    for (const report of [buildCoverage(), buildCoverage(undefined, withoutMember('getScorecard'))]) {
      expect(() => assertProofBaselineHeld(report, bare)).not.toThrow();
      expect(proofBaselineCutProblems(report, bare)).toEqual(['getScorecard: line deleted with no removal line']);
      expect(() => committedBaselineGate(report, bare)).toThrow();
    }
    const stillCovered = parseProofBaseline(withoutScorecardLine('-getScorecard\tmoved to e2e\n'));
    expect(proofBaselineCutProblems(buildCoverage(), stillCovered)).toEqual(['-getScorecard: a parity case still covers it']);
    expect(() => committedBaselineGate(buildCoverage(), stillCovered)).toThrow();
  });

  test('exit 1: a documented removal of a cut member passes', () => {
    const report = buildCoverage(undefined, withoutMember('getScorecard'));
    committedBaselineGate(report, parseProofBaseline(withoutScorecardLine('-getScorecard\tmoved to e2e\n')));
  });

  test('exit 2: a cut member that leaves BrainEngine passes after regeneration deletes its line', () => {
    // The census refuses a FAMILIES row for a missing member, so drop the member from a real report's method list.
    const dropped = buildCoverage(undefined, withoutMember('getScorecard'));
    const report = { ...dropped, methods: dropped.methods.filter((m) => m !== 'getScorecard') };
    expect(report.methods).not.toContain('getScorecard');
    const regenerated = parseProofBaseline(renderProofBaseline(report, readProofBaseline()));
    expect(regenerated.members).not.toContain('getScorecard');
    expect(regenerated.removed.has('getScorecard')).toBe(false);
    committedBaselineGate(report, regenerated);
  });

  test('NEGATIVE: a removal line must name a cut member, by its own name', () => {
    const report = buildCoverage(undefined, withoutMember('getScorecard'));
    const notCut = report.methods.find((m) => !report.covered.includes(m) && !readProofBaseline().members.includes(m));
    expect(notCut).toBeDefined();
    for (const name of ['zzzNotAMethod', 'getScorecrd', notCut!]) {
      const baseline = parseProofBaseline(withoutScorecardLine(`-${name}\tmoved to e2e\n`));
      expect(() => assertProofBaselineHeld(report, baseline)).not.toThrow();
      expect(() => committedBaselineGate(report, baseline)).toThrow();
      expect(proofBaselineCutProblems(report, baseline)).toEqual([
        'getScorecard: line deleted with no removal line', `-${name}: not one of the ${PROOF_BASELINE_CUT} cut members`]);
    }
    expect(readProofBaselineCut()).not.toContain(notCut);
  });

  test('the cut list is frozen: 971 sorted unique members, pinned by hash', () => {
    const cut = readProofBaselineCut();
    expect(cut.length).toBe(PROOF_BASELINE_CUT);
    expect(new Set(cut).size).toBe(cut.length);
    expect([...cut].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual(cut);
    expect(createHash('sha256').update(`${cut.join('\n')}\n`).digest('hex')).toBe(PROOF_BASELINE_CUT_SHA256);
    expect(cut).toContain('getCalibrationCurve');
    expect(cut).toContain('getScorecard');
  });

  test('the only exits: a removal line with a reason, or the member leaving BrainEngine', () => {
    const report = buildCoverage(undefined, withoutMember('getCalibrationCurve'));
    expect(() => parseProofBaseline('putPage\n-getCalibrationCurve\t \n')).toThrow('needs a reason');
    expect(() => parseProofBaseline('getCalibrationCurve\n-getCalibrationCurve\tmoved\n')).toThrow('both listed and removed');
    const removed = parseProofBaseline('putPage\n-getCalibrationCurve\tthe calibration case moved to the e2e suite\n');
    expect(proofBaselineLosses(report, removed)).toEqual([]);
    const left = { methods: ['putPage'], covered: ['putPage'], text: '' };
    expect(proofBaselineLosses(left, parseProofBaseline('putPage\ngetCalibrationCurve\n'))).toEqual([]);
  });

  test('regeneration adds newly covered members and never drops one that lost its case', () => {
    const report = { methods: ['a', 'b', 'c'], covered: ['a', 'b'], text: '' };
    const grown = parseProofBaseline(renderProofBaseline(report, parseProofBaseline('a\n')));
    expect(grown.members).toEqual(['a', 'b']);
    expect(() => renderProofBaseline(report, parseProofBaseline('a\nc\n'))).toThrow('lost its last parity case: c');
    const kept = renderProofBaseline(report, parseProofBaseline('a\n-c\tno longer compared\n'));
    expect(kept).toContain('-c\tno longer compared');
  });
});

describe('engine parity coverage list', () => {
  test('coverage.tsv is fresh (regenerate: bun test/engine-parity/coverage.ts --write)', () => {
    const report = buildCoverage();
    expect(readFileSync(COVERAGE_FILE, 'utf8')).toBe(report.text);
  });

  test('every family member is a BrainEngine method and every method has one family', () => {
    const report = buildCoverage();
    const assigned = Object.values(FAMILIES).flat();
    expect([...assigned].sort()).toEqual([...report.methods].sort());
    expect(new Set(assigned).size).toBe(assigned.length);
  });

  test('receipt members live in the canonical doctor interface and member map', () => {
    const methods = interfaceMethods();
    for (const member of ['readPeoplePromotionReceipt', 'listPendingPeoplePromotions',
      'insertPeoplePromotionReceipt', 'patchPeoplePromotionReceipt',
      'acquirePeoplePromotionLease', 'releasePeoplePromotionLease'] as const) {
      expect(methods).toContain(member);
      expect(DOCTOR_MEMBERS[member as keyof typeof DOCTOR_MEMBERS]).toBe('persistence_journal');
    }
  });

  test('external augmentation cannot enter the canonical census or become served coverage', () => {
    const dir = mkdtempSync(join('/var/tmp', 'receipt-census-'));
    try {
      const file = join(dir, 'augmentation.ts');
      const target = join(import.meta.dir, '../../src/core/engine-members/doctor.ts');
      writeFileSync(file, `declare module ${JSON.stringify(target)} { interface DoctorMembers { unimplementedReceiptProbe(): Promise<void>; } }`);
      const methods = Reflect.apply(interfaceMethods, undefined, [[file]]) as string[];
      expect(methods).not.toContain('unimplementedReceiptProbe');
      expect(() => buildCoverage([...methods, 'unimplementedReceiptProbe'])).toThrow('Unassigned: unimplementedReceiptProbe');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('a non-ambient module declaration cannot augment an engine interface', () => {
    const dir = mkdtempSync(join('/var/tmp', 'receipt-census-'));
    try {
      const file = join(dir, 'non-ambient.ts');
      const target = join(import.meta.dir, '../../src/core/engine-members/doctor.ts');
      writeFileSync(file, `module ${JSON.stringify(target)} { interface DoctorMembers { nonAmbientReceiptProbe(): Promise<void>; } }`);
      expect((Reflect.apply(interfaceMethods, undefined, [[file]]) as string[])).not.toContain('nonAmbientReceiptProbe');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('a declare module whose target is not an engine interface cannot augment coverage', () => {
    const dir = mkdtempSync(join('/var/tmp', 'receipt-census-'));
    try {
      const target = join(dir, 'not-an-engine-interface.ts');
      const file = join(dir, 'non-engine-target.ts');
      writeFileSync(target, 'export interface DoctorMembers {}');
      writeFileSync(file, `declare module ${JSON.stringify(target)} { interface DoctorMembers { nonEngineReceiptProbe(): Promise<void>; } }`);
      expect((Reflect.apply(interfaceMethods, undefined, [[file]]) as string[])).not.toContain('nonEngineReceiptProbe');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('a truly missing method remains absent and fails the census', () => {
    const methods = interfaceMethods();
    expect(methods).not.toContain('trulyMissingReceiptProbe');
    expect(() => buildCoverage(methods.filter(name => name !== 'readPeoplePromotionReceipt'))).toThrow('not in BrainEngine: readPeoplePromotionReceipt');
  });

  test('every parity case declares at least one method, with no duplicates', () => {
    for (const decl of parityDeclarations()) {
      expect({ name: decl.name, empty: decl.methods.length === 0 }).toEqual({ name: decl.name, empty: false });
      expect({ name: decl.name, dupes: decl.methods.length - new Set(decl.methods).size }).toEqual({ name: decl.name, dupes: 0 });
    }
  });
  test('every parity file runs every arm: testBackends() and a Postgres lane row', () => {
    const dir = import.meta.dir;
    const files = readdirSync(dir).filter((f) => f.endsWith('.test.ts') && f !== 'coverage.test.ts').sort();
    expect(files.length).toBeGreaterThan(0);
    const lanes = new Set(readFileSync(join(dir, '..', 'postgres-unit-arms.txt'), 'utf8').split('\n').map((l) => l.trim()));
    for (const file of files) {
      const text = readFileSync(join(dir, file), 'utf8');
      const row = `test/engine-parity/${file}`;
      expect({ file, selectsArms: text.includes('parityArms(testBackends())'), laned: lanes.has(row) })
        .toEqual({ file, selectsArms: true, laned: true });
    }
  });

  test('arm capabilities: SQL arms run raw SQL, only Postgres holds the schema lock, Rust has neither yet', () => {
    expect(PARITY_ARMS.map((arm) => [arm, [...armCapabilities(arm)].sort()])).toEqual([
      ['pglite', ['managed_persistence', 'raw_sql']], ['postgres', ['managed_persistence', 'raw_sql', 'schema_migration_lock']], ['rust', []],
    ]);
    expect([missingCapability('raw_sql'), missingCapability('schema_migration_lock')]).toEqual([
      { kind: 'refuses', label: 'refuses:raw_sql' }, { kind: 'n/a', label: 'n/a:postgres-only' },
    ]);
  });

  test('isCapabilityRefusal accepts only engine_capability_missing naming that capability', () => {
    const refusal = Object.assign(new Error('raw SQL is not available on this engine'), { code: 'engine_capability_missing', reason: 'raw_sql' });
    const viaEnvelope = Object.assign(new Error('x'), { envelope: { code: 'engine_capability_missing', detail: { reason: 'raw_sql' } } });
    expect([
      isCapabilityRefusal(refusal, 'raw_sql'),
      isCapabilityRefusal(viaEnvelope, 'raw_sql'),
      isCapabilityRefusal(refusal, 'schema_migration_lock'),
      isCapabilityRefusal(Object.assign(new Error('x'), { code: 'engine_unavailable', reason: 'raw_sql' }), 'raw_sql'),
      isCapabilityRefusal(new Error('engine_capability_missing raw_sql'), 'raw_sql'),
      isCapabilityRefusal(null, 'raw_sql'),
    ]).toEqual([true, true, false, false, false, false]);
  });
});
