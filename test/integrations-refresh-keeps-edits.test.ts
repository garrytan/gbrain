/**
 * `gbrain integrations install <recipe> --refresh` keeps what the operator changed, on every refresh.
 * The install record must hold hashes of gbrain's files only: releases up to 0.60.881.0 stored the
 * hash of a kept edit, so the next refresh took the edit for an untouched copy and replaced it.
 * Synthetic data, no database.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { appendFileSync, existsSync, lstatSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { installRecipeIntoHostRepo, refreshRecipeIntoHostRepo } from '../src/commands/integrations.ts';

const ROOT = 'services/voice-agent';
const RECORD = `${ROOT}/.gbrain-source.json`;
const JOURNAL = `${ROOT}/.gbrain-source.refresh.log`;
const EDITED = `${ROOT}/code/lib/context-builder.example.mjs`;
const OTHER = `${ROOT}/code/lib/audio-convert.mjs`;
const OLD = '// reference of an earlier release\n';

interface Entry { src: string; target: string; sha256: string; mode: string }
interface Record_ { record_format?: number; files: Entry[] }

let host: string;
const at = (path: string) => join(host, path);
const read = (path: string) => readFileSync(at(path), 'utf8');
const write = (path: string, text: string) => writeFileSync(at(path), text);
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const refresh = (opts: { autoMode?: 'keep-mine' | 'take-theirs'; dryRun?: boolean } = {}) =>
  refreshRecipeIntoHostRepo('agent-voice', { target: host, ...opts });
const record = (): Record_ => JSON.parse(read(RECORD));
const entry = (target: string) => record().files.find((f) => f.target === target);
const editRecord = (change: (r: Record_) => void) => {
  const r = record();
  change(r);
  write(RECORD, JSON.stringify(r, null, 2) + '\n');
};
const setSha = (target: string, sha256: string) => editRecord((r) => { r.files.find((f) => f.target === target)!.sha256 = sha256; });
const forget = (target: string) => editRecord((r) => { r.files = r.files.filter((f) => f.target !== target); });
/** The record as releases before `record_format` wrote it. */
const asOlderRelease = () => editRecord((r) => { delete r.record_format; });
const journal = (event: string, target?: string) =>
  appendFileSync(at(JOURNAL), JSON.stringify({ ts: '2026-08-21T10:00:00.000Z', event, ...(target ? { src: target.slice(ROOT.length + 1), target } : {}) }) + '\n');

/** What an older release left after one refresh that kept `mine`. */
function keptByOlderRelease(mine: string) {
  write(EDITED, mine);
  setSha(EDITED, sha(mine));
  asOlderRelease();
  journal('refresh_started');
  journal('preserved_local', EDITED);
}

beforeEach(async () => {
  host = mkdtempSync(join(tmpdir(), 'gbrain-refresh-edits-'));
  execFileSync('git', ['init', '-q'], { cwd: host });
  await installRecipeIntoHostRepo('agent-voice', { target: host });
});
afterEach(() => rmSync(host, { recursive: true, force: true }));

