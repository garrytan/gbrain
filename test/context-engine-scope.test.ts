import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { runCompileContext } from '../src/commands/compile-context.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { withLocalScope } from '../src/core/engine-scope.ts';
import { noteSchemaVersion, schemaVersionSeen } from '../src/core/migrate-pending.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { turnContextWithBrief } from '../src/mcp/resolve-ipc-binding.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

for (const backend of testBackends()) {
  describe(`ordinary context alongside an owner-only source (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    beforeAll(async () => {
      if (backend === 'postgres') {
        ({ engine, close } = await isolatedPersistencePostgres(requirePostgresTestDatabase()));
      } else {
        engine = new PGLiteEngine();
        await engine.connect({});
        close = () => engine.disconnect();
        await engine.initSchema();
      }
      await engine.executeRaw(`INSERT INTO pages (source_id, slug, title, type, compiled_truth, frontmatter) VALUES
        ('default', 'companies/harbor-example', 'Harbor Example', 'company', 'Ordinary project notes.', '{}'),
        ('default', 'companies/summit-example', 'Summit Example', 'company', 'Private project notes.', '{"visibility":"private"}')`);
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('vault', 'vault', '{"owner_only":true}')`);
      await engine.executeRaw(`INSERT INTO pages (source_id, slug, title, type, compiled_truth) VALUES
        ('vault', 'notes/input', 'Input', 'note', 'Synthetic source note.'),
        ('default', 'companies/orchard-example', 'Orchard Example', 'company', 'Derived project notes.')`);
      await engine.executeRaw(`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
        SELECT 'pages', d.id, 'pages', i.id, d.source_id FROM pages d CROSS JOIN pages i
        WHERE d.slug = 'companies/orchard-example' AND i.slug = 'notes/input'`);
    }, 120_000);

    afterAll(async () => { await close?.(); });

    async function compileDefault() {
      let output = '';
      const stdout = spyOn(process.stdout, 'write').mockImplementation((chunk) => { output += chunk; return true; });
      try {
        const args = ['--target', 'claude-code', '--source', 'default', '--stdout', '--json'];
        expect(await withLocalScope(() => runCompileContext(engine, args))).toBe(0);
      } finally {
        stdout.mockRestore();
      }
      return JSON.parse(output) as { entries_used: number; text: string };
    }

    const turnFor = (title: string) => withLocalScope(() => turnContextWithBrief(engine, 'default', {
      protocol: 2, kind: 'turn_context', secret: 'fixture',
      window: [{ role: 'user', text: `meeting with ${title} tomorrow` }],
    }));

    test('compile-context includes only the eligible page', async () => {
      const compiled = await compileDefault();
      expect(compiled.entries_used).toBe(1);
      expect(compiled.text).toContain('companies/harbor-example');
      expect(compiled.text).not.toContain('companies/summit-example');
      expect(compiled.text).not.toContain('companies/orchard-example');
    });

    test('the turn_context assembly returns the ordinary pointer', async () => {
      expect((await turnFor('Harbor Example')).text).toContain('companies/harbor-example');
      expect((await turnFor('Summit Example')).text).not.toContain('companies/summit-example');
      expect((await turnFor('Orchard Example')).text).not.toContain('companies/orchard-example');
    });

    test('after source removal, marks stay enforced and unknown schema fails closed', async () => {
      const recordedVersion = schemaVersionSeen(engine);
      expect(recordedVersion).toBeGreaterThanOrEqual(328);
      await engine.executeRaw(`DELETE FROM sources WHERE id = 'vault'`);
      const [heldRow] = await engine.executeRaw<{ held: boolean }>('SELECT gbrain_owner_only_held() AS held');
      expect(heldRow?.held).toBe(true);

      const compiled = await compileDefault();
      expect(compiled.entries_used).toBe(1);
      expect(compiled.text).toContain('companies/harbor-example');
      expect(compiled.text).not.toContain('companies/summit-example');
      expect(compiled.text).not.toContain('companies/orchard-example');
      expect((await turnFor('Harbor Example')).text).toContain('companies/harbor-example');
      expect((await turnFor('Summit Example')).text).not.toContain('companies/summit-example');
      expect((await turnFor('Orchard Example')).text).not.toContain('companies/orchard-example');

      noteSchemaVersion(engine, Number.NaN);
      try {
        expect(schemaVersionSeen(engine)).toBeUndefined();
        const closedCompile = await compileDefault();
        expect(closedCompile.entries_used).toBe(0);
        expect(closedCompile.text).not.toContain('companies/harbor-example');
        expect((await turnFor('Harbor Example')).text).toBe('');
      } finally {
        if (recordedVersion !== undefined) noteSchemaVersion(engine, recordedVersion);
      }
    });
  });
}
