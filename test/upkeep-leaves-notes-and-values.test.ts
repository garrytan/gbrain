/**
 * Upkeep leaves notes and saved values alone. It used to move a short top-level note's facts onto the one page whose
 * name starts the same way and delete the note, even for a different person. It also ended a fact when a similar later
 * one was saved, so taking the later one back left no value (#13897).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { performSync } from '../src/commands/sync.ts';
import { runCycle } from '../src/core/cycle.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { forgetFactInFence } from '../src/core/facts/forget.ts';
import { MAINTAIN_SAFE_PHASES } from '../src/core/maintenance/run.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const VECTOR = '[' + [1, ...Array(1535).fill(0)].join(',') + ']';
const ALEX = `---
type: person
title: Alex
---
# Alex

## Facts

<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
| 1 | Alex teaches piano on Thursdays | fact | 1.0 | world | high | 2026-09-01 |  | school |  |
<!--- gbrain:facts:end -->
`;

beforeAll(() => configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} }));
afterAll(() => resetGateway());

async function withBrain(databaseUrl: string | undefined, run: (engine: BrainEngine, notes: string) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-upkeep-'));
  const notes = join(home, 'notes');
  mkdirSync(join(notes, 'people'), { recursive: true });
  try {
    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
      try {
        await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [notes]);
        await run(engine, notes);
      } finally { await close(); }
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
}

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  describe(`upkeep leaves notes and values alone (${backend})`, () => {
    test('a short top-level note keeps its facts and its file beside a page with a longer name', async () => {
      await withBrain(databaseUrl, async (engine, notes) => {
        writeFileSync(join(notes, 'alex.md'), ALEX);
        writeFileSync(join(notes, 'people/alex-example.md'), '---\ntype: person\ntitle: Alex Example\n---\n# Alex Example\n\nEngineer at Acme Example.\n');
        const git = (...args: string[]) => execFileSync('git', ['-C', notes, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { stdio: 'pipe' });
        git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'notes');
        await performSync(engine, { repoPath: notes, sourceId: 'default', noPull: true, noEmbed: true });
        await runCycle(engine, { brainDir: notes, phases: [...MAINTAIN_SAFE_PHASES] });
        expect((await engine.getPage('alex', { sourceId: 'default' }))?.title).toBe('Alex');
        expect(existsSync(join(notes, 'alex.md'))).toBe(true);
        expect(readFileSync(join(notes, 'people/alex-example.md'), 'utf8')).not.toContain('piano');
        expect(await engine.executeRaw('SELECT source_markdown_slug AS slug FROM facts WHERE expired_at IS NULL')).toEqual([{ slug: 'alex' }]);
      });
    }, 120_000);

    test('a value stays current after a wrong later one is saved, upkeep runs and the wrong one is taken back', async () => {
      await withBrain(databaseUrl, async engine => {
        const slug = 'companies/acme-example';
        await engine.putPage(slug, { title: 'Acme Example', type: 'company', compiled_truth: 'A company.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
        const save = async (fact: string, at: string, metric: string, value: number) => Number((await engine.executeRaw<{ id: number }>(
          `INSERT INTO facts(source_id,entity_slug,fact,kind,source,visibility,valid_from,confidence,embedding,embedded_at,embedding_model,embedded_text_hash,
             claim_metric,claim_unit,claim_period,claim_value)
           VALUES('default',$1,$2,'fact','call','world',$3::timestamptz,0.9,$4::vector,$3::timestamptz,'openai:text-embedding-3-large',md5($2),$5,'USD','monthly',$6)
           RETURNING id`, [slug, fact, at, VECTOR, metric, value]))[0]!.id);
        const right = await save('Acme Example monthly revenue is $50,000', '2026-01-07T00:00:00Z', 'mrr', 50_000);
        const wrong = await save('Acme Example monthly revenue is $500,000', '2026-02-10T00:00:00Z', 'mrr', 500_000);
        await save('Acme Example spends $9,000 a month on rent', '2026-02-11T00:00:00Z', 'rent', 9_000);
        await runCycle(engine, { brainDir: null, phases: [...MAINTAIN_SAFE_PHASES] });
        expect((await forgetFactInFence(engine, wrong, { reason: 'typo' })).ok).toBe(true);
        const current = await engine.executeRaw<{ id: number }>("SELECT id::int AS id FROM facts WHERE claim_metric='mrr' AND expired_at IS NULL AND (valid_until IS NULL OR valid_until > now())");
        expect(current).toEqual([{ id: right }]);
      });
    }, 120_000);
  });
}