describe('an edit survives every refresh', () => {
  test('three refreshes in a row keep it and keep naming it', async () => {
    const mine = `// our own folder layout\n${read(EDITED)}`;
    write(EDITED, mine);
    for (let run = 1; run <= 3; run++) {
      const { applied, classifications } = await refresh();
      expect({ run, applied, state: classifications.find((c) => c.target === EDITED)?.state, text: read(EDITED) })
        .toEqual({ run, applied: 0, state: 'locally-modified', text: mine });
    }
    expect(entry(EDITED)!.sha256).not.toBe(sha(mine));
  });

  test('an edit an older release kept once is not replaced now', async () => {
    const mine = `// our own folder layout\n${read(EDITED)}`;
    keptByOlderRelease(mine);
    await refresh();
    await refresh();
    expect(read(EDITED)).toBe(mine);
  });

  test('a refresh that stops half-way does not lose it on the next run', async () => {
    const mine = `// our own folder layout\n${read(EDITED)}`;
    keptByOlderRelease(mine);
    // A plain file where a folder of new files belongs makes the refresh abort, also for root.
    const personas = `${ROOT}/code/lib/personas`;
    editRecord((r) => { r.files = r.files.filter((f) => !f.target.startsWith(personas)); });
    rmSync(at(personas), { recursive: true });
    write(personas, '');
    await expect(refresh()).rejects.toThrow();
    rmSync(at(personas));
    await refresh();
    expect(read(EDITED)).toBe(mine);
  });

  test('an edit removed and put back from Git after an older release kept it is not replaced', async () => {
    const mine = `// our own folder layout\n${read(EDITED)}`;
    keptByOlderRelease(mine);
    rmSync(at(EDITED));
    await refresh();
    write(EDITED, mine);
    await refresh();
    expect(read(EDITED)).toBe(mine);
  });

  test('older record without its journal: the replaced file is saved first', async () => {
    const mine = '// an edit nobody can tell from an old reference\n';
    keptByOlderRelease(mine);
    rmSync(at(JOURNAL));
    await refresh();
    expect(read(`${ROOT}/.gbrain-source.backup/${EDITED}`)).toBe(mine);
  });

  test('a second backup, after the old record came back from Git, does not replace the first', async () => {
    const mine = '// an edit nobody can tell from an old reference\n';
    keptByOlderRelease(mine);
    const olderRecord = read(RECORD);
    rmSync(at(JOURNAL));
    await refresh();
    write(RECORD, olderRecord);
    write(EDITED, OLD);
    setSha(EDITED, sha(OLD));
    rmSync(at(JOURNAL));
    await refresh();
    expect(read(`${ROOT}/.gbrain-source.backup/${EDITED}`)).toBe(mine);
    expect(read(`${ROOT}/.gbrain-source.backup-2/${EDITED}`)).toBe(OLD);
  });
});

describe('an older record that the journal cannot vouch for', () => {
  const MINE = '// an edit nobody can tell from an old reference\n';
  const backup = () => read(`${ROOT}/.gbrain-source.backup/${EDITED}`);

  const journals: Array<[string, () => void]> = [
    ['of another branch', () => journal('refresh_started')],
    ['that says the edit was replaced, before Git brought it back', () => {
      journal('refresh_started');
      journal('preserved_local', EDITED);
      journal('updated', EDITED);
    }],
    ['with a damaged line', () => {
      journal('refresh_started');
      appendFileSync(at(JOURNAL), '{"event":"preserved_local","targ\n');
    }],
  ];
  for (const [name, writeJournal] of journals) {
    test(`a journal ${name}: the replaced file is saved first`, async () => {
      keptByOlderRelease(MINE);
      rmSync(at(JOURNAL));
      writeJournal();
      await refresh();
      expect(read(EDITED) === MINE ? MINE : backup()).toBe(MINE);
    });
  }

  for (const [name, change] of [
    ['edited again', () => write(EDITED, '// a second edit\n')],
    ['missing', () => rmSync(at(EDITED))],
  ] as const) {
    test(`a kept edit that was ${name} during the first refresh is not replaced once it is back`, async () => {
      keptByOlderRelease(MINE);
      rmSync(at(JOURNAL));
      change();
      await refresh();
      write(EDITED, MINE);
      await refresh();
      expect(read(EDITED)).toBe(MINE);
    });
  }
});

describe('an older record, more', () => {
  test('a file saved and undone while the refresh runs is never replaced without its own backup', async () => {
    const mine = '// an edit nobody can tell from an old reference\n';
    keptByOlderRelease(mine);
    rmSync(at(JOURNAL));
    const [log, append] = [console.log, fs.appendFileSync];
    let undone = false;
    const logSpy = spyOn(console, 'log').mockImplementation((...args) => {
      if (String(args[0]).startsWith('[refresh]')) write(EDITED, '// saved after the scan\n');
      log(...args);
    });
    const appendSpy = spyOn(fs, 'appendFileSync').mockImplementation(((...args: Parameters<typeof append>) => {
      if (!undone) { undone = true; write(EDITED, mine); }
      return append(...args);
    }) as typeof append);
    try { await refresh(); } finally { logSpy.mockRestore(); appendSpy.mockRestore(); }
    await refresh();
    expect(undone).toBe(true);
    expect(read(EDITED)).toBe(mine);
  });

  test('a record format this gbrain does not know gets the same protection', async () => {
    const mine = '// an edit nobody can tell from an old reference\n';
    keptByOlderRelease(mine);
    rmSync(at(JOURNAL));
    editRecord((r) => { (r as { record_format: unknown }).record_format = 'v1'; });
    await refresh();
    expect(read(`${ROOT}/.gbrain-source.backup/${EDITED}`)).toBe(mine);
  });
});

