/**
 * #13634: a fact an earlier release saved in the page of an open pull request. The connector writes such a page again on every sync, also
 * when nothing changed on GitHub, on a brain without the managed writer. The second test loses the fact the way earlier
 * releases did and gets it back from the page's history. PGLite, and PostgreSQL when DATABASE_URL is set. Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { parseGitHubSourceConfig, runGitHubSync } from '../src/core/github-source.ts';
import { importFile } from '../src/core/import-file.ts';
import { operationsByName } from '../src/core/operations.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import { asOwnPages, issueFixture, json } from './helpers/connector-fixture.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const REPO = 'acme/app';
const FACT = 'Alice asked for this pull request';
const slug = 'gh/acme/app/1';

for (const backend of testBackends()) describe(`a fact on the page of an open pull request (${backend})`, () => {
  let home: string;
  let engine: BrainEngine;
  let close: () => Promise<void>;
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-github-pull-facts-'));
    ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  }, 180_000);
  afterAll(async () => { await close(); rmSync(home, { recursive: true, force: true }); });

  async function source(id: string) {
    _resetWriteThroughCacheForTest();
    const dir = join(home, id);
    mkdirSync(dir);
    const config = { kind: 'github', gh_token_env: 'CONNECTOR_TEST_TOKEN', gh_scope: 'repos', gh_repos: REPO };
    await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)', [id, dir, JSON.stringify(config)]);
    const pull = { ...issueFixture, number: 1, title: 'Synthetic pull request', html_url: `https://github.com/${REPO}/pull/1`,
      head: { sha: 'a'.repeat(40), ref: 'topic' }, base: { ref: 'main' }, draft: false, merged: false, merged_at: null, mergeable: true, additions: 1, deletions: 0, changed_files: 1 };
    const issue = { ...pull, pull_request: { url: `https://api.github.com/repos/${REPO}/pulls/1` } };
    const fetch = async (url: string) => {
      const { pathname } = new URL(url);
      if (pathname === `/repos/${REPO}/issues`) return json([issue]);
      if (pathname === `/repos/${REPO}/issues/1`) return json(issue);
      if (pathname === `/repos/${REPO}/pulls`) return json([pull]);
      if (pathname === `/repos/${REPO}/pulls/1`) return json(pull);
      if (pathname.endsWith('/check-runs')) return json({ total_count: 0, check_runs: [] });
      if (pathname.endsWith('/status')) return json({ state: 'success', statuses: [] });
      if (pathname === `/repos/${REPO}`) return json({ full_name: REPO, private: true, archived: false, default_branch: 'main', description: null });
      return json([]);
    };
    const sync = async (full = false) => {
      const result = await runGitHubSync(engine, id, parseGitHubSourceConfig(config, dir), { sourceId: id, noExtract: true, noEmbed: true, full } as never, fetch) as { failedFiles?: number };
      expect(result.failedFiles ?? 0).toBe(0);
    };
    const ctx = { engine, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId: id, logger: { info() {}, warn() {}, error() {} } } as never;
    const state = async () => ({
      page: (await engine.getPage(slug, { sourceId: id }))!.compiled_truth.includes(FACT),
      file: readFileSync(join(dir, `${slug}.md`), 'utf8').includes(FACT),
      active: (await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE source_id=$1 AND expired_at IS NULL', [id])).map(row => row.fact),
    });
    await sync();
    await asOwnPages(engine, id, () => operationsByName.remember!.handler(ctx, { fact: FACT, entity: slug, source_id: id, provenance: 'owner note', content_origin: 'user_said', infer_entity: false }));
    expect(await state()).toMatchObject({ page: true, active: [FACT] });
    return { dir, sync, ctx, state };
  }

  test('stays through syncs in which nothing changed on GitHub', () => withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, CONNECTOR_TEST_TOKEN: 'synthetic' }, async () => {
    const pull = await source('github-kept');
    for (let run = 0; run < 2; run++) {
      await pull.sync();
      expect(await pull.state()).toEqual({ page: true, file: true, active: [FACT] });
    }
  }), 180_000);

  test('that an earlier release erased comes back with revert, and the next sync keeps it', () => withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, CONNECTOR_TEST_TOKEN: 'synthetic' }, async () => {
    const pull = await source('github-erased');
    await pull.sync();
    const file = join(pull.dir, `${slug}.md`);
    expect(await pull.state()).toMatchObject({ file: true });
    writeFileSync(file, readFileSync(file, 'utf8').replace(/\n*## Facts[\s\S]*?<!--- gbrain:facts:end -->\n*/, '\n'));
    await importFile(engine, file, `${slug}.md`, { noEmbed: true, sourceId: 'github-erased' });
    expect(await pull.state()).toMatchObject({ page: false, file: false });
    const versions = await operationsByName.get_versions!.handler(pull.ctx, { slug, include_body: true }) as Array<{ id: number; compiled_truth?: string }>;
    const saved = versions.find(version => version.compiled_truth?.includes(FACT))!;
    await operationsByName.revert_version!.handler(pull.ctx, { slug, version_id: saved.id, expected_revision: (await engine.readPageSnapshot(slug, { sourceId: 'github-erased' }))!.revision });
    await pull.sync(true);
    expect(await pull.state()).toEqual({ page: true, file: true, active: [FACT] });
  }), 180_000);
});
