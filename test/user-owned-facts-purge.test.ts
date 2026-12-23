/**
 * #13276: deleting or purging a page takes the facts read from it, except those a person confirmed or saved with
 * remember. Those go only with gbrain forget, or with the page they are filed on, and none becomes readable to anyone new.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resetGateway, __setChatTransportForTests } from '../src/core/ai/gateway.ts';
import { replayPurges } from '../src/core/belief/purge-mirror.ts';
import { setRowTier } from '../src/core/trust/page-handlers.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { KEYS, MINE, NOTE, OTHER, ownedFactsBrain, PERSON, TEXT, type OwnedFactsBrain } from './helpers/owned-facts-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

for (const kind of testBackends()) describe(`facts a person owns, when a page goes (${kind})`, () => {
  const url = kind === 'postgres' ? process.env.DATABASE_URL : undefined;
  afterEach(() => { __setChatTransportForTests(null); resetGateway(); });

  const scenario = (name: string, managed: boolean, run: (brain: OwnedFactsBrain) => Promise<void>, personPage = true) => test(`${managed ? 'managed' : 'unmanaged'}: ${name}`, () => withEnv(KEYS, async () => {
    if (managed) {
      await managedBrain(async ({ engine, ctx }) => run(await ownedFactsBrain(engine, ctx, true, personPage)), { databaseUrl: url, setup: ({ root }) => { writeFileSync(join(root, 'README.md'), 'Example.\n'); durableGitRepo(root, ['README.md']); } });
      return;
    }
    const home = mkdtempSync(join(tmpdir(), 'gbrain-owned-purge-'));
    try {
      await withEnv({ GBRAIN_HOME: home }, async () => {
        const { engine, close } = await isolatedSharedSkillsEngine(url);
        try {
          // On Postgres gbrain writes only the database of an unmanaged brain; with a checkout it asks for the file instead.
          if (engine.kind !== 'postgres') await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [home]);
          await run(await ownedFactsBrain(engine, { engine, config: { engine: engine.kind, embedding_disabled: true }, sourceId: 'default', dryRun: false, logger: { info() {}, warn() {}, error() {} } }, false, personPage));
        } finally { await close(); }
      });
    } finally { rmSync(home, { recursive: true, force: true }); }
  }), 180_000);

  for (const managed of [true, false]) {
    for (const personPage of [true, false]) for (const how of ['confirmed', 'saved with remember']) for (const purge of ['72 hours after its deletion', 'at once'] as const) {
      scenario(`a fact ${how}${personPage ? '' : ', about a person with no page,'} outlives the purge of its note ${purge}`, managed, async ({ note, own, recall, remove, expire, dream, op, engine }) => {
        await note();
        expect(await recall()).toEqual([MINE, OTHER]);
        await own(how);
        let kept: unknown;
        if (purge === 'at once') kept = (await remove(NOTE, true)).kept_facts;
        else {
          await remove(NOTE);
          expect(await recall()).toEqual([MINE]);
          await dream();
          expect(await recall()).toEqual([MINE]);
          const result = await expire();
          expect(result).toMatchObject({ slugs: [NOTE], blocked: [] });
          kept = result.kept_fact_ids;
        }
        expect(await engine.executeRaw('SELECT visibility,subject FROM fact_purges WHERE fact_hash=gbrain_fact_fingerprint($1)', [MINE])).toEqual([]);
        const [mine] = await engine.executeRaw<{ id: number; page: string | null }>('SELECT id,source_markdown_slug AS page FROM facts WHERE fact=$1 AND expired_at IS NULL', [MINE]);
        const id = Number(mine!.id);
        // Extraction on an unmanaged Postgres brain files its facts on no page; remember does.
        expect(mine!.page).toBe(personPage && (managed || engine.kind !== 'postgres' || how !== 'confirmed') ? PERSON : null);
        if (how !== 'confirmed') expect(kept).toBeUndefined();
        else if (purge === 'at once') expect(kept).toEqual([{ id, page: mine!.page, fact: MINE }]);
        else expect(kept).toEqual([id]);
        expect(await recall()).toEqual([MINE]);
        expect(await recall(true)).toEqual([MINE]);
        await dream();
        expect(await recall()).toEqual([MINE]);
        await op('forget', { id, request_id: randomUUID() });
        expect(await recall()).toEqual([]);
      }, personPage);
    }

    for (const personPage of [true, false]) for (const purge of ['72 hours after its deletion', 'at once'] as const) {
      scenario(`a confirmed public fact${personPage ? '' : ', about a person with no page,'} from a note that became private opens to nobody when the note is purged ${purge}`, managed, async ({ note, own, hideNote, recall, remove, expire, dream }) => {
        await note();
        await own('confirmed');
        expect(await recall(true)).toEqual([MINE, OTHER]);
        await hideNote();
        expect(await recall(true)).toEqual([]);
        if (purge === 'at once') expect(await remove(NOTE, true)).toMatchObject({ status: 'purged' });
        else {
          await remove(NOTE);
          expect(await recall(true)).toEqual([]);
          expect(await expire()).toMatchObject({ slugs: [NOTE], blocked: [] });
        }
        expect(await recall(true)).toEqual([]);
        await dream();
        expect(await recall(true)).toEqual([]);
        expect(await recall()).toEqual([]);
      }, personPage);
      scenario(`a confirmed private fact${personPage ? '' : ', about a person with no page,'} from a note that became private outlives the purge of the note ${purge}`, managed, async ({ engine, note, own, hideNote, recall, remove, expire, dream }) => {
        await engine.setConfig('facts.default_visibility', 'private');
        await note();
        await own('confirmed');
        await hideNote();
        if (purge === 'at once') expect(await remove(NOTE, true)).toMatchObject({ status: 'purged', kept_facts: [{ fact: MINE }] });
        else {
          await remove(NOTE);
          expect(await expire()).toMatchObject({ slugs: [NOTE], blocked: [] });
        }
        await dream();
        expect(await recall()).toEqual([MINE]);
        expect(await recall(true)).toEqual([]);
      }, personPage);
    }

    for (const personPage of [true, false]) for (const named of [true, false]) scenario(`a restore that replays a purge from before kept facts were recorded ${named ? 'removes a confirmed private fact it names' : 'keeps a confirmed private fact it does not name'}${personPage ? '' : ', about a person with no page'}`, managed, async ({ engine, note, own, hideNote, recall }) => {
      await engine.setConfig('facts.default_visibility', 'private');
      await note();
      await own('confirmed');
      await hideNote();
      const [source] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation FROM sources WHERE id='default'");
      const [page] = await engine.executeRaw<{ content_hash: string }>('SELECT content_hash FROM pages WHERE slug=$1', [NOTE]);
      const facts = await engine.executeRaw<{ fact_hash: string; subject: string }>("SELECT gbrain_fact_fingerprint(fact) AS fact_hash,COALESCE(entity_slug,source_markdown_slug,'*') AS subject FROM facts WHERE fact=ANY($1::text[]) AND expired_at IS NULL", [named ? [MINE, OTHER] : [OTHER]]);
      const [mine] = await engine.executeRaw<{ filed: boolean }>('SELECT row_num IS NOT NULL AS filed FROM facts WHERE fact=$1 AND expired_at IS NULL', [MINE]);
      const request = randomUUID(), at = new Date().toISOString();
      expect((await replayPurges(engine, { archivedAt: new Date(0).toISOString(), apply: true, lines: [
        { kind: 'intent', request, request_id: request, source_id: 'default', source_incarnation: source!.incarnation, scope: 'page', slug: NOTE, content_hashes: [page!.content_hash], recorded_at: at, purge_epoch: 1,
          facts: facts.map(f => ({ fact_hash: f.fact_hash, visibility: 'private', subject: f.subject })), takes: [], lifetimes: [] },
        { kind: 'committed', request, recorded_at: at },
      // With no fact on a page and none kept, a replay has no text to look for and reports `partial`.
      ] })).state).toBe(mine!.filed || !named ? 'complete' : 'partial');
      expect(await engine.getPage(NOTE, { sourceId: 'default' })).toBeNull();
      expect(await engine.executeRaw('SELECT visibility FROM facts WHERE fact=$1 AND expired_at IS NULL', [MINE])).toEqual(named ? [] : [{ visibility: 'private' }]);
      expect(await recall()).toEqual(named ? [] : [MINE]);
      expect(await recall(true)).toEqual([]);
    }, personPage);
    for (const origin of [{ visibility: 'private' }, { readable_by: '[group:team-alpha]' }] as Array<Record<string, string>>) {
      scenario(`a confirmed public fact from a note written from a page with ${Object.keys(origin)[0]} opens to nobody when the note is purged`, managed, async ({ put, note, own, recall, remove }) => {
        await note();
        await own('confirmed');
        await put('meetings/origin', 'Origin', 'meeting', 'The first notes of the review.', origin);
        await put(NOTE, 'Quarterly review', 'meeting', TEXT, { date: '2026-03-02', derived_from: '[meetings/origin]' });
        expect(await recall(true)).toEqual([]);
        expect((await remove(NOTE, true)).kept_facts).toBeUndefined();
        expect(await recall(true)).toEqual([]);
        expect(await recall()).toEqual([]);
      });
    }

    for (const open of [true, false]) scenario(`a confirmed fact about a note ${open ? 'open to everyone' : 'that became private'}, filed on no page, goes with the purge of the note`, managed, async ({ engine, note, own, hideNote, recall, remove }) => {
      await note();
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw('DELETE FROM facts');
      await engine.executeRaw(`INSERT INTO facts(source_id,fact,kind,visibility,source,context,entity_slug,confidence) VALUES('default',$1,'fact','world','mcp:put_page',$2,$2,0.9)`, [MINE, NOTE]);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=$1 WHERE singleton=1', [managed]);
      await own('confirmed');
      expect(await recall(true)).toEqual([MINE]);
      if (!open) await hideNote();
      expect(await remove(NOTE, true)).toMatchObject({ status: 'purged' });
      expect(await engine.executeRaw('SELECT id FROM facts WHERE fact=$1 AND expired_at IS NULL', [MINE])).toEqual([]);
      expect(await recall(true)).toEqual([]);
    });

    for (const how of ['confirmed', 'saved with remember, from the command line']) scenario(`a fact ${how} isn't blocked by an older copy of it from the purged note`, managed, async ({ engine, op, settle, note, own, recall, remove, dream, personPage }) => {
      await note();
      if (how === 'confirmed') await own(how);
      else await op('remember', { fact: MINE, entity: PERSON, visibility: 'world', provenance: 'cli:standup-notes', request_id: randomUUID() });
      await settle();
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw(`INSERT INTO facts(source_id,fact,kind,visibility,source,context,confidence,expired_at) VALUES('default',$1,'fact','world','mcp:put_page',$2,0.9,now())`, [MINE, NOTE]);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=$1 WHERE singleton=1', [managed]);
      expect(await remove(NOTE, true)).toMatchObject({ status: 'purged' });
      expect(await engine.executeRaw('SELECT visibility,subject FROM fact_purges WHERE fact_hash=gbrain_fact_fingerprint($1)', [MINE])).toEqual([]);
      await op('remember', { fact: 'Alice Example keeps a spare key at the front desk', entity: PERSON, visibility: 'world', provenance: 'the user, by phone', request_id: randomUUID() });
      await settle();
      await dream();
      expect(await recall()).toEqual([MINE]);
      if (managed || engine.kind !== 'postgres') expect(await personPage()).toContain(MINE);
    });

    scenario("a fact that is only taken from the owner's notes still goes with its note", managed, async ({ engine, note, recall, remove, expire }) => {
      await note();
      for (const { id } of await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE expired_at IS NULL')) {
        expect(await setRowTier(engine, { table: 'facts', id: Number(id), sourceId: 'default', tier: 'operator_curated', ceiling: 'user_confirmed' })).toBe(true);
      }
      await remove(NOTE);
      expect(await recall()).toEqual([]);
      expect(await expire()).toMatchObject({ slugs: [NOTE], blocked: [] });
      expect(await recall()).toEqual([]);
    });

    scenario('a confirmed fact stays confirmed when an agent edits the note it was read from', managed, async ({ engine, op, settle, note, own, recall, remove }) => {
      await note();
      await own('confirmed');
      const tiers = (table: string, where: string, value: string) => engine.executeRaw<{ id: number; trust_tier: string }>(`SELECT id,trust_tier FROM ${table} WHERE ${where}=$1`, [value]);
      const [page] = await tiers('pages', 'slug', NOTE);
      await setRowTier(engine, { table: 'pages', id: Number(page!.id), sourceId: 'default', tier: 'user_confirmed', ceiling: 'user_confirmed' });
      const { revision } = (await engine.readPageSnapshot(NOTE, { sourceId: 'default' }))!;
      await op('put_page', { slug: NOTE, expected_revision: revision, request_id: randomUUID(), content: `---\ntitle: Quarterly review\ntype: meeting\ndate: 2026-03-02\n---\n${TEXT} More details.\n` });
      await settle();
      expect((await tiers('pages', 'slug', NOTE))[0]!.trust_tier).toBe('agent_written');
      expect((await tiers('facts', 'fact', MINE)).map(f => f.trust_tier)).toEqual(['user_confirmed']);
      expect((await remove(NOTE, true)).kept_facts).toHaveLength(1);
      expect(await recall()).toEqual([MINE]);
    });

    scenario('a confirmed fact goes with the page it is filed on', managed, async ({ note, own, recall, remove, expire }) => {
      await note();
      await own('confirmed');
      await remove(PERSON);
      expect(await recall()).toEqual([]);
      await expire();
      expect(await recall()).toEqual([]);
    });
  }
});
