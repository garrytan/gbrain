/**
 * `gbrain integrations install <recipe> --refresh` keeps what the operator changed, on every refresh.
 * The install record must hold hashes of gbrain's files only: releases up to 0.60.881.0 stored the
 * hash of a kept edit, so the next refresh took the edit for an untouched copy and replaced it.
 * Synthetic data, no database.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

describe('files a release adds', () => {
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
