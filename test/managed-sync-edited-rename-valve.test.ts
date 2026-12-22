import { expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { git, note, OPTS } from './helpers/moving-head-pass.ts';
import { withEnv } from './helpers/with-env.ts';

const names = Array.from({ length: 25 }, (_, i) => `Note${i}`);
const edit = 'Edited during the move.';

function setup({ root }: { root: string }) {
  git(root, 'init', '-q');
  mkdirSync(join(root, 'notes'));
  for (const name of names) {
    writeFileSync(join(root, `notes/${name}.md`), note(name, `Original text of ${name}.\n`.repeat(8)));
  }
  git(root, 'add', 'notes');
  git(root, 'commit', '-qm', 'seed notes');
}

test('a committed move and edit of every note keeps each page and imports its edit', () =>
  withEnv({ GBRAIN_ALLOW_MASS_RECONCILE: undefined }, () => managedBrain(async ({ engine, root }) => {
    expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
    const moves = [];
    for (const name of names) {
      const slug = name.toLowerCase();
      const original = await engine.getPage(`notes/${slug}`, { sourceId: OPTS.sourceId });
      expect(original).not.toBeNull();
      const destination = name === names[0] ? `notes/${slug}` : `notes/moved-${slug}`;
      git(root, 'mv', '-f', `notes/${name}.md`, `${destination}.md`);
      appendFileSync(join(root, `${destination}.md`), edit + '\n');
      moves.push({ destination, id: original!.id });
    }
    git(root, 'commit', '-qam', 'move and edit notes');

    expect(await performManagedSync(engine, OPTS)).toMatchObject({ renamed: names.length, added: 0, deleted: 0 });
    for (const { destination, id } of moves) {
      expect(await engine.getPage(destination, { sourceId: OPTS.sourceId })).toMatchObject({ id, compiled_truth: expect.stringContaining(edit) });
    }

    // Genuine deletions can still trip the valve alongside a confirmed move.
    const gone = moves.slice(1, 15);
    for (const { destination } of gone) rmSync(join(root, `${destination}.md`));
    git(root, 'mv', 'notes/note0.md', 'notes/final.md');
    appendFileSync(join(root, 'notes/final.md'), 'Another edit.\n');
    git(root, 'commit', '-qam', 'move one note and remove others');
    expect(await performManagedSync(engine, OPTS)).toMatchObject({
      renamed: 1, deleted: 0, added: 0, deletes_withheld: { count: gone.length },
    });
    for (const { destination, id } of gone) {
      expect((await engine.getPage(destination, { sourceId: OPTS.sourceId }))?.id).toBe(id);
    }
  }, { setup })), 240_000);
