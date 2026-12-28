/** #13003: a `gbrain migrate` that follows a failed one never replaces or shows takes it shouldn't. Page rows are in migrate-engine-takes-recopy-13003.serial.test.ts. */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import type { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { seedTakes, takeRows, TAKE_PAGE } from './helpers/migrate-takes-fixture.ts';
import { activeEngine, beforeTargetStatement, failOnce, failTargetStatement, migrate, onTarget, output, pageId, source, targetPath, useTwoBrains } from './helpers/migrate-two-brains.ts';

describe('gbrain migrate keeps takes when it runs again after a failed run (#13003)', () => {
  useTwoBrains();

  test('refuses another database that is at the same path now', async () => {
    await failOnce();
    rmSync(targetPath, { recursive: true, force: true });
    const kept = await onTarget(async target => { await target.initSchema(); await seedTakes(target); return takeRows(target); });
    await migrate();
    expect(currentExitCode()).toBe(1);
    expect(activeEngine()).toBe('postgres');
    expect(output.join('\n')).toContain('Nothing shows that the database at the target is the one the earlier migration was copying into');
    expect(await onTarget(takeRows)).toEqual(kept);
  }, 120_000);

  test('refuses to delete take history added to the target since', async () => {
    await failOnce();
    await onTarget(target => target.executeRaw("INSERT INTO take_proposals (source_id, page_slug, content_hash, prompt_version, proposal_run_id, claim_text, kind, holder, weight, model_id) VALUES ('default', 'people/bob-example', 'h', 'v', 'r', 'added later', 'bet', 'self', 0.5, 'm')"));
    await migrate();
    expect(currentExitCode()).toBe(1);
    expect(output.join('\n')).toContain("Target brain's take_proposals table already has rows about takes");
    expect(await onTarget(t => t.executeRaw('SELECT claim_text FROM take_proposals'))).toEqual([{ claim_text: 'added later' }]);
  }, 120_000);

  /** Leaves the manifest and the target as a release that copied no takes would have. */
  async function asOlderRelease() {
    const manifestPath = join(process.env.GBRAIN_HOME!, '.gbrain', 'migrate-manifest.json');
    const { run: _run, ...older } = JSON.parse(readFileSync(manifestPath, 'utf8'));
    writeFileSync(manifestPath, JSON.stringify(older));
    await onTarget(target => target.executeRaw("DELETE FROM config WHERE key LIKE 'migrate.cop%'"));
  }

  /** Stops a run while it empties the tables it fills again, long before the takes. */
  async function failBeforeTakes() {
    const restore = failTargetStatement(sql => /DELETE FROM "?files"?/.test(sql), new Error('Connection terminated unexpectedly'));
    try { await expect(migrate()).rejects.toThrow('Connection terminated'); } finally { restore(); }
    expect(activeEngine()).toBe('postgres');
  }

  /** Stops a run at the switch itself, once its takes have landed. */
  async function failAtSwitch() {
    const config = join(process.env.GBRAIN_HOME!, '.gbrain', 'config.json');
    const kept = readFileSync(config, 'utf8');
    const restore = beforeTargetStatement(sql => sql.startsWith('LOCK TABLE takes'), () => { rmSync(config); mkdirSync(config); });
    try { await expect(migrate()).rejects.toThrow(); } finally { restore(); rmSync(config, { recursive: true }); writeFileSync(config, kept, { mode: 0o600 }); }
    expect(activeEngine()).toBe('postgres');
  }

  const visibleClaims = (target: PGLiteEngine) => target.listTakes({ takesHoldersAllowList: ['self', 'world'] }).then(takes => takes.map(t => t.claim));

  test('a run that failed anywhere before the end left no takes, so one hidden since is never shown', async () => {
    await seedTakes(source);
    await source.putPage(TAKE_PAGE, { type: 'person', title: 'Alice Example', compiled_truth: 'Alice note.', timeline: '', frontmatter: { visibility: 'private' } });
    await failBeforeTakes();
    const none = Object.fromEntries(Object.keys(await takeRows(source)).map(table => [table, []]));
    expect(await onTarget(takeRows)).toEqual(none);

    const [{ id }] = await source.executeRaw<{ id: string }>('SELECT id::text AS id FROM takes WHERE row_num = 1');
    await source.markNeedsRederive('takes', [id], 'default', null, 'input_purged', []);
    await source.putPage(TAKE_PAGE, { type: 'person', title: 'Alice Example', compiled_truth: 'Alice note.', timeline: '', frontmatter: {} });
    const before = await takeRows(source);
    const restore = failTargetStatement(sql => /INSERT INTO "?facts"?/.test(sql), new Error('Connection terminated unexpectedly'));
    try { await migrate().catch(() => undefined); } finally { restore(); }
    expect(activeEngine()).toBe('postgres');
    expect(await onTarget(visibleClaims)).toEqual([]);

    _resetCliExitVerdictForTests();
    await migrate();
    expect(activeEngine()).toBe('pglite');
    expect(await onTarget(takeRows)).toEqual(before);
  }, 120_000);

  test('a run that stopped at the switch is not run again over its takes, and --force starts over', async () => {
    await seedTakes(source);
    const before = await takeRows(source);
    await failAtSwitch();
    const kept = await onTarget(async target => {
      await target.resolveTake(await pageId(target, TAKE_PAGE), 2, { quality: 'incorrect', resolvedBy: 'self' });
      return takeRows(target);
    });
    expect(kept.takes).toHaveLength(before.takes!.length);
    await migrate();
    expect(currentExitCode()).toBe(1);
    expect(output.join('\n')).toContain("Target brain's takes table already has rows about takes");
    expect(await onTarget(takeRows)).toEqual(kept);
    _resetCliExitVerdictForTests();
    await migrate('--force');
    expect(activeEngine()).toBe('pglite');
    expect(await onTarget(takeRows)).toEqual(before);
  }, 120_000);

  test('stops when another move starts filling the same database', async () => {
    await seedTakes(source);
    const restore = beforeTargetStatement(sql => sql.startsWith('LOCK TABLE takes'), "UPDATE config SET value = 'another run' WHERE key = 'migrate.copy_run'");
    try { await migrate(); } finally { restore(); }
    expect(currentExitCode()).toBe(1);
    expect(activeEngine()).toBe('postgres');
    expect(output.join('\n')).toContain('another move is filling that database now');
    expect(await onTarget(t => t.executeRaw('SELECT id FROM takes'))).toEqual([]);
  }, 120_000);

  for (const [what, insert, rows] of [
    ['facts', "INSERT INTO facts (source_id, fact, source) VALUES ('default', 'only copy of this fact', 'cli:remember')", 'SELECT fact FROM facts'],
    ['takes', "INSERT INTO takes (page_id, row_num, claim, kind, holder) SELECT id, 9, 'only copy of this take', 'take', 'self' FROM pages WHERE slug = 'people/bob-example'", 'SELECT claim FROM takes'],
  ] as const) test(`after a run by an older release, refuses a new database at the same path that has ${what} of its own, until --force`, async () => {
    await failOnce();
    await asOlderRelease();
    rmSync(targetPath, { recursive: true, force: true });
    const kept = await onTarget(async target => {
      await target.initSchema();
      if (what === 'takes') await target.putPage('people/bob-example', { type: 'person', title: 'Bob Example', compiled_truth: 'Bob note.', timeline: '', frontmatter: {} });
      await target.executeRaw(insert);
      return target.executeRaw(rows);
    });
    expect(kept).toHaveLength(1);
    await migrate();
    expect(currentExitCode()).toBe(1);
    expect(activeEngine()).toBe('postgres');
    expect(output.join('\n')).toContain('Target brain is not empty');
    expect(await onTarget(t => t.executeRaw(rows))).toEqual(kept);

    _resetCliExitVerdictForTests();
    const before = await takeRows(source);
    await migrate('--force');
    expect(activeEngine()).toBe('pglite');
    expect(await onTarget(takeRows)).toEqual(before);
  }, 120_000);

  test('goes on when a page with a hidden take changed on this brain since', async () => {
    const { graded } = await seedTakes(source);
    await source.markNeedsRederive('takes', [String(graded)], 'default', null, 'input_purged', []);
    await failBeforeTakes();
    await source.putPage(TAKE_PAGE, { type: 'person', title: 'Alice Example (new)', compiled_truth: 'Alice note.', timeline: '', frontmatter: {} });
    const before = await takeRows(source);
    await migrate();
    expect(activeEngine()).toBe('pglite');
    expect(await onTarget(takeRows)).toEqual(before);
  }, 120_000);

  for (const [table, insert] of [
    ['needs_rederive', "INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('takes', '7', 'default', 'added since')"],
    ['owner_only_marks', "INSERT INTO owner_only_marks (row_table, row_id) VALUES ('takes', '7')"],
    ['derivation_inputs', "INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('takes', '7', 'pages', 'default:people/bob-example', 'default')"],
  ] as const) test(`refuses to go on over rows about takes added to ${table} on the target since`, async () => {
    await failOnce();
    const rows = (target: PGLiteEngine) => target.executeRaw(`SELECT * FROM ${table}`);
    const kept = await onTarget(async target => { await target.executeRaw(insert); return rows(target); });
    await migrate();
    expect(currentExitCode()).toBe(1);
    expect(activeEngine()).toBe('postgres');
    expect(output.join('\n')).toContain(`Target brain's ${table} table already has rows about takes`);
    expect(await onTarget(rows)).toEqual(kept);
  }, 120_000);

  test('starts over when something was purged on this brain since', async () => {
    await failOnce();
    await source.executeRaw('UPDATE sources SET purge_epoch = purge_epoch + 1');
    await migrate();
    expect(currentExitCode()).toBe(1);
    expect(activeEngine()).toBe('postgres');
    expect(output.join('\n')).toContain('Something was permanently removed from this brain since the migration started');
    _resetCliExitVerdictForTests();
    await migrate('--force');
    expect(activeEngine()).toBe('pglite');
  }, 120_000);
});
