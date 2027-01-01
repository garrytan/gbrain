/**
 * #14030: two folders often hold different notes under one name (`budget.csv`, `people/ann.md` in two projects). Importing
 * the second never replaces what the brain has from the first: that file is refused by name and the rest is imported.
 * A folder that moved, and a copy with the same bytes, go on as before.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runImport } from '../src/commands/import.ts';
import { operationsByName } from '../src/core/operations.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { managedBrain, type ManagedBrain } from './helpers/managed-brain.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const { capture } = operationsByName as Record<'capture', (typeof operationsByName)[string]>;

interface Kind { file: string; slug: string; body(text: string): string | Buffer; flags?: string[] }
const KINDS: Record<string, Kind> = {
  note: { file: 'people/ann.md', slug: 'people/ann', body: text => `# Ann\n\n${text} runs sales.\n` },
  document: { file: 'figures/budget.csv', slug: 'figures/budget-csv', body: text => `item,price\n${text},12\n`, flags: ['--convert-documents'] },
};
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

function folders({ engine, root }: ManagedBrain, flags: string[] = []) {
  const at = (...path: string[]) => join(root, '..', ...path);
  return { at,
    put: (path: string, body: string | Buffer) => { mkdirSync(dirname(at(path)), { recursive: true }); writeFileSync(at(path), body); },
    run: async (path: string, ...more: string[]) => {
      const { imported, errors, failures } = await runImport(engine, [at(path), '--no-embed', '--allow-noncanonical-root', ...flags, ...more], { sourceId: 'default' });
      return { imported, errors, refused: failures.map(failure => failure.error) };
    },
    text: async (slug: string) => (await engine.getPage(slug, { sourceId: 'default' }))?.compiled_truth ?? '' };
}

for (const backend of testBackends()) for (const managed of [true, false]) describe(`a second folder with the same names (${backend}, ${managed ? 'managed' : 'classic'} brain)`, () => {
  const brain = (name: string, run: (b: ManagedBrain) => Promise<void>) => test(name, () => managedBrain(async b => {
    if (!managed) await b.engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await run(b);
  }, backend === 'postgres' ? { databaseUrl: process.env.DATABASE_URL } : {}), 240_000);

  for (const [kind, { file, slug, body, flags }] of Object.entries(KINDS)) {
    brain(`${kind}: the first one is kept, the rest of the second folder is imported, and --fresh takes the second`, async b => {
      const f = folders(b, flags);
      f.put(`alpha/${file}`, body('Alpha')); f.put(`beta/${file}`, body('Beta')); f.put('beta/other.md', '# Other\n\nText.\n');
      expect(await f.run('alpha')).toEqual({ imported: 1, errors: 0, refused: [] });
      for (const imported of [1, 0]) {
        const second = await f.run('beta');
        expect({ imported: second.imported, errors: second.errors }).toEqual({ imported, errors: 1 });
        for (const path of [`alpha/${file}`, `beta/${file}`]) expect(second.refused[0]).toContain(f.at(path));
        expect(second.refused[0]).toContain('Rename one of the two files (this one: the page belongs to the other)');
      }
      expect(await f.text(slug)).toContain('Alpha');
      f.put(`alpha/${file}`, body('Alpha 2'));
      expect(await f.run('alpha')).toEqual({ imported: 1, errors: 0, refused: [] });
      expect(await f.text(slug)).toContain('Alpha 2');
      expect(await f.run('beta', '--fresh')).toMatchObject({ imported: 1, errors: 0 });
      expect(await f.text(slug)).toContain('Beta');
      expect((await f.run('alpha')).errors).toBe(1);
      expect(await f.text(slug)).toContain('Beta');
      // The way back for a note that an earlier import replaced.
      expect(await f.run('alpha', '--fresh')).toMatchObject({ imported: 1, errors: 0 });
      expect((await f.run('beta')).errors).toBe(1);
      expect(await f.text(slug)).toContain('Alpha 2');
    });

    brain(`${kind}: a moved folder goes on, and a copy with the same bytes changes nothing`, async b => {
      const f = folders(b, flags);
      f.put(`alpha/${file}`, body('Alpha')); f.put(`copy/${file}`, body('Alpha'));
      await f.run('alpha');
      expect(await f.run('copy')).toEqual({ imported: 0, errors: 0, refused: [] });
      // The first folder is ahead of the brain: the copy still says what the page says.
      f.put(`alpha/${file}`, body('Alpha 2'));
      expect(await f.run('copy')).toEqual({ imported: 0, errors: 0, refused: [] });
      // That copy did not take the page over.
      expect(await f.run('alpha')).toEqual({ imported: 1, errors: 0, refused: [] });
      renameSync(f.at('alpha'), f.at('moved'));
      f.put(`moved/${file}`, body('Alpha 3'));
      expect(await f.run('moved')).toEqual({ imported: 1, errors: 0, refused: [] });
      expect(await f.text(slug)).toContain('Alpha 3');
    });
  }

  brain('a single file, code and an image are kept as well', async b => {
    const f = folders(b);
    f.put('alpha/a b/plan.md', '# Plan\n\nAlpha plan.\n'); f.put('beta/plan.md', '# Plan\n\nBeta plan.\n');
    f.put('alpha/shot.png', PNG); f.put('beta/shot.png', Buffer.concat([PNG, Buffer.from('x')]));
    await f.run('alpha/a b/plan.md');
    expect((await f.run('beta/plan.md')).refused[0]).toContain(f.at('alpha/a b/plan.md'));
    expect(await f.text('plan')).toContain('Alpha plan.');
    await withEnv({ GBRAIN_EMBEDDING_MULTIMODAL: 'true' }, async () => {
      await f.run('alpha/shot.png');
      expect((await f.run('beta/shot.png')).refused[0]).toContain(f.at('alpha/shot.png'));
    });
    const code = async (folder: string, text: string) => {
      f.put(`${folder}/lib/tool.ts`, text);
      const { imported, failures } = await runImport(b.engine, [f.at(folder), '--no-embed', '--allow-noncanonical-root'], { sourceId: 'default', strategy: 'code' });
      return { imported, refused: failures.map(failure => failure.error) };
    };
    expect(await code('alpha', 'export const name = "alpha";\n')).toEqual({ imported: 1, refused: [] });
    expect((await code('beta', 'export const name = "beta";\n')).refused[0]).toContain(f.at('alpha/lib/tool.ts'));
    expect(await f.text('lib-tool-ts')).toContain('alpha');
  });

  brain('a document of an import that was stopped is kept too', async b => {
    const f = folders(b, ['--convert-documents']), stop = new AbortController();
    f.put('alpha/budget.csv', 'item,price\nAlpha,12\n'); f.put('beta/budget.csv', 'item,price\nBeta,90\n');
    await expect(runImport(b.engine, [f.at('alpha'), '--no-embed', '--convert-documents', '--allow-noncanonical-root'],
      { sourceId: 'default', signal: stop.signal, onFileResult: async () => { stop.abort(); return undefined; } })).rejects.toThrow('interrupted');
    expect((await f.run('beta')).errors).toBe(1);
    expect(await f.text('budget-csv')).toContain('Alpha');
  });

  for (const [what, betas, earlier] of [['', 'item,price\nBeta,90\n', false], [' (both hold the same one)', 'item,price\nAlpha,12\n', false], [' (before the log named the document)', 'item,price\nBeta,90\n', true]] as const) brain(`two imports of a document at the same time: the one that was refused does not take it over later${what}`, async b => {
    const f = folders(b, ['--convert-documents']), logIngest = b.engine.logIngest.bind(b.engine);
    f.put('alpha/budget.csv', 'item,price\nAlpha,12\n'); f.put('beta/budget.csv', betas);
    const alphaRow = Promise.withResolvers<void>(), betaRow = Promise.withResolvers<void>(), alphaDone = Promise.withResolvers<void>();
    b.engine.logIngest = async entry => {
      await logIngest(earlier ? { ...entry, summary: entry.summary.replace(/ [0-9a-f]{64}$/, '') } : entry);
      if (entry.source_ref === f.at('alpha')) { alphaRow.resolve(); await betaRow.promise; }
      else { betaRow.resolve(); await alphaDone.promise; }
    };
    const alpha = f.run('alpha');
    await alphaRow.promise;
    const beta = f.run('beta');
    expect(await alpha).toMatchObject({ imported: 1, errors: 0 });
    alphaDone.resolve();
    expect((await beta).errors).toBe(1);
    b.engine.logIngest = logIngest;
    f.put('beta/budget.csv', 'item,price\nBeta,91\n');
    expect((await f.run('beta')).errors).toBe(1);
    f.put('alpha/budget.csv', 'item,price\nAlpha,13\n');
    expect(await f.run('alpha')).toMatchObject({ imported: 1, errors: 0 });
    expect((await f.run('beta')).errors).toBe(1);
    expect(await f.text('budget-csv')).toContain('13');
  });

  brain('a document whose import no log names is claimed by the next run of its folder', async b => {
    const f = folders(b, ['--convert-documents']);
    f.put('alpha/budget.csv', 'item,price\nAlpha,12\n'); f.put('beta/budget.csv', 'item,price\nBeta,90\n');
    await f.run('alpha');
    await b.engine.executeRaw('DELETE FROM ingest_log');
    expect(await f.run('alpha')).toEqual({ imported: 0, errors: 0, refused: [] });
    expect((await f.run('beta')).errors).toBe(1);
    expect(await f.text('budget-csv')).toContain('Alpha');
  });

  if (managed) brain('a note edited in the brain is not told to go into the file of another folder', async b => {
    const f = folders(b);
    f.put('alpha/people/ann.md', '# Ann\n\nAlpha runs sales.\n'); f.put('beta/people/ann.md', '# Ann\n\nBeta runs sales.\n');
    await f.run('alpha');
    const page = (await b.engine.readPageSnapshot('people/ann', { sourceId: 'default' }))!;
    await submitPageMutation({ engine: b.engine, sourceId: 'default', remote: false, dryRun: false, config: { engine: b.engine.kind, embedding_disabled: true } as never, logger: console },
      { operation: 'put_page', params: { slug: 'people/ann', content: '# Ann\n\nAlpha runs sales since May.\n', expected_revision: page.revision, request_id: randomUUID() } });
    const second = await f.run('beta');
    expect(second.refused[0]).toContain(f.at('alpha/people/ann.md'));
    expect(second.refused[0]).not.toContain("Copy the page's version");
    expect(await f.text('people/ann')).toContain('since May');
  });

  if (managed) brain('an image and a code file of the source itself are not overwritten by another folder', async b => {
    const f = folders(b), other = Buffer.concat([PNG, Buffer.from('x')]);
    const ts = { source: 'export const name = "brain";\n', beta: 'export const name = "beta";\n' };
    f.put('content/shot.png', PNG); f.put('content/lib/tool.ts', ts.source);
    f.put('beta/shot.png', other); f.put('beta/lib/tool.ts', ts.beta);
    const run = async (folder: string, strategy?: 'code') => {
      const { failures } = await runImport(b.engine, [f.at(folder), '--no-embed', '--allow-noncanonical-root'], { sourceId: 'default', ...(strategy ? { strategy } : {}) });
      return failures.map(failure => failure.error).join();
    };
    await withEnv({ GBRAIN_EMBEDDING_MULTIMODAL: 'true' }, async () => {
      for (const synced of [false, true]) {
        if (synced) { expect(await run('content')).toBe(''); expect(await run('content', 'code')).toBe(''); }
        expect(await run('beta')).toContain(join(b.root, 'shot.png'));
        expect(await run('beta', 'code')).toContain(join(b.root, 'lib/tool.ts'));
        expect(readFileSync(join(b.root, 'shot.png')).equals(PNG)).toBe(true);
        expect(readFileSync(join(b.root, 'lib/tool.ts'), 'utf8')).toBe(ts.source);
      }
    });
  });

  for (const [first, second] of [['own/clients/acme', 'own/clients/globex'], ['own', 'own/archive'], ['alpha', 'own/clients/globex'], ['own/clients/acme', 'beta']] as const) {
    brain(`a folder inside the source's own one replaces no note either: ${first}, then ${second}`, async b => {
      const f = folders(b), inside = (path: string) => managed ? path.replace(/^own/, 'content') : path;
      if (!managed) { f.put('own/readme.txt', ''); await b.engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [f.at('own')]); }
      f.put(`${inside(first)}/people/ann.md`, '# Ann\n\nFirst runs sales.\n');
      expect(await f.run(inside(first))).toEqual({ imported: 1, errors: 0, refused: [] });
      f.put(`${inside(second)}/people/ann.md`, '# Ann\n\nSecond runs sales.\n');
      const again = await f.run(inside(second));
      // A managed brain names a file inside its folder by its place there, so both notes have a page of their own.
      const slug = (folder: string) => managed ? `${folder.replace(/^own\/?|^alpha$|^beta$/, '')}/people/ann`.replace(/^\//, '') : 'people/ann';
      expect(await f.text(slug(first))).toContain('First');
      if (managed) { expect(again.errors).toBe(0); expect(await f.text(slug(second))).toContain('Second'); return; }
      expect(again).toMatchObject({ imported: 0, errors: 1 });
      expect(again.refused[0]).toContain(f.at(second, 'people/ann.md'));
      expect(await f.run(second, '--fresh')).toMatchObject({ imported: 1, errors: 0 });
      expect(await f.text('people/ann')).toContain('Second');
    });
  }

  for (const [kind, { file, slug, body, flags }] of Object.entries(KINDS)) brain(`${kind}: --fresh hands every name to the new folder, also those whose file was the same`, async b => {
    const f = folders(b, flags);
    f.put(`old/${file}`, body('Shared')); f.put(`new/${file}`, body('Shared'));
    await f.run('old');
    expect(await f.run('new', '--fresh')).toMatchObject({ errors: 0 });
    f.put(`new/${file}`, body('Later'));
    expect(await f.run('new')).toMatchObject({ imported: 1, errors: 0 });
    expect(await f.text(slug)).toContain('Later');
    f.put(`old/${file}`, body('Older'));
    expect(await f.run('old')).toMatchObject({ imported: 0, errors: 1 });
  });

  brain('a page that began as a captured note is kept from the second folder too, in an import that is stopped as well', async b => {
    const f = folders(b), stop = new AbortController();
    await capture.handler(b.ctx, { source_uri: 'cli-positional', slug: 'bob', content: '# Bob\n\nMet Bob at the fair.\n' });
    f.put('alpha/bob.md', '# Bob\n\nAlpha: Bob runs sales.\n'); f.put('beta/bob.md', '# Bob\n\nBeta: Bob is a lawyer.\n');
    await expect(runImport(b.engine, [f.at('alpha'), '--no-embed', '--fresh', '--allow-noncanonical-root'],
      { sourceId: 'default', signal: stop.signal, onFileResult: async () => { stop.abort(); return undefined; } })).rejects.toThrow('interrupted');
    expect(await f.text('bob')).toContain('Alpha');
    for (const _ of [1, 2]) {
      const second = await f.run('beta');
      expect(second).toMatchObject({ imported: 0, errors: 1 });
      expect(second.refused[0]).toContain(f.at('alpha/bob.md'));
    }
    f.put('alpha/bob.md', '# Bob\n\nAlpha: Bob runs sales since May.\n');
    expect(await f.run('alpha')).toMatchObject({ errors: 0 });
    expect(await f.text('bob')).toContain('since May');
    renameSync(f.at('alpha'), f.at('moved'));
    f.put('moved/bob.md', '# Bob\n\nAlpha: Bob runs marketing.\n');
    expect(await f.run('moved')).toMatchObject({ errors: 0 });
    expect(await f.text('bob')).toContain('marketing');
    expect((await f.run('beta')).refused[0]).toContain(f.at('moved/bob.md'));
  });

  brain('a captured note that the first folder holds word for word is kept from the second', async b => {
    const f = folders(b), text = '# Bob\n\nMet Bob at the fair.\n';
    await capture.handler(b.ctx, { source_uri: 'stdin', slug: 'bob', content: text });
    f.put('alpha/bob.md', readFileSync(join(b.root, 'bob.md'))); f.put('beta/bob.md', '# Bob\n\nBeta: Bob is a lawyer.\n');
    expect(await f.run('alpha')).toMatchObject({ errors: 0 });
    expect(await f.run('beta')).toMatchObject({ imported: 0, errors: 1 });
    expect(await f.text('bob')).toContain('at the fair');
  });

  brain('the import history lists the imports, not each document', async b => {
    const f = folders(b, ['--convert-documents']);
    f.put('alpha/one.md', '# One\n\nText.\n'); await f.run('alpha');
    for (let i = 0; i < 4; i++) f.put(`beta/table-${i}.csv`, `item,price\nrow ${i},12\n`);
    await f.run('beta');
    expect((await b.engine.getIngestLog()).map(row => row.source_ref)).toEqual([f.at('beta'), f.at('alpha')]);
    expect((await b.engine.getIngestLog({ sourceIds: ['default'] })).map(row => row.source_ref)).toEqual([f.at('beta'), f.at('alpha')]);
  });

  brain('the folder of the source itself is never a second folder', async b => {
    const f = folders(b);
    const own = managed ? 'content' : 'own';
    f.put('alpha/plan.md', '# Plan\n\nAlpha plan.\n');
    await f.run('alpha');
    if (managed) writeFileSync(join(b.root, 'plan.md'), readFileSync(join(b.root, 'plan.md'), 'utf8').replace('Alpha plan.', 'Changed here.'));
    else {
      f.put('own/plan.md', '# Plan\n\nChanged here.\n');
      await b.engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [f.at('own')]);
    }
    expect(await f.run(own)).toMatchObject({ imported: 1, errors: 0 });
    expect(await f.text('plan')).toContain('Changed here.');
  });
});
