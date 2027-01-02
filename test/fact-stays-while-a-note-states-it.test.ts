/**
 * #13291: two notes state one fact, which is stored once. The fact stays as long as one of the notes does: reading,
 * deleting, restoring, purging and the 72-hour cleanup in the orders that used to lose it, for notes and conversations.
 * What the user forgets or purges still ends, whichever note it came from.
 */
import { afterEach, expect, spyOn, test } from 'bun:test';
import { join } from 'node:path';
import { runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import { __setChatTransportForTests, resetGateway } from '../src/core/ai/gateway.ts';
import { createPgliteBackup, restorePgliteBackup } from '../src/core/backup/snapshot.ts';
import { readRestorePurgeReplay } from '../src/core/belief/purge-mirror.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { withTrustPromotion } from '../src/core/persistence/context.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { runRepairCommand } from '../src/commands/repair.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { openFileBeliefBrain, withFileBeliefBrain, type BeliefBrain } from './helpers/belief-ledger.ts';
import { NOTES_WORLDS, notesBrain, withNotesBrain, type NotesBrain } from './helpers/two-notes-brain.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

afterEach(() => { __setChatTransportForTests(null); resetGateway(); });

/**
 * w write, r read again, d delete, s restore, p purge, x 72-hour cleanup, m dream; the number is what recall then shows.
 * A managed brain commits every step to Git, so it runs every second order.
 */
const ORDERS = [
  'wA1 wB1 dA1 m1 xA1 rB1', 'wA1 dA0 wB1 m1 xA1', 'wA1 wB1 dA1 dB0 sB1 m1', 'wA1 wB1 dA1 sA1 dB1', 'wA1 wB1 pA1 rB1 m1',
  'wA1 wB1 dB1 xB1 rA1', 'wA1 dA0 wB1 sA1 m1 dA1 m1 xA1', 'wA1 wB1 pA1 pB0', 'wA1 dA0 wB1 sA1 m1 dB1 xB1 rA1', 'wA1 wB1 dA1 pA1 dB0 sB1 rB1', 'wA1 wB1 dA1 xA1 dB0 xB0',
];

/** One person, the fact about them, and the two notes that state it. */
class Case {
  readonly person: string; readonly a: string; readonly b: string; readonly claim: string;
  constructor(readonly brain: NotesBrain, readonly name: string) {
    this.person = `people/${name}`; this.a = `meetings/${name}-march`; this.b = `meetings/${name}-june`;
    this.claim = `${name} leads finance at Acme Example`;
  }
  seen = async (claim = this.claim) => (await this.brain.seen(this.person, claim)).recall;
  live = (claim = this.claim) => this.brain.engine.executeRaw<{ id: number; visibility: string }>('SELECT id::int AS id,visibility FROM facts WHERE fact=$1 AND expired_at IS NULL ORDER BY id', [claim]);
}
const staff = async (b: NotesBrain, name: string, params: Record<string, unknown>) => {
  const res = await dispatchToolCall(b.engine as never, name, params, { remote: true, takesHoldersAllowList: ['world'], sourceId: 'default' } as never);
  return { isError: res.isError === true, text: res.content[0]!.text!, body: JSON.parse(res.content[0]!.text!) as Record<string, any> };
};
/** A managed brain refuses the read of a note that states a purged fact by its code; an unmanaged one skips the fact. */
const readPurged = (b: NotesBrain, slug: string, opts?: { visibility: 'private' }) => b.read(slug, opts).then(r => expect(r.inserted).toBe(0), e => expect(e.code).toBe('purged_content'));
const purgeFact = async (b: NotesBrain, id: number) => {
  const dry = await b.op('purge_fact', { id: String(id), dry_run: true });
  await b.op('purge_fact', { id: String(id), confirm: dry.confirm_token, expected_revision: dry.expected_revision });
  return dry;
};

/** Saves a conversation whose turns state `claims`; `readConversations` reads the changed ones in the order the command does. */
const putConversation = async (b: NotesBrain, slug: string, claims: string[]) => {
  const at = await b.engine.readPageSnapshot(slug, { sourceId: 'default' });
  await b.op('put_page', { slug, ...(at?.revision ? { expected_revision: at.revision } : {}), content: ['---', `title: ${slug}`, 'type: meeting', 'date: 2026-09-28', '---',
    ...claims.map(claim => `**Alice Example:** CLAIM ${claim}. That is what I heard this morning.`), '**Dana Example:** Yes, that matches my notes.', '**Alice Example:** Good, then we can close this today.',
    '**Dana Example:** I will write it down for the others.', ''].join('\n') });
};
const readConversations = async (b: NotesBrain, person: string, slugs?: string[]) => {
  await disposePersistenceConsumer(b.engine);
  const run = await runExtractConversationFactsCore(b.engine, { sourceId: 'default', ...(slugs ? { slugs } : { types: ['meeting'] }), sleepMs: 0, overrideDisabled: true,
    extractor: async (input: { turnText: string }) => [...input.turnText.matchAll(/CLAIM ([^.]+)\./g)].map(m => ({ fact: m[1]!, kind: 'fact', confidence: 0.9, entity_slug: person, source: 'test', notability: 'high' })) } as never);
  expect(run.pages_failed ?? 0).toBe(0);
};
/** Saves a chat over several days, so each day is read as a window of its own; a big one is stored in segments and read a window at a time. */
const putChat = async (b: NotesBrain, slug: string, days: string[][], big: boolean) => {
  await b.engine.setConfig('pages.segmented_storage', big ? 'on' : 'off');
  const words = 'the offer and the delivery plan were on the table again '.repeat(40), turns = big ? 600 : 1;
  const body = days.map((claims, day) => [`## 2026-03-${String(day + 2).padStart(2, '0')}`, '',
    ...claims.map(claim => `**Alice Example** (9:00 AM): CLAIM ${claim}.`), '**Dana Example** (9:01 AM): Yes, that matches my notes.', '**Alice Example** (9:02 AM): Good.',
    ...(day === 0 ? Array.from({ length: turns }, (_, i) => `**${i % 2 ? 'Alice' : 'Dana'} Example** (9:03 AM): ${big ? `${i} ${words}` : 'Until tomorrow.'}`) : [])].join('\n\n')).join('\n\n');
  await importFromContent(b.engine, slug, `---\ntitle: ${slug}\ntype: meeting\ndate: 2026-03-02\n---\n\n${body}\n`, { noEmbed: true, sourceId: 'default' });
};
const milestones = (c: Case, from: number, to: number) => Array.from({ length: to - from }, (_, i) => `${c.name} finished milestone M${from + i}`);
const recalled = async (c: Case, claims: string[]) => { const got: string[] = []; for (const claim of claims) if (await c.seen(claim) === 1) got.push(claim); return got; };

const SCENARIOS: Array<{ name: string; purges?: true; saves?: true; crowd?: true; run: (c: Case, b: NotesBrain) => Promise<void> }> = [
  { name: 'reading the notes again adds no second row, and the dream changes nothing', run: async (c, b) => {
    for (const slug of [c.a, c.b]) await b.write(slug, [c.claim]);
    for (const slug of [c.a, c.b, c.a]) expect(await b.read(slug)).toMatchObject({ inserted: 0, duplicate: 1 });
    await b.dream(c.person);
    expect(await c.live()).toHaveLength(1);
  } },
  { name: "the owner's forget ends the fact after it passed to the other note, and no note brings it back", run: async (c, b) => {
    for (const slug of [c.a, c.b]) await b.write(slug, [c.claim]);
    await b.del(c.a);
    await b.op('forget', { id: String((await c.live())[0]!.id) });
    await b.restore(c.a);
    for (const slug of [c.a, c.b]) await b.read(slug);
    await b.dream(c.person);
    expect([await c.live(), await c.seen()]).toEqual([[], 0]);
  } },
  { name: 'other readers keep an open fact when its first note goes, and never see one a private note alone states', run: async (c, b) => {
    const text = async () => (await staff(b, 'recall', { entity: c.person })).text;
    await b.write(c.a, [c.claim]);
    await b.write(c.b, [c.claim], { visibility: 'private' });
    expect((await c.live()).map(f => f.visibility)).toEqual(['world', 'private']);
    await b.del(c.a);
    expect([await c.seen(), (await text()).includes(c.claim)]).toEqual([1, false]);
    await b.write(`${c.b}-2`, [c.claim]);
    expect((await text()).includes(c.claim)).toBe(true);
    await b.restore(c.a);
    await b.del(`${c.b}-2`);
    expect((await text()).includes(c.claim)).toBe(true);
  } },
  { name: 'a fact the user saved after a note stated it stays when the note goes', saves: true, run: async (c, b) => {
    await b.write(c.a, [c.claim]);
    await b.op('remember', { fact: c.claim, entity: c.person, visibility: 'world', provenance: 'the user, by phone' });
    await b.del(c.a);
    expect(await c.seen()).toBe(1);
  } },
  { name: "what the user put in place of a note's fact stays when a note is read again", saves: true, run: async (c, b) => {
    for (const slug of [c.a, c.b]) await b.write(slug, [c.claim]);
    const now = `${c.name} left Acme Example in May`;
    await b.op('remember', { fact: now, entity: c.person, visibility: 'world', provenance: 'the user, by phone', replaces: String((await c.live())[0]!.id) });
    await b.del(c.a);
    await b.read(c.b);
    await b.dream(c.person);
    expect([await c.live(), await c.seen(now)]).toEqual([[], 1]);
  } },
  { name: "the owner's fact purge after the fact passed on blocks it in every note", purges: true, run: async (c, b) => {
    for (const slug of [c.a, c.b]) await b.write(slug, [c.claim]);
    await b.purge(c.a);
    await purgeFact(b, (await c.live())[0]!.id);
    await readPurged(b, c.b);
    expect(await c.live()).toEqual([]);
  } },
  { name: 'notes replaced by others, the new ones read before or after the old ones go', run: async (c, b) => {
    for (const before of [true, false]) {
      const claim = `${c.name} ${before ? 'runs payroll' : 'owns the lease'}`, old = `${c.a}-${before}`, next = `${c.b}-${before}`;
      await b.write(old, [claim]);
      if (!before) await b.del(old);
      await b.write(next, [claim]);
      if (before) await b.del(old);
      expect(await c.seen(claim)).toBe(1);
      await b.expire(old);
      await b.dream(c.person);
      expect(await c.seen(claim)).toBe(1);
    }
  } },
  { name: 'a fact saved from a turn that names its note passes on as one read from the note', purges: true, saves: true, run: async (c, b) => {
    await b.write(c.a, []);
    await b.op('extract_facts', { turn_text: `CLAIM ${c.claim}.`, source_slug: c.a, visibility: 'world' });
    await b.write(c.b, [c.claim]);
    expect(await c.live()).toHaveLength(1);
    await b.del(c.a);
    expect(await c.seen()).toBe(1);
    await b.expire(c.a);
    await b.dream(c.person);
    expect(await c.seen()).toBe(1);
    await b.op('extract_facts', { turn_text: `CLAIM ${c.claim} now.`, source_slug: c.b, visibility: 'world' });
    await b.del(c.b);
    expect([await c.seen(), await c.seen(`${c.claim} now`)]).toEqual([0, 0]);
  } },
  { name: 'after repair duplicate-facts the kept row stays while either note does', saves: true, run: async (c, b) => {
    await b.write(c.a, [c.claim]);
    await b.del(c.a);
    await b.write(c.b, [c.claim]);
    await b.restore(c.a);
    expect(await c.live()).toHaveLength(2);
    const repair = async (...args: string[]) => {
      const printed = spyOn(console, 'log').mockImplementation(() => {});
      try {
        await runRepairCommand(b.engine, ['duplicate-facts', ...args, '--json']);
        return JSON.parse(printed.mock.calls.map(line => line.join(' ')).join('\n')).results[0] as { preview_hash: string };
      } finally { printed.mockRestore(); }
    };
    const preview = await repair();
    await repair('--apply', '--expect', preview.preview_hash, '--yes');
    expect(await c.live()).toHaveLength(1);
    await b.del(c.a);
    expect(await c.seen()).toBe(1);
    await b.restore(c.a);
    await b.del(c.b);
    expect(await c.seen()).toBe(1);
  } },
  { name: 'a fact several conversations state stays when the first of them is deleted, and after the 72-hour cleanup', purges: true, run: async (c, b) => {
    await b.engine.setConfig('facts.default_visibility', 'world');
    const [first, second] = milestones(c, 0, 2) as [string, string];
    for (const [slug, claims] of [[c.a, [first, second]], [c.b, [first]], [`${c.b}-2`, [second]]] as const) await putConversation(b, slug, [...claims]);
    await readConversations(b, c.person, [c.a, c.b, `${c.b}-2`]);
    expect(await recalled(c, [first, second])).toEqual([first, second]);
    await b.del(c.a);
    expect(await recalled(c, [first, second])).toEqual([first, second]);
    await b.expire(c.a);
    expect(await recalled(c, [first, second])).toEqual([first, second]);
  } },
  { name: 'a long chat split again into smaller parts keeps every fact, also when a later part is read first', purges: true, run: async (c, b) => {
    await b.engine.setConfig('facts.default_visibility', 'world');
    const all = milestones(c, 0, 24), part = (n: number) => n === 1 ? c.a : `${c.a}-p${n}`;
    for (const n of [1, 2]) await putConversation(b, part(n), all.slice((n - 1) * 12, n * 12));
    await readConversations(b, c.person, [1, 2].map(part));
    expect(await recalled(c, all)).toEqual(all);
    const parts = Array.from({ length: 12 }, (_, i) => i + 1);
    for (const n of parts) await putConversation(b, part(n), all.slice((n - 1) * 2, n * 2));
    await readConversations(b, c.person, parts.map(part).sort());
    expect(await recalled(c, all)).toEqual(all);
  } },
  { name: 'a conversation read again keeps what only it says, passes on what it no longer says, and adds no copies', saves: true, run: async (c, b) => {
    await b.engine.setConfig('facts.default_visibility', 'world');
    const [both, own] = milestones(c, 0, 2) as [string, string];
    await putConversation(b, c.a, [both, own]);
    await putConversation(b, c.b, [both]);
    await readConversations(b, c.person, [c.a, c.b]);
    for (const slug of [c.a, c.b, c.a, c.b]) { await putConversation(b, slug, slug === c.a ? [both, own, `${c.name} said hello`] : [both, `${c.name} waved`]); await readConversations(b, c.person, [slug]); }
    expect([(await c.live(both)).length, (await c.live(own)).length]).toEqual([1, 1]);
    await putConversation(b, c.a, [own, `${c.name} said goodbye`]);
    await readConversations(b, c.person, [c.a]);
    expect(await recalled(c, [both, own])).toEqual([both, own]);
    await b.del(c.a);
    expect(await recalled(c, [both, own])).toEqual([both]);
  } },
  { name: 'a shared fact never passes to a note that became private, and the owner has it again from that note', crowd: true, run: async (c, b) => {
    for (const slug of [c.a, c.b]) await b.write(slug, [c.claim]);
    await importFromContent(b.engine, c.b, `---\ntitle: june\ntype: meeting\ndate: 2026-03-02\nvisibility: private\n---\nCLAIM ${c.claim}. The rest of the hour went to the quarterly budget and the open invoices.\n`, { noEmbed: true, sourceId: 'default' });
    const inputs = () => b.engine.executeRaw<{ slug: string }>(`SELECT p.slug FROM facts f JOIN derivation_inputs d ON d.derived_table='facts' AND d.derived_id=f.id::text AND d.input_table='pages'
      JOIN pages p ON p.id::text=d.input_id WHERE f.fact=$1 AND f.visibility='world'`, [c.claim]);
    await b.del(c.a);
    expect((await inputs()).map(p => p.slug)).toEqual([c.a]);
    for (const [tool, params] of [['recall', { entity: c.person }], ['get_page', { slug: c.person }]] as const) expect((await staff(b, tool, params)).text).not.toContain(c.claim);
    await b.read(c.b, { visibility: 'private' });
    expect([await c.seen(), (await staff(b, 'recall', { entity: c.person })).text.includes(c.claim)]).toEqual([1, false]);
  } },
  { name: 'what was saved in place of a private fact keeps its mark when an open note states it too', crowd: true, run: async (c, b) => {
    await b.write(c.a, [c.claim]);
    const [fact] = await c.live(), mark = `~private:${fact!.id}`;
    await b.engine.executeRaw("UPDATE derivation_inputs SET input_id=$2 WHERE derived_table='facts' AND derived_id=$1 AND input_table='pages'", [String(fact!.id), mark]);
    await b.engine.executeRaw('UPDATE facts SET source_markdown_slug=$2,row_num=900 WHERE id=$1', [fact!.id, c.person]);
    await b.write(c.b, [c.claim]);
    await b.del(c.a);
    expect(await b.engine.executeRaw("SELECT input_id FROM derivation_inputs WHERE derived_table='facts' AND derived_id=$1 AND input_table='pages'", [String(fact!.id)])).toEqual([{ input_id: mark }]);
  } },
  { name: 'a fact passes on from a note that was renamed since, and stays after its purge', crowd: true, run: async (c, b) => {
    for (const slug of [c.a, c.b]) await b.write(slug, [c.claim]);
    await b.engine.executeRaw('UPDATE facts SET source_markdown_slug=NULL,row_num=NULL WHERE fact=$1', [c.claim]);
    await b.engine.updateSlug(c.a, `${c.a}-notes`, { sourceId: 'default' });
    await b.engine.updateSlug(`${c.a}-notes`, `${c.a}-minutes`, { sourceId: 'default' });
    await b.purge(`${c.a}-minutes`);
    expect(await b.seen(c.person, c.claim)).toEqual({ recall: 1, blocked: 0 });
    expect((await b.engine.executeRaw<{ named: string }>('SELECT context || source_session AS named FROM facts WHERE fact=$1', [c.claim]))[0]!.named).not.toContain(c.a);
    expect(await b.read(c.b)).toMatchObject({ inserted: 0, duplicate: 1 });
  } },
  { name: 'a less trusted note takes a fact over only while nothing was derived from it', crowd: true, run: async (c, b) => {
    for (const derived of [false, true]) {
      const claim = `${c.name} ${derived ? 'signs the contracts' : 'keeps the keys'}`, [a, other] = [`${c.a}-${derived}`, `${c.b}-${derived}`];
      await b.write(a, [claim]);
      await b.write(other, [claim]);
      await b.engine.transaction(tx => withTrustPromotion(tx, 'operator_curated', () => tx.executeRaw("UPDATE facts SET trust_tier='operator_curated' WHERE fact=$1", [claim])));
      await b.engine.executeRaw("UPDATE pages SET trust_tier='external_untrusted' WHERE slug=$1", [other]);
      const [fact] = await c.live(claim);
      if (derived) await b.engine.executeRaw("INSERT INTO derivation_inputs(derived_table,derived_id,input_table,input_id,source_id) SELECT 'pages',id::text,'facts',$1,'default' FROM pages WHERE slug=$2", [String(fact!.id), c.person]);
      await b.del(a);
      expect(await c.seen(claim)).toBe(derived ? 0 : 1);
      expect(await b.engine.executeRaw('SELECT trust_tier FROM facts WHERE id=$1', [fact!.id])).toEqual([{ trust_tier: derived ? 'operator_curated' : 'external_untrusted' }]);
    }
  } },
  ...[false, true].map(big => ({ name: `what a ${big ? 'big ' : ''}chat of several days states follows its text, also after the fact came to it from another chat`, crowd: true as const, run: async (c: Case, b: NotesBrain) => {
    await b.engine.setConfig('facts.default_visibility', 'world');
    const [stays, goes, other, later] = milestones(c, big ? 10 : 0, big ? 14 : 4) as [string, string, string, string];
    const a = `${c.a}-${big}`, chat = `${c.b}-${big}`;
    await putChat(b, a, [['the harbor is closed'], [stays], [goes], [other]], false);
    await readConversations(b, c.person, [a]);
    const put = async (...days: string[][]) => { await putChat(b, chat, days, big); await readConversations(b, c.person, [chat]); };
    const count = async (...claims: string[]) => { const n: number[] = []; for (const claim of claims) n.push((await c.live(claim)).length); return n; };
    await put(['the lake froze'], [stays], [goes], [other]);
    expect(await count(stays, goes, other)).toEqual([1, 1, 1]);
    await put(['the lake froze'], [stays], [goes], ['nothing new']);
    await b.del(a);
    expect([await count(stays, goes), await recalled(c, [stays, goes, other])]).toEqual([[1, 1], [stays, goes]]);
    await put(['the lake froze'], [`${c.name} called`], [stays, later], [goes], ['nothing new']);
    expect(await count(stays, goes, later)).toEqual([1, 1, 1]);
    await put(['the lake froze'], [`${c.name} called`], [stays, later], ['nothing at all'], ['nothing new']);
    expect([await count(stays, goes, later), await recalled(c, [stays, goes, later])]).toEqual([[1, 0, 1], [stays, later]]);
  } })),
];

for (const backend of testBackends()) for (const world of NOTES_WORLDS) {
  const url = backend === 'postgres' ? process.env.DATABASE_URL : undefined;
  const brain = (run: (b: NotesBrain) => Promise<void>) => withNotesBrain(world, claim => `people/${claim.split(' ')[0]}`, run, url);
  // An unmanaged working tree has no purge: a page operation claims it, so each scenario that uses one gets its own brain.
  // On Postgres nothing claims it, and `remember` refuses to save there.
  const files = world === 'files', possible = (purges: boolean) => !files || !purges;

  test(`the fact stays while a note states it, in every order: ${world} [${backend}]`, async () => {
    const results: string[] = [], expected = ORDERS.filter(o => possible(o.includes('p'))).filter((_, i) => world !== 'managed' || i % 2 === 0);
    await brain(async b => {
      for (const [i, order] of expected.entries()) {
        const c = new Case(b, `order${i}`), got: string[] = [];
        await b.person(c.person);
        for (const step of order.split(' ')) {
          const slug = step[1] === 'A' ? c.a : c.b;
          if (step[0] === 'm') await b.dream(c.person);
          else if (step[0] === 'w') await b.write(slug, [c.claim], { extra: got.length > 2 ? ' again' : '' });
          else await ({ r: b.read, d: b.del, s: b.restore, p: b.purge, x: b.expire } as Record<string, (s: string) => Promise<unknown>>)[step[0]!]!(slug);
          got.push(`${step.slice(0, -1)}${await c.seen()}`);
        }
        results.push(got.join(' '));
      }
    });
    expect(results).toEqual(expected);
  }, 300_000);

  test(`one fact, two notes: ${world} [${backend}]`, async () => {
    const results: string[] = [], scenarios = SCENARIOS.filter(s => possible(s.purges === true) && !(files && s.saves) && (world === 'database' || !s.crowd));
    const run = async (b: NotesBrain, s: typeof SCENARIOS[number], i: number) => {
      const c = new Case(b, `case${i}`);
      await b.person(c.person);
      results.push(await s.run(c, b).then(() => s.name, e => `${s.name}: ${(e as Error).message}`));
    };
    if (files) for (const [i, s] of scenarios.entries()) await brain(b => run(b, s, i));
    else await brain(async b => { for (const [i, s] of scenarios.entries()) await run(b, s, i); });
    expect(results).toEqual(scenarios.map(s => s.name));
  }, 300_000);
}

/** Two notes state the fact; a backup; `purge`; the backup is restored, which replays the purge from its record. */
for (const [name, purge, want] of [
  ['the purge of one note', (c: Case, b: NotesBrain) => b.purge(c.a), ['world']],
  ['the 72-hour cleanup of one note, then the owner\'s fact purge', async (c: Case, b: NotesBrain) => { await b.del(c.a); await b.expire(c.a); await purgeFact(b, (await c.live())[0]!.id); }, []],
] as const) test(`restoring an older backup after ${name}`, () => withEnv({ ANTHROPIC_API_KEY: 'not-a-real-key' }, () => withFileBeliefBrain('notes', async file => {
  const notes = async (brain: BeliefBrain) => {
    await brain.engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    return notesBrain('managed', claim => `people/${claim.split(' ')[0]}`, brain.engine, brain.ctx, brain.root);
  };
  await file.open(async brain => {
    const b = await notes(brain), c = new Case(b, 'erin');
    await b.person(c.person);
    for (const slug of [c.a, c.b]) await b.write(slug, [c.claim]);
    expect(await c.live()).toHaveLength(1);
  });
  const archive = join(file.home, 'both-notes.gbrain-backup');
  await createPgliteBackup({ root: file.home, output: archive });
  await file.open(async brain => { const b = await notes(brain); await purge(new Case(b, 'erin'), b); });
  const into = join(file.home, 'restored');
  await restorePgliteBackup({ archive, into });
  const { brain, close } = await openFileBeliefBrain(join(into, '.gbrain', 'brain.pglite'), 'notes', join(into, 'content'));
  try {
    const b = await notes(brain), c = new Case(b, 'erin');
    expect((await readRestorePurgeReplay(brain.engine)).map(r => r.purge_replay)).toEqual(['complete']);
    if (want.length) expect(await brain.engine.executeRaw('SELECT 1 FROM pages WHERE slug=$1', [c.a])).toEqual([]);
    expect((await c.live()).map(f => f.visibility)).toEqual([...want]);
    if (want.length) expect(await b.read(c.b)).toMatchObject({ inserted: 0, duplicate: 1 }); else await readPurged(b, c.b);
    expect((await c.live()).map(f => f.visibility)).toEqual([...want]);
  } finally { await close(); }
})), 180_000);

