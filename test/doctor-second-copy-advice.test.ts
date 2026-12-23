/**
 * `multi_source_drift` and `shared_skills_sources` never tell anyone to delete a page because its text now exists in another
 * source. Re-synced from its file, or saved again with `gbrain put`, that copy lacks links, timeline entries, facts or
 * history of the old page, and people and agents follow doctor's commands literally: the purge after the delete is final.
 * They also don't write into a file by name, which may hold someone's draft, and don't call a full sync free of deletes. PGLite, and an isolated Postgres database when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { buildChecks, type Check } from '../src/commands/doctor.ts';
import { checkSharedSkillsSources } from '../src/commands/doctor/checks/shared-skills.ts';
import { doctorReportRemote } from '../src/commands/doctor/report-remote.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

for (const kind of testBackends()) describe(`advice for a page with a second copy in another source (${kind})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let root: string;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engine = lite; close = () => lite.disconnect(); }
    root = mkdtempSync(join(tmpdir(), 'gbrain-second-copy-'));
    mkdirSync(join(root, 'notes'));
    writeFileSync(join(root, 'notes', 'plan.md'), '# Plan\n\nShip the importer in spring.\n');
    await engine.executeRaw(`INSERT INTO sources (id, name, local_path, config) VALUES ('wiki', 'wiki', $1, '{}'::jsonb), ('personal-skills', 'personal-skills', NULL, '{"kind":"personal_skills"}'::jsonb)`, [root]);
    for (const source of ['default', 'personal-skills']) {
      for (const slug of ['notes/plan', 'notes/index']) await engine.executeRaw(
        `INSERT INTO pages (slug, source_id, type, page_kind, title, compiled_truth) VALUES ($1, $2, 'note', 'markdown', $1, 'Ship the importer in spring.')`, [slug, source]);
      await engine.addLinksBatch([{ from_slug: 'notes/index', to_slug: 'notes/plan', from_source_id: source, to_source_id: source, link_type: 'references', link_source: 'manual' }]);
      await engine.addTimelineEntry('notes/plan', { date: '2026-03-01', source: 'meeting', summary: 'Importer approved', detail: '' }, { sourceId: source });
    }
  }, 120_000);
  afterAll(async () => { await close?.(); if (root) rmSync(root, { recursive: true, force: true }); });

  const namesNoDelete = (check: Check | null | undefined, ...holds: string[]) => {
    expect(check?.status).toBe('warn');
    for (const text of holds) expect(check!.message).toContain(text);
    expect(JSON.stringify(check)).not.toMatch(/gbrain (delete|pages)|--force|--purge|without deleting| > \w/);
  };

  test('multi_source_drift names the page and both sources to compare, and no delete command', async () => {
    const local = (await buildChecks(engine, ['--only', 'multi_source_drift'])).find(c => c.name === 'multi_source_drift');
    namesNoDelete(local, 'notes/plan (intended=wiki)', '--source-id default', 'Do not delete', 'ask the user');
    const remote = (await doctorReportRemote(engine)).checks.find(c => c.name === 'multi_source_drift');
    namesNoDelete(remote, 'notes/plan (intended=wiki)', 'A full sync also deletes the pages of files that are gone');
  }, 60_000);

  test('shared_skills_sources says how to copy a note and names no delete command', async () => {
    namesNoDelete(await checkSharedSkillsSources(engine), 'personal-skills (2)', 'gbrain put <slug> --source default.', 'gbrain backlinks <slug> --source-id personal-skills', 'Do not delete', 'Ask the user');
  }, 60_000);
});
