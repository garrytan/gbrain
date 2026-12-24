import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  __setChangeStepForTest, applyChange, ChangeConflictError, digestAt, finishChange, fromRecord, locateSealed, statePath, writeState, type CustodyDirs, type PlannedFile, fileInTheWay,
} from '../src/core/custody/change.ts';
import { ownerAcceptsLoss } from '../src/core/custody/cover.ts';
import { sealedDigest } from '../src/core/custody/envelope.ts';
import type { CustodyState } from '../src/core/custody/types.ts';

const homes: string[] = [];
afterEach(() => { __setChangeStepForTest(null); for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

/** The engine never looks inside the state it commits, so a label stands in for the real one. */
const stateNamed = (label: string) => ({ version: 1, origin_id: label, credentials: [], unverified: [], applying: null }) as unknown as CustodyState;
const load = (dirs: CustodyDirs): CustodyState => fromRecord(dirs, JSON.parse(readFileSync(statePath(dirs), 'utf8')));

function store() {
  const home = mkdtempSync(join(tmpdir(), 'custody-change-')); homes.push(home);
  const dirs: CustodyDirs = { home, custody: join(home, 'custody'), creds: join(home, 'creds') };
  mkdirSync(join(dirs.custody, 'versions'), { recursive: true, mode: 0o700 }); mkdirSync(dirs.creds, { mode: 0o700 });
  const old = { a: randomBytes(300), gone: randomBytes(300) };
  const next = { a: randomBytes(300), b: randomBytes(300) };
  const at = (id: string) => join(dirs.creds, `${id}.yaml.age`);
  writeFileSync(at('a'), old.a, { mode: 0o600 }); writeFileSync(at('gone'), old.gone, { mode: 0o600 });
  writeState(dirs, stateNamed('old'));
  const keepAs = join(dirs.custody, 'versions', 'cu_0000000000000001.age');
  const planned: PlannedFile[] = [
    { target: at('a'), bytes: next.a, old: sealedDigest(old.a), keepAs },
    { target: at('b'), bytes: next.b, old: null },
    { target: at('gone'), bytes: null, old: sealedDigest(old.gone) },
  ];
  return { dirs, old, next, at, keepAs, planned };
}

describe('custody change engine', () => {
  test('writes, keeps and removes files with private modes and leaves no staging behind', () => {
    const s = store();
    const done = applyChange(s.dirs, 'test', stateNamed('new'), s.planned, ownerAcceptsLoss());
    expect(done.applying).toBeNull();
    expect(load(s.dirs)).toEqual(done);
    expect(readFileSync(s.at('a')).equals(s.next.a)).toBe(true);
    expect(readFileSync(s.at('b')).equals(s.next.b)).toBe(true);
    expect(readFileSync(s.keepAs).equals(s.old.a)).toBe(true);
    expect(readdirSync(s.dirs.creds).sort()).toEqual(['a.yaml.age', 'b.yaml.age']);
    expect(existsSync(join(s.dirs.custody, 'staged'))).toBe(false);
    for (const path of [s.at('a'), s.at('b'), s.keepAs, statePath(s.dirs)]) expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test('a crash at any step leaves the whole old set or the whole new set, and the next command finishes it', () => {
    let steps = 0;
    __setChangeStepForTest(() => { steps++; });
    { const s = store(); applyChange(s.dirs, 'test', stateNamed('new'), s.planned, ownerAcceptsLoss()); }
    expect(steps).toBeGreaterThan(8);
    const seen = new Set<string>();
    for (let stop = 1; stop <= steps; stop++) {
      const s = store();
      let count = 0;
      __setChangeStepForTest(step => { if (++count === stop) throw new Error(`killed at ${step}`); });
      expect(() => applyChange(s.dirs, 'test', stateNamed('new'), s.planned, ownerAcceptsLoss())).toThrow('killed at');
      __setChangeStepForTest(null);
      const state = load(s.dirs);
      seen.add(state.origin_id);
      const want = state.origin_id === 'old' ? [['a', s.old.a], ['gone', s.old.gone]] as const : [['a', s.next.a], ['b', s.next.b]] as const;
      for (const [id, bytes] of want) expect(locateSealed(state, s.at(id), sealedDigest(bytes))?.equals(bytes)).toBe(true);
      const after = finishChange(s.dirs, state);
      expect(load(s.dirs).applying).toBeNull();
      // What a killed change had staged stays until the store shows that it has the same versions.
      expect(readdirSync(s.dirs.creds).filter(name => !name.startsWith('.staged-')).sort()).toEqual(want.map(([id]) => `${id}.yaml.age`));
      for (const [id, bytes] of want) expect(readFileSync(s.at(id)).equals(bytes)).toBe(true);
      expect(existsSync(s.keepAs) && readFileSync(s.keepAs).equals(s.old.a)).toBe(state.origin_id === 'new');
    }
    expect([...seen].sort()).toEqual(['new', 'old']);
  });

  test('a file that is neither the old nor the new one stops it before anything moves, and both stay readable', () => {
    const s = store();
    __setChangeStepForTest(step => { if (step === 'committed') throw new Error('killed'); });
    expect(() => applyChange(s.dirs, 'test', stateNamed('new'), s.planned, ownerAcceptsLoss())).toThrow('killed');
    __setChangeStepForTest(null);
    const other = randomBytes(300);
    writeFileSync(s.at('a'), other);
    const before = load(s.dirs);
    expect(fileInTheWay(before)).toBe(s.at('a'));
    expect(() => finishChange(s.dirs, before)).toThrow(ChangeConflictError);
    expect(load(s.dirs)).toEqual(before);
    expect(readFileSync(s.at('a')).equals(other)).toBe(true);
    expect(existsSync(s.at('b')) || existsSync(s.keepAs)).toBe(false);
    for (const [id, bytes] of [['a', s.next.a], ['b', s.next.b]] as const) expect(locateSealed(before, s.at(id), sealedDigest(bytes))?.equals(bytes)).toBe(true);
    rmSync(s.at('a'));
    expect(finishChange(s.dirs, before).applying).toBeNull();
    expect([readFileSync(s.at('a')).equals(s.next.a), readFileSync(s.at('b')).equals(s.next.b), readFileSync(s.keepAs).equals(s.old.a)]).toEqual([true, true, true]);
  });

  test('a file that changed before the change, or a symlink in its place, stops it with nothing written', () => {
    const s = store();
    writeFileSync(s.at('a'), 'changed');
    expect(() => applyChange(s.dirs, 'test', stateNamed('new'), s.planned, ownerAcceptsLoss())).toThrow(ChangeConflictError);
    expect(load(s.dirs).origin_id).toBe('old');
    expect(existsSync(s.at('b'))).toBe(false);
    rmSync(s.at('a')); symlinkSync(s.at('gone'), s.at('a'));
    expect(() => digestAt(s.at('a'))).toThrow(ChangeConflictError);
  });
});
