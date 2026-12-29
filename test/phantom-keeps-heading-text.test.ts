/**
 * The nightly cycle folds a page that is only a name (`alice.md` with `# alice`) into the person's page. A note whose
 * whole text is its heading is not such a page: it stays, with its file. Managed writes on and off, PGLite, and
 * PostgreSQL when DATABASE_URL is set. Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runExtractFacts } from './helpers/extract-facts-with-redirect.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFile } from '../src/core/import-file.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const FACTS = `## Facts

<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
| 1 | Founded Acme | fact | 1.0 | world | high | 2017-01-01 |  | chat |  |
<!--- gbrain:facts:end -->
`;

for (const backend of testBackends()) describe(`a note that is only a heading [${backend}]`, () => {
  let engine: BrainEngine;
  let home: string;
  let close: () => Promise<void>;
  let n = 0;
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-heading-text-'));
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = await connectTemplateBrain(join(home, 'database')); close = () => engine.disconnect(); }
  }, 180_000);
  afterAll(async () => { await disposePersistenceConsumer(engine); await close(); rmSync(home, { recursive: true, force: true }); });

  /** `alice.md` next to the page of Alice Example, both imported from their files, after one run of the nightly phase. */
  async function afterCycle(alice: string, managed: boolean, [file, page, title] = ['alice', 'people/alice-example', 'Alice Example']) {
    const sourceId = `heading-${++n}`;
    const root = join(home, sourceId);
    mkdirSync(join(root, page!.split('/')[0]!), { recursive: true });
    return withEnv({ GBRAIN_HOME: home, GBRAIN_AUDIT_DIR: join(home, 'audit') }, async () => {
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, root]);
      for (const [path, text] of [[`${page}.md`, `---\ntype: ${page!.startsWith('people/') ? 'person' : 'company'}\ntitle: ${title}\n---\n\n# ${title}\n\nLeads the harbor project.\n`], [`${file}.md`, alice]] as const) {
        writeFileSync(join(root, path), text);
        expect((await importFile(engine, join(root, path), path, { sourceId, noEmbed: true })).status).toBe('imported');
      }
      if (managed) {
        await claimWorktree(engine, sourceId, root);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      }
      const result = await runExtractFacts(engine, { sourceId, brainDir: root });
      return { merged: result.phantomsRedirected, page: await engine.getPage(file!, { sourceId }),
        file: existsSync(join(root, `${file}.md`)) ? readFileSync(join(root, `${file}.md`), 'utf8') : null,
        person: (await engine.getPage(page!, { sourceId }))!.compiled_truth };
    });
  }

  for (const managed of [true, false]) describe(`managed writes ${managed ? 'on' : 'off'}`, () => {
    for (const [name, text] of Object.entries({
      'its heading': '# Alice moved out, door code 4512\n',
      'its heading, above facts': `# Alice moved out, door code 4512\n\n${FACTS}`,
      'the title in its header': '---\ntitle: Alice moved out, door code 4512\n---\n\n# alice\n',
      'the line its facts start on': `# alice\n\n${FACTS.replace('<!--- gbrain:facts:begin', 'door code 4512 <!--- gbrain:facts:begin')}`,
      'the heading of its facts': `# alice\n\n${FACTS.replace('## Facts', '## Facts from the visit, door code 4512')}`,
    })) test(`stays when ${name} says more than a name`, async () => {
      const after = await afterCycle(text, managed);
      expect(after.merged).toBe(0);
      expect(`${after.page?.title}\n${after.page?.compiled_truth}`).toContain('door code 4512');
      expect(after.file).toBe(text);
    }, 60_000);

    for (const text of ['# harbor project\n', '# Alice ❌\n', '# Alice?\n', '# ~~Alice~~\n', '# Alice (Acme)\n', '# Alice & Bob\n']) test(`stays when its heading is ${text.trim()}`, async () => {
      const after = await afterCycle(text, managed);
      expect([after.merged, after.page?.compiled_truth.trim(), after.file]).toEqual([0, text.trim(), text]);
    }, 60_000);

    for (const [name, text] of Object.entries({
      'its own name': '# alice\n', 'its own name, written out': '# Alice\n', 'the name of the other page': '# Alice Example\n', 'its name, above facts': `# Alice\n\n${FACTS}`,
      'its name in bold': '# **Alice**\n', 'its name in quotes': '# "Alice"\n', 'its name with a sign': '# Alice!\n', 'its name, above facts with a colon': `# Alice\n\n${FACTS.replace('## Facts', '## Facts:')}`,
    })) test(`is still folded in when it says only ${name}`, async () => {
      const after = await afterCycle(text, managed);
      expect([after.merged, after.page, after.file]).toEqual([1, null, null]);
      if (text.includes('Founded Acme')) expect(after.person).toContain('Founded Acme');
    }, 60_000);

    for (const [heading, names] of Object.entries<[string, string, string]>({
      'Harbor & Sons': ['harbor-sons', 'companies/harbor-sons-ltd', 'Harbor Sons Ltd'], 'Paula (Acme)': ['paula-acme', 'people/paula-acme-example', 'Paula Acme Example'],
    })) test(`# ${heading} and its facts are folded into ${names[1]}`, async () => {
      const after = await afterCycle(`# ${heading}\n\n${FACTS}`, managed, names);
      expect([after.merged, after.page, after.file]).toEqual([1, null, null]);
      expect(after.person).toContain('Founded Acme');
    }, 60_000);
  });
});
