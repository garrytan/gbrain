/**
 * #13325: an owner's duplicate decision ("same" or "different") names its pages by the names they had that day. It has to
 * keep counting after a page is renamed, and must not fall on another page that takes the freed name.
 *
 * Fails when: a rejected pair is planned, collapsed or linked again after a rename; a confirmed page leaves its group; a
 * newcomer at the freed name inherits a decision; a new decision writes over an older one that shares its id; a contact
 * is linked to a person it was rejected for, or an ignored contact comes back, after either page moved.
 * Real seams: both engines (Postgres with DATABASE_URL), real git repositories, `git mv` with performSync, the CLI module.
 * Made-up names and .invalid addresses only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { hasPendingMigrations } from '../src/core/migrate-pending.ts';
import { runDedupe } from '../src/commands/dedupe.ts';
import { performSync } from '../src/commands/sync.ts';
import { decidedSets, decisionId, IDENTITY_DIR, recordDecisions } from '../src/core/entities/identity-decisions.ts';
import { recordContactMove } from '../src/core/contact-page-apply.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { recordRenameAlias } from '../src/core/page-state/rename-alias.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';

const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const ref = (slug: string, source_id = 'default') => ({ source_id, slug });

for (const backend of testBackends()) describe(backend, () => {
let engine: BrainEngine;
let dir: string;
let template: Awaited<ReturnType<typeof persistencePostgresTemplate>> | undefined;
let clone: { close: () => Promise<void> } | undefined;
beforeAll(async () => {
  if (backend === 'postgres') { template = await persistencePostgresTemplate(requirePostgresTestDatabase()); return; }
  const pglite = new PGLiteEngine();
  await pglite.connect({});
  await pglite.initSchema();
  await hasPendingMigrations(pglite);
  engine = pglite;
}, 120_000);
afterAll(async () => {
  if (backend === 'postgres') { await clone?.close(); await template?.dispose(); return; }
  await engine.disconnect();
});
beforeEach(async () => {
  if (backend === 'postgres') {
    await clone?.close();
    const c = await template!.clone();
    engine = c.engine; clone = c;
    await hasPendingMigrations(engine);
  } else {
    await resetPgliteState(engine as PGLiteEngine);
  }
  __resetPrivateVisibilityCacheForTests();
  dir = mkdtempSync(join(tmpdir(), 'dedupe-rename-'));
  await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('source-b', 'source-b') ON CONFLICT DO NOTHING");
  await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('gc', 'gc', '{"kind":"google"}'::jsonb) ON CONFLICT DO NOTHING`);
}, 60_000);
afterEach(async () => { await disposePersistenceConsumer(engine); rmSync(dir, { recursive: true, force: true }); });

async function cli(args: string[]): Promise<string> {
  const lines: string[] = [];
  const spy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
  try { await runDedupe(engine, args); } finally { spy.mockRestore(); }
  return lines.join('\n');
}
const json = async (args: string[]) => JSON.parse(await cli([...args, '--json']));
const page = (slug: string, title: string, frontmatter: Record<string, unknown>, sourceId = 'default', type = 'person') =>
  engine.putPage(slug, { type, title, compiled_truth: `${title} notes.`, timeline: '', frontmatter } as never, { sourceId });
const groupOf = async (...slugs: string[]) => ((await json(['--preview'])).groups as Array<{ id: string; members: Array<{ slug: string }> }>)
  .find(g => g.members.map(m => m.slug).sort().join() === [...slugs].sort().join())?.id;
const linked = async () => (await engine.executeRaw<{ source_id: string; slug: string }>(
  "SELECT p.source_id, p.slug FROM entity_identities ei JOIN pages p ON p.id = ei.page_id WHERE p.deleted_at IS NULL ORDER BY 1, 2")).map(r => `${r.source_id}:${r.slug}`);
const verdicts = async () => Object.fromEntries((await engine.listIdentityDecisions()).decisions.map(d => [d.decision_id, d.verdict]));
const rename = (from: string, to: string, sourceId = 'default') => engine.updateSlug(from, to, { sourceId });

describe('without a repository', () => {
  const father = 'people/john-example', son = 'people/john-example-2', junior = 'people/john-example-junior';
  const phone = { phones: ['+1 555-555-0110'] };

  test('two people rejected as one stay apart after a rename, and a newcomer at the freed name is judged on its own', async () => {
    await page(father, 'John Example', phone);
    await page(son, 'John Example', phone);
    await cli(['reject', (await groupOf(father, son))!]);
    await rename(son, junior);
    expect((await json(['auto'])).collapses).toEqual([]);
    expect(await groupOf(father, junior)).toBeUndefined();

    await page('people/lee-sample', 'Lee Sample', { phones: ['+1 555-555-0120'] });
    await page('people/lee-sample-2', 'Lee Sample', { phones: ['+1 555-555-0120'] });
    await cli(['reject', (await groupOf('people/lee-sample', 'people/lee-sample-2'))!]);
    await rename('people/lee-sample-2', 'people/lee-sample-junior');
    await engine.deletePage('people/lee-sample-junior', { sourceId: 'default' } as never);
    await page('people/lee-sample-2', 'Lee Sample', { phones: ['+1 555-555-0120'] });
    await cli(['auto', '--apply']);
    expect((await engine.getPage('people/lee-sample-2', { sourceId: 'default' }))!.frontmatter.merged_into).toBe('people/lee-sample');
    expect((await engine.getPage(junior, { sourceId: 'default' }))!.frontmatter.merged_into).toBeUndefined();
  });

  test('a confirmed page stays in its group through two renames; a newcomer at the freed name does not join; undo still works', async () => {
    await page('people/alice-example', 'Alice Example', { email: 'alice@example.invalid' });
    await page('people/alice-example', 'Alice Example', { email: 'alice@example.invalid' }, 'source-b');
    await cli(['confirm', (await groupOf('people/alice-example', 'people/alice-example'))!]);
    const id = decisionId([ref('people/alice-example'), ref('people/alice-example', 'source-b')]);
    await rename('people/alice-example', 'people/alice-e');
    await rename('people/alice-e', 'people/alice-new');
    await page('people/alice-example', 'Alice Example', { email: 'other@example.invalid' });
    expect((await engine.listIdentityDecisions()).pending).toEqual([]);
    await engine.applyIdentityDecisions({});
    expect(await linked()).toEqual(['default:people/alice-new', 'source-b:people/alice-example']);
    await engine.executeRaw('DELETE FROM entity_identities');
    await engine.applyIdentityDecisions({});
    expect(await linked()).toEqual(['default:people/alice-new', 'source-b:people/alice-example']);
    expect((await engine.executeRaw<{ slug: string }>('SELECT p.slug FROM entity_identities ei JOIN pages p ON p.id = ei.page_id WHERE ei.canonical')).map(r => r.slug)).toEqual(['people/alice-new']);
    await cli(['undo', id]);
    expect(await linked()).toEqual([]);
    expect(await verdicts()).toEqual({});
  });

  test('a rename before the decision moved another page: the decision stays with the page that had the name', async () => {
    await page('people/kim-example', 'Kim Example', { email: 'kim-old@example.invalid' });
    await rename('people/kim-example', 'people/kim-moved');
    await page('people/kim-example', 'Kim Example', { email: 'kim@example.invalid' });
    await page('people/kim-example', 'Kim Example', { email: 'kim@example.invalid' }, 'source-b');
    await cli(['confirm', (await groupOf('people/kim-example', 'people/kim-example'))!]);
    await engine.applyIdentityDecisions({});
    expect(await linked()).toEqual(['default:people/kim-example', 'source-b:people/kim-example']);
  });

  test('rejecting a confirmed group after a rename takes the confirm back', async () => {
    await page('people/alice-example', 'Alice Example', { email: 'alice@example.invalid' });
    await page('people/alice-example', 'Alice Example', { email: 'alice@example.invalid' }, 'source-b');
    const group = (await groupOf('people/alice-example', 'people/alice-example'))!;
    await cli(['confirm', group]);
    await rename('people/alice-example', 'people/alice-new');
    await cli(['reject', group]);
    expect(await linked()).toEqual([]);
    expect(await verdicts()).toEqual({ [decisionId([ref('people/alice-new'), ref('people/alice-example', 'source-b')])]: 'different' });
    expect(await groupOf('people/alice-new', 'people/alice-example')).toBeUndefined();
  });

  test('a decision about a newcomer at the freed name keeps the older decision that has the same id', async () => {
    await page('people/alice-example', 'Alice Example', { email: 'alice@example.invalid' });
    await page('people/alice-example', 'Alice Example', { email: 'alice@example.invalid' }, 'source-b');
    await cli(['reject', (await groupOf('people/alice-example', 'people/alice-example'))!]);
    await rename('people/alice-example', 'people/alice-other');
    await page('people/alice-other', 'Alia Other', { email: 'alia@example.invalid' });
    await page('people/alice-example', 'Alice Example', { email: 'alice@example.invalid' });
    await cli(['confirm', (await groupOf('people/alice-example', 'people/alice-example'))!]);
    expect(await verdicts()).toEqual({
      [decisionId([ref('people/alice-example'), ref('people/alice-example', 'source-b')])]: 'same',
      [decisionId([ref('people/alice-other'), ref('people/alice-example', 'source-b')])]: 'different',
    });
    expect(await linked()).toEqual(['default:people/alice-example', 'source-b:people/alice-example']);
  });

  test('a company link the sweep made goes when a "different" decision covers a renamed member', async () => {
    await page('companies/acme-example', 'Acme Example', { domain: 'acme.invalid' }, 'default', 'company');
    await page('companies/acme-example', 'Acme Example', { domain: 'acme.invalid' }, 'source-b', 'company');
    const members = [ref('companies/acme-example'), ref('companies/acme-example', 'source-b')];
    await engine.applyIdentityDecisions({ upsert: [{ decision_id: decisionId(members), verdict: 'different', members, group_id: null, entity_id: null, canonical: null,
      decided_by: 'owner', origin: 'database', home_source_id: null, git_blob: null }] });
    await rename('companies/acme-example', 'companies/acme-new');
    for (const [slug, source, canonical] of [['companies/acme-new', 'default', true], ['companies/acme-example', 'source-b', false]] as const) {
      await engine.executeRaw(`INSERT INTO entity_identities (entity_id, source_id, page_id, confidence, established_by, canonical)
        SELECT 'dedupe-auto/x', source_id, id, 1, 'dedupe:auto', $3 FROM pages WHERE slug = $1 AND source_id = $2`, [slug, source, canonical]);
    }
    await engine.applyIdentityDecisions({});
    expect(await linked()).toEqual([]);
  });

  test('when both pages of a rejected pair became one, that page is not marked as not a person', async () => {
    await page(father, 'John Example', phone);
    await page(son, 'John Example', phone);
    await cli(['reject', (await groupOf(father, son))!]);
    await engine.deletePage(son, { sourceId: 'default' } as never);
    await recordRenameAlias(engine, 'default', son, father);
    expect(decidedSets(await engine.listIdentityDecisions()).apart).toEqual([[ref(father), ref(son)]]);
  });

  describe('address book contacts', () => {
    const contact = (slug: string, title: string, email: string) => page(slug, title, { google_contact_id: `people/${email}`, emails: [email] }, 'gc');
    let n = 0;
    const decide = (...lines: unknown[]) => { const f = join(dir, `choices-${++n}.json`); writeFileSync(f, JSON.stringify(lines)); return json(['decide', '--source', 'gc', '--file', f]); };
    const linkAll = () => json(['link-contacts', '--source', 'gc', '--apply']);

    test('a contact rejected for a person is not linked to that person after the person or the contact is renamed', async () => {
      await page('people/bob-example', 'Bob Example', { email: 'bob@example.invalid' });
      await contact('people/c-bob', 'Bob Example', 'bob@example.invalid');
      await decide({ contact_slug: 'people/c-bob', action: 'reject', candidate: 'default:people/bob-example' });
      const id = decisionId([ref('people/c-bob', 'gc'), ref('people/bob-example')]);
      await rename('people/bob-example', 'people/bob-new');
      expect(await linkAll()).toMatchObject({ rejected: 1, linked: 0 });
      const refused = await decide({ contact_slug: 'people/c-bob', action: 'link', candidate: 'default:people/bob-new' });
      expect(refused.lines[0]).toMatchObject({ status: 'refused', reason: 'rejected_pair' });
      expect(refused.lines[0].message).toContain(`gbrain dedupe undo ${id}`);

      await contact('people/c-robert', 'Robert Example', 'bob@example.invalid');
      await engine.executeRaw("UPDATE pages SET deleted_at = now() WHERE source_id = 'gc' AND slug = 'people/c-bob'");
      await recordContactMove(engine, 'gc', 'people/c-bob', 'people/c-robert');
      expect(await linkAll()).toMatchObject({ rejected: 1, linked: 0 });
      expect(await linked()).toEqual([]);
      await cli(['undo', id]);
      expect(await linked()).toEqual(['default:people/bob-new', 'gc:people/c-robert']);
    });

    test('an ignored contact stays ignored and a linked one stays linked when the contact page moves', async () => {
      await page('people/gina-a', 'Gina Example', { email: 'gina@example.invalid' });
      await page('people/gina-b', 'Gina Example', { email: 'gina@example.invalid' }, 'source-b');
      await page('people/carol-example', 'Carol Example', { email: 'noreply@acme.invalid' });
      await contact('people/c-gina', 'Gina Example', 'gina@example.invalid');
      await contact('people/c-noreply', 'Carol Example', 'noreply@acme.invalid');
      await decide({ contact_slug: 'people/c-gina', action: 'link', candidate: 'source-b:people/gina-b' }, { contact_slug: 'people/c-noreply', action: 'ignore' });
      expect(await linked()).toEqual(['gc:people/c-gina', 'source-b:people/gina-b']);
      for (const [from, to, title, email] of [['people/c-gina', 'people/c-gina-new', 'Gina New', 'gina@example.invalid'], ['people/c-noreply', 'people/c-alerts', 'Carol Example', 'noreply@acme.invalid']] as const) {
        await contact(to, title, email);
        await recordContactMove(engine, 'gc', from, to);
        await engine.executeRaw("UPDATE pages SET deleted_at = now() WHERE source_id = 'gc' AND slug = $1", [from]);
      }
      expect(await linkAll()).toMatchObject({ ignored: 1 });
      expect(await linked()).toEqual(['gc:people/c-gina-new', 'source-b:people/gina-b']);
    });
  });
});

describe('with a repository', () => {
  const md = (title: string, extra: string) => `---\ntype: person\ntitle: ${title}\n${extra}\n---\n${title} has a page with enough words to be recognised after a move.\n`;
  const write = (slug: string, title: string, extra: string) => writeFileSync(join(dir, `${slug}.md`), md(title, extra));
  const sync = () => performSync(engine, { sourceId: 'default', repoPath: dir, noPull: true, noEmbed: true, concurrency: 1 });
  const commit = (message: string) => { git(dir, 'add', '-A'); git(dir, 'commit', '-qm', message); };
  const move = async (from: string, to: string) => { git(dir, 'mv', `${from}.md`, `${to}.md`); commit('move'); await sync(); };
  const files = () => git(dir, 'ls-tree', '-r', '--name-only', 'HEAD', '--', `${IDENTITY_DIR}/`).split('\n').filter(Boolean).map(f => f.slice(IDENTITY_DIR.length + 1, -3)).sort();
  beforeEach(async () => {
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 'test@example.invalid');
    git(dir, 'config', 'user.name', 'Test');
    mkdirSync(join(dir, 'people'), { recursive: true });
    write('people/john-example', 'John Example', 'phones: ["+1 555-555-0110"]');
    write('people/john-example-2', 'John Example', 'phones: ["+1 555-555-0110"]');
    write('people/alice-example', 'Alice Example', 'email: alice@example.invalid');
    commit('pages');
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw("UPDATE sources SET local_path = $1 WHERE id = 'default'", [dir]);
    await sync();
    await page('people/alice-example', 'Alice Example', { email: 'alice@example.invalid' }, 'source-b');
  });

  test.each(['classic', 'managed'])('two people rejected as one are not merged, and a confirmed page stays in its group, after git mv and a %s sync', async mode => {
    if (mode === 'managed') {
      await claimWorktree(engine, 'default', dir);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      await sync();
    }
    const pair = [ref('people/john-example'), ref('people/john-example-2')];
    expect((await json(['auto'])).collapses.map((c: { collapse: string }) => c.collapse)).toEqual([decisionId(pair)]);
    await recordDecisions(engine, [{ verdict: 'different', members: pair, group_id: null, entity_id: null, canonical: null, decided_by: 'owner' }], 'test: two people');
    await cli(['confirm', (await groupOf('people/alice-example', 'people/alice-example'))!]);
    await sync();
    git(dir, 'mv', 'people/alice-example.md', 'people/alice-new.md');
    await move('people/john-example-2', 'people/john-example-junior');
    expect((await engine.getPage('people/john-example-2', { sourceId: 'default' }))).toBeNull();
    expect(await json(['auto', '--apply'])).toMatchObject({ links: [], collapses: [] });
    expect((await engine.getPage('people/john-example-junior', { sourceId: 'default' }))!.frontmatter.merged_into).toBeUndefined();
    expect(await linked()).toEqual(['default:people/alice-new', 'source-b:people/alice-example']);
  });

  test('a confirmed page stays in its group after git mv; the decision file keeps its name and a newcomer gets its own', async () => {
    await cli(['confirm', (await groupOf('people/alice-example', 'people/alice-example'))!]);
    const first = decisionId([ref('people/alice-example'), ref('people/alice-example', 'source-b')]);
    await sync();
    await move('people/alice-example', 'people/alice-new');
    expect(await linked()).toEqual(['default:people/alice-new', 'source-b:people/alice-example']);
    expect(files()).toEqual([first]);

    write('people/alice-example', 'Alice Example', 'email: other@example.invalid');
    commit('newcomer');
    await sync();
    expect(await linked()).toEqual(['default:people/alice-new', 'source-b:people/alice-example']);
    const members = [ref('people/alice-example'), ref('people/alice-example', 'source-b')];
    await recordDecisions(engine, [{ verdict: 'different', members, group_id: null, entity_id: null, canonical: null, decided_by: 'owner' }], 'test: decide the newcomer');
    const second = decisionId([ref('people/alice-new'), ref('people/alice-example', 'source-b')]);
    expect(files()).toEqual([first, second].sort());
    expect(await verdicts()).toEqual({ [first]: 'different', [second]: 'same' });
    expect(await linked()).toEqual(['default:people/alice-new', 'source-b:people/alice-example']);
  });

  test('rejecting a confirmed group after git mv removes the old decision file in the same commit', async () => {
    const group = (await groupOf('people/alice-example', 'people/alice-example'))!;
    await cli(['confirm', group]);
    await sync();
    await move('people/alice-example', 'people/alice-new');
    await cli(['reject', group]);
    expect(files()).toEqual([decisionId([ref('people/alice-new'), ref('people/alice-example', 'source-b')])]);
    expect(Object.values(await verdicts())).toEqual(['different']);
    expect(await linked()).toEqual([]);
    expect(git(dir, 'status', '--porcelain')).toBe('');
  });
});
});
