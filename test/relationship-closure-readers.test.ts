/**
 * A closed relationship writes a line on the subject's page. On a page others read, that line rests only on pages they
 * read too: neither the nightly step nor accepting an earlier proposal names a page they don't get.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { runPhaseEdgeContradictions, applyEdgeProposal } from '../src/core/cycle/edge-contradictions.ts';
import { carryRenameIdentity } from '../src/commands/sync/renames.ts';
import { withLocalScope } from '../src/core/engine-scope.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { operations } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

setDefaultTimeout(60_000);
const quiet = { info() {}, warn() {}, error() {} };
const PERSON = 'people/alice-example', OLD = 'companies/acme-example', NEW = 'companies/widget-co';
const conflict = async () => [{ a: 1, b: 2, conflict: true, confidence: 0.9 }];

for (const kind of testBackends()) describe(`closed relationships and readers (${kind})`, () => {
  let engine: BrainEngine, close: () => Promise<void>;
  beforeAll(async () => {
    if (kind === 'postgres') { const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!); engine = pg.engine; close = pg.close; }
    else { const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engine = lite; close = () => lite.disconnect(); }
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  }, 120_000);
  afterAll(async () => { await close(); });
  beforeEach(async () => { await engine.executeRaw('DELETE FROM access_policy_state'); await engine.executeRaw('DELETE FROM link_edge_proposals'); await engine.executeRaw('DELETE FROM pages'); });

  const save = async (slug: string, header: string, body: string) => {
    const now = await engine.readPageSnapshot(slug, { sourceId: 'default' });
    await operations.find(o => o.name === 'put_page')!.handler({ engine, config: { engine: engine.kind }, logger: quiet, dryRun: false, remote: false, sourceId: 'default' } as never,
      { slug, ...(now ? { expected_revision: now.revision } : {}), content: `---\n${header}\n---\n\n${body}` });
  };
  const company = (slug: string, since: string, mark = '') => save(slug, `type: company\ntitle: ${slug.split('/')[1]}\nkey_people:\n  - name: ${PERSON}\n    since: ${since}${mark && `\n${mark}`}`, 'A company.');
  const seed = async (opts: { newMark?: string; oldMark?: string; personMark?: string } = {}) => {
    await save(PERSON, `type: person\ntitle: Alice${opts.personMark ? `\n${opts.personMark}` : ''}`, 'Alice.');
    await company(OLD, '2019-02-01', opts.oldMark);
    await company(NEW, '2024-05-01', opts.newMark);
  };
  const run = async (mode: 'apply' | 'propose') => {
    await engine.setConfig('dream.edge_contradictions.mode', mode);
    return (await runPhaseEdgeContradictions(engine, { judge: conflict, assumeChatAvailable: true })).totals ?? {};
  };
  const timeline = async () => (await engine.getPage(PERSON, { sourceId: 'default' }))?.timeline ?? '';
  const remote = async (op: string) => JSON.stringify(await dispatchToolCall(engine, op, { slug: PERSON }, { remote: true, transport: 'http', sourceId: 'default' } as never));

  test('open pages: the older relationship is closed on the person page', async () => {
    await seed();
    expect(await run('apply')).toMatchObject({ applied: 1 });
    expect(await timeline()).toContain(`Ended works_at [[${OLD}]] (superseded by works_at ${NEW})`);
  });

  for (const mark of ['visibility: private', 'access: private']) for (const which of ['newMark', 'oldMark'] as const) {
    test(`${which === 'newMark' ? 'the newer' : 'the older'} company page has ${mark}: nothing is judged, proposed or written`, async () => {
      await seed({ [which]: mark });
      expect(await run('apply')).toMatchObject({ subjects: 0 });
      expect(await engine.executeRaw('SELECT 1 FROM link_edge_proposals')).toEqual([]);
      expect(await timeline()).toBe('');
      for (const op of ['get_page', 'get_timeline', 'get_links']) expect(await remote(op)).not.toContain(which === 'newMark' ? NEW : OLD);
    });

    test(`${which === 'newMark' ? 'the newer' : 'the older'} company page gets ${mark} after the proposal: accepting it writes nothing`, async () => {
      await seed();
      expect(await run('propose')).toMatchObject({ proposed: 1, applied: 0 });
      const [proposal] = await engine.executeRaw<{ id: number }>('SELECT id FROM link_edge_proposals');
      await company(which === 'newMark' ? NEW : OLD, which === 'newMark' ? '2024-05-01' : '2019-02-01', mark);
      expect(await applyEdgeProposal(engine, Number(proposal!.id))).toMatchObject({ status: 'stale' });
      expect(await timeline()).toBe('');
    });
  }

  test('a private note dates a relationship between open pages: the date is not used on the open page', async () => {
    await seed();
    await save('companies/holding-example', `type: company\ntitle: Holding\nvisibility: private`, 'A company.');
    const [ids] = await engine.executeRaw<{ person: number; widget: number; note: number }>(
      `SELECT (SELECT id FROM pages WHERE slug=$1) AS person, (SELECT id FROM pages WHERE slug=$2) AS widget, (SELECT id FROM pages WHERE slug='companies/holding-example') AS note`, [PERSON, NEW]);
    await engine.executeRaw(`UPDATE link_transitions SET origin_page_id=$1 WHERE to_page_id=$2`, [ids!.note, ids!.widget]);
    const { refreshRelationships } = await import('../src/core/link-relationships.ts');
    await refreshRelationships(engine as never, [{ from_page_id: Number(ids!.person), to_page_id: Number(ids!.widget), link_type: 'works_at' }]);
    expect(await run('apply')).toMatchObject({ applied: 0, undated_unresolved: 1 });
    expect(await timeline()).toBe('');
  });

  const folderRule = async (slug: string) => {
    await engine.executeRaw(`INSERT INTO access_policy_state(source_id) VALUES('default')`);
    await engine.executeRaw(`INSERT INTO access_rules(source_id,rule_id,prefix,readable_by,revision) VALUES('default','rule-example',$1,ARRAY['member:bob-example'],1)`, [slug]);
    await engine.executeRaw('UPDATE pages SET folder_rule_ids=NULL WHERE slug=$1', [slug]);
    expect(await engine.executeRaw('SELECT folder_rule_ids FROM pages WHERE slug=$1', [slug])).toEqual([{ folder_rule_ids: ['default:rule-example'] }]);
  };
  const markPrivate = (slug: string) => engine.executeRaw(`UPDATE pages SET frontmatter=frontmatter || '{"visibility":"private"}'::jsonb WHERE slug=$1`, [slug]);
  const nothingWritten = async () => {
    expect(await engine.executeRaw(`SELECT 1 FROM link_edge_proposals WHERE status IN ('proposed', 'applied')`)).toEqual([]);
    expect(await timeline()).toBe('');
  };

  for (const [name, personMark] of [['names its readers', 'readable_by: [member:bob-example]'], ['is open to agents that read "access"', 'visibility: world\naccess: private']] as const) {
    test(`the person page ${name}: a private company page is not named on it`, async () => {
      await seed({ personMark, newMark: 'visibility: private' });
      await run('apply');
      await nothingWritten();
    });
  }

  test('the person page is under a folder rule: a private company page is not named on it', async () => {
    await seed({ newMark: 'visibility: private' });
    await folderRule(PERSON);
    await run('apply');
    await nothingWritten();
  });

  for (const [name, restrict] of [['comes under a folder rule', folderRule], ['is marked private', markPrivate]] as const) {
    const noteDates = async () => {
      await seed();
      await save('companies/holding-example', 'type: company\ntitle: Holding', 'A company.');
      await engine.executeRaw(`UPDATE link_transitions SET origin_page_id=(SELECT id FROM pages WHERE slug='companies/holding-example') WHERE to_page_id=(SELECT id FROM pages WHERE slug=$1)`, [NEW]);
      await engine.executeRaw(`UPDATE links SET origin_page_id=(SELECT id FROM pages WHERE slug='companies/holding-example') WHERE to_page_id=(SELECT id FROM pages WHERE slug=$1) AND link_type='works_at'`, [NEW]);
      const { refreshForClosure } = await import('../src/core/link-single-value.ts');
      await refreshForClosure(engine, [Number((await engine.getPage(PERSON, { sourceId: 'default' }))!.id)]);
    };
    test(`the page that states the newer relationship ${name} without an edit: nothing is judged from it`, async () => {
      await noteDates();
      await restrict('companies/holding-example');
      await run('apply');
      await nothingWritten();
    });
    test(`the page that states the newer relationship ${name} after the proposal: accepting it writes nothing`, async () => {
      await noteDates();
      expect(await run('propose')).toMatchObject({ proposed: 1 });
      const [proposal] = await engine.executeRaw<{ id: number }>('SELECT id FROM link_edge_proposals');
      await restrict('companies/holding-example');
      expect(await applyEdgeProposal(engine, Number(proposal!.id))).toMatchObject({ status: 'stale' });
      await nothingWritten();
    });
  }

  const NOTE = 'companies/holding-example';
  const id = async (slug: string) => Number((await engine.getPage(slug, { sourceId: 'default' }))!.id);
  /** A note states the newer relationship too. */
  const alsoStatedBy = async (mark = '') => {
    await save(NOTE, `type: company\ntitle: Holding${mark && `\n${mark}`}`, 'A company.');
    await engine.executeRaw("INSERT INTO links (from_page_id, to_page_id, link_type, link_source, origin_page_id) VALUES ($1, $2, 'works_at', 'manual', $3)", [await id(PERSON), await id(NEW), await id(NOTE)]);
  };
  /** Moves a page as a sync does when a page already holds the new name; the command line runs it outside the engine's scope. */
  const move = async (from: string, to: string, type: string, mark: Record<string, unknown> = {}) => {
    await engine.putPage(to, { type, title: to, compiled_truth: 'A page.', frontmatter: mark }, { sourceId: 'default' });
    await withLocalScope(() => carryRenameIdentity(engine, 'default', from, to));
    await engine.softDeletePage(from, { sourceId: 'default' });
  };

  for (const [name, ownerOnly, moved, to, type, mark] of [
    ['a company page moves', false, NEW, 'companies/widget-renamed', 'company', {}],
    ['a company page moves on a brain with an owner-only source', true, NEW, 'companies/widget-renamed', 'company', {}],
    ['the person page moves to a private page', false, PERSON, 'people/alice-renamed', 'person', { visibility: 'private' }],
  ] as const) test(`a private note states the relationship too and ${name}: the owner's rejection still counts`, async () => {
    if (ownerOnly) await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('owner-example', 'owner-example', '{"owner_only": true}')`);
    try {
      await seed();
      await alsoStatedBy('visibility: private');
      expect(await run('propose')).toMatchObject({ proposed: 1 });
      await engine.executeRaw("UPDATE link_edge_proposals SET status='rejected'");
      await move(moved, to, type, mark);
      expect(await run('apply')).toMatchObject({ subjects: 1, skipped_known: 1, judged: 0 });
    } finally { await engine.executeRaw("DELETE FROM sources WHERE id='owner-example'"); }
  });

  test('the note that dates the newer relationship moves and is private from then on: accepting the open question writes nothing', async () => {
    await seed();
    await alsoStatedBy();
    await engine.executeRaw('UPDATE link_transitions SET origin_page_id=$1 WHERE to_page_id=$2', [await id(NOTE), await id(NEW)]);
    expect(await run('propose')).toMatchObject({ proposed: 1 });
    const [question] = await engine.executeRaw<{ id: number }>('SELECT id FROM link_edge_proposals');
    await move(NOTE, 'companies/holding-renamed', 'company', { visibility: 'private' });
    expect(await applyEdgeProposal(engine, Number(question!.id))).toMatchObject({ status: 'refused', reason: 'proposal is stale' });
    await nothingWritten();
  });

  test('the person page moves to a private page and a private note states the relationship too: an open question is asked again on all of it', async () => {
    await seed();
    await alsoStatedBy('visibility: private');
    expect(await run('propose')).toMatchObject({ proposed: 1 });
    await move(PERSON, 'people/alice-renamed', 'person', { visibility: 'private' });
    expect(await engine.executeRaw('SELECT status FROM link_edge_proposals')).toEqual([{ status: 'stale' }]);
    expect(await run('propose')).toMatchObject({ subjects: 1, judged: 1 });
  });

  for (const mark of ['', 'visibility: private']) test(`${mark ? 'a private' : 'an open'} note states the relationship too: an open question keeps standing after a company page moves`, async () => {
    await seed();
    // The person page states both itself, so only a page the evidence does not name moves.
    await engine.executeRaw('UPDATE links SET origin_page_id=$1 WHERE from_page_id=$1', [await id(PERSON)]);
    await engine.executeRaw('UPDATE link_transitions SET origin_page_id=$1 WHERE from_page_id=$1', [await id(PERSON)]);
    await alsoStatedBy(mark);
    expect(await run('propose')).toMatchObject({ proposed: 1 });
    await move(NEW, 'companies/widget-renamed', 'company');
    expect(await run('propose')).toMatchObject({ subjects: 1, skipped_known: 1, judged: 0 });
    const [question] = await engine.executeRaw<{ id: number; status: string }>('SELECT id, status FROM link_edge_proposals');
    expect(question!.status).toBe('proposed');
    expect(await applyEdgeProposal(engine, Number(question!.id))).toMatchObject({ status: 'applied' });
  });

  test('the company page that states the newer relationship moves, and a private note states it too: the pair is asked about again', async () => {
    await seed();
    await alsoStatedBy('visibility: private');
    expect(await run('propose')).toMatchObject({ proposed: 1 });
    await move(NEW, 'companies/widget-renamed', 'company');
    expect(await run('propose')).toMatchObject({ subjects: 1, judged: 1, proposed: 1 });
    expect(await engine.executeRaw('SELECT status FROM link_edge_proposals ORDER BY id')).toEqual([{ status: 'stale' }, { status: 'proposed' }]);
  });

  test('a private person page still gets its closure from private pages', async () => {
    await seed({ personMark: 'visibility: private', newMark: 'visibility: private' });
    expect(await run('apply')).toMatchObject({ applied: 1 });
    expect(await timeline()).toContain(`superseded by works_at ${NEW}`);
    expect(await remote('get_page')).not.toContain('Ended works_at');
  });
});
