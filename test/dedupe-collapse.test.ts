/**
 * Dedupe v2 follow-up (GST-3642): C7 collapse of two person pages in one source with the same name and a shared id, on a
 * repo-less PGLite brain (through the page door) and on a source with a git repository (one commit per collapse), with
 * preview, undo, reject, --off, the doctor line and the weekly sample; and the git-backed apply path of automatic links.
 * Placeholder people only.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { hasPendingMigrations } from '../src/core/migrate-pending.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { runDedupe } from '../src/commands/dedupe.ts';
import { performSync } from '../src/commands/sync.ts';
import { setCliExitVerdict } from '../src/core/cli-force-exit.ts';
import { dedupeAutoLinksEntry } from '../src/commands/doctor/checks/entity-duplicates.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { applyAutoLinks, planAutoLinks } from '../src/core/entities/evidence/auto.ts';
import { decisionId, IDENTITY_DIR, recordDecisions } from '../src/core/entities/identity-decisions.ts';
import { applyCollapse, listCollapses } from '../src/core/entities/evidence/collapse.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { contentSetupKey } from '../src/core/shared-skills/setup.ts';
import { importFromFile } from '../src/core/import-file.ts';
import * as mutations from '../src/core/persistence/page-mutations.ts';
import { OperationError } from '../src/core/ops/contract.ts';

const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function harness(get: () => BrainEngine) {
  const person = (slug: string, title: string, frontmatter: Record<string, unknown> = {}, sourceId = 'default') =>
    get().putPage(slug, { type: 'person', title, compiled_truth: `${title} notes.`, timeline: '', frontmatter } as never, { sourceId } as never);
  async function dedupe(args: string[]): Promise<string> {
    const lines: string[] = [];
    const spy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
    try { await runDedupe(get(), args); } finally { spy.mockRestore(); setCliExitVerdict(0); }
    return lines.join('\n');
  }
  const json = async (args: string[]) => JSON.parse(await dedupe([...args, '--json']));
  const fm = async (slug: string, sourceId = 'default') => ((await get().getPage(slug, { sourceId }))?.frontmatter ?? {}) as Record<string, unknown>;
  const doctorLine = async () => {
    const ctx = { engine: get(), orphanRatioSourceId: undefined, progress: { heartbeat() {} } } as unknown as DoctorContext;
    const [c] = await dedupeAutoLinksEntry.run(ctx) as Array<{ name: string; status: string; message: string; details: { links: number } }>;
    return c!;
  };
  return { person, dedupe, json, fm, doctorLine };
}

for (const backend of testBackends()) describe(`C7 collapse without a repository (${backend})`, () => {
  let home: string;
  let engine: BrainEngine;
  let template: Awaited<ReturnType<typeof persistencePostgresTemplate>> | undefined;
  let clone: { close: () => Promise<void> } | undefined;
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-dedupe-collapse-'));
    if (backend === 'postgres') {
      template = await persistencePostgresTemplate(requirePostgresTestDatabase());
      const c = await template.clone();
      engine = c.engine; clone = c;
      await hasPendingMigrations(engine);
    } else {
      engine = await connectTemplateBrain(join(home, 'database'));
    }
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  }, 120_000);
  afterAll(async () => {
    if (backend === 'postgres') { await clone?.close(); await template?.dispose(); } else await engine.disconnect();
    rmSync(home, { recursive: true, force: true });
  });
  const h = harness(() => engine);
  let collapse = '';

  test('preview lists one collapse per same-source pair with a shared id and changes nothing; a family pair is held', async () => {
    await h.person('people/robert-example', 'Robert Example', { linkedin: 'in/robert-ex', aliases: ['Rob E'] });
    await h.person('people/bob-example', 'Bob Example', { linkedin: 'https://linkedin.com/in/robert-ex', company: 'Acme Example' });
    await h.person('people/hana-example', 'Hana Example', { email: 'hana@example.invalid', relationship: 'sister' });
    await h.person('people/hana-example-2', 'Hana Example', { email: 'hana@example.invalid' });
    const plan = await h.json(['auto']);
    expect(plan.switches).toEqual({ C2: 'on', C7: 'on' });
    expect(plan.collapses).toHaveLength(1);
    const c = plan.collapses[0];
    expect(c).toMatchObject({ class: 'C7', source_id: 'default', canonical: 'people/robert-example', retired: 'people/bob-example', aliases: ['Bob Example'], store: 'database' });
    collapse = c.collapse;
    expect(collapse).toBe(decisionId([{ source_id: 'default', slug: 'people/robert-example' }, { source_id: 'default', slug: 'people/bob-example' }]));
    expect(plan.collapses.some((x: any) => x.retired.startsWith('people/hana'))).toBe(false);
    expect(await h.fm('people/bob-example')).not.toHaveProperty('merged_into');
  });

  test('--apply points the newer page at the older one, adds its name as an alias, keeps the body and a version before the edit', async () => {
    const body = (await engine.getPage('people/bob-example'))!.compiled_truth;
    const out = await h.json(['auto', '--apply']);
    expect(out.collapsed).toEqual([expect.objectContaining({ collapse, status: 'collapsed', store: 'database' })]);
    const gone = await h.fm('people/bob-example');
    expect(gone.merged_into).toBe('people/robert-example');
    expect(gone.dedupe_collapse).toMatchObject({ class: 'C7', aliases: ['Bob Example'] });
    expect(gone.company).toBe('Acme Example');
    expect((await engine.getPage('people/bob-example'))!.compiled_truth).toBe(body);
    expect((await h.fm('people/robert-example')).aliases).toEqual(['Rob E', 'Bob Example']);
    const versions = await engine.getVersions('people/bob-example', { sourceId: 'default' } as never) as unknown as Array<{ frontmatter: Record<string, unknown> }>;
    expect(versions.some(v => v.frontmatter && !('merged_into' in v.frontmatter))).toBe(true);
    expect((await h.json(['auto'])).collapses).toEqual([]);
  });

  test('the doctor line leads with reject, and the weekly sample reads the collapse', async () => {
    const line = await h.doctorLine();
    expect(line).toMatchObject({ name: 'dedupe_auto_links', details: { links: 1 } });
    expect(line.message).toContain(`C7 1 (a wrong one for good: gbrain dedupe reject <collapse id>; undo: gbrain dedupe undo ${collapse}; all of them: gbrain dedupe auto --off C7)`);
    const sample = await h.json(['sample', '--class', 'C7', '--since', '7d']);
    expect(sample).toMatchObject({ class: 'C7', total: 1, corrected: 0 });
    expect(sample.links[0]).toMatchObject({ decision: collapse, reject: `gbrain dedupe reject ${collapse}` });
  });

  test('undo removes exactly what the collapse added, and the pair is proposed again', async () => {
    const out = await h.json(['undo', collapse]);
    expect(out.collapses).toEqual([expect.objectContaining({ collapse, status: 'undone' })]);
    const gone = await h.fm('people/bob-example');
    expect(gone).not.toHaveProperty('merged_into');
    expect(gone).not.toHaveProperty('dedupe_collapse');
    expect((await h.fm('people/robert-example')).aliases).toEqual(['Rob E']);
    expect((await h.json(['auto'])).collapses.map((c: any) => c.collapse)).toEqual([collapse]);
  });

  test('a stale plan writes nothing over a page that changed since it was read', async () => {
    const plan = await planAutoLinks(engine);
    await h.person('people/bob-example', 'Bob Example', { linkedin: 'in/robert-ex', merged_into: 'people/someone-else-example' });
    const r = await applyAutoLinks(engine, plan);
    expect(r.collapses).toEqual([expect.objectContaining({ collapse, status: 'skipped', reason: 'changed' })]);
    expect((await h.fm('people/bob-example')).merged_into).toBe('people/someone-else-example');
    expect((await h.fm('people/robert-example')).aliases).toEqual(['Rob E']);
    await h.person('people/bob-example', 'Bob Example', { linkedin: 'https://linkedin.com/in/robert-ex', company: 'Acme Example' });
  });

  test('a reject, a distinct_from or an --off that lands after the plan is never written over by a collapse', async () => {
    const members = [{ source_id: 'default', slug: 'people/bob-example' }, { source_id: 'default', slug: 'people/robert-example' }];
    let plan = await planAutoLinks(engine);
    await recordDecisions(engine, [{ verdict: 'different', members, group_id: null, entity_id: null, canonical: null, decided_by: 'owner' }], 'test: reject the pair');
    expect((await applyAutoLinks(engine, plan)).collapses).toEqual([expect.objectContaining({ collapse, status: 'skipped', reason: 'changed' })]);
    expect(await h.fm('people/bob-example')).not.toHaveProperty('merged_into');
    await h.dedupe(['undo', collapse]);
    plan = await planAutoLinks(engine);
    await h.person('people/bob-example', 'Bob Example', { linkedin: 'https://linkedin.com/in/robert-ex', company: 'Acme Example', distinct_from: ['people/robert-example'] });
    expect((await applyAutoLinks(engine, plan)).collapses).toEqual([expect.objectContaining({ status: 'skipped', reason: 'changed' })]);
    await h.person('people/bob-example', 'Bob Example', { linkedin: 'https://linkedin.com/in/robert-ex', company: 'Acme Example' });
    plan = await planAutoLinks(engine);
    await h.dedupe(['auto', '--off', 'C7']);
    expect((await applyAutoLinks(engine, plan)).collapses).toEqual([expect.objectContaining({ status: 'skipped', reason: 'changed' })]);
    expect(await h.fm('people/bob-example')).not.toHaveProperty('merged_into');
    await h.dedupe(['auto', '--on', 'C7']);
  });

  test('a kept page that fails to take its aliases takes the collapse back; an undo that cannot reach the kept page says so', async () => {
    const real = mutations.submitPageMutation;
    const onKept = (error: Error) => spyOn(mutations, 'submitPageMutation').mockImplementation(async (ctx, req) =>
      ((req.params as { slug?: string }).slug === 'people/robert-example' ? Promise.reject(error) : real(ctx, req)));
    const spy = onKept(new Error('injected'));
    let failed: Awaited<ReturnType<typeof applyAutoLinks>>;
    try { failed = await applyAutoLinks(engine, await planAutoLinks(engine)); } finally { spy.mockRestore(); }
    expect(failed.collapses).toEqual([expect.objectContaining({ collapse, status: 'skipped', reason: 'failed', note: expect.stringContaining('injected') })]);
    expect(await h.fm('people/bob-example')).not.toHaveProperty('merged_into');
    expect((await h.fm('people/robert-example')).aliases).toEqual(['Rob E']);
    await applyAutoLinks(engine, await planAutoLinks(engine));
    const spy2 = onKept(new OperationError('revision_conflict', 'the page moved'));
    let undone: any;
    try { undone = await h.json(['undo', collapse]); } finally { spy2.mockRestore(); }
    expect(undone.collapses).toEqual([expect.objectContaining({ status: 'skipped', reason: 'changed', note: expect.stringContaining('Bob Example') })]);
    expect(await h.fm('people/bob-example')).not.toHaveProperty('merged_into');
    expect((await h.fm('people/robert-example')).aliases).toEqual(['Rob E', 'Bob Example']);
    await h.person('people/robert-example', 'Robert Example', { linkedin: 'in/robert-ex', aliases: ['Rob E'] });
  });

  test('reject <collapse id> takes the collapse back and keeps the pair apart; the weekly sample keeps it as corrected', async () => {
    await h.dedupe(['auto', '--apply']);
    expect((await h.fm('people/bob-example')).merged_into).toBe('people/robert-example');
    const out = await h.json(['reject', collapse]);
    expect(out.collapses).toEqual([expect.objectContaining({ status: 'undone' })]);
    expect(await h.fm('people/bob-example')).not.toHaveProperty('merged_into');
    const d = (await engine.listIdentityDecisions()).decisions.find(x => x.decision_id === collapse)!;
    expect(d).toMatchObject({ verdict: 'different', decided_by: 'owner:corrects:dedupe:auto:C7' });
    expect(d.evidence).toHaveLength(2);
    expect((await h.json(['auto'])).collapses).toEqual([]);
    const sample = await h.json(['sample', '--class', 'C7', '--since', '7d']);
    expect(sample).toMatchObject({ total: 1, corrected: 1 });
    expect(sample.links[0]).toMatchObject({ decision: collapse, corrected: true });
  });

  test('--off C7 takes back every collapse and stops the class; --on starts it again', async () => {
    await h.person('people/catherine-example', 'Catherine Example', { github: 'cathex' });
    await h.person('people/cathy-example', 'Cathy Example', { github: 'https://github.com/cathex' });
    const applied = await h.json(['auto', '--apply']);
    const id = applied.collapsed[0].collapse;
    expect((await h.fm('people/cathy-example')).merged_into).toBe('people/catherine-example');
    expect(await h.json(['auto', '--off', 'C7'])).toEqual({ class: 'C7', switch: 'off', removed: [id] });
    expect(await h.fm('people/cathy-example')).not.toHaveProperty('merged_into');
    expect(await h.json(['auto'])).toMatchObject({ switches: { C7: 'off' }, collapses: [] });
    await h.dedupe(['auto', '--on', 'C7']);
    expect((await h.json(['auto'])).collapses.map((c: any) => c.collapse)).toEqual([id]);
  });

  test('two ids that disagree veto a collapse even when a third id matches', async () => {
    await h.person('people/ida-example', 'Ida Example', { github: 'idaex', linkedin: 'in/ida-one' });
    await h.person('people/ida-example-2', 'Ida Example', { github: 'https://github.com/idaex', linkedin: 'in/ida-two' });
    expect((await h.json(['auto'])).collapses.some((c: any) => c.retired.startsWith('people/ida-example'))).toBe(false);
    for (const slug of ['people/ida-example', 'people/ida-example-2']) await engine.deletePage(slug, { sourceId: 'default' } as never);
  });

  test('a read-only source is set aside, and a collapse in a source made read-only afterwards is not undone through it', async () => {
    await engine.executeRaw("INSERT INTO sources (id, name, config) VALUES ('side-a', 'side-a', '{}'::jsonb) ON CONFLICT DO NOTHING");
    await h.person('people/jo-example', 'Jo Example', { github: 'joex' }, 'side-a');
    await h.person('people/jo-example-2', 'Jo Example', { github: 'https://github.com/joex' }, 'side-a');
    await h.dedupe(['auto', '--apply']);
    const jo = (await listCollapses(engine)).find(c => c.source_id === 'side-a')!;
    expect((await h.fm('people/jo-example-2', 'side-a')).merged_into).toBe('people/jo-example');
    await engine.executeRaw(`UPDATE sources SET config = '{"mirror_read_only": true}'::jsonb WHERE id = 'side-a'`);
    expect((await h.json(['undo', jo.collapse])).collapses).toEqual([expect.objectContaining({ status: 'skipped', reason: 'read_only_source' })]);
    expect((await h.fm('people/jo-example-2', 'side-a')).merged_into).toBe('people/jo-example');
    await engine.executeRaw(`UPDATE sources SET config = '{}'::jsonb WHERE id = 'side-a'`);
    await h.dedupe(['undo', jo.collapse]);
    await engine.executeRaw(`UPDATE sources SET config = '{"mirror_read_only": true}'::jsonb WHERE id = 'side-a'`);
    const plan = await h.json(['auto']);
    expect(plan.collapses.some((c: any) => c.source_id === 'side-a')).toBe(false);
    expect(plan.set_aside).toContainEqual(expect.objectContaining({ reason: 'read_only_source' }));
  });
});

describe('with a repository', () => {
  let engine: BrainEngine;
  let root: string;
  let dir: string;
  const files: Record<string, string> = {
    'people/dana-example.md': '---\ntype: person\ntitle: Dana Example\n# kept as written\ngithub: danaex\naliases: [D. Example]\n---\nDana Example notes.\n',
    'people/dee-example.md': '---\ntype: person\ntitle: Dana Example\ngithub: https://github.com/danaex\ncompany: Acme Example\n---\nDana notes, older copy.\n',
  };
  beforeAll(async () => {
    const pglite = new PGLiteEngine();
    await pglite.connect({});
    await pglite.initSchema();
    await hasPendingMigrations(pglite);
    engine = pglite;
    await engine.executeRaw("INSERT INTO sources(id,name) VALUES('people-b','people-b') ON CONFLICT DO NOTHING");
    dir = mkdtempSync(join(tmpdir(), 'gbrain-dedupe-collapse-git-'));
    root = join(dir, 'repo');
    mkdirSync(join(root, 'people'), { recursive: true });
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.email', 'test@example.invalid');
    git(root, 'config', 'user.name', 'Test');
    for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
    writeFileSync(join(root, 'people/eli-example.md'), '---\ntype: person\ntitle: Eli Example\nemail: eli@example.invalid\n---\nEli notes.\n');
    writeFileSync(join(root, 'people/fay-example.md'), '---\ntype: person\ntitle: Fay Example\nemail: fay@example.invalid\n---\nFay notes.\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'pages');
    await engine.executeRaw("UPDATE sources SET local_path = $1 WHERE id = 'default'", [root]);
    await performSync(engine, { sourceId: 'default', repoPath: root, noPull: true, noEmbed: true, concurrency: 1 });
  }, 120_000);
  afterAll(async () => { await engine.disconnect(); rmSync(dir, { recursive: true, force: true }); });
  const h = harness(() => engine);

  test('a collapse is one commit that only adds lines, the database reads it back, and undo restores the files byte for byte', async () => {
    const plan = await h.json(['auto']);
    const c = plan.collapses.find((x: any) => x.source_id === 'default')!;
    expect(c).toMatchObject({ store: 'git' });
    const [retired, kept] = [`${c.retired}.md`, `${c.canonical}.md`];
    const commits = Number(git(root, 'rev-list', '--count', 'HEAD'));
    const out = await h.json(['auto', '--apply']);
    expect(out.collapsed).toEqual([expect.objectContaining({ collapse: c.collapse, status: 'collapsed', store: 'git' })]);
    expect(Number(git(root, 'rev-list', '--count', 'HEAD'))).toBe(commits + 1);
    expect(git(root, 'log', '-1', '--format=%B')).toContain(`Dedupe-Collapse: ${c.collapse}`);
    expect(git(root, 'status', '--porcelain')).toBe('');
    const diff = git(root, 'diff', 'HEAD~1', 'HEAD', '--unified=0', '--', retired);
    expect(diff.split('\n').filter(l => /^-[^-]/.test(l))).toEqual([]);
    expect(readFileSync(join(root, retired), 'utf8')).toContain(`merged_into: ${c.canonical}`);
    expect(readFileSync(join(root, retired), 'utf8').endsWith(files[retired]!.slice(files[retired]!.indexOf('\n---\n') + 1))).toBe(true);
    expect((await h.fm(c.retired)).merged_into).toBe(c.canonical);
    expect((await h.json(['auto'])).collapses).toEqual([]);
    const undone = await h.json(['undo', c.collapse]);
    expect(undone.collapses).toEqual([expect.objectContaining({ status: 'undone', store: 'git' })]);
    expect(Number(git(root, 'rev-list', '--count', 'HEAD'))).toBe(commits + 2);
    expect(readFileSync(join(root, retired), 'utf8')).toBe(files[retired]!);
    expect(c.aliases).toEqual(['D. Example']);
    expect(readFileSync(join(root, kept), 'utf8')).toBe(files[kept]!);
    expect(await h.fm(c.retired)).not.toHaveProperty('merged_into');
  });

  test('automatic links on a brain that keeps decisions in git: committed in one commit, a page that turned restricted after the scan is set aside, a concurrent reject is never written over', async () => {
    await h.person('contacts/eli-card', 'elicard', { email: 'eli@example.invalid' }, 'people-b');
    await h.person('contacts/fay-card', 'faycard', { email: 'fay@example.invalid' }, 'people-b');
    const real = engine.listRestrictedIdentityMembers.bind(engine);
    let reads = 0;
    const spy = spyOn(engine, 'listRestrictedIdentityMembers').mockImplementation(async members =>
      (reads++ === 0 ? real(members) : [...await real(members), ...members.filter(m => m.slug === 'contacts/fay-card')]));
    let plan: Awaited<ReturnType<typeof planAutoLinks>>;
    try { plan = await planAutoLinks(engine); } finally { spy.mockRestore(); }
    expect(plan.links.map(l => l.members.map(m => m.slug).sort())).toEqual([['contacts/eli-card', 'people/eli-example']]);
    expect(plan.set_aside).toContainEqual(expect.objectContaining({ reason: 'not_publishable', members: [{ source_id: 'default', slug: 'people/fay-example' }, { source_id: 'people-b', slug: 'contacts/fay-card' }] }));
    const link = plan.links[0]!;
    await recordDecisions(engine, [{ verdict: 'different', members: link.members, group_id: null, entity_id: null, canonical: null, decided_by: 'owner' }], 'test: reject the pair');
    const r = await applyAutoLinks(engine, plan);
    expect(r).toMatchObject({ linked: [], changed: [link.decision] });
    expect(git(root, 'show', `HEAD:${IDENTITY_DIR}/${link.decision}.md`)).toContain('verdict: different');
    await h.dedupe(['undo', link.decision]);
    const commits = Number(git(root, 'rev-list', '--count', 'HEAD'));
    const again = await applyAutoLinks(engine, await planAutoLinks(engine));
    expect(again.linked).toHaveLength(2);
    expect(again.linked).toContain(link.decision);
    expect(Number(git(root, 'rev-list', '--count', 'HEAD'))).toBe(commits + 1);
    expect(git(root, 'show', `HEAD:${IDENTITY_DIR}/${link.decision}.md`)).toContain('decided_by: dedupe:auto:C2');
  });

  test('--off removes a link committed to git that the database has not read yet', async () => {
    const id = decisionId([{ source_id: 'default', slug: 'people/eli-example' }, { source_id: 'people-b', slug: 'contacts/eli-card' }]);
    await h.dedupe(['undo', id]);
    writeFileSync(join(root, IDENTITY_DIR, `${id}.md`), `---\nverdict: same\nmembers:\n  - source_id: default\n    slug: people/eli-example\n  - source_id: people-b\n    slug: contacts/eli-card\nentity_id: person-${id}\ndecided_by: dedupe:auto:C2\ndecided_at: '2026-11-25T00:00:00.000Z'\n---\n`);
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'a link written by another host');
    expect((await engine.listIdentityDecisions()).decisions.some(d => d.decision_id === id)).toBe(false);
    const off = await h.json(['auto', '--off', 'C2']);
    expect(off.removed).toHaveLength(2);
    expect(off.removed).toContain(id);
    expect(() => git(root, 'show', `HEAD:${IDENTITY_DIR}/${id}.md`)).toThrow();
    await h.dedupe(['auto', '--on', 'C2']);
  });

  const extra: Record<string, string> = {
    'people/gus-example.md': '\uFEFF---\ntype: person\ntitle: Gus Example\ngithub: gusex\n---\nGus notes.\n',
    'people/gus-example-2.md': '---\ntype: person\ntitle: Gus Example\ngithub: https://github.com/gusex\n---\nGus, again.\n',
    'people/hal-example.md': '---\ntype: person\ntitle: Hal Example\ngithub: halex\n---\nHal notes.\n',
    'people/hal-example-2.md': '---\ntype: person\ntitle: Hal Example\ngithub: https://github.com/halex\n---\nHal, again.\n',
  };
  const read = (path: string) => readFileSync(join(root, path), 'utf8');
  const planFor = async (slug: string) => (await planAutoLinks(engine)).collapses.filter(c => [c.retired, c.canonical].includes(slug));

  test('a file whose frontmatter opens with a byte-order mark is left alone, never given a second block', async () => {
    for (const [path, text] of Object.entries(extra)) writeFileSync(join(root, path), text);
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'more pages');
    await performSync(engine, { sourceId: 'default', repoPath: root, noPull: true, noEmbed: true, concurrency: 1 });
    const [gus] = await planFor('people/gus-example');
    expect(gus).toBeDefined();
    const out = await applyAutoLinks(engine, { ...(await planAutoLinks(engine)), links: [], collapses: [gus!] });
    expect(out.collapses).toEqual([expect.objectContaining({ status: 'skipped', reason: 'frontmatter_not_editable', store: 'git' })]);
    expect(read('people/gus-example.md')).toBe(extra['people/gus-example.md']!);
    expect(read('people/gus-example-2.md')).toBe(extra['people/gus-example-2.md']!);
  });

  test('reject and --off of a collapse in git: the collapse taken back in a commit, the reject committed, --off restoring the files byte for byte', async () => {
    const danaOf = async () => (await listCollapses(engine)).filter(c => [c.retired, c.canonical].includes('people/dana-example'));
    if (!(await danaOf()).length) await applyAutoLinks(engine, { ...(await planAutoLinks(engine)), links: [], collapses: await planFor('people/dana-example') });
    const [dana] = await danaOf();
    expect((await h.fm(dana!.retired)).merged_into).toBe(dana!.canonical);
    const out = await h.json(['reject', dana!.collapse]);
    expect(out.collapses).toEqual([expect.objectContaining({ status: 'undone', store: 'git' })]);
    for (const path of Object.keys(files)) expect(read(path)).not.toMatch(/merged_into|dedupe_collapse|- Dana Example/);
    expect(Object.keys(files).some(path => read(path).includes('distinct_from:'))).toBe(true);
    if (git(root, 'status', '--porcelain')) git(root, 'commit', '-qam', 'distinct_from written by the reject');
    expect(git(root, 'show', `HEAD:${IDENTITY_DIR}/${dana!.collapse}.md`)).toContain('verdict: different');
    expect(await planFor('people/dana-example')).toEqual([]);
    const [hal] = await planFor('people/hal-example');
    await applyAutoLinks(engine, { ...(await planAutoLinks(engine)), links: [], collapses: [hal!] });
    expect(read(`${hal!.retired}.md`)).toContain('merged_into: people/hal-example');
    const off = await h.json(['auto', '--off', 'C7']);
    expect(off.removed).toEqual([hal!.collapse]);
    for (const path of ['people/hal-example.md', 'people/hal-example-2.md']) expect(read(path)).toBe(extra[path]!);
    expect(git(root, 'status', '--porcelain')).toBe('');
    await h.dedupe(['auto', '--on', 'C7']);
  });

  test('in git, a file with edits not committed yet is left alone, so a collapse commit never carries them', async () => {
    const [hal] = await planFor('people/hal-example');
    const path = `${hal!.retired}.md`;
    const draft = `${read(path)}A draft line.\n`;
    writeFileSync(join(root, path), draft);
    const out = await applyAutoLinks(engine, { ...(await planAutoLinks(engine)), links: [], collapses: [hal!] });
    expect(out.collapses).toEqual([expect.objectContaining({ status: 'skipped', reason: 'uncommitted_changes', store: 'git' })]);
    expect(read(path)).toBe(draft);
    git(root, 'checkout', '--', path);
  });

  test('in git, a reject or a distinct_from committed after the plan is read under the lock and never written over', async () => {
    const [hal] = await planFor('people/hal-example');
    const plan = { ...(await planAutoLinks(engine)), links: [], collapses: [hal!] };
    const members = [{ source_id: 'default', slug: hal!.retired }, { source_id: 'default', slug: hal!.canonical }];
    await recordDecisions(engine, [{ verdict: 'different', members, group_id: null, entity_id: null, canonical: null, decided_by: 'owner' }], 'test: reject the pair');
    expect((await applyAutoLinks(engine, plan)).collapses).toEqual([expect.objectContaining({ status: 'skipped', reason: 'changed', store: 'git' })]);
    await h.dedupe(['undo', hal!.collapse]);
    const path = `${hal!.retired}.md`;
    const edited = read(path).replace('\n---\n', `\ndistinct_from: [${hal!.canonical}]\n---\n`);
    writeFileSync(join(root, path), edited);
    git(root, 'commit', '-qam', 'kept apart by hand');
    expect((await applyAutoLinks(engine, plan)).collapses).toEqual([expect.objectContaining({ status: 'skipped', reason: 'changed', store: 'git' })]);
    expect(read(path)).toBe(edited);
  });
});

for (const backend of testBackends()) describe(`db-only and non-git source file immutability (GST-4595) (${backend})`, () => {
  let home: string;
  let engine: BrainEngine;
  let template: Awaited<ReturnType<typeof persistencePostgresTemplate>> | undefined;
  let clone: { close: () => Promise<void> } | undefined;
  let plainDir: string;
  let parentRepoDir: string;
  let nestedDir: string;
  const pageA = '---\ntype: person\ntitle: Clara Example\nemail: clara@acme-example.invalid\n---\nClara Example is a contact.\n';
  const pageB = '---\ntype: person\ntitle: Clara Example\nemail: clara@acme-example.invalid\n---\nMet Clara Example again at the offsite.\n';

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-dedupe-dbonly-'));
    if (backend === 'postgres') {
      template = await persistencePostgresTemplate(requirePostgresTestDatabase());
      const c = await template.clone();
      engine = c.engine; clone = c;
      await hasPendingMigrations(engine);
    } else {
      engine = await connectTemplateBrain(join(home, 'database'));
    }
    // Keep persistence_brain enabled (the real default for gbrain init --db-only).
    const [def] = await engine.executeRaw<{ incarnation: number }>("SELECT incarnation FROM sources WHERE id = 'default'");
    const inc = def?.incarnation ?? 1;
    await engine.setConfig(`shared_skills.content.v1.default.${inc}`, JSON.stringify({
      version: 1, brain_id: 'test-dbonly-brain', source_id: 'default', source_incarnation: inc,
      repository_kind: 'db_only', root_path: null, created_at: '2026-11-30T00:00:00.000Z',
    }));

    plainDir = join(home, 'plain-work');
    mkdirSync(join(plainDir, 'people'), { recursive: true });
    writeFileSync(join(plainDir, 'people/clara-example.md'), pageA);
    writeFileSync(join(plainDir, 'people/clara-example-2.md'), pageB);
    await engine.executeRaw('INSERT INTO sources(id, name, local_path) VALUES($1, $1, $2) ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path', ['work', plainDir]);
    await importFromFile(engine, join(plainDir, 'people/clara-example.md'), 'people/clara-example.md', { sourceId: 'work', noEmbed: true });
    await importFromFile(engine, join(plainDir, 'people/clara-example-2.md'), 'people/clara-example-2.md', { sourceId: 'work', noEmbed: true });

    // A non-git folder sitting inside an unrelated parent git repo on a --db-only brain.
    parentRepoDir = join(home, 'parent-repo');
    nestedDir = join(parentRepoDir, 'imported-notes');
    mkdirSync(join(nestedDir, 'people'), { recursive: true });
    git(parentRepoDir, 'init', '-q', '-b', 'main');
    git(parentRepoDir, 'config', 'user.email', 'test@example.invalid');
    git(parentRepoDir, 'config', 'user.name', 'Test');
    writeFileSync(join(nestedDir, 'people/theo-example.md'), '---\ntype: person\ntitle: Theo Example\nemail: theo@acme-example.invalid\n---\nTheo notes.\n');
    writeFileSync(join(nestedDir, 'people/theo-example-2.md'), '---\ntype: person\ntitle: Theo Example\nemail: theo@acme-example.invalid\n---\nTheo notes 2.\n');
    git(parentRepoDir, 'add', '-A');
    git(parentRepoDir, 'commit', '-qm', 'parent repo seed');
    await engine.executeRaw('INSERT INTO sources(id, name, local_path) VALUES($1, $1, $2) ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path', ['nested', nestedDir]);
    await importFromFile(engine, join(nestedDir, 'people/theo-example.md'), 'people/theo-example.md', { sourceId: 'nested', noEmbed: true });
    await importFromFile(engine, join(nestedDir, 'people/theo-example-2.md'), 'people/theo-example-2.md', { sourceId: 'nested', noEmbed: true });
  }, 120_000);

  afterAll(async () => {
    if (backend === 'postgres') { await clone?.close(); await template?.dispose(); } else await engine.disconnect();
    rmSync(home, { recursive: true, force: true });
  });

  const h = harness(() => engine);

  test('C7 collapse and undo on a --db-only brain update only the database, never rewriting disk files or auto-claiming worktrees', async () => {
    const beforeA = readFileSync(join(plainDir, 'people/clara-example.md'), 'utf8');
    const beforeB = readFileSync(join(plainDir, 'people/clara-example-2.md'), 'utf8');
    const beforeTheoA = readFileSync(join(nestedDir, 'people/theo-example.md'), 'utf8');
    const beforeTheoB = readFileSync(join(nestedDir, 'people/theo-example-2.md'), 'utf8');
    const parentCommitsBefore = Number(git(parentRepoDir, 'rev-list', '--count', 'HEAD'));

    const plan = await h.json(['auto']);
    const workPlan = plan.collapses.find((c: any) => c.source_id === 'work');
    const nestedPlan = plan.collapses.find((c: any) => c.source_id === 'nested');
    expect(workPlan).toMatchObject({ store: 'database' });
    expect(nestedPlan).toMatchObject({ store: 'database' });

    const applied = await h.json(['auto', '--apply']);
    expect(applied.collapsed).toContainEqual(expect.objectContaining({ collapse: workPlan.collapse, status: 'collapsed', store: 'database' }));
    expect(applied.collapsed).toContainEqual(expect.objectContaining({ collapse: nestedPlan.collapse, status: 'collapsed', store: 'database' }));

    // Database reflects merged_into on retired pages.
    expect((await h.fm(workPlan.retired, 'work')).merged_into).toBe(workPlan.canonical);
    expect((await h.fm(nestedPlan.retired, 'nested')).merged_into).toBe(nestedPlan.canonical);

    // Zero Markdown mutations on disk, zero parent-repo commits, and zero auto-claimed worktrees/bindings.
    expect(readFileSync(join(plainDir, 'people/clara-example.md'), 'utf8')).toBe(beforeA);
    expect(readFileSync(join(plainDir, 'people/clara-example-2.md'), 'utf8')).toBe(beforeB);
    expect(readFileSync(join(nestedDir, 'people/theo-example.md'), 'utf8')).toBe(beforeTheoA);
    expect(readFileSync(join(nestedDir, 'people/theo-example-2.md'), 'utf8')).toBe(beforeTheoB);
    expect(Number(git(parentRepoDir, 'rev-list', '--count', 'HEAD'))).toBe(parentCommitsBefore);
    expect(await engine.executeRaw('SELECT source_id FROM persistence_source_bindings')).toEqual([]);
    expect(await engine.executeRaw('SELECT id FROM persistence_worktrees')).toEqual([]);

    // Undo also stays database-only and leaves disk files untouched.
    const undone = await h.json(['undo', workPlan.collapse]);
    expect(undone.collapses).toEqual([expect.objectContaining({ collapse: workPlan.collapse, status: 'undone', store: 'database' })]);
    expect(await h.fm(workPlan.retired, 'work')).not.toHaveProperty('merged_into');
    expect(readFileSync(join(plainDir, 'people/clara-example.md'), 'utf8')).toBe(beforeA);
    expect(readFileSync(join(plainDir, 'people/clara-example-2.md'), 'utf8')).toBe(beforeB);
    expect(await engine.executeRaw('SELECT source_id FROM persistence_source_bindings')).toEqual([]);
  });

  test('sync.write_through=false keeps C7 collapse in the database even when the source is a git repository', async () => {
    const gitSrc = join(home, 'wt-off-repo');
    mkdirSync(join(gitSrc, 'people'), { recursive: true });
    git(gitSrc, 'init', '-q', '-b', 'main');
    git(gitSrc, 'config', 'user.email', 'test@example.invalid');
    git(gitSrc, 'config', 'user.name', 'Test');
    const aText = '---\ntype: person\ntitle: Nora Example\nemail: nora@acme-example.invalid\n---\nNora notes.\n';
    const bText = '---\ntype: person\ntitle: Nora Example\nemail: nora@acme-example.invalid\n---\nNora notes 2.\n';
    writeFileSync(join(gitSrc, 'people/nora-example.md'), aText);
    writeFileSync(join(gitSrc, 'people/nora-example-2.md'), bText);
    git(gitSrc, 'add', '-A');
    git(gitSrc, 'commit', '-qm', 'seed');
    const commitsBefore = Number(git(gitSrc, 'rev-list', '--count', 'HEAD'));
    await engine.executeRaw('INSERT INTO sources(id, name, local_path) VALUES($1, $1, $2) ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path', ['wt-off', gitSrc]);
    await importFromFile(engine, join(gitSrc, 'people/nora-example.md'), 'people/nora-example.md', { sourceId: 'wt-off', noEmbed: true });
    await importFromFile(engine, join(gitSrc, 'people/nora-example-2.md'), 'people/nora-example-2.md', { sourceId: 'wt-off', noEmbed: true });
    await engine.setConfig('sync.write_through', 'false');
    let dbCollapseId = '';
    try {
      const plan = await h.json(['auto', '--source', 'wt-off']);
      expect(plan.collapses).toHaveLength(1);
      expect(plan.collapses[0]).toMatchObject({ source_id: 'wt-off', store: 'database' });
      dbCollapseId = plan.collapses[0].collapse;
      const applied = await h.json(['auto', '--source', 'wt-off', '--apply']);
      expect(applied.collapsed).toEqual([expect.objectContaining({ status: 'collapsed', store: 'database' })]);
      expect(readFileSync(join(gitSrc, 'people/nora-example.md'), 'utf8')).toBe(aText);
      expect(readFileSync(join(gitSrc, 'people/nora-example-2.md'), 'utf8')).toBe(bText);
      expect(Number(git(gitSrc, 'rev-list', '--count', 'HEAD'))).toBe(commitsBefore);
      expect((await h.fm(plan.collapses[0].retired, 'wt-off')).dedupe_collapse).toMatchObject({ class: 'C7', store: 'database' });
    } finally {
      await engine.setConfig('sync.write_through', 'true');
    }

    // Re-enabling write-through and undoing a DB-only collapse must cleanly undo in DB without failing on untouched git files.
    const undoneDb = await h.json(['undo', dbCollapseId]);
    expect(undoneDb.collapses).toEqual([expect.objectContaining({ collapse: dbCollapseId, status: 'undone', store: 'database' })]);
    expect(readFileSync(join(gitSrc, 'people/nora-example.md'), 'utf8')).toBe(aText);
    expect(readFileSync(join(gitSrc, 'people/nora-example-2.md'), 'utf8')).toBe(bText);
    expect(Number(git(gitSrc, 'rev-list', '--count', 'HEAD'))).toBe(commitsBefore);

    // Reverse transition: collapse in git (write-through ON), then turn write-through OFF, then undo:
    // must refuse rather than falsely reporting undone while leaving merged_into committed in git.
    const gitPlan = await h.json(['auto', '--source', 'wt-off']);
    expect(gitPlan.collapses[0]).toMatchObject({ source_id: 'wt-off', store: 'git' });
    const gitApplied = await h.json(['auto', '--source', 'wt-off', '--apply']);
    expect(gitApplied.collapsed).toEqual([expect.objectContaining({ status: 'collapsed', store: 'git' })]);
    const gitCollapseId = gitPlan.collapses[0].collapse;
    await engine.setConfig('sync.write_through', 'false');
    try {
      const refused = await h.json(['undo', gitCollapseId]);
      expect(refused.collapses).toEqual([expect.objectContaining({ collapse: gitCollapseId, status: 'skipped', reason: 'read_only_source', store: 'git' })]);
      expect((await h.fm(gitPlan.collapses[0].retired, 'wt-off')).merged_into).toBe(gitPlan.collapses[0].canonical);
    } finally {
      await engine.setConfig('sync.write_through', 'true');
    }
    const undoneGit = await h.json(['undo', gitCollapseId]);
    expect(undoneGit.collapses).toEqual([expect.objectContaining({ collapse: gitCollapseId, status: 'undone', store: 'git' })]);
    expect(readFileSync(join(gitSrc, 'people/nora-example.md'), 'utf8')).toBe(aText);
    expect(readFileSync(join(gitSrc, 'people/nora-example-2.md'), 'utf8')).toBe(bText);
  });

  test('remote-host canonical binding is never bypassed into database-only, bound plain folders still write through, and content_directory inside an enclosing parent repo stays database-only even without a default db_only receipt', async () => {
    // 1. Remote-host canonical git binding (owned by another host) must refuse as read_only_source.
    const remoteSrcId = 'remote-owned';
    const remoteGitDir = join(home, 'remote-owned-repo');
    mkdirSync(join(remoteGitDir, 'people'), { recursive: true });
    git(remoteGitDir, 'init', '-q', '-b', 'main');
    git(remoteGitDir, 'config', 'user.email', 'test@example.invalid');
    git(remoteGitDir, 'config', 'user.name', 'Test');
    writeFileSync(join(remoteGitDir, 'people/leo-example.md'), '---\ntype: person\ntitle: Leo Example\nemail: leo@acme-example.invalid\n---\nLeo 1.\n');
    writeFileSync(join(remoteGitDir, 'people/leo-example-2.md'), '---\ntype: person\ntitle: Leo Example\nemail: leo@acme-example.invalid\n---\nLeo 2.\n');
    git(remoteGitDir, 'add', '-A');
    git(remoteGitDir, 'commit', '-qm', 'seed');
    await engine.executeRaw('INSERT INTO sources(id, name, local_path) VALUES($1, $1, $2) ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path', [remoteSrcId, remoteGitDir]);
    await importFromFile(engine, join(remoteGitDir, 'people/leo-example.md'), 'people/leo-example.md', { sourceId: remoteSrcId, noEmbed: true });
    await importFromFile(engine, join(remoteGitDir, 'people/leo-example-2.md'), 'people/leo-example-2.md', { sourceId: remoteSrcId, noEmbed: true });
    const remoteBinding = await claimWorktree(engine, remoteSrcId, remoteGitDir);
    await engine.executeRaw('UPDATE persistence_worktrees SET owner_host_id = $1 WHERE id = $2', ['00000000-0000-4000-8000-000000000099', remoteBinding.worktree_id]);
    const remotePlan = await h.json(['auto', '--source', remoteSrcId]);
    expect(remotePlan.collapses).toHaveLength(0);
    const directRefusal = await applyCollapse(engine, {
      collapse: decisionId([{ source_id: remoteSrcId, slug: 'people/leo-example' }, { source_id: remoteSrcId, slug: 'people/leo-example-2' }]),
      pair: 'pair/remote', class: 'C7', source_id: remoteSrcId, canonical: 'people/leo-example', retired: 'people/leo-example-2', aliases: [], store: 'git',
    });
    expect(directRefusal).toMatchObject({ status: 'skipped', reason: 'read_only_source' });
    expect(await h.fm('people/leo-example-2', remoteSrcId)).not.toHaveProperty('merged_into');

    // 1b. Bound managed plain folder (canonical_git = false) with write-through ON writes through to disk so sync avoids file_drift.
    const boundPlainId = 'bound-plain';
    const boundPlainDir = join(home, 'bound-plain-dir');
    mkdirSync(join(boundPlainDir, 'people'), { recursive: true });
    const bp1 = '---\ntype: person\ntitle: Vera Example\nemail: vera@acme-example.invalid\n---\nVera 1.\n';
    const bp2 = '---\ntype: person\ntitle: Vera Example\nemail: vera@acme-example.invalid\n---\nVera 2.\n';
    writeFileSync(join(boundPlainDir, 'people/vera-example.md'), bp1);
    writeFileSync(join(boundPlainDir, 'people/vera-example-2.md'), bp2);
    await engine.executeRaw('INSERT INTO sources(id, name, local_path) VALUES($1, $1, $2) ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path', [boundPlainId, boundPlainDir]);
    await importFromFile(engine, join(boundPlainDir, 'people/vera-example.md'), 'people/vera-example.md', { sourceId: boundPlainId, noEmbed: true });
    await importFromFile(engine, join(boundPlainDir, 'people/vera-example-2.md'), 'people/vera-example-2.md', { sourceId: boundPlainId, noEmbed: true });
    await claimWorktree(engine, boundPlainId, boundPlainDir);
    const bpPlan = await h.json(['auto', '--source', boundPlainId]);
    expect(bpPlan.collapses).toHaveLength(1);
    const bpApplied = await h.json(['auto', '--source', boundPlainId, '--apply']);
    expect(bpApplied.collapsed).toEqual([expect.objectContaining({ status: 'collapsed', store: 'database' })]);
    expect(readFileSync(join(boundPlainDir, bpPlan.collapses[0].retired + '.md'), 'utf8')).toContain('merged_into: ' + bpPlan.collapses[0].canonical);

    // Turning write-through OFF after a file-backed bound-plain collapse must refuse DB-only undo rather than leaving merged_into on disk (p2/outside-voice#3).
    const bpCollapseId = bpPlan.collapses[0].collapse;
    await engine.setConfig('sync.write_through', 'false');
    try {
      const refusedPlain = await h.json(['undo', bpCollapseId]);
      expect(refusedPlain.collapses).toEqual([expect.objectContaining({ collapse: bpCollapseId, status: 'skipped', reason: 'read_only_source', store: 'database' })]);
      expect((await h.fm(bpPlan.collapses[0].retired, boundPlainId)).merged_into).toBe(bpPlan.collapses[0].canonical);
    } finally {
      await engine.setConfig('sync.write_through', 'true');
    }
    const undonePlain = await h.json(['undo', bpCollapseId]);
    expect(undonePlain.collapses).toEqual([expect.objectContaining({ collapse: bpCollapseId, status: 'undone', store: 'database' })]);
    expect(readFileSync(join(boundPlainDir, bpPlan.collapses[0].retired + '.md'), 'utf8')).not.toContain('merged_into:');

    // 1c. Remote-owned noncanonical (plain folder) binding must stay read-only even when sync.write_through=false (p2/outside-voice#4).
    const remotePlainId = 'remote-plain';
    const remotePlainDir = join(home, 'remote-plain-dir');
    mkdirSync(join(remotePlainDir, 'people'), { recursive: true });
    writeFileSync(join(remotePlainDir, 'people/kai-example.md'), '---\ntype: person\ntitle: Kai Example\nemail: kai@acme-example.invalid\n---\nKai 1.\n');
    writeFileSync(join(remotePlainDir, 'people/kai-example-2.md'), '---\ntype: person\ntitle: Kai Example\nemail: kai@acme-example.invalid\n---\nKai 2.\n');
    await engine.executeRaw('INSERT INTO sources(id, name, local_path) VALUES($1, $1, $2) ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path', [remotePlainId, remotePlainDir]);
    await importFromFile(engine, join(remotePlainDir, 'people/kai-example.md'), 'people/kai-example.md', { sourceId: remotePlainId, noEmbed: true });
    await importFromFile(engine, join(remotePlainDir, 'people/kai-example-2.md'), 'people/kai-example-2.md', { sourceId: remotePlainId, noEmbed: true });
    const remotePlainBinding = await claimWorktree(engine, remotePlainId, remotePlainDir);
    await engine.executeRaw('UPDATE persistence_worktrees SET owner_host_id = $1 WHERE id = $2', ['00000000-0000-4000-8000-000000000098', remotePlainBinding.worktree_id]);
    await engine.setConfig('sync.write_through', 'false');
    try {
      const rpPlan = await h.json(['auto', '--source', remotePlainId]);
      expect(rpPlan.collapses).toHaveLength(0);
      const rpRefusal = await applyCollapse(engine, {
        collapse: decisionId([{ source_id: remotePlainId, slug: 'people/kai-example' }, { source_id: remotePlainId, slug: 'people/kai-example-2' }]),
        pair: 'pair/remote-plain', class: 'C7', source_id: remotePlainId, canonical: 'people/kai-example', retired: 'people/kai-example-2', aliases: [], store: 'database',
      });
      expect(rpRefusal).toMatchObject({ status: 'skipped', reason: 'read_only_source' });
      expect(await h.fm('people/kai-example-2', remotePlainId)).not.toHaveProperty('merged_into');
    } finally {
      await engine.setConfig('sync.write_through', 'true');
    }

    // 2. Normal (non-db_only default) source whose content_directory receipt sits inside an enclosing parent git repo.
    const defInc = await engine.readSourceIncarnation('default');
    const defKey = contentSetupKey('default', defInc!.incarnation);
    const savedDefReceipt = await engine.getConfig(defKey);
    await engine.setConfig(defKey, JSON.stringify({ repository_kind: 'git_repo' }));
    try {
      const subDir = join(parentRepoDir, 'content-dir-sub');
      mkdirSync(join(subDir, 'people'), { recursive: true });
      const p1 = '---\ntype: person\ntitle: Owen Example\nemail: owen@acme-example.invalid\n---\nOwen 1.\n';
      const p2 = '---\ntype: person\ntitle: Owen Example\nemail: owen@acme-example.invalid\n---\nOwen 2.\n';
      writeFileSync(join(subDir, 'people/owen-example.md'), p1);
      writeFileSync(join(subDir, 'people/owen-example-2.md'), p2);
      git(parentRepoDir, 'add', 'content-dir-sub');
      git(parentRepoDir, 'commit', '-qm', 'add content-dir-sub');
      const commitsBefore = Number(git(parentRepoDir, 'rev-list', '--count', 'HEAD'));

      const cdId = 'plain-in-parent';
      await engine.executeRaw('INSERT INTO sources(id, name, local_path) VALUES($1, $1, $2) ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path', [cdId, subDir]);
      const cdInc = await engine.readSourceIncarnation(cdId);
      await engine.setConfig(contentSetupKey(cdId, cdInc!.incarnation), JSON.stringify({ repository_kind: 'content_directory' }));
      await importFromFile(engine, join(subDir, 'people/owen-example.md'), 'people/owen-example.md', { sourceId: cdId, noEmbed: true });
      await importFromFile(engine, join(subDir, 'people/owen-example-2.md'), 'people/owen-example-2.md', { sourceId: cdId, noEmbed: true });

      const cdPlan = await h.json(['auto', '--source', cdId]);
      expect(cdPlan.collapses).toHaveLength(1);
      expect(cdPlan.collapses[0]).toMatchObject({ source_id: cdId, store: 'database' });
      const cdApplied = await h.json(['auto', '--source', cdId, '--apply']);
      expect(cdApplied.collapsed).toEqual([expect.objectContaining({ status: 'collapsed', store: 'database' })]);
      expect(readFileSync(join(subDir, 'people/owen-example.md'), 'utf8')).toBe(p1);
      expect(readFileSync(join(subDir, 'people/owen-example-2.md'), 'utf8')).toBe(p2);
      expect(Number(git(parentRepoDir, 'rev-list', '--count', 'HEAD'))).toBe(commitsBefore);
    } finally {
      if (savedDefReceipt !== null) await engine.setConfig(defKey, savedDefReceipt);
    }
  });

  test('Pass 3 persistence guards: relative local_path, unmounted git volume, storage.db_only prefix undo, and legacy DB collapse after git attach', async () => {
    // 1. Legacy unbound source with relative local_path="." must NOT treat process cwd as an owned git checkout (p3/outside-voice#1).
    const relSrcId = 'rel-dot';
    await engine.executeRaw('INSERT INTO sources(id, name, local_path) VALUES($1, $1, $2) ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path', [relSrcId, '.']);
    await engine.putPage('people/rel-a', { title: 'Rel Example', type: 'person', frontmatter: { email: 'rel@acme-example.invalid' }, compiled_truth: 'One.' }, { sourceId: relSrcId });
    await engine.putPage('people/rel-b', { title: 'Rel Example', type: 'person', frontmatter: { email: 'rel@acme-example.invalid' }, compiled_truth: 'Two.' }, { sourceId: relSrcId });
    const relPlan = await h.json(['auto', '--source', relSrcId]);
    expect(relPlan.collapses).toHaveLength(0);
    const relDirect = await applyCollapse(engine, {
      collapse: decisionId([{ source_id: relSrcId, slug: 'people/rel-a' }, { source_id: relSrcId, slug: 'people/rel-b' }]),
      pair: 'pair/rel', class: 'C7', source_id: relSrcId, canonical: 'people/rel-a', retired: 'people/rel-b', aliases: [], store: 'database',
    });
    expect(relDirect).toMatchObject({ status: 'skipped', reason: 'read_only_source' });

    // 2. Unbound source whose configured absolute local_path is unmounted must refuse rather than fall through to no_repo_configured (p3/outside-voice#2).
    const unmountedSrcId = 'unmounted-git';
    const missingAbsPath = join(home, 'never-mounted-volume', 'brain');
    await engine.executeRaw('INSERT INTO sources(id, name, local_path) VALUES($1, $1, $2) ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path', [unmountedSrcId, missingAbsPath]);
    await engine.putPage('people/unm-a', { title: 'Unm Example', type: 'person', frontmatter: { email: 'unm@acme-example.invalid' }, compiled_truth: 'One.' }, { sourceId: unmountedSrcId });
    await engine.putPage('people/unm-b', { title: 'Unm Example', type: 'person', frontmatter: { email: 'unm@acme-example.invalid' }, compiled_truth: 'Two.' }, { sourceId: unmountedSrcId });
    const unmPlan = await h.json(['auto', '--source', unmountedSrcId]);
    expect(unmPlan.collapses).toHaveLength(0);
    const unmDirect = await applyCollapse(engine, {
      collapse: decisionId([{ source_id: unmountedSrcId, slug: 'people/unm-a' }, { source_id: unmountedSrcId, slug: 'people/unm-b' }]),
      pair: 'pair/unm', class: 'C7', source_id: unmountedSrcId, canonical: 'people/unm-a', retired: 'people/unm-b', aliases: [], store: 'database',
    });
    expect(unmDirect).toMatchObject({ status: 'skipped', reason: 'read_only_source' });
    expect(await h.fm('people/unm-b', unmountedSrcId)).not.toHaveProperty('merged_into');

    // 3. Bound plain folder with a storage.db_only prefix must record file_written=false so undo succeeds after write-through is turned off (p3/outside-voice#7).
    const dbPrefixSrcId = 'bound-plain-db-prefix';
    const dbPrefixDir = join(home, 'bound-plain-db-prefix-dir');
    mkdirSync(join(dbPrefixDir, 'people'), { recursive: true });
    writeFileSync(join(dbPrefixDir, 'gbrain.yml'), 'storage:\n  db_only:\n    - people/\n');
    await engine.executeRaw('INSERT INTO sources(id, name, local_path) VALUES($1, $1, $2) ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path', [dbPrefixSrcId, dbPrefixDir]);
    await claimWorktree(engine, dbPrefixSrcId, dbPrefixDir);
    await engine.putPage('people/pref-a', { title: 'Pref Example', type: 'person', frontmatter: { email: 'pref@acme-example.invalid' }, compiled_truth: 'One.' }, { sourceId: dbPrefixSrcId });
    await engine.putPage('people/pref-b', { title: 'Pref Example', type: 'person', frontmatter: { email: 'pref@acme-example.invalid' }, compiled_truth: 'Two.' }, { sourceId: dbPrefixSrcId });
    const prefPlan = await h.json(['auto', '--source', dbPrefixSrcId]);
    expect(prefPlan.collapses).toHaveLength(1);
    const prefApplied = await h.json(['auto', '--source', dbPrefixSrcId, '--apply']);
    expect(prefApplied.collapsed).toEqual([expect.objectContaining({ status: 'collapsed', store: 'database' })]);
    expect(existsSync(join(dbPrefixDir, 'people/pref-b.md'))).toBe(false);
    await engine.setConfig('sync.write_through', 'false');
    try {
      const prefUndone = await h.json(['undo', prefPlan.collapses[0].collapse]);
      expect(prefUndone.collapses).toEqual([expect.objectContaining({ collapse: prefPlan.collapses[0].collapse, status: 'undone', store: 'database' })]);
      expect(await h.fm(prefPlan.collapses[0].retired, dbPrefixSrcId)).not.toHaveProperty('merged_into');
    } finally {
      await engine.setConfig('sync.write_through', 'true');
    }

    // 4. Legacy untagged DB collapse (no store field in dedupe_collapse) can still undo cleanly after the source later gains a git checkout (p3/outside-voice#8).
    const legSrcId = 'legacy-later-git';
    const legGitDir = join(home, 'legacy-later-git-repo');
    mkdirSync(join(legGitDir, 'people'), { recursive: true });
    git(legGitDir, 'init', '-q', '-b', 'main');
    git(legGitDir, 'config', 'user.email', 'test@example.invalid');
    git(legGitDir, 'config', 'user.name', 'Test');
    writeFileSync(join(legGitDir, 'people/leg-a.md'), '---\ntype: person\ntitle: Legacy Example\nemail: leg@acme-example.invalid\n---\nOne.\n');
    writeFileSync(join(legGitDir, 'people/leg-b.md'), '---\ntype: person\ntitle: Legacy Example\nemail: leg@acme-example.invalid\n---\nTwo.\n');
    git(legGitDir, 'add', '-A');
    git(legGitDir, 'commit', '-qm', 'seed');
    await engine.executeRaw('INSERT INTO sources(id, name, local_path) VALUES($1, $1, $2) ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path', [legSrcId, legGitDir]);
    await engine.putPage('people/leg-a', {
      title: 'Legacy Example', type: 'person',
      frontmatter: { email: 'leg@acme-example.invalid', aliases: ['Legacy Alias'] },
      compiled_truth: 'One.',
    }, { sourceId: legSrcId });
    await engine.putPage('people/leg-b', {
      title: 'Legacy Example', type: 'person',
      frontmatter: {
        email: 'leg@acme-example.invalid',
        merged_into: 'people/leg-a',
        dedupe_collapse: { class: 'C7', at: '2026-10-01T00:00:00.000Z', aliases: ['Legacy Alias'] },
      },
      compiled_truth: 'Two.',
    }, { sourceId: legSrcId });
    const legCollapseId = decisionId([{ source_id: legSrcId, slug: 'people/leg-a' }, { source_id: legSrcId, slug: 'people/leg-b' }]);
    const legUndone = await h.json(['undo', legCollapseId]);
    expect(legUndone.collapses).toEqual([expect.objectContaining({ collapse: legCollapseId, status: 'undone', store: 'database' })]);
    expect(await h.fm('people/leg-b', legSrcId)).not.toHaveProperty('merged_into');
    expect(readFileSync(join(legGitDir, 'people/leg-b.md'), 'utf8')).not.toContain('merged_into:');
  });
});
