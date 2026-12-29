/**
 * #13325: an owner's duplicate decision ("same" or "different") names its pages by the names they had that day. It has to
 * keep counting after a page is renamed, and must not fall on another page that takes the freed name.
 *
 * Fails when: a rejected pair is planned, collapsed or linked again after a rename; a confirmed page leaves its group; a
 * newcomer at the freed name inherits a decision; a new decision writes over an older one that shares its id; a contact
 * is linked to a person it was rejected for, or an ignored contact comes back, after either page moved; a decision about
 * a newcomer reaches the page that had the name before it; two decisions recorded at once, a purge, or a second host
 * lose or misplace one.
 * Real seams: both engines (Postgres with DATABASE_URL), real git repositories, `git mv` with performSync, the CLI module.
 * Made-up names and .invalid addresses only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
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
import { _resetCliExitVerdictForTests } from '../src/core/cli-force-exit.ts';
import { runDedupe } from '../src/commands/dedupe.ts';
import { decideContacts } from '../src/commands/dedupe-decide.ts';
import { performSync } from '../src/commands/sync.ts';
import { decidedSets, decisionId, IDENTITY_DIR, recordDecisions, syncIdentityDecisions } from '../src/core/entities/identity-decisions.ts';
import { autoLinkCompanies } from '../src/core/entities/company-auto-link.ts';
import { applyAutoLinks, planAutoLinks } from '../src/core/entities/evidence/auto.ts';
import { scanPeople } from '../src/core/entities/evidence/people.ts';
import { recordContactMove } from '../src/core/contact-page-apply.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { purgeDeletedPagesForCycle } from '../src/core/persistence/purge-deleted.ts';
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
afterEach(async () => { _resetCliExitVerdictForTests(); process.exitCode = 0; await disposePersistenceConsumer(engine); rmSync(dir, { recursive: true, force: true }); });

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
const both = (slug: string) => [ref(slug), ref(slug, 'source-b')];
const twins = async (slug: string, title: string, email: string) => { for (const m of both(slug)) await page(slug, title, { email }, m.source_id); };
const renameTwins = async (from: string, to: string) => { for (const m of both(from)) await rename(from, to, m.source_id); };
const identities = async () => {
  const rows = await engine.executeRaw<{ entity_id: string; slug: string }>('SELECT ei.entity_id, p.slug FROM entity_identities ei JOIN pages p ON p.id = ei.page_id WHERE p.deleted_at IS NULL ORDER BY p.slug, p.source_id');
  return Object.values(Object.groupBy(rows, x => x.entity_id)).map(g => g!.map(x => x.slug)).sort();
};
const apart = async () => decidedSets(await engine.listIdentityDecisions()).apart.map(set => [...new Set(set.map(m => m.slug))].join()).sort();
const different = (members: Array<{ source_id: string; slug: string }>) => ({ verdict: 'different' as const, members, group_id: null, entity_id: null, canonical: null, decided_by: 'owner' });
const row = (d: Record<string, unknown> & { members: Array<{ source_id: string; slug: string }> }) => ({ ...d, decision_id: decisionId(d.members), origin: 'database', home_source_id: null, git_blob: null }) as never;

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

  const contact = { phone: '+12025550124' }, keyed = { ...contact, linkedin: 'jose-silva-example' };
  const home = 'people/jose-silva', office = 'people/jose-silva-office';
  /** The page leaves `from` and is written anew in `to`, as a note moved between two folders is. */
  const moveSource = async (slug: string, frontmatter: Record<string, unknown>, from: string, to: string) => {
    await engine.softDeletePage(slug, { sourceId: from });
    await page(slug, 'Jose Silva', frontmatter, to);
    await cli(['reconcile']);
  };

  test('#14775: a rejected pair with one LinkedIn name stays apart after that page moves to another source', async () => {
    await page(home, 'José Silva', contact);
    await page(office, 'Jose Silva', keyed, 'source-b');
    await cli(['reject', (await groupOf(home, office))!]);
    expect(await groupOf(home, office)).toBeUndefined();
    await moveSource(office, keyed, 'source-b', 'default');
    expect(await groupOf(home, office)).toBeUndefined();
    const { pairs, skipped } = await scanPeople(engine);
    expect(pairs).toEqual([]);
    expect(skipped.decided_apart).toBe(1);

    await rename(home, 'people/jose-silva-senior');
    expect(await groupOf('people/jose-silva-senior', office)).toBeUndefined();
  });

  test('#14775: two copies of the one page that has the LinkedIn name, and a third person, are still proposed', async () => {
    await page(home, 'José Silva', contact);
    await page(office, 'Jose Silva', keyed, 'source-b');
    await cli(['reject', (await groupOf(home, office))!]);
    await engine.softDeletePage(home, { sourceId: 'default' });
    await page('people/jose-silva-copy', 'Jose Silva', keyed);
    expect(await groupOf(office, 'people/jose-silva-copy')).toBeDefined();
    await engine.softDeletePage('people/jose-silva-copy', { sourceId: 'default' });
    await page('people/jose-silva-third', 'Jose Silva', contact);
    expect(await groupOf(office, 'people/jose-silva-third')).toBeDefined();
  });

  test('a confirmed page keeps its decision when a second page at its old name is deleted for good and a third takes the name', async () => {
    await twins('people/alice-example', 'Alice Example', 'alice@example.invalid');
    await cli(['confirm', (await groupOf('people/alice-example', 'people/alice-example'))!]);
    await rename('people/alice-example', 'people/zoe-example');
    await page('people/alice-example', 'Second Alice', { email: 'second@example.invalid' });
    await engine.softDeletePage('people/alice-example', { sourceId: 'default' });
    await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '73 hours' WHERE deleted_at IS NOT NULL");
    expect((await purgeDeletedPagesForCycle(engine, 72)).count).toBe(1);
    const history = () => engine.executeRaw<{ new_slug: string }>("SELECT new_slug FROM slug_rename_history WHERE source_id = 'default' AND old_slug = 'people/alice-example' ORDER BY 1");
    expect((await history()).map(h => h.new_slug)).toEqual(['people/alice-example', 'people/zoe-example']);
    await engine.executeRaw("UPDATE slug_rename_history SET created_at = (SELECT max(created_at) FROM slug_rename_history)");
    await page('people/alice-example', 'Third Alice', { email: 'third@example.invalid' });
    await engine.executeRaw('DELETE FROM entity_identities');
    await engine.applyIdentityDecisions({});
    expect(await linked()).toEqual(['default:people/zoe-example', 'source-b:people/alice-example']);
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

  test.each(['confirm', 'reject'])('two newcomers at the freed names get their own group id, so %s leaves the pair that moved alone', async action => {
    await twins('people/alex-example', 'Alex Example', 'alex@example.invalid');
    const first = (await groupOf('people/alex-example', 'people/alex-example'))!;
    await cli(['confirm', first]);
    await renameTwins('people/alex-example', 'people/alex-senior');
    await twins('people/alex-example', 'Sam Example', 'sam@example.invalid');
    const second = (await groupOf('people/alex-example', 'people/alex-example'))!;
    expect(second).not.toBe(first);
    await cli([action, second]);
    const senior = ['people/alex-senior', 'people/alex-senior'];
    expect(await identities()).toEqual(action === 'confirm' ? [['people/alex-example', 'people/alex-example'], senior] : [senior]);
    expect(await apart()).toEqual(action === 'confirm' ? [] : ['people/alex-example']);
    expect(await groupOf('people/alex-example', 'people/alex-example')).toBeUndefined();
  });

  test('a new decision moves every older one along a chain of renames, and each keeps its date', async () => {
    await twins('people/z', 'Sam Example', 'sam@example.invalid');
    const original = (await groupOf('people/z', 'people/z'))!;
    await cli(['confirm', original]);
    await twins('people/b', 'Chris Example', 'chris@example.invalid');
    await cli(['reject', (await groupOf('people/b', 'people/b'))!]);
    await renameTwins('people/b', 'people/c');
    await twins('people/a', 'Alex Example', 'alex@example.invalid');
    await cli(['reject', (await groupOf('people/a', 'people/a'))!]);
    await engine.executeRaw("UPDATE entity_identity_reviews SET decided_at = decided_at - interval '30 days' WHERE decision_id = $1", [decisionId(both('people/b'))]);
    await engine.executeRaw("UPDATE slug_rename_history SET created_at = created_at - interval '20 days'");
    await renameTwins('people/a', 'people/b');
    await renameTwins('people/z', 'people/a');
    await cli(['reject', original]);
    expect(await apart()).toEqual(['people/a', 'people/b', 'people/c']);
    const moved = (await engine.listIdentityDecisions()).decisions.find(d => d.decision_id === decisionId(both('people/c')))!;
    expect(Date.now() - Date.parse(moved.decided_at)).toBeGreaterThan(29 * 86_400_000);
  });

  test('two decisions recorded at the same moment are both kept', async () => {
    const contact = (id: string) => page('people/original', 'Example', { google_contact_id: id, emails: [`${id}@example.invalid`] }, 'gc');
    const ignore = async (contact_slug: string) =>
      expect((await decideContacts(engine, 'gc', [{ contact_slug, action: 'ignore' }], { dryRun: false })).lines[0]!.status).toBe('recorded');
    await contact('first');
    await ignore('people/original');
    await rename('people/original', 'people/moved', 'gc');
    await contact('second');
    const apply = engine.applyIdentityDecisions.bind(engine);
    const spy = spyOn(engine, 'applyIdentityDecisions').mockImplementationOnce(async input => { await ignore('people/original'); return apply(input); });
    await ignore('people/moved');
    spy.mockRestore();
    expect(await apart()).toEqual(['people/moved', 'people/original']);
  });

  test('of two older decisions about the same pages the newer one counts, and the owner beats an automatic link', async () => {
    await twins('people/a', 'Alex Example', 'alex@example.invalid');
    await cli(['confirm', (await groupOf('people/a', 'people/a'))!]);
    await renameTwins('people/a', 'people/b');
    await engine.executeRaw('DELETE FROM entity_identities');
    await engine.applyIdentityDecisions({ upsert: [row(different(both('people/b')))] });
    expect(await identities()).toEqual([]);
    expect((await engine.listIdentityDecisions()).pending).toEqual([]);

    await twins('people/k', 'Kim Example', 'kim@example.invalid');
    await engine.applyIdentityDecisions({ upsert: [row(different(both('people/k')))] });
    await renameTwins('people/k', 'people/l');
    const same = (decided_by: string) => row({ verdict: 'same', members: both('people/l'), group_id: null, entity_id: 'person-l', canonical: ref('people/l'), decided_by });
    await engine.applyIdentityDecisions({ upsert: [same('dedupe:auto:C2')] });
    expect(await identities()).toEqual([]);
    expect(await apart()).toEqual(['people/b', 'people/l']);
    await engine.applyIdentityDecisions({ upsert: [same('owner')] });
    expect(await identities()).toEqual([['people/l', 'people/l']]);
    expect(await apart()).toEqual(['people/b']);
  });

  test('a purged page takes its decision with it: a newcomer at its old name does not inherit it, renamed or not', async () => {
    for (const name of ['ann', 'eve']) {
      await twins(`people/${name}`, `${name} Example`, `${name}@example.invalid`);
      await cli(['confirm', (await groupOf(`people/${name}`, `people/${name}`))!]);
      await rename(`people/${name}`, `people/${name}-old`);
      await page(`people/${name}`, `${name} Other`, { email: `${name}-other@example.invalid` });
    }
    await rename('people/ann', 'people/ann-new');
    await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE source_id = 'default' AND slug = ANY($1::text[])", [['people/ann-old', 'people/eve-old']]);
    expect((await engine.purgeDeletedPages(72)).slugs.sort()).toEqual(['people/ann-old', 'people/eve-old']);
    await engine.applyIdentityDecisions({});
    expect(await linked()).toEqual(['source-b:people/ann', 'source-b:people/eve']);
    expect(await engine.executeRaw("SELECT 1 FROM slug_rename_history WHERE new_slug LIKE '%-old'")).toEqual([]);
  });

  test('two pages with one old name, renamed at the same time, can be purged together', async () => {
    await page(father, 'John Example', phone);
    await page(son, 'John Example', phone);
    await recordDecisions(engine, [different([ref(father), ref(son)])], 'test');
    await engine.executeRaw("INSERT INTO slug_rename_history (source_id, old_slug, new_slug) VALUES ('default', 'people/john-example', 'people/one'), ('default', 'people/john-example', 'people/two')");
    for (const slug of ['people/one', 'people/two']) await page(slug, 'John Example', {});
    await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE slug IN ('people/one', 'people/two')");
    expect((await engine.purgeDeletedPages(72)).slugs.sort()).toEqual(['people/one', 'people/two']);
  });

  test('a decision that no longer counts is not revived by moving it: the rejection of the same pages stays the newer one', async () => {
    await twins('people/x', 'Alex Example', 'alex@example.invalid');
    await cli(['confirm', (await groupOf('people/x', 'people/x'))!]);
    await renameTwins('people/x', 'people/a');
    await engine.applyIdentityDecisions({ upsert: [row(different(both('people/a')))] });
    await twins('people/b', 'Kim Example', 'kim@example.invalid');
    await renameTwins('people/b', 'people/c');
    await renameTwins('people/a', 'people/b');
    await twins('people/x', 'Sam Example', 'sam@example.invalid');
    await recordDecisions(engine, [different(both('people/x'))], 'test: the newcomers');
    expect(await identities()).toEqual([]);
    expect(await apart()).toEqual(['people/b', 'people/x']);
  });

  test("the owner's older decision moves on when only an automatic link holds its new id", async () => {
    await twins('people/a', 'Alex Example', 'alex@example.invalid');
    await recordDecisions(engine, [different(both('people/a'))], 'test');
    await renameTwins('people/a', 'people/b');
    await engine.applyIdentityDecisions({ upsert: [{ ...row({ verdict: 'same', members: both('people/b'), group_id: null, entity_id: 'person-b', canonical: ref('people/b'), decided_by: 'dedupe:auto:C2' }) as object,
      decided_at: new Date(Date.now() + 60_000).toISOString() } as never] });
    await twins('people/a', 'Sam Example', 'sam@example.invalid');
    await recordDecisions(engine, [different(both('people/a'))], 'test: the newcomers');
    expect(await apart()).toEqual(['people/a', 'people/b']);
    expect(await identities()).toEqual([]);
  });

  test('rejecting a group again after its pages were merged does not mark the page that is left as not a person', async () => {
    await page(father, 'John Example', phone);
    await page(son, 'John Example', phone);
    const id = (await groupOf(father, son))!;
    await recordDecisions(engine, [{ ...different([ref(father), ref(son)]), group_id: id }], 'test');
    await engine.deletePage(son, { sourceId: 'default' } as never);
    await recordRenameAlias(engine, 'default', son, father);
    await cli(['reject', id]).catch(() => undefined);
    expect((await engine.listIdentityDecisions()).decisions.map(d => d.members.length)).toEqual([2]);
  });

  test('a company that takes the name of a confirmed one is still linked by its shared id', async () => {
    const company = (slug: string, domain: string, source: string) => page(slug, 'Acme Example', { domain, linkedin: `https://www.linkedin.com/company/${domain.split('.')[0]}` }, source, 'company');
    for (const m of both('companies/acme')) await company(m.slug, 'acme.invalid', m.source_id);
    await cli(['confirm', (await groupOf('companies/acme', 'companies/acme'))!]);
    await renameTwins('companies/acme', 'companies/acme-old');
    for (const m of both('companies/acme')) await company(m.slug, 'widget.invalid', m.source_id);
    expect(await autoLinkCompanies(engine)).toMatchObject({ linked: 1 });
  });

  if (backend === 'postgres') test('a host whose clock is ahead of the database still has its decision followed', async () => {
    await page(father, 'John Example', phone);
    await page(son, 'John Example', phone);
    setSystemTime(new Date(Date.now() + 3_600_000));
    try { await recordDecisions(engine, [different([ref(father), ref(son)])], 'test'); } finally { setSystemTime(); }
    await rename(son, junior);
    expect((await json(['auto'])).collapses).toEqual([]);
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

    test.each(['ignore', 'link'])('of an older and a newer decision about a renamed contact the newer one counts: %s', async newer => {
      await page('people/alice', 'Alice Example', { email: 'alice@example.invalid' });
      await contact('people/c-old', 'Alice Example', 'alice@example.invalid');
      const link = (slug: string) => row({ verdict: 'same', members: [ref(slug, 'gc'), ref('people/alice')], group_id: null, entity_id: 'person-a', canonical: ref('people/alice'), decided_by: 'owner' });
      const ignore = (slug: string) => row(different([ref(slug, 'gc')]));
      await engine.applyIdentityDecisions({ upsert: [newer === 'ignore' ? link('people/c-old') : ignore('people/c-old')] });
      await rename('people/c-old', 'people/c-new', 'gc');
      await engine.applyIdentityDecisions({ upsert: [newer === 'ignore' ? ignore('people/c-new') : link('people/c-new')] });
      expect(await linked()).toEqual(newer === 'ignore' ? [] : ['default:people/alice', 'gc:people/c-new']);
      expect(await apart()).toEqual(newer === 'ignore' ? ['people/c-new'] : []);
    });

    test.each(['link-contacts', 'decide'])('a newcomer and her contact get their own identity from %s, not the one of the person who had the name', async how => {
      await page('people/alice', 'Alice Example', { email: 'alice@example.invalid' });
      await contact('people/c-alice', 'Alice Example', 'alice@example.invalid');
      await decide({ contact_slug: 'people/c-alice', action: 'link', candidate: 'default:people/alice' });
      await rename('people/alice', 'people/alice-old');
      await page('people/alice', 'Alice Example', { email: 'other@example.invalid' });
      await contact('people/c-other', 'Alice Example', 'other@example.invalid');
      if (how === 'decide') await decide({ contact_slug: 'people/c-other', action: 'link', candidate: 'default:people/alice' });
      else await linkAll();
      expect(await identities()).toEqual([['people/alice', 'people/c-other'], ['people/alice-old', 'people/c-alice']]);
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

  test('a rename a second host learns of after a decision about the newcomer does not move that decision', async () => {
    await page('people/alice-example', 'Alice Example', { email: 'other@example.invalid' }, 'source-b');
    await rename('people/alice-example', 'people/alice-b', 'source-b');
    await page('people/alice-example', 'Alice Example', { email: 'new@example.invalid' }, 'source-b');
    await move('people/alice-example', 'people/alice-old');
    write('people/alice-example', 'Alice Example', 'email: new@example.invalid');
    commit('newcomer');
    await sync();
    await cli(['confirm', (await groupOf('people/alice-example', 'people/alice-example'))!]);
    const newcomers = ['default:people/alice-example', 'source-b:people/alice-example'];
    expect(await linked()).toEqual(newcomers);

    await engine.executeRaw('DELETE FROM entity_identities');
    await engine.executeRaw('DELETE FROM entity_identity_reviews');
    await engine.executeRaw("UPDATE slug_rename_history SET created_at = now() + interval '1 second' WHERE source_id = 'default'");
    await engine.executeRaw("DELETE FROM slug_rename_history WHERE source_id = 'source-b'");
    await syncIdentityDecisions(engine, 'default');
    expect(await linked()).toEqual(newcomers);
    await engine.executeRaw("INSERT INTO slug_rename_history (source_id, old_slug, new_slug, created_at) VALUES ('source-b', 'people/alice-example', 'people/alice-b', now() + interval '2 seconds')");
    await engine.executeRaw('DELETE FROM entity_identities');
    await syncIdentityDecisions(engine, 'source-b');
    expect(await linked()).toEqual(newcomers);
    await engine.executeRaw("INSERT INTO slug_rename_history (source_id, old_slug, new_slug, created_at) VALUES ('source-b', 'people/alice-example', 'people/alice-later', now() + interval '3 seconds')");
    await engine.executeRaw("UPDATE pages SET slug = 'people/alice-later' WHERE source_id = 'source-b' AND slug = 'people/alice-example'");
    await syncIdentityDecisions(engine, 'default');
    await engine.applyIdentityDecisions({});
    expect(await linked()).toEqual(['default:people/alice-example', 'source-b:people/alice-later']);
  });

  /** A person who took the name alice-example in the repository is confirmed with the page in source-b. */
  const confirmNewcomer = async () => {
    await page('people/alice-example', 'Alice Example', { email: 'new@example.invalid' }, 'source-b');
    await move('people/alice-example', 'people/alice-old');
    write('people/alice-example', 'Alice Example', 'email: new@example.invalid');
    commit('newcomer');
    await sync();
    await cli(['confirm', (await groupOf('people/alice-example', 'people/alice-example'))!]);
    expect(await linked()).toEqual(['default:people/alice-example', 'source-b:people/alice-example']);
  };
  /** The same database as a second host that has not read the decision yet, and learned of the rename after it was made. */
  const secondHost = async () => {
    await engine.executeRaw('DELETE FROM entity_identities');
    await engine.executeRaw('DELETE FROM entity_identity_reviews');
    await engine.executeRaw("UPDATE slug_rename_history SET created_at = now() + interval '2 seconds' WHERE source_id = 'default'");
  };

  test('a rename a second host learns of late does not hide a real rename of the other page', async () => {
    await confirmNewcomer();
    await secondHost();
    await rename('people/alice-example', 'people/alice-moved', 'source-b');
    await engine.executeRaw("UPDATE slug_rename_history SET created_at = now() + interval '1 second' WHERE source_id = 'source-b'");
    await page('people/alice-example', 'Alice Example', { email: 'stranger@example.invalid' }, 'source-b');
    for (const source of ['default', 'source-b', 'default']) {
      await syncIdentityDecisions(engine, source);
      expect(await linked()).toEqual(['default:people/alice-example', 'source-b:people/alice-moved']);
    }
  });

  test.each([1, 2])('a decision about a newcomer reaches a second host that purged the renamed page before, %d time(s)', async times => {
    await confirmNewcomer();
    await secondHost();
    await engine.applyIdentityDecisions({ upsert: [row(different([ref('people/alice-example'), ref('people/john-example', 'source-b')]))] });
    for (let n = 1; n <= times; n++) {
      if (n > 1) {
        await page('people/alice-old', 'Alice Old', {});
        await engine.executeRaw("INSERT INTO slug_rename_history (source_id, old_slug, new_slug, created_at) VALUES ('default', 'people/alice-example', 'people/alice-old', now() + interval '3 seconds')");
      }
      await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE source_id = 'default' AND slug = 'people/alice-old'");
      expect((await engine.purgeDeletedPages(72)).slugs).toEqual(['people/alice-old']);
    }
    expect(await engine.executeRaw("SELECT 1 FROM slug_rename_history WHERE new_slug LIKE '%alice-old%'")).toEqual([]);
    await syncIdentityDecisions(engine, 'default');
    expect(await linked()).toEqual(['default:people/alice-example', 'source-b:people/alice-example']);
  });

  test('a purged page of another source leaves no trace of its last name in the repository when its decision moves', async () => {
    const members = both('people/alice-example');
    await cli(['confirm', (await groupOf('people/alice-example', 'people/alice-example'))!]);
    await rename('people/alice-example', 'people/alice-secret', 'source-b');
    await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE slug = 'people/alice-secret'");
    expect((await engine.purgeDeletedPages(72)).slugs).toEqual(['people/alice-secret']);
    await page('people/alice-example', 'Alice Other', { email: 'other@example.invalid' }, 'source-b');
    await recordDecisions(engine, [different(members)], 'test: decide the newcomer');
    const texts = files().map(id => git(dir, 'show', `HEAD:${IDENTITY_DIR}/${id}.md`)).join('\n');
    expect(texts).toContain('verdict: same');
    expect(texts).toContain('~purged/');
    expect(texts).not.toContain(decisionId([ref('people/alice-secret', 'source-b')]));
    expect(texts).not.toContain('alice-secret');
    expect(JSON.stringify(await engine.listIdentityDecisions())).not.toContain(decisionId([ref('people/alice-secret', 'source-b')]));
  });

  test('a decision committed by another run between the plan and the write is kept', async () => {
    const pair = both('people/alice-example');
    await recordDecisions(engine, [different(pair)], 'test');
    await renameTwins('people/alice-example', 'people/alice-old');
    await twins('people/alice-example', 'Alice Example', 'other@example.invalid');
    const list = engine.listAllSources.bind(engine);
    const spy = spyOn(engine, 'listAllSources').mockImplementationOnce(async opts => { await recordDecisions(engine, [different(pair)], 'test: the newcomers'); return list(opts); });
    await recordDecisions(engine, [different(both('people/alice-old'))], 'test: the pages that moved');
    spy.mockRestore();
    expect(await apart()).toEqual(['people/alice-example', 'people/alice-old']);
    expect(files()).toEqual([decisionId(pair), decisionId(both('people/alice-old'))].sort());
  });

  test('a rejection that is committed but not read back yet still stops a collapse', async () => {
    const [a, b, c] = ['people/example', 'people/example-2', 'people/junior'] as const;
    const put = (slug: string) => page(slug, 'Pat Example', { phones: ['+1 555-555-0130'] }, 'source-b');
    const pair = [ref(a, 'source-b'), ref(b, 'source-b')];
    await put(a);
    await put(b);
    await recordDecisions(engine, [different(pair)], 'test');
    await rename(b, c, 'source-b');
    await engine.deletePage(c, { sourceId: 'source-b' } as never);
    await put(b);
    const plan = await planAutoLinks(engine);
    expect(plan.collapses.map(x => x.collapse)).toContain(decisionId(pair));
    const apply = engine.applyIdentityDecisions.bind(engine);
    const spy = spyOn(engine, 'applyIdentityDecisions').mockImplementation(async input => {
      if (input.upsert?.some(d => d.origin === 'git')) throw new Error('projection interrupted');
      return apply(input);
    });
    await expect(recordDecisions(engine, [different(pair)], 'test')).rejects.toThrow('projection interrupted');
    spy.mockRestore();
    expect((await applyAutoLinks(engine, plan)).collapses.find(x => x.collapse === decisionId(pair))!.status).toBe('skipped');
  });

  test('a page that became private keeps its new name out of the repository when its decision moves', async () => {
    const pair = both('people/alice-example');
    await recordDecisions(engine, [different(pair)], 'test');
    await rename('people/alice-example', 'people/alice-hidden', 'source-b');
    await page('people/alice-hidden', 'Alice Example', { email: 'alice@example.invalid', readable_by: ['person:owner'] }, 'source-b');
    await page('people/alice-example', 'Alice Example', { email: 'alice@example.invalid' }, 'source-b');
    __resetPrivateVisibilityCacheForTests();
    await recordDecisions(engine, [different(pair)], 'test: the newcomer');
    expect(files()).toEqual([decisionId(pair)]);
    expect(await apart()).toEqual(['people/alice-example', 'people/alice-example,people/alice-hidden']);
    expect(git(dir, 'log', '-p', '--', IDENTITY_DIR)).not.toContain('alice-hidden');
  });

  test('a decision that moves to the database keeps its place when an older decision file had that id', async () => {
    const pair = both('people/alice-example');
    const taken = [ref('people/alice-example'), ref('people/alice-q', 'source-b')];
    await page('people/alice-q', 'Alice Q', {}, 'source-b');
    await recordDecisions(engine, [different(pair), different(taken)], 'test');
    await rename('people/alice-q', 'people/alice-r', 'source-b');
    await rename('people/alice-example', 'people/alice-q', 'source-b');
    await page('people/alice-q', 'Alice Example', { email: 'alice@example.invalid', readable_by: ['person:owner'] }, 'source-b');
    await page('people/alice-example', 'Alice Example', { email: 'alice@example.invalid' }, 'source-b');
    __resetPrivateVisibilityCacheForTests();
    await recordDecisions(engine, [different(pair)], 'test: the newcomer');
    await syncIdentityDecisions(engine, 'default');
    expect(await apart()).toEqual(['people/alice-example', 'people/alice-example,people/alice-q', 'people/alice-example,people/alice-r']);
    expect(files()).toEqual([decisionId(pair), decisionId([ref('people/alice-example'), ref('people/alice-r', 'source-b')])].sort());
  });

  test('a commit that fails loses no decision, also not one that only the database had', async () => {
    const [a, b] = [both('people/a'), both('people/b')];
    const put = (slug: string, extra: Record<string, unknown> = {}) => page(slug, 'Alice Example', extra, 'source-b');
    await put('people/b');
    await engine.applyIdentityDecisions({ upsert: [row(different(b))] });
    await rename('people/b', 'people/c', 'source-b');
    await engine.executeRaw("INSERT INTO slug_rename_history (source_id, old_slug, new_slug) VALUES ('default', 'people/b', 'people/c')");
    await put('people/a');
    await recordDecisions(engine, [different(a)], 'test');
    await rename('people/a', 'people/b', 'source-b');
    await engine.executeRaw("INSERT INTO slug_rename_history (source_id, old_slug, new_slug) VALUES ('default', 'people/a', 'people/b')");
    await put('people/b', { readable_by: ['person:owner'] });
    __resetPrivateVisibilityCacheForTests();
    await expect(recordDecisions(engine, [different(a)], 'test: the newcomers', [{ path: 'people/john-example.md', text: 'taken' }])).rejects.toThrow('already exists');
    await syncIdentityDecisions(engine, 'default');
    expect([...new Set(await apart())]).toEqual(['people/b', 'people/c']);
    await recordDecisions(engine, [different(a)], 'test: the newcomers');
    expect([...new Set(await apart())]).toEqual(['people/a', 'people/b', 'people/c']);
    expect(files()).toEqual([decisionId(a)]);
  });

  test('the next sync takes back an automatic link of two pages the owner had rejected before a rename', async () => {
    const pair = both('people/alice-example');
    await recordDecisions(engine, [different(pair)], 'test');
    await move('people/alice-example', 'people/alice-new');
    const members = [ref('people/alice-new'), ref('people/alice-example', 'source-b')];
    await recordDecisions(engine, [{ verdict: 'same', members, group_id: null, entity_id: 'person-x', canonical: members[0]!, decided_by: 'dedupe:auto:C2' }], 'test', [], { recheck: async ds => ds });
    await engine.executeRaw("INSERT INTO entity_identities (entity_id, source_id, page_id, confidence, established_by, canonical) SELECT 'person-x', source_id, id, 1, 'dedupe:confirm', false FROM pages WHERE (source_id, slug) IN (('default', 'people/alice-new'), ('source-b', 'people/alice-example'))");
    expect(await linked()).toHaveLength(2);
    await syncIdentityDecisions(engine, 'source-b');
    expect(await linked()).toEqual([]);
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
