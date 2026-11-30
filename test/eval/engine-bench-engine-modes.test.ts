import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { engineMode, engineModes, engineModesProblem, nativeRustMultiUser, openEvalEngine, requireEngineModes, rustEngineEnv, syncNativeRustMultiUser } from '../../eval/runner/eval-engine.ts';
import { runnerEnv } from '../../eval/runner/engine-bench/correctness.ts';
import { buildEvalGates, type EvalGatesInput } from '../../eval/runner/engine-bench/eval-gates.ts';
import { suiteEngineModes } from '../../eval/runner/engine-bench/gate-suites.ts';
import { childEnv, PAIRED_OPS } from '../../eval/runner/engine-bench/perf.ts';

const ROOT = resolve(import.meta.dir, '../..');
const ON = { GBRAIN_RUST_CONCURRENT_WRITES: '1' } as const;

describe('engine modes', () => {
  test('Rust is multi-user only when GBRAIN_RUST_CONCURRENT_WRITES is exactly 1, as gbrain\'s addon reads it', () => {
    expect(engineMode('rust', ON)).toEqual({ engine: 'rust', multi_user: true });
    for (const v of [undefined, '', '0', 'true', ' 1']) expect(engineMode('rust', { GBRAIN_RUST_CONCURRENT_WRITES: v })).toEqual({ engine: 'rust', multi_user: false });
    expect(engineModes(['pglite', 'postgres', 'rust', 'pglite'], ON)).toEqual([{ engine: 'pglite' }, { engine: 'postgres' }, { engine: 'rust', multi_user: true }]);
  });

  test('a result without engine_modes, or with a Rust entry that does not say its mode, is refused', () => {
    expect(engineModesProblem({ engine_modes: engineModes(['pglite', 'rust'], {}) })).toBeNull();
    expect(engineModesProblem({ engine_modes: [] })).toBeNull();
    expect(engineModesProblem({})).toBe('engine_modes is missing');
    expect(engineModesProblem(null)).toBe('engine_modes is missing');
    expect(engineModesProblem({ engine_modes: [{ engine: 'rust' }] })).toMatch(/whether Rust ran in multi-user mode/);
    expect(engineModesProblem({ engine_modes: [{ engine: 'rust', multi_user: 'yes' }] })).toMatch(/whether Rust ran in multi-user mode/);
    expect(engineModesProblem({ engine_modes: [{ engine: 'pglite', multi_user: false }] })).toMatch(/a field only Rust has/);
    expect(engineModesProblem({ engine_modes: [{ engine: 'sqlite' }] })).toMatch(/unknown engine/);
    expect(engineModesProblem({ engine_modes: [{ engine: 'pglite' }, { engine: 'pglite' }] })).toMatch(/twice/);
    expect(() => requireEngineModes({ n: 1 })).toThrow(/refusing to write an engine-bench result: engine_modes is missing/);
    const ok = { engine_modes: engineModes(['rust'], ON) };
    expect(requireEngineModes(ok)).toBe(ok);
  });

  test('gbrain children built from nothing get the multi-user switch, so the mode a result records is the mode the engine opened in', () => {
    expect(rustEngineEnv({ ...ON, OPENAI_API_KEY: 'k' })).toEqual(ON);
    expect(rustEngineEnv({ GBRAIN_RUST_CONCURRENT_WRITES: 'true' })).toEqual({ GBRAIN_RUST_CONCURRENT_WRITES: '0' });
    const env = childEnv('/h', { PATH: '/bin', ...ON, GBRAIN_RUST_ENGINE_ADDON: '/a/x.node', OPENAI_API_KEY: 'k' });
    expect(env).toMatchObject({ HOME: '/h', ...ON, GBRAIN_RUST_ENGINE_ADDON: '/a/x.node' });
    expect('OPENAI_API_KEY' in env).toBe(false);
    expect(childEnv('/h', { PATH: '/bin' }).GBRAIN_RUST_CONCURRENT_WRITES).toBe('0');
    expect(runnerEnv('rust', undefined, { PATH: '/bin' }).GBRAIN_RUST_CONCURRENT_WRITES).toBe('0');
    expect(runnerEnv('rust', undefined, { PATH: '/bin', ...ON }).GBRAIN_RUST_CONCURRENT_WRITES).toBe('1');
  });

  test('an in-process Rust open runs in the recorded mode even when the switch is only in Bun\'s process.env, as a .env file leaves it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'engine-modes-native-'));
    mkdirSync(join(root, 'src/core/rust-engine'), { recursive: true });
    writeFileSync(join(root, 'src/core/engine-construct.ts'), [
      "import { CString, dlopen, FFIType } from 'bun:ffi';",
      "export async function constructEngine() {",
      "  const { getenv } = dlopen(process.platform === 'darwin' ? 'libSystem.B.dylib' : 'libc.so.6', { getenv: { args: [FFIType.cstring], returns: FFIType.ptr } }).symbols;",
      "  const p = getenv(Buffer.from('GBRAIN_RUST_CONCURRENT_WRITES\\0'));",
      "  throw new Error('native=' + (p ? new CString(p).toString() : 'unset'));",
      "}",
    ].join('\n'));
    const gut = { root, version: '0.0.0-fake', overlay: null };
    const opened = async () => ((await openEvalEngine({ gut, kind: 'rust', databasePath: join(root, 'brain.rust'), initSchema: false }).catch(e => e)) as Error).message;
    const saved = process.env.GBRAIN_RUST_CONCURRENT_WRITES;
    try {
      process.env.GBRAIN_RUST_CONCURRENT_WRITES = '1';
      expect(await opened()).toContain('native=1');
      expect(engineMode('rust')).toEqual({ engine: 'rust', multi_user: nativeRustMultiUser() });
      delete process.env.GBRAIN_RUST_CONCURRENT_WRITES;
      expect(await opened()).toContain('native=0');
      expect(engineMode('rust')).toEqual({ engine: 'rust', multi_user: nativeRustMultiUser() });
    } finally {
      if (saved === undefined) delete process.env.GBRAIN_RUST_CONCURRENT_WRITES; else process.env.GBRAIN_RUST_CONCURRENT_WRITES = saved;
      syncNativeRustMultiUser();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a gate-suite file takes each engine\'s mode from the run\'s exit record, and leaves Rust unrecorded for an exit written before modes were', () => {
    const exit = (engine_mode?: unknown) => ({ exit: { code: 0, signal: null, gbrain: 'g@b66e4077', ...(engine_mode ? { engine_mode } : {}) } as never });
    expect(suiteEngineModes({ pglite: exit({ engine: 'pglite' }), postgres: { exit: null }, rust: exit({ engine: 'rust', multi_user: true }) })).toEqual([{ engine: 'pglite' }, { engine: 'rust', multi_user: true }]);
    const old = { engine_modes: suiteEngineModes({ pglite: exit(), postgres: exit(), rust: exit() }) };
    expect(old.engine_modes).toEqual([{ engine: 'pglite' }, { engine: 'postgres' }, { engine: 'rust' }]);
    expect(() => requireEngineModes(old)).toThrow(/whether Rust ran in multi-user mode/);
    const receiptOnly = { exit: null, receipt: { engine: 'rust' } as never };
    expect(suiteEngineModes({ pglite: exit({ engine: 'pglite' }), postgres: exit({ engine: 'postgres' }), rust: receiptOnly })).toEqual([{ engine: 'pglite' }, { engine: 'postgres' }, { engine: 'rust' }]);
    const on = exit({ engine: 'rust', multi_user: true }), off = exit({ engine: 'rust', multi_user: false });
    const none = { exit: null };
    expect(suiteEngineModes({ pglite: none, postgres: none, rust: on }, { pglite: none, postgres: none, rust: off })).toEqual([{ engine: 'rust' }]);
    expect(suiteEngineModes({ pglite: none, postgres: none, rust: on }, { pglite: none, postgres: none, rust: on })).toEqual([{ engine: 'rust', multi_user: true }]);
  });

  test('an eval-gates file carries its stage receipts\' engine modes, and refuses receipts that lack them or disagree on Rust\'s mode', () => {
    const stage = (role: EvalGatesInput['role'], modes: unknown, path = role + '.json'): EvalGatesInput => ({
      role, path, sha256: 'x',
      json: { counted: true, gbrain: { overlay: { commit: 'c0ffee', ref: 'v0.61.0.0' }, rust_addon: { sha256: 'addon', target: 'linux-x64-glibc' } }, ...(modes === undefined ? {} : { engine_modes: modes }) },
    });
    const opts = { provisional: false, evalsCommit: 'e1', engineFormatVersion: '3', generatedAt: '2026-11-30T00:00:00.000Z', ops: PAIRED_OPS, peelTag: () => 'c0ffee' };
    const on = engineModes(['pglite', 'rust'], ON);
    expect(buildEvalGates([stage('speed', on), stage('correctness', engineModes(['postgres', 'rust'], ON))], opts).engine_modes).toEqual([{ engine: 'pglite' }, { engine: 'postgres' }, { engine: 'rust', multi_user: true }]);
    expect(() => buildEvalGates([stage('speed', on), stage('correctness', undefined)], opts)).toThrow(/not in correctness\.json \(engine_modes is missing\)/);
    expect(() => buildEvalGates([stage('speed', on), stage('correctness', undefined)], { ...opts, provisional: true })).toThrow(/engine_modes is missing/);
    expect(() => buildEvalGates([stage('speed', on), stage('correctness', engineModes(['rust'], {}))], opts)).toThrow(/disagree on the Rust engine's multi-user mode: speed\.json=on, correctness\.json=off/);
    expect(() => buildEvalGates([stage('speed', on), stage('receipt', undefined)], opts)).not.toThrow();
    const notRun = (modes: unknown): EvalGatesInput => ({ role: 'suite', path: 'cat10.json', sha256: 'x', json: { schema: 'engine-bench.gate-suite/1', suite: 'cat10', gate: 'E1', counted: true, gbrain: null, verdict: 'NOT_RUN', reason: 'rust refused', rows: [{ id: 'cat10', benchmark: 'cat10', verdict: 'NOT_RUN', measured: {}, reason: 'rust refused' }], losses: [], amendment_text: 'x', ...(modes === undefined ? {} : { engine_modes: modes }) } });
    expect(() => buildEvalGates([stage('speed', on), notRun(undefined)], opts)).toThrow(/not in cat10\.json \(engine_modes is missing\)/);
    expect(() => buildEvalGates([stage('speed', on), notRun(engineModes(['pglite', 'rust'], {}))], opts)).toThrow(/disagree on the Rust engine's multi-user mode: speed\.json=on, cat10\.json=off/);
    expect(buildEvalGates([stage('speed', on), notRun([])], opts).engine_modes).toEqual(on);
  });

  test('every engine-bench runner checks engine_modes on each result it writes', () => {
    const writers = ['correctness', 'eval-gates', 'gate-suites', 'lme-recall', 'perf', 'surface-parity'];
    for (const runner of writers) {
      const src = readFileSync(join(ROOT, `eval/runner/engine-bench/${runner}.ts`), 'utf8');
      const calls = [...src.matchAll(/\b(writeScrubbedJson|writeFinal)\(([^,]+), ([^\n]*)/g)].filter(m => !/^export function/.test(src.slice(src.lastIndexOf('\n', m.index) + 1, m.index)));
      expect(calls.length).toBeGreaterThan(0);
      for (const [, fn, path, rest] of calls) {
        if (runner === 'eval-gates' && fn === 'writeScrubbedJson' && path === 'tmp') continue;
        expect(`${runner}: ${fn}(${path}, ${rest.startsWith('requireEngineModes(') ? 'requireEngineModes(...)' : rest}`).toBe(`${runner}: ${fn}(${path}, requireEngineModes(...)`);
      }
    }
  });
});
