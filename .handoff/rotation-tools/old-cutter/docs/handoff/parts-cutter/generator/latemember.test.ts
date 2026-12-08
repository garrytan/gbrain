// bun test /var/tmp/trunk2/r5/cutter/latemember.test.ts
// Fail-first cases of the late-member check (latemember.ts), on a small git fixture and on the real plan p14 (skipped when absent).
// Without the check logic (check() returning no findings) the "flags" cases fail; with it they pass.
import { describe, expect, test, beforeAll } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
// LATEMEMBER_IMPL=./latemember.ts.bak-r6 runs these cases against the check as it was before round p16 R6 (the fail-first proof)
const { check, format, loadMembers } = await import(process.env.LATEMEMBER_IMPL ?? './latemember.ts') as typeof import('./latemember.ts');

process.env.CUT_TYPESCRIPT ??= '/var/tmp/trunk2/ms7/node_modules/typescript/lib/typescript.js';
const STORE = 'src/core/rust-engine/store-members/';
const prs = ['1.1', '1.2', '1.3'];

let repo = '', merged = '', master = '';
function git(...a: string[]) { const r = Bun.spawnSync(['git', '-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdout: 'pipe', stderr: 'pipe' }); if (r.exitCode) throw new Error(r.stderr.toString()); return r.stdout.toString().trim(); }
function put(path: string, text: string) { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), text); }

beforeAll(() => {
  repo = mkdtempSync('/var/tmp/trunk2/latechk/fixture-');
  git('init', '-q'); put('README', 'x'); git('add', '-A'); git('commit', '-qm', 'master'); master = git('rev-parse', 'HEAD');
  // the knowledge-guard shape: a file that reaches a typed store member through the engine
  put('src/guard.ts', "export async function guard(engine: { beginSnapshotRead(): Promise<void> }) {\n  await engine.beginSnapshotRead();\n}\n");
  put('src/viaBrain.ts', "export async function f(brain: { beginSnapshotRead(): Promise<void> }) {\n  await brain.beginSnapshotRead();\n}\n");
  put('src/journal.ts', "import { requireTransactions } from './rust-engine/errors.ts';\nexport function claimNextWrite(engine: object) {\n  requireTransactions(engine, 'claimNextWrite', 'one transaction');\n}\n");
  put('test/t.test.ts', "export const x = async (e: any) => e.beginSnapshotRead();\n");
  put(STORE + 'trust-tier-reads.ts', "export const beginSnapshotRead = async function beginSnapshotRead(): Promise<void> {};\nexport const other = async () => {};\n");
  put(STORE + 'index.ts', "import * as trustTierReads from './trust-tier-reads.ts';\nexport const STORE_MEMBERS = { ...trustTierReads };\n");
  put('src/core/rust-engine/members/foundation.ts', "export const FOUNDATION_MEMBERS = {\n  beginSnapshotRead: 'transactions',\n} as const;\n");
  // case 3 shapes: a function unit placed later than its importer (whole-op.ts), a route-table entry placed later than a caller (routes.ts)
  put('src/owner/whole-op.ts', "export function forwardWholeOperation(a: string) { return a; }\nexport const other2 = 1;\n");
  put('src/importer.ts', "import { forwardWholeOperation } from './owner/whole-op.ts';\nexport const run = () => forwardWholeOperation('x');\n");
  put('src/core/rust-engine/owner-ipc/routes.ts', "const LOCAL = new Set(['kind', 'withManagedPersistencePaused']);\nexport { LOCAL };\n");
  put('src/engineUser.ts', "export const f = (engine: any) => engine.withManagedPersistencePaused(async () => 1);\n");
  put('src/core/persistence/purge-path-members.ts', "const served = (o: string, ...m: string[]) => m.map(member => ({ member, o }));\nexport const PURGE_PATH = [...served('x', 'other', 'beginSnapshotRead')];\n");
  git('add', '-A'); git('commit', '-qm', 'merged'); merged = git('rev-parse', 'HEAD');
});

const members = () => ({
  store: { beginSnapshotRead: { files: [STORE + 'trust-tier-reads.ts'], defs: [STORE + 'trust-tier-reads.ts'], cls: 'transactions' }, other: { files: [STORE + 'trust-tier-reads.ts'], defs: [STORE + 'trust-tier-reads.ts'], cls: null } },
  classes: { beginSnapshotRead: 'transactions' }, requires: {}, held: [],
});
/** a plan: guard.ts at 1.1, the member (and its entry in STORE_MEMBERS) at `at`, the member's row in the member table at 1.1 */
const plan = (at: string, unitAt = '1.3') => ({
  master, merged, prs, masterOnly: [],
  files: { 'src/importer.ts': '1.1', 'src/engineUser.ts': '1.1', 'src/guard.ts': '1.1', 'src/viaBrain.ts': '1.1', 'src/journal.ts': '1.1', 'src/core/persistence/purge-path-members.ts': '1.1', 'test/t.test.ts': '1.1' } as Record<string, string>,
  hubs: {
    [STORE + 'trust-tier-reads.ts']: { 'var:beginSnapshotRead': at, 'var:other': '1.1' },
    [STORE + 'index.ts']: { 'var:STORE_MEMBERS / ...trustTierReads': at },
    'src/core/rust-engine/members/foundation.ts': { 'var:FOUNDATION_MEMBERS / beginSnapshotRead': '1.1' },
    'src/owner/whole-op.ts': { 'function:forwardWholeOperation': unitAt, 'var:other2': '1.1' },
    'src/core/rust-engine/owner-ipc/routes.ts': { 'var:LOCAL / withManagedPersistencePaused': unitAt },
  } as Record<string, Record<string, string>>,
});
const run = (at: string, cuts?: string[], unitAt = '1.3') => check({ repo, plan: plan(at, unitAt), members: members(), cuts });

describe('rule A: a file calls a store member that lands in a later cut', () => {
  test('flags guard.ts at 1.1 calling beginSnapshotRead placed at 1.3, naming file:line, member and both cuts', async () => {
    const f = (await run('1.3')).filter(x => x.rule === 'A');
    expect(f.length).toBe(1);
    expect(f[0]).toMatchObject({ file: 'src/guard.ts', line: 2, cut: '1.1', member: 'beginSnapshotRead', memberCut: '1.3', unit: 'var:beginSnapshotRead' });
    const text = format(f[0]);
    expect(text).toContain('src/guard.ts:2');
    expect(text).toContain('beginSnapshotRead');
    expect(text).toContain('placed at 1.1');
    expect(text).toContain('lands in 1.3');
  });
  test('the finding is gone once the member is placed at the file\'s cut (the p14move move 8.5 -> 6.5 shape)', async () => {
    expect((await run('1.1')).filter(x => x.rule === 'A')).toEqual([]);
  });
  test('no false positive for a native store receiver (`brain.M`) or a test file', async () => {
    const f = await run('1.3');
    expect(f.some(x => x.file === 'src/viaBrain.ts' || x.file.startsWith('test/'))).toBe(false);
  });
  test('a cut is hit only while it lies between the file\'s cut and the member\'s cut', async () => {
    expect((await run('1.3', ['1.2'])).some(x => x.rule === 'A')).toBe(true);
    expect((await run('1.3', ['1.3'])).some(x => x.rule === 'A')).toBe(false);
  });
});

describe('rule B: a capability guard asks for a capability the Rust engine reports only later', () => {
  test('flags requireTransactions at 1.1 while the transactions member lands in 1.3', async () => {
    const f = (await run('1.3')).filter(x => x.rule === 'B');
    expect(f.length).toBe(1);
    expect(f[0]).toMatchObject({ file: 'src/journal.ts', line: 3, cut: '1.1', member: 'beginSnapshotRead', memberCut: '1.3' });
    expect(format(f[0])).toContain('capability transactions');
  });
  test('gone when the member lands with the guard', async () => {
    expect((await run('1.1')).filter(x => x.rule === 'B')).toEqual([]);
  });
});

describe('rule C and D: the part-7 shape (a function unit and a route-table entry placed later than their callers)', () => {
  test('rule C flags importer.ts at 1.1 using forwardWholeOperation whose unit is placed at 1.3', async () => {
    const f = (await run('1.1', undefined, '1.3')).filter(x => x.rule === 'C');
    expect(f.length).toBe(1);
    expect(f[0]).toMatchObject({ file: 'src/importer.ts', line: 2, cut: '1.1', member: 'forwardWholeOperation', memberCut: '1.3', unit: 'function:forwardWholeOperation' });
    expect(format(f[0])).toContain('late unit forwardWholeOperation');
  });
  test('rule C is gone when the unit is placed with its importer, and hits only the cuts before it', async () => {
    expect((await run('1.1', undefined, '1.1')).some(x => x.rule === 'C')).toBe(false);
    expect((await run('1.1', ['1.2'], '1.3')).some(x => x.rule === 'C')).toBe(true);
    expect((await run('1.1', ['1.3'], '1.3')).some(x => x.rule === 'C')).toBe(false);
  });
  test('rule D flags engineUser.ts calling withManagedPersistencePaused whose route-table entry (var:LOCAL) is placed at 1.3', async () => {
    const f = (await run('1.1', undefined, '1.3')).filter(x => x.rule === 'D');
    expect(f.length).toBe(1);
    expect(f[0]).toMatchObject({ file: 'src/engineUser.ts', member: 'withManagedPersistencePaused', memberCut: '1.3', unit: 'var:LOCAL / withManagedPersistencePaused' });
    expect((await run('1.1', undefined, '1.1')).some(x => x.rule === 'D')).toBe(false);
  });
});

describe('rule E: a member registry lists a member by name that lands in a later cut (the purge path check)', () => {
  test('flags purge-path-members.ts at 1.1 listing beginSnapshotRead placed at 1.3', async () => {
    const f = (await run('1.3')).filter(x => x.rule === 'E');
    expect(f.map(x => x.member).sort()).toEqual(['beginSnapshotRead', 'other']); // both are served through the one STORE_MEMBERS entry placed at 1.3
    expect(f.find(x => x.member === 'beginSnapshotRead')).toMatchObject({ file: 'src/core/persistence/purge-path-members.ts', line: 2, cut: '1.1', member: 'beginSnapshotRead', memberCut: '1.3' });
    expect(format(f.find(x => x.member === 'beginSnapshotRead')!)).toContain('late registry member beginSnapshotRead');
  });
  test('gone when the member is placed with the registry', async () => {
    expect((await run('1.1')).filter(x => x.rule === 'E')).toEqual([]);
  });
});

const REAL_PLAN = '/var/tmp/trunk2/r5/rounds/p14/cut-plan.json', REAL_REPO = '/var/tmp/trunk2/ms8';
const MEMBER_MAP = join(dirname(new URL(import.meta.url).pathname), 'late-members.b8820dcf10.json');
const realOk = existsSync(REAL_PLAN) && existsSync(MEMBER_MAP) && existsSync(REAL_REPO);
describe.skipIf(!realOk)('real plan p14 (G b8820dcf10)', () => {
  const T = 300_000;
  test('case 3, cut 7.6: the claim refusal is flagged as a transactions guard (journal.ts:760) and the stale forwardWholeOperation as rule C; Ember\'s two moves clear C only', async () => {
    const m = loadMembers(MEMBER_MAP); const WO = 'src/core/rust-engine/owner-ipc/whole-op.ts', RT = 'src/core/rust-engine/owner-ipc/routes.ts';
    const f = await check({ repo: REAL_REPO, plan: JSON.parse(readFileSync(REAL_PLAN, 'utf8')), members: m, cuts: ['7.6'] });
    expect(f.some(x => x.rule === 'B' && x.file === 'src/core/persistence/journal.ts' && x.line === 760 && x.member === 'beginSnapshotRead')).toBe(true);
    expect(f.filter(x => x.rule === 'C' && x.member === 'forwardWholeOperation').map(x => x.file).sort()).toEqual(['src/core/backup/rust-snapshot.ts', 'src/core/persistence/import-mutations.ts']);
    const p = JSON.parse(readFileSync(REAL_PLAN, 'utf8')); p.hubs[RT]['var:LOCAL / withManagedPersistencePaused'] = '7.6'; p.hubs[WO]['function:forwardWholeOperation'] = '7.6';
    const g = await check({ repo: REAL_REPO, plan: p, members: m, cuts: ['7.6'] });
    expect(g.some(x => x.rule === 'C')).toBe(false);
    expect(g.some(x => x.rule === 'B' && x.file === 'src/core/persistence/journal.ts' && x.line === 760)).toBe(true);
  }, T);
  test('case 3 chain at 7.6: moveChunkIndexes (purge registry, rule E), readSourcePurgeFlags (rule A and E) and listGuestSourceIds (rule A) are all flagged on the plan as it stands', async () => {
    const f = await check({ repo: REAL_REPO, plan: JSON.parse(readFileSync(REAL_PLAN, 'utf8')), members: loadMembers(MEMBER_MAP), cuts: ['7.6'] });
    expect(f.some(x => x.rule === 'E' && x.file === 'src/core/persistence/purge-path-members.ts' && x.member === 'moveChunkIndexes' && x.memberCut === '8.3')).toBe(true);
    expect(f.some(x => x.rule === 'E' && x.member === 'readSourcePurgeFlags') && f.some(x => x.rule === 'A' && x.file === 'src/core/facts/purge-overlay.ts' && x.member === 'readSourcePurgeFlags')).toBe(true);
    expect(f.some(x => x.rule === 'A' && x.file === 'src/core/guests/sources.ts' && x.member === 'listGuestSourceIds')).toBe(true);
  }, T);
  const load = () => JSON.parse(readFileSync(REAL_PLAN, 'utf8'));
  const TT = STORE + 'trust-tier-reads.ts', IDX = STORE + 'index.ts';
  test('flags beginSnapshotRead (var:beginSnapshotRead at 8.5): ops/pages.ts:169 by call, journal.ts:760 by the transactions guard', async () => {
    const f = await check({ repo: REAL_REPO, plan: load(), members: loadMembers(MEMBER_MAP) });
    expect(f.some(x => x.rule === 'A' && x.file === 'src/core/ops/pages.ts' && x.line === 169 && x.member === 'beginSnapshotRead' && x.memberCut === '8.5')).toBe(true);
    expect(f.some(x => x.rule === 'B' && x.file === 'src/core/persistence/journal.ts' && x.line === 760 && x.member === 'beginSnapshotRead' && x.memberCut === '8.5')).toBe(true);
  }, T);
  test('with var:beginSnapshotRead and its STORE_MEMBERS entry moved to 5.1a (before every caller) no finding names it, and the check still finds the others', async () => {
    const p = load(); expect(p.hubs[TT]['var:beginSnapshotRead']).toBe('8.5'); p.hubs[TT]['var:beginSnapshotRead'] = '5.1a'; p.hubs[IDX]['var:STORE_MEMBERS / ...trustTierReads'] = '5.1a'; // definition and its STORE_MEMBERS entry (5.4 on p14)
    const f = await check({ repo: REAL_REPO, plan: p, members: loadMembers(MEMBER_MAP) });
    expect(f.some(x => x.member === 'beginSnapshotRead' && /^[ABE]$/.test(x.rule))).toBe(false); // rule G (trust/backfill.ts, a whole file placed at 8.5 whose text reaches it) is a different lateness, see the p15 block
    expect(f.length).toBeGreaterThan(0);
  }, T);
  test('cut 6.5 with the member moved to 6.5: no beginSnapshotRead finding hits cut 6.5 (it still hits 6.4)', async () => {
    const p = load(); p.hubs[TT]['var:beginSnapshotRead'] = '6.5';
    const at65 = await check({ repo: REAL_REPO, plan: p, members: loadMembers(MEMBER_MAP), cuts: ['6.5'] });
    expect(at65.some(x => x.member === 'beginSnapshotRead' && /^[ABE]$/.test(x.rule))).toBe(false);
    const at64 = await check({ repo: REAL_REPO, plan: p, members: loadMembers(MEMBER_MAP), cuts: ['6.4'] });
    expect(at64.some(x => x.member === 'beginSnapshotRead' && /^[ABE]$/.test(x.rule))).toBe(true);
    const asIs = await check({ repo: REAL_REPO, plan: load(), members: loadMembers(MEMBER_MAP), cuts: ['6.5'] });
    expect(asIs.some(x => x.member === 'beginSnapshotRead' && /^[ABE]$/.test(x.rule))).toBe(true);
  }, T);
});

// ---- round p16 R6: rules F (parity `methods`), G (late whole-file text), rule E at the registry's consumers, and the baseline gate ----
describe('rules F, G and E-at-consumers on a small fixture', () => {
  let r2 = '', m2 = '', g2 = '';
  const gt = (...a: string[]) => { const r = Bun.spawnSync(['git', '-C', r2, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdout: 'pipe', stderr: 'pipe' }); if (r.exitCode) throw new Error(r.stderr.toString()); return r.stdout.toString().trim(); };
  const pt = (path: string, text: string) => { mkdirSync(dirname(join(r2, path)), { recursive: true }); writeFileSync(join(r2, path), text); };
  const REG = 'src/core/persistence/purge-path-members.ts', CONS = 'src/core/persistence/page-mutations.ts';
  beforeAll(() => {
    r2 = mkdtempSync('/var/tmp/trunk2/latechk/fixture-r6-');
    gt('init', '-q');
    pt('src/anchor.ts', "export async function readMode(engine: any) { return engine.executeRaw('select mode'); }\nexport const constant = 1;\n");
    pt('README', 'x'); gt('add', '-A'); gt('commit', '-qm', 'master'); m2 = gt('rev-parse', 'HEAD');
    pt('src/anchor.ts', "export async function readMode(engine: any) { return engine.beginSnapshotRead(); }\nexport const constant = 1;\n");
    pt('src/user.ts', "import { readMode, constant } from './anchor.ts';\nexport const run = (e: any) => readMode(e);\nexport const k = constant;\n");
    pt('src/constOnly.ts', "import { constant } from './anchor.ts';\nexport const k2 = constant;\n");
    pt('test/engine-parity/rust-tally.ts', 'export const x = 1;\n');
    pt('test/engine-parity/cases.test.ts', "declare const parityTest: any;\nparityTest('runs on the rust arm', { methods: ['putPage', 'beginSnapshotRead'] }, async () => {});\nparityTest('skipped there', { methods: ['beginSnapshotRead'], requires: 'managed_persistence' }, async () => {});\n");
    pt(STORE + 'trust-tier-reads.ts', "export const beginSnapshotRead = async function beginSnapshotRead(): Promise<void> {};\nexport const other = async () => {};\n");
    pt(STORE + 'index.ts', "import * as trustTierReads from './trust-tier-reads.ts';\nexport const STORE_MEMBERS = { ...trustTierReads };\n");
    pt('src/core/rust-engine/members/foundation.ts', "export const FOUNDATION_MEMBERS = {\n  beginSnapshotRead: 'transactions',\n} as const;\n");
    pt(REG, "export async function requirePurgePathServed(engine: object) { return engine; }\nconst served = (o: string, ...m: string[]) => m.map(member => ({ member, o }));\nexport const PURGE_PATH = [...served('x', 'beginSnapshotRead')];\n");
    pt(CONS, "import { requirePurgePathServed } from './purge-path-members.ts';\nexport const del = (engine: object) => requirePurgePathServed(engine);\n");
    gt('add', '-A'); gt('commit', '-qm', 'merged'); g2 = gt('rev-parse', 'HEAD');
  });
  const mem = () => ({ store: { beginSnapshotRead: { files: [STORE + 'trust-tier-reads.ts'], defs: [STORE + 'trust-tier-reads.ts'], cls: 'transactions' }, other: { files: [STORE + 'trust-tier-reads.ts'], defs: [STORE + 'trust-tier-reads.ts'], cls: null } },
    classes: { beginSnapshotRead: 'transactions' }, requires: {}, held: [] as string[] });
  /** anchor.ts at `anchorAt` (whole file), the parity file and the tally at 1.1, the registry at 1.1 and its consumer at `consAt`, the member at `at` */
  const plan2 = (anchorAt: string, at: string, consAt = '1.2') => ({
    master: m2, merged: g2, prs, masterOnly: [] as string[],
    files: { 'src/anchor.ts': anchorAt, 'src/user.ts': '1.1', 'src/constOnly.ts': '1.1', 'test/engine-parity/rust-tally.ts': '1.1', 'test/engine-parity/cases.test.ts': '1.1', [REG]: '1.1', [CONS]: consAt } as Record<string, string>,
    hubs: { [STORE + 'trust-tier-reads.ts']: { 'var:beginSnapshotRead': at, 'var:other': '1.1' }, [STORE + 'index.ts']: { 'var:STORE_MEMBERS / ...trustTierReads': at },
      'src/core/rust-engine/members/foundation.ts': { 'var:FOUNDATION_MEMBERS / beginSnapshotRead': '1.1' } } as Record<string, Record<string, string>>,
  });
  const go = (anchorAt: string, at: string, consAt?: string, cuts?: string[]) => check({ repo: r2, plan: plan2(anchorAt, at, consAt), members: mem(), cuts });

  test('rule F flags the parity case that lists a member placed later, and not the case with `requires`', async () => {
    const f = (await go('1.1', '1.3')).filter(x => x.rule === 'F');
    expect(f.length).toBe(1);
    expect(f[0]).toMatchObject({ file: 'test/engine-parity/cases.test.ts', line: 2, cut: '1.1', member: 'beginSnapshotRead', memberCut: '1.3' });
    expect(format(f[0])).toContain('late parity method beginSnapshotRead');
  });
  test('rule F is gone when the member is served at the case\'s cut', async () => {
    expect((await go('1.1', '1.1')).filter(x => x.rule === 'F')).toEqual([]);
  });
  test('rule G flags user.ts importing readMode from anchor.ts, placed whole at 1.3 while master\'s older text reaches no store member; not constOnly.ts (its name is unchanged)', async () => {
    const f = (await go('1.3', '1.1')).filter(x => x.rule === 'G');
    expect(f.length).toBe(1);
    expect(f[0]).toMatchObject({ file: 'src/user.ts', line: 2, cut: '1.1', member: 'beginSnapshotRead', memberCut: '1.3', memberFile: 'src/anchor.ts' });
    expect(format(f[0])).toContain('late text src/anchor.ts');
  });
  test('rule G is gone when anchor.ts is placed with its importer', async () => {
    expect((await go('1.1', '1.1')).filter(x => x.rule === 'G')).toEqual([]);
  });
  test('rule E reads the registry at its consumer\'s cut: a member served by then is not late, a later one is flagged at the consumer\'s cut', async () => {
    expect((await go('1.1', '1.2')).filter(x => x.rule === 'E')).toEqual([]); // 1.2 = the cut of page-mutations.ts, the first caller of requirePurgePathServed
    const f = (await go('1.1', '1.3')).filter(x => x.rule === 'E' && x.member === 'beginSnapshotRead');
    expect(f.length).toBe(1);
    expect(f[0]).toMatchObject({ file: REG, cut: '1.2', memberCut: '1.3' });
  });
});

const R6_PLAN = '/var/tmp/trunk2/p16/r6/plans/p15-r6.cut-plan.json', P15_PLAN = '/var/tmp/trunk2/r5/rounds/p15/cut-plan.json';
describe.skipIf(!(existsSync(R6_PLAN) && existsSync(P15_PLAN) && existsSync(MEMBER_MAP) && existsSync(REAL_REPO)))('real plan p15 (G b8820dcf10), before and after the R6 moves', () => {
  const T = 300_000; const load = (p: string) => JSON.parse(readFileSync(p, 'utf8'));
  let before: Awaited<ReturnType<typeof check>> = [], after: Awaited<ReturnType<typeof check>> = [];
  beforeAll(async () => {
    const m = loadMembers(MEMBER_MAP);
    before = await check({ repo: REAL_REPO, plan: load(P15_PLAN), members: m });
    after = await check({ repo: REAL_REPO, plan: load(R6_PLAN), members: m });
  }, T);
  test('worktreeClaimStore (8.4 -> 5.8): flagged on p15 by the parity case of writer-admin.test.ts (rule F, cut 5.8) and by the persistence_journal guards (rule B); named by nothing after', () => {
    expect(before.some(x => x.rule === 'F' && x.file === 'test/engine-parity/writer-admin.test.ts' && x.member === 'worktreeClaimStore' && x.cut === '5.8' && x.memberCut === '8.4')).toBe(true);
    expect(before.some(x => x.rule === 'B' && x.member === 'worktreeClaimStore')).toBe(true);
    expect(after.some(x => x.member === 'worktreeClaimStore')).toBe(false);
  });
  test('refreshPageOrigin (8.3 -> 5.1i): flagged on p15 for import-writes (master text, 5.1i), list-reads (5.3) and facts-cycle-sites (7.2); named by nothing after', () => {
    const f = before.filter(x => x.rule === 'F' && x.member === 'refreshPageOrigin');
    expect(f.map(x => `${x.file.split('/').pop()}@${x.cut}`).sort()).toEqual(['facts-cycle-sites.test.ts@7.2', 'import-writes.test.ts@5.1i', 'list-reads.test.ts@5.3']);
    expect(after.some(x => x.member === 'refreshPageOrigin')).toBe(false);
  });
  test('listBeliefEventsForPurgeProbe (7.3 -> 6.7): flagged on p15 by the purge registry at its first caller (page-mutations.ts, 6.7); gone after, while the registry\'s other late members stay listed', () => {
    expect(before.some(x => x.rule === 'E' && x.file === 'src/core/persistence/purge-path-members.ts' && x.member === 'listBeliefEventsForPurgeProbe' && x.cut === '6.7' && x.memberCut === '7.3')).toBe(true);
    expect(after.some(x => x.member === 'listBeliefEventsForPurgeProbe')).toBe(false);
    expect(after.some(x => x.rule === 'E' && x.member === 'deletePurgeDecideProposals')).toBe(true);
  });
  test('sync-anchor.ts (8.4 -> 6.7): rule G flags sync-pass, sync-discovery and page-prepare (6.7) on p15; after, only write-through.ts (5.6) still imports its master text', () => {
    const g = (l: typeof before) => l.filter(x => x.rule === 'G' && x.memberFile === 'src/core/sync-anchor.ts');
    expect([...new Set(g(before).filter(x => x.cut === '6.7').map(x => x.file.split('/').pop()))].sort()).toEqual(['page-prepare.ts', 'sync-discovery.ts', 'sync-pass.ts']);
    expect([...new Set(g(after).map(x => `${x.file.split('/').pop()}@${x.cut}`))]).toEqual(['write-through.ts@5.6']);
  });
}, 600_000);

describe('the baseline gate: only findings not in the baseline fail the CLI', () => {
  const CLI = join(dirname(new URL(import.meta.url).pathname), 'latemember.ts');
  const run = (args: string[]) => Bun.spawnSync(['bun', CLI, ...args], { cwd: REAL_REPO, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, CUT_TYPESCRIPT: process.env.CUT_TYPESCRIPT! } });
  test.skipIf(!(existsSync(R6_PLAN) && existsSync(P15_PLAN) && existsSync(MEMBER_MAP) && existsSync(REAL_REPO)))('a baseline written from the R6 plan passes it (exit 0) and fails p15 (exit 4: the findings the R6 moves removed are new there)', () => {
    const dir = mkdtempSync('/var/tmp/trunk2/latechk/baseline-'); const bl = join(dir, 'baseline.tsv');
    const w = run(['--plan', R6_PLAN, '--cut', '6.7', '--quiet', '--write-baseline', bl]); expect(w.exitCode).toBe(4); // findings exist, so the writing run itself exits 4
    const ok = run(['--plan', R6_PLAN, '--cut', '6.7', '--quiet', '--baseline', bl]); expect(ok.exitCode).toBe(0); expect(ok.stdout.toString()).toContain('0 new');
    const bad = run(['--plan', P15_PLAN, '--cut', '6.7', '--quiet', '--baseline', bl]); expect(bad.exitCode).toBe(4); expect(bad.stdout.toString()).toMatch(/[1-9]\d* new/);
  }, 300_000);
});
