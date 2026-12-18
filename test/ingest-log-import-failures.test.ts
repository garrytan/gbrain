/**
 * `gbrain import` writes its ingest_log row when files failed even if nothing was imported (#3969: "failures are
 * events"), but the row counted the failures as skipped: a re-import whose three notes still failed read "Imported 0
 * pages, 5 skipped, 0 chunks", the unchanged poll #3969 stopped logging, and get_ingest_log gave no sign of a failure.
 * The row now names the failed files apart; a run with no failure writes the row it wrote before. Hermetic PGLite,
 * temp folder and GBRAIN_HOME. Synthetic data only.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the ingest_log row of an import says how many files failed, apart from the files it skipped.
 *  - Regression: a summary that folds the failures into `skipped`.
 *  - Why existing coverage misses it: ingest-log-noop-gate checks that a failing run writes a row, not what it says.
 *  - Seam: none; the failures are notes whose frontmatter `slug:` names another page, which `gbrain import` refuses.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runImport } from '../src/commands/import.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { withEnv } from './helpers/with-env.ts';

const MCP = { remote: true, transport: 'stdio' as const, sourceId: 'default' };
type Row = { source_type: string; pages_updated: string[]; summary: string };

describe('the ingest_log row of an import names the files that failed', () => {
  let engine: PGLiteEngine;
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-import-failed-'));
  const home = mkdtempSync(join(tmpdir(), 'gbrain-home-'));
  const latest = async (): Promise<Row> => {
    const out = await dispatchToolCall(engine, 'get_ingest_log', { limit: 1 }, MCP);
    expect(out.isError).toBeFalsy();
    return (JSON.parse(out.content[0]!.text as string) as Row[])[0]!;
  };
  const run = (...flags: string[]) => withEnv({ GBRAIN_HOME: home }, () => runImport(engine, [dir, '--no-embed', '--json', ...flags]));

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    mkdirSync(join(dir, 'notes'), { recursive: true });
    for (const n of [1, 2]) writeFileSync(join(dir, 'notes', `good-${n}.md`), `---\ntitle: Good ${n}\n---\n\nBody ${n}.\n`);
    for (const n of [1, 2, 3]) writeFileSync(join(dir, 'notes', `bad-${n}.md`), `---\ntitle: Bad ${n}\nslug: people/someone-else-${n}\n---\n\nBody.\n`);
  }, 60_000);
  afterAll(async () => {
    if (engine) await engine.disconnect();
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }, 60_000);

  test('a run with failures says how many failed; a re-run that only fails is not read as an unchanged poll', async () => {
    expect(await run()).toMatchObject({ imported: 2, skipped: 3, errors: 3 });
    const first = await latest();
    expect(first.summary).toBe('Imported 2 pages, 3 failed, 0 skipped, 2 chunks');
    expect([...first.pages_updated].sort()).toEqual(['notes/good-1', 'notes/good-2']);

    // The two good notes are unchanged and the three bad ones fail again: the row is written for the failures.
    expect(await run()).toMatchObject({ imported: 0, skipped: 5, errors: 3 });
    const second = await latest();
    expect(second.summary).toBe('Imported 0 pages, 3 failed, 2 skipped, 0 chunks');
    expect(second.pages_updated).toEqual([]);
  }, 60_000);

  test('a run with no failure writes the row it wrote before', async () => {
    for (const n of [1, 2, 3]) rmSync(join(dir, 'notes', `bad-${n}.md`));
    writeFileSync(join(dir, 'notes', 'good-3.md'), `---\ntitle: Good 3\n---\n\nBody 3.\n`);
    expect(await run()).toMatchObject({ imported: 1, skipped: 2, errors: 0 });
    expect((await latest()).summary).toBe('Imported 1 pages, 2 skipped, 1 chunks');
    // --log-noop keeps the unchanged poll's row, as before.
    expect(await run('--log-noop')).toMatchObject({ imported: 0, skipped: 3, errors: 0 });
    expect((await latest()).summary).toBe('Imported 0 pages, 3 skipped, 0 chunks');
  }, 60_000);
});
