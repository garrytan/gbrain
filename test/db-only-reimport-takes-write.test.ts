import { expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runImport } from '../src/commands/import.ts';
import { operationsByName } from '../src/core/operations.ts';
import { parseTakesFence, TAKES_FENCE_BEGIN } from '../src/core/takes-fence.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { managedBrain } from './helpers/managed-brain.ts';

test('a take can be superseded after an external db_only re-import omits its fence', () =>
  managedBrain(async ({ engine, ctx, root }) => {
    const slug = 'sources/paper';
    const input = join(dirname(root), 'input');
    const external = join(input, slug + '.md');
    const cache = join(root, slug + '.md');
    mkdirSync(dirname(external), { recursive: true });
    const markdown = '---\ntype: note\ntitle: Paper\n---\n\n# Paper\n\n';
    const reimport = () => runImport(engine, [input, '--no-embed', '--source', 'default', '--allow-noncanonical-root']);
    writeFileSync(external, markdown + 'Original text.\n');
    expect(await reimport()).toMatchObject({ imported: 1, errors: 0 });
    await operationsByName.takes_add.handler(ctx, { slug, claim: 'Original claim', kind: 'bet', holder: 'world', weight: 0.7 });
    expect(readFileSync(cache, 'utf8')).toContain(TAKES_FENCE_BEGIN);

    writeFileSync(external, markdown + 'Corrected text.\n');
    expect(await reimport()).toMatchObject({ imported: 1, errors: 0 });
    const imported = readFileSync(cache, 'utf8');
    expect(imported).not.toContain(TAKES_FENCE_BEGIN);
    const supersede = (row: number, claim: string) => operationsByName.takes_supersede.handler(
      { ...ctx, remote: true }, { slug, row_num: row, claim },
    ).catch((error: unknown) => error);
    expect(await supersede(1, 'Corrected claim')).toMatchObject({ state: 'committed' });
    const page = await engine.getPage(slug, { sourceId: 'default' });
    expect(parseTakesFence(page!.compiled_truth).takes.filter(t => t.active).map(t => t.claim)).toEqual(['Corrected claim']);
    expect(readFileSync(cache, 'utf8')).toBe(imported);

    // Same parsed page, different file bytes: the importer cannot vouch for this edit.
    const localEdit = imported + '\n';
    writeFileSync(cache, localEdit);
    expect(await supersede(2, 'Another claim')).toMatchObject({ code: 'source_changed' });
    expect(readFileSync(cache, 'utf8')).toBe(localEdit);
  }, { setup: ({ root }) => {
    writeFileSync(join(root, '.gitignore'), 'sources/\n');
    writeFileSync(join(root, 'gbrain.yml'), 'storage:\n  db_only:\n    - sources/\n');
    durableGitRepo(root, ['.gitignore', 'gbrain.yml']);
  } }), 180_000);
