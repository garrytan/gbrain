/**
 * Batch 8: fail-open callers may absorb ordinary operational failures, but a
 * typed engine capability refusal is a contract boundary and must reach the
 * caller. These use a real PGLite engine and replace only the member each
 * production catch wraps.
 */
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { capabilityMissing } from '../src/core/rust-engine/errors.ts';
import { aliasFanoutMax, resolveQueryEntities, withAliasFanOut } from '../src/core/search/alias-fanout.ts';
import { explainMention } from '../src/commands/extract-mentions-explain.ts';
import { openLegacyHolds } from '../src/commands/sync/holds.ts';
import { checkPackUpgradeAvailable, checkTakesCount, checkTimelineCoverage } from '../src/core/onboard/checks.ts';
import { performSync } from '../src/commands/sync/perform.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { page, resetMentionBrain } from './helpers/mention-brain.ts';

let engine: PGLiteEngine;
beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); await engine.setConfig('schema_pack', 'gbrain-base-v2'); });
afterAll(async () => { await engine.disconnect(); });

const refused = (member: string) => capabilityMissing('sources', member);

test('alias resolution rethrows a typed resolveAliases refusal', async () => {
  const member = spyOn(engine, 'resolveAliases').mockRejectedValue(refused('resolveAliases'));
  try {
    await expect(resolveQueryEntities(engine, 'Alice Example', { sourceId: 'default', excludePrivate: false })).rejects.toMatchObject({ code: 'engine_capability_missing' });
  } finally { member.mockRestore(); }
});

test('alias resolution rethrows typed title and case-sensitive alias refusals', async () => {
  for (const method of ['findPagesByTitles', 'resolveCaseSensitiveAliases'] as const) {
    const member = spyOn(engine, method).mockRejectedValue(refused(method));
    try {
      await expect(resolveQueryEntities(engine, 'Alice Example', { sourceId: 'default', excludePrivate: false }))
        .rejects.toMatchObject({ code: 'engine_capability_missing' });
    } finally { member.mockRestore(); }
  }
});

test('alias fan-out rethrows typed title, alias-row, config, keyword, and outer-fallback refusals', async () => {
  await page(engine, 'people/alice', 'person', 'Alice Example', 'Alice Example');
  const resolving = Promise.resolve({ pages: [{ slug: 'people/alice', source_id: 'default' }], tokens: [0, 1] as [number, number] });
  for (const method of ['readPageTitle', 'readPageAliasRows'] as const) {
    const member = spyOn(engine, method).mockRejectedValue(refused(method));
    try {
      await expect(withAliasFanOut(engine, [], 'Alice Example', { sourceId: 'default', excludePrivate: false }, { sourceId: 'default', limit: 5 }, () => [], resolving))
        .rejects.toMatchObject({ code: 'engine_capability_missing' });
    } finally { member.mockRestore(); }
  }
  const config = spyOn(engine, 'getConfig').mockRejectedValue(refused('getConfig'));
  try {
    await expect(aliasFanoutMax(engine)).rejects.toMatchObject({ code: 'engine_capability_missing' });
  } finally { config.mockRestore(); }
  const keyword = spyOn(engine, 'searchKeyword').mockRejectedValue(refused('searchKeyword'));
  try {
    await expect(withAliasFanOut(engine, [], 'unmatched', { sourceId: 'default', excludePrivate: false }, { sourceId: 'default', limit: 5 }, () => [{ name: 'Alice', alias: 'Al', slug: 'people/alice' }]))
      .rejects.toMatchObject({ code: 'engine_capability_missing' });
  } finally { keyword.mockRestore(); }
  await expect(withAliasFanOut(engine, [], 'unmatched', { sourceId: 'default', excludePrivate: false }, { sourceId: 'default', limit: 5 }, () => {
    throw refused('fallback');
  })).rejects.toMatchObject({ code: 'engine_capability_missing' });
});