describe('a save made while the refresh runs', () => {
  /** Runs `save` once, when the refresh has scanned every file and is about to write its first journal line. */
  async function refreshWithSave(save: () => void) {
    const append = fs.appendFileSync;
    let saved = false;
    const spy = spyOn(fs, 'appendFileSync').mockImplementation(((...args: Parameters<typeof append>) => {
      if (!saved) { saved = true; save(); }
      return append(...args);
    }) as typeof append);
    try { return await refresh(); } finally { spy.mockRestore(); expect(saved).toBe(true); }
  }

  test('to a file about to be updated is kept, now and later', async () => {
    write(EDITED, OLD);
    setSha(EDITED, sha(OLD));
    expect((await refreshWithSave(() => write(EDITED, '// saved just now\n'))).applied).toBe(0);
    expect(read(EDITED)).toBe('// saved just now\n');
    await refresh();
    expect(read(EDITED)).toBe('// saved just now\n');
  });

  test('to the path of a file a release adds is kept, now and later', async () => {
    rmSync(at(OTHER));
    forget(OTHER);
    await refreshWithSave(() => write(OTHER, 'export const ours = true;\n'));
    await refresh();
    expect(read(OTHER)).toBe('export const ours = true;\n');
    expect(entry(OTHER)).toBeUndefined();
  });
});

describe('nothing outside the managed files is touched', () => {
  let outside: string;
  beforeEach(() => { outside = mkdtempSync(join(tmpdir(), 'gbrain-refresh-outside-')); });
  afterEach(() => rmSync(outside, { recursive: true, force: true }));

  test('a link to a file elsewhere stays a link, and that file stays as it is', async () => {
    const shared = join(outside, 'shared.mjs');
    writeFileSync(shared, OLD);
    rmSync(at(EDITED));
    symlinkSync(shared, at(EDITED));
    setSha(EDITED, sha(OLD));
    await refresh();
    expect(readlinkSync(at(EDITED))).toBe(shared);
    expect(readFileSync(shared, 'utf8')).toBe(OLD);
    const reference = readFileSync(join(import.meta.dir, '../recipes/agent-voice/code/lib/context-builder.example.mjs'), 'utf8');
    await refresh({ autoMode: 'take-theirs' });
    expect(lstatSync(at(EDITED)).isFile()).toBe(true);
    expect(read(EDITED)).toBe(reference);
    expect(readFileSync(shared, 'utf8')).toBe(OLD);
  });

  test('a broken link with a record entry that has no hash is kept and nothing is created behind it', async () => {
    const missing = join(outside, 'missing.mjs');
    rmSync(at(EDITED));
    symlinkSync(missing, at(EDITED));
    editRecord((r) => { delete (r.files.find((f) => f.target === EDITED) as Partial<Entry>).sha256; });
    const { classifications } = await refresh();
    expect(classifications.find((c) => c.target === EDITED)?.state).toBe('locally-modified');
    expect(existsSync(missing)).toBe(false);
  });

  test('take-theirs neither deletes nor writes through a path that leaves the repository', async () => {
    const victim = join(outside, 'victim.txt');
    writeFileSync(victim, 'keep me\n');
    symlinkSync(outside, at('linked'));
    const lib = at(`${ROOT}/code/lib`);
    fs.cpSync(lib, join(outside, 'lib'), { recursive: true });
    writeFileSync(join(outside, 'lib/context-builder.example.mjs'), OLD);
    rmSync(lib, { recursive: true });
    symlinkSync(join(outside, 'lib'), lib);
    editRecord((r) => {
      for (const target of [relative(host, victim), victim, 'linked/victim.txt']) r.files.push({ src: 'x', target, sha256: 'x', mode: '0644' });
    });
    await refresh({ autoMode: 'take-theirs' });
    expect(readFileSync(victim, 'utf8')).toBe('keep me\n');
    expect(readFileSync(join(outside, 'lib/context-builder.example.mjs'), 'utf8')).toBe(OLD);
  });

  test('a record or journal that links to a file elsewhere: that file stays as it is', async () => {
    const [theirRecord, theirLog] = [join(outside, 'my-install.json'), join(outside, 'my.log')];
    const text = JSON.stringify({ ...record(), notes: 'mine' });
    writeFileSync(theirRecord, text);
    writeFileSync(theirLog, 'mine\n');
    rmSync(at(RECORD));
    symlinkSync(theirRecord, at(RECORD));
    symlinkSync(theirLog, at(JOURNAL));
    await refresh();
    expect(readFileSync(theirRecord, 'utf8')).toBe(text);
    expect(readFileSync(theirLog, 'utf8')).toBe('mine\n');
    expect(entry(EDITED)).toBeDefined();
  });

  test('an install folder that links out of the repository is refused before anything is written', async () => {
    fs.cpSync(at(ROOT), join(outside, 'agent'), { recursive: true });
    rmSync(at(ROOT), { recursive: true });
    symlinkSync(join(outside, 'agent'), at(ROOT));
    const before = fs.readdirSync(join(outside, 'agent')).sort();
    const text = read(RECORD);
    await expect(refresh({ autoMode: 'take-theirs' })).rejects.toThrow(/outside/);
    expect(fs.readdirSync(join(outside, 'agent')).sort()).toEqual(before);
    expect(read(RECORD)).toBe(text);
  });

  test('a file next to the record that looks like its temporary copy is kept', async () => {
    const name = `${RECORD}.tmp-${process.pid}`;
    write(name, 'mine\n');
    await refresh();
    expect(read(name)).toBe('mine\n');
  });
});

