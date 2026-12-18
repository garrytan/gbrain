/**
 * A page with no frontmatter `title:` and no H1 takes its title from its file name, each word capitalized: by
 * parseMarkdown's inferTitle, and, on a classic import, by the frontmatter inference's extractTitleFromFilename, which
 * runs first. Both used `\b\w`, whose word characters are ASCII only, so a letter after an accented letter or an
 * apostrophe was taken for the start of a word: `café crème.md` became "Café CrèMe", `renée exemple.md` "RenéE Exemple",
 * `don't panic.md` "Don'T Panic".
 *
 * Pure parsing, then a classic sync on PGLite and Postgres (when DATABASE_URL is set).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { parseMarkdown } from '../src/core/markdown.ts';
import { extractTitleFromFilename } from '../src/core/frontmatter-inference.ts';
import { performSync } from '../src/commands/sync/perform.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const home = mkdtempSync(join(tmpdir(), 'gbrain-filename-title-'));
const engines: Array<[string, BrainEngine]> = [];
let closePostgres: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const lite = new PGLiteEngine();
  await lite.connect({});
  await lite.initSchema();
  engines.push(['pglite', lite]);
  if (process.env.DATABASE_URL) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL);
    engines.push(['postgres', pg.engine]);
    closePostgres = pg.close;
  }
}, 120_000);

afterAll(async () => {
  await withEnv({ GBRAIN_HOME: home }, async () => {
    for (const [kind, engine] of engines) {
      await disposePersistenceConsumer(engine);
      if (kind === 'pglite') await engine.disconnect();
    }
  });
  await closePostgres?.();
  rmSync(home, { recursive: true, force: true });
});

const titleOf = (path: string) => parseMarkdown('A body with no heading.\n', path).title;
const NAMES = ['café crème', 'renée exemple', 'größe', "don't panic", "l'été indien", 'café crème', 'καλημέρα κόσμε'];
const TITLES = ['Café Crème', 'Renée Exemple', 'Größe', "Don't Panic", "L'été Indien", 'Café Crème', 'Καλημέρα Κόσμε'];

describe('a title taken from the file name', () => {
  test('capitalizes words, not letters after an accent or an apostrophe', () => {
    expect(NAMES.map(name => titleOf(`notes/${name}.md`))).toEqual(TITLES);
  });

  test('the frontmatter inference a classic import runs capitalizes the same way', () => {
    expect(NAMES.map(name => extractTitleFromFilename(`${name}.md`))).toEqual(TITLES);
    expect(extractTitleFromFilename('2024-01-05 réunion annuelle.md')).toBe('Réunion Annuelle');
  });

  test('keeps the existing shape for ASCII names', () => {
    expect({
      dashed: titleOf('notes/meeting-notes.md'),
      underscored: titleOf('notes/2024_q1 plan.md'),
      dotted: titleOf('notes/node.js tips.md'),
      upper: titleOf('notes/API design.md'),
      inferred: extractTitleFromFilename('meeting-notes.md'),
      mixedCase: extractTitleFromFilename('YC presidency.md'),
    }).toEqual({
      dashed: 'Meeting Notes',
      underscored: '2024 Q1 Plan',
      dotted: 'Node.Js Tips',
      upper: 'API Design',
      inferred: 'Meeting Notes',
      mixedCase: 'YC presidency',
    });
  });

  test('a frontmatter title or an H1 still wins', () => {
    expect(parseMarkdown('---\ntitle: café crème\n---\nBody.\n', 'notes/x.md').title).toBe('café crème');
    expect(parseMarkdown('# café crème\n\nBody.\n', 'notes/x.md').title).toBe('café crème');
  });
});

function git(root: string, ...args: string[]): void {
  execFileSync('git', ['-C', root, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
}

test('a classic sync titles an untitled page after its file name, words capitalized', async () => withEnv({ GBRAIN_HOME: home }, async () => {
  for (const [kind, engine] of engines) {
    const id = `ft${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const root = join(home, id);
    mkdirSync(join(root, 'notes'), { recursive: true });
    git(root, 'init', '-q');
    writeFileSync(join(root, 'notes/café crème.md'), 'A note with no title and no heading.\n');
    writeFileSync(join(root, "notes/don't panic.md"), 'Another one.\n');
    writeFileSync(join(root, 'notes/meeting-notes.md'), 'An ASCII one.\n');
    git(root, 'add', '-A');
    git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'init');
    await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": false}')`, [id]);
    await performSync(engine, { repoPath: root, sourceId: id, noPull: true, noEmbed: true, concurrency: 1 });
    const rows = await engine.executeRaw<{ title: string }>('SELECT title FROM pages WHERE source_id = $1 AND deleted_at IS NULL', [id]);
    expect(rows.map(r => r.title).sort(), kind).toEqual(['Café Crème', "Don't Panic", 'Meeting Notes']);
  }
}), 180_000);