test('mention explain rethrows a typed frontmatter-alias refusal', async () => {
  await resetMentionBrain(engine);
  await page(engine, 'people/alice', 'person', 'Alice Example', 'Alice Example', { frontmatter: { aliases: ['Al'] } });
  const member = spyOn(engine, 'listFrontmatterAliasNorms').mockRejectedValue(refused('listFrontmatterAliasNorms'));
  try {
    await expect(explainMention(engine, 'people/alice')).rejects.toMatchObject({ code: 'engine_capability_missing' });
  } finally { member.mockRestore(); }
});

test('legacy holds rethrows a typed source-incarnation refusal', async () => {
  const member = spyOn(engine, 'readSourceIncarnation').mockRejectedValue(refused('readSourceIncarnation'));
  try {
    await expect(openLegacyHolds(engine, 'default')).rejects.toMatchObject({ code: 'engine_capability_missing' });
  } finally { member.mockRestore(); }
});

test('onboard takes check rethrows a typed config refusal', async () => {
  const member = spyOn(engine, 'getConfig').mockRejectedValue(refused('getConfig'));
  try {
    await expect(checkTakesCount(engine)).rejects.toMatchObject({ code: 'engine_capability_missing' });
  } finally { member.mockRestore(); }
});

test('onboard timeline rethrows a typed dated-meeting read refusal', async () => {
  for (let n = 0; n < 5; n++) await page(engine, `people/alice-${n}`, 'person', `Alice Example ${n}`, 'body');
  const member = spyOn(engine, 'countDatedMeetingPages').mockRejectedValue(refused('countDatedMeetingPages'));
  try {
    await expect(checkTimelineCoverage(engine)).rejects.toMatchObject({ code: 'engine_capability_missing' });
  } finally { member.mockRestore(); }
});

test('onboard pack check surfaces a typed config refusal as health unknown', async () => {
  const member = spyOn(engine, 'getConfig').mockRejectedValue(refused('getConfig'));
  try {
    await expect(checkPackUpgradeAvailable(engine)).resolves.toMatchObject({ check: { status: 'warn', details: { reason: 'engine_capability_missing' } } });
  } finally { member.mockRestore(); }
});

test('sync start rethrows a typed database-clock refusal', async () => {
  const member = spyOn(engine, 'readDatabaseClock').mockRejectedValue(refused('readDatabaseClock'));
  try {
    await expect(performSync(engine, { sourceId: 'default', dryRun: false, noExtract: true, noEmbed: true } as never))
      .rejects.toMatchObject({ code: 'engine_capability_missing' });
  } finally { member.mockRestore(); }
});

test('managed sync rethrows a typed changed-page refusal', async () => {
  const sourceId = `refusal-${crypto.randomUUID()}`;
  const root = mkdtempSync(join(tmpdir(), 'gbrain-refusal-sync-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  try {
    mkdirSync(join(root, 'notes'), { recursive: true });
    git('init', '-q');
    writeFileSync(join(root, 'notes/a.md'), '---\ntitle: A\n---\nfirst body\n');
    git('add', '.'); git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'first');
    await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,\'{}\')', [sourceId, root]);
    await claimWorktree(engine, sourceId, root);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    await performSync(engine, { sourceId, noPull: true, noEmbed: true, noExtract: true, drain: true });
    writeFileSync(join(root, 'notes/a.md'), '---\ntitle: A\n---\nsecond body\n');
    git('add', '.'); git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'second');
    const pages = spyOn(engine, 'listPages').mockRejectedValue(refused('listPages'));
    try {
      await expect(performSync(engine, { sourceId, noPull: true, noEmbed: true, noExtract: true, drain: true }))
        .rejects.toMatchObject({ code: 'engine_capability_missing' });
    } finally { pages.mockRestore(); }
  } finally {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw('DELETE FROM sources WHERE id=$1', [sourceId]);
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