describe('files a release adds', () => {
  test("the operator's own file there stays theirs when it equals the reference", async () => {
    forget(OTHER);
    await refresh();
    expect(entry(OTHER)).toBeUndefined();
  });

  test('a new file is installed', async () => {
    const reference = read(OTHER);
    rmSync(at(OTHER));
    forget(OTHER);
    await refresh();
    expect(existsSync(at(OTHER))).toBe(true);
    expect(read(OTHER)).toBe(reference);
    expect(entry(OTHER)!.sha256).toBe(sha(reference));
  });

  test("the operator's own file at that path is kept, and never becomes gbrain's to remove", async () => {
    write(OTHER, 'export const ours = true;\n');
    forget(OTHER);
    await refresh();
    await refresh();
    expect(read(OTHER)).toBe('export const ours = true;\n');
    expect(entry(OTHER)).toBeUndefined();
  });
});

describe('unchanged behaviour', () => {
  test('a dry run writes nothing, also with an older record', async () => {
    keptByOlderRelease(`// ours\n${read(EDITED)}`);
    const before = [read(RECORD), read(JOURNAL)];
    const { classifications } = await refresh({ dryRun: true });
    expect(classifications.find((c) => c.target === EDITED)?.state).toBe('locally-modified');
    expect([read(RECORD), read(JOURNAL)]).toEqual(before);
  });

  for (const older of [false, true]) {
    test(`an old reference nobody edited is updated (${older ? 'older' : 'current'} record)`, async () => {
      const reference = read(EDITED);
      write(EDITED, OLD);
      setSha(EDITED, sha(OLD));
      if (older) asOlderRelease();
      expect((await refresh()).applied).toBe(1);
      expect(read(EDITED)).toBe(reference);
    });

    test(`a file deleted here stays deleted until take-theirs (${older ? 'older' : 'current'} record)`, async () => {
      rmSync(at(OTHER));
      if (older) {
        forget(OTHER);
        asOlderRelease();
        journal('refresh_started');
        journal('host_deleted_left_alone', OTHER);
      }
      await refresh();
      await refresh();
      expect(existsSync(at(OTHER))).toBe(false);
      await refresh({ autoMode: 'take-theirs' });
      expect(existsSync(at(OTHER))).toBe(true);
    });
  }

  test('take-theirs still replaces a kept edit, and later releases update the file again', async () => {
    const reference = read(EDITED);
    write(EDITED, `// ours\n${reference}`);
    await refresh();
    await refresh({ autoMode: 'take-theirs' });
    expect(read(EDITED)).toBe(reference);
    expect(entry(EDITED)!.sha256).toBe(sha(reference));
  });

  test('an edit replaced by hand with the reference counts as unedited again', async () => {
    const reference = read(EDITED);
    keptByOlderRelease(`// ours\n${reference}`);
    await refresh();
    write(EDITED, reference);
    await refresh();
    expect(entry(EDITED)!.sha256).toBe(sha(reference));
  });
});
