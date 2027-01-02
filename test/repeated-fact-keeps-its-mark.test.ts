/**
 * A fact that an agent repeats stands beside the private one it repeats and waits, private, for the owner's answer. A
 * nightly run before 0.60.898.0 ended that copy as a repeat; afterwards it comes back as it was saved, with its question,
 * also where the first run of 0.60.898.0 saved its row anew. What the owner tells for everyone stays told for everyone.
 * Made-up data, no model call. PGLite, and Postgres through testBackends().
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resetGateway } from '../src/core/ai/gateway.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { extractFactsFromFenceText } from '../src/core/facts/extract-from-fence.ts';
import { parseFactsFence } from '../src/core/facts-fence.ts';
import { factFenceItems, factPreimages, factRetireItem } from '../src/core/generations/adapters/fact-rows.ts';
import { FACT_FENCE_KIND, publishFenceGeneration, readFenceBlocks } from '../src/core/generations/fence.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { withCoordinatedWrite, withTrustPromotion, withWriteTrust } from '../src/core/persistence/context.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { stampClaimOrigins } from '../src/core/trust/claim-origin-rows.ts';
import { decideTrustProposal } from '../src/core/trust/proposals.ts';
import { durableGitRepo, git } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { testBackends } from './helpers/test-backends.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

type Json = Record<string, any>;
type Fact = { id: number; visibility: string; row_num: number | null; live: boolean };
const KARIN = 'people/karin-example', TEA = 'Karin Example likes tea';
const page = ['---', 'title: Karin Example', 'type: person', '---', 'Short.', '', '## Facts', '', '<!--- gbrain:facts:begin -->', '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
  `|${'---|'.repeat(10)}`, `| 1 | ${TEA} | fact | 1.0 | private | medium |  |  | chat |  |`, '<!--- gbrain:facts:end -->', ''].join('\n');
afterEach(() => resetGateway());

class Brain {
  constructor(readonly engine: BrainEngine, readonly ctx: OperationContext, readonly root: string) {}
  get guest(): OperationContext { return { ...this.ctx, remote: true, takesHoldersAllowList: ['world'] }; }
  get file() { return join(this.root, `${KARIN}.md`); }
  op = (name: string, params: Json, ctx = this.ctx) => operationsByName[name]!.handler(ctx, { request_id: randomUUID(), ...params }) as Promise<Json>;
  told = async (params: Json, ctx = this.ctx) => (await this.op('remember', { entity: KARIN, fact: TEA, kind: 'preference', provenance: 'chat', ...params }, ctx)).status as string;
  agentRepeats = () => this.told({ content_origin: 'user_said' }, this.guest);
  everyoneHears = async () => ((await this.op('recall', { entity: KARIN }, this.guest)).facts as Json[]).some(f => String(f.fact).includes(TEA));
  facts = async () => (await this.engine.executeRaw<Fact>('SELECT id, visibility, row_num, expired_at IS NULL AS live FROM facts WHERE fact=$1 ORDER BY id', [TEA])).map(f => ({ ...f, id: Number(f.id) }));
  asked = async () => (await this.engine.executeRaw<{ id: number }>("SELECT related_id AS id FROM trust_proposals WHERE status='pending'")).map(p => Number(p.id));
  night = async () => {
    await settleManagedGitEffects(this.engine);
    await runExtractFacts(this.engine, { sourceId: 'default', deferEmbedding: true });
    await settleManagedGitEffects(this.engine);
  };
  /** Somebody writes in the file, and a sync reads it. */
  byHand = async (content: string) => {
    await settleManagedGitEffects(this.engine);
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, content);
    git(this.root, 'add', '-A', '.');
    git(this.root, 'commit', '-qm', 'by hand');
    await performManagedSync(this.engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true });
    await settleManagedGitEffects(this.engine);
  };
  text = () => readFileSync(this.file, 'utf8');
  editSentence = () => this.byHand(this.text().replace('Short.', 'Another sentence.'));
  #write = (run: (tx: BrainEngine, stored: NonNullable<Awaited<ReturnType<BrainEngine['getPage']>>>) => Promise<unknown>) => this.engine.transaction(tx => withCoordinatedWrite(tx, ['default'],
    async () => run(tx, (await tx.getPage(KARIN, { sourceId: 'default' }))!), TEST_WRITE_ATTRIBUTION));
  set = (sql: string, params: unknown[] = []) => this.#write(tx => tx.executeRaw(sql, params));
  confirm = (id: number) => this.#write(tx => withTrustPromotion(tx, 'user_confirmed', () => tx.executeRaw("UPDATE facts SET trust_tier='user_confirmed' WHERE id=$1", [id])));
  #rows = () => extractFactsFromFenceText(parseFactsFence(this.text()).facts, KARIN, 'default');
  /** What the nightly run of 0.60.897.0 did with the later rows in the words of an earlier private one. */
  nightOf897 = async (...ids: number[]) => {
    await settleManagedGitEffects(this.engine);
    await this.#write(async (tx, stored) => {
      const published = await publishFenceGeneration(tx, { kind: FACT_FENCE_KIND, sourceId: 'default', slug: KARIN, read: readFenceBlocks(stored, 'facts'), writer: 'extract_facts',
        items: factFenceItems(this.#rows().slice(0, 1)), retire: (await factPreimages(tx, 'default', ids)).map(factRetireItem) });
      expect(published.state).not.toBe('held');
      for (const id of ids) await tx.expireAndDetachFact('default', id);
    });
  };
  /** What the first nightly run of 0.60.898.0 then did with that row. */
  nightOf898 = () => this.#write(tx => {
    const rows = this.#rows().slice(1), trust = { tier: 'operator_curated', origin: { channel: 'derive:facts_fence' } } as const;
    return withWriteTrust(tx, trust, async () => stampClaimOrigins(tx, (await tx.insertFacts(rows, { source_id: 'default' })).ids, rows, () => trust));
  });
}

for (const backend of testBackends()) describe(backend, () => {
  const scenario = (name: string, run: (b: Brain) => Promise<void>) => test(name, () => managedBrain(async ({ engine, ctx, root }) => {
    await engine.setConfig('embedding_disabled', 'true');
    const b = new Brain(engine, ctx, root);
    await b.byHand(page);
    await run(b);
  }, { databaseUrl: backend === 'postgres' ? process.env.DATABASE_URL : undefined, setup: ({ root }) => { writeFileSync(join(root, 'README.md'), 'Example.\n'); durableGitRepo(root, ['README.md']); } }), 120_000);

  /** The fact and an agent's repetition of it, both private; returns the repetition. */
  const repeated = async (b: Brain) => {
    expect(await b.agentRepeats()).toBe('inserted');
    const [own, copy] = await b.facts();
    expect([own, copy]).toEqual([{ id: own!.id, visibility: 'private', row_num: 1, live: true }, { id: copy!.id, visibility: 'private', row_num: 2, live: true }]);
    expect(await b.asked()).toEqual([copy!.id]);
    return { own: own!, copy: copy! };
  };
  /** Both are as they were saved, the owner is still asked about the repetition, and two more nights change nothing. */
  const staysAsSaved = async (b: Brain, { own, copy }: { own: Fact; copy: Fact }) => {
    for (let night = 0; night < 3; night++) {
      expect((await b.facts()).filter(f => f.live)).toEqual([own, copy]);
      expect(await b.asked()).toEqual([copy.id]);
      expect(await b.everyoneHears()).toBe(false);
      await b.night();
    }
  };
  const withoutNote = (b: Brain) => {
    expect(b.text()).toContain('origin: user, told to an agent');
    return b.byHand(b.text().replace('origin: user, told to an agent', ''));
  };

  scenario('a repeated fact keeps the mark it was saved with, when no older version ended it', async b => {
    const both = await repeated(b);
    await b.editSentence();
    await staysAsSaved(b, both);
  });

  for (const note of [true, false]) for (const then of ['the night', 'an edit of the page'] as const) {
    scenario(`a repeated fact keeps the mark it was saved with, ${note ? 'its row noting who said it' : 'its row without a note'}: ${then} after the update`, async b => {
      const both = await repeated(b);
      if (!note) await withoutNote(b);
      await b.nightOf897(both.copy.id);
      expect((await b.facts()).filter(f => f.live)).toEqual([both.own]);
      await (then === 'the night' ? b.night() : b.editSentence());
      await staysAsSaved(b, both);
    });

    scenario(`a repeated fact gets back the mark it was saved with, ${note ? 'its row noting who said it' : 'its row without a note'}: ${then} after 0.60.898.0 saved it anew`, async b => {
      const both = await repeated(b);
      if (!note) await withoutNote(b);
      await b.nightOf897(both.copy.id);
      await b.nightOf898();
      expect(await b.everyoneHears()).toBe(true);
      if (then === 'an edit of the page') await b.editSentence();
      await b.night();
      await staysAsSaved(b, both);
    });
  }

  for (const ownConfirmed of [false, true]) for (const [how, tell] of [
    ['an agent on this machine', async (b: Brain) => {
      await b.byHand(page.replace(/\| 1 \|.*\n/, ''));
      for (const visibility of ['private', 'world']) expect(await b.told({ visibility })).toBe('inserted');
    }],
    ['the page', (b: Brain) => b.byHand(b.text().replace(/(\| )1( \|.*\| )private( \|.*\n)/, '$&$12$2world$3'))],
  ] as const) scenario(`a fact told privately and later for everyone is there for everyone again after the update: told through ${how}${ownConfirmed ? ', the private one confirmed' : ''}`, async b => {
    await tell(b);
    const live = (await b.facts()).filter(f => f.live);
    expect(live.map(f => f.visibility)).toEqual(['private', 'world']);
    expect(await b.everyoneHears()).toBe(true);
    if (ownConfirmed) await b.confirm(live[0]!.id);
    await b.nightOf897(live[1]!.id);
    expect(await b.everyoneHears()).toBe(false);
    for (let night = 0; night < 2; night++) {
      await b.night();
      expect(await b.everyoneHears()).toBe(true);
    }
    expect(await b.asked()).toEqual([]);
  });

  for (const [name, change] of [
    ['forgets', async (b: Brain, own: Fact) => { await b.op('forget', { id: String(own.id) }); }],
    ['rewords', (b: Brain) => b.byHand(b.text().replace(TEA, 'Karin Example drinks tea every morning'))],
  ] as const) scenario(`a repeated fact stays as saved when the owner ${name} the fact it repeats after an older version ended it`, async b => {
    const { own, copy } = await repeated(b);
    await b.nightOf897(copy.id);
    await change(b, own);
    for (let night = 0; night < 2; night++) {
      await b.night();
      expect(await b.everyoneHears()).toBe(false);
    }
    expect((await b.facts()).filter(f => f.live)).toEqual(name === 'rewords' ? [copy] : []);
  });

  scenario('a repeated fact that the owner then told for everyone stays there for everyone', async b => {
    const { copy } = await repeated(b);
    await b.nightOf897(copy.id);
    await b.nightOf898();
    expect(await b.told({ visibility: 'world' })).toBe('duplicate');
    for (let night = 0; night < 2; night++) {
      await b.night();
      expect(await b.everyoneHears()).toBe(true);
    }
    await b.editSentence();
    expect(await b.everyoneHears()).toBe(true);
  });

  const confirmed = (b: Brain) => b.engine.executeRaw("SELECT id, row_num FROM facts WHERE visibility='world' AND trust_tier='user_confirmed' AND expired_at IS NULL");
  const belowTheRepetition = (text: string) => text.replace(/\| 2( \|.*\n)/, (row, rest) => `${row}| 3${rest.replace('origin: user, told to an agent', '')}`);
  const belowTheOwn = (text: string) => text.replace(/\| 1( \|.*\| )private( \|.*\n)/, '$&| 3$1world$2');
  const staysOpen = async (b: Brain) => {
    for (const next of [b.night, b.night, b.editSentence, b.night]) {
      await next();
      expect(await b.everyoneHears()).toBe(true);
    }
  };

  scenario('a repeated fact that the owner tells for everyone after an older version ended it, and confirms, stays there for everyone', async b => {
    const { copy } = await repeated(b);
    await b.nightOf897(copy.id);
    await b.told({ visibility: 'world' });
    const asked = (await b.engine.executeRaw<{ id: number }>("SELECT id FROM trust_proposals WHERE status='pending' AND related_id <> $1", [copy.id])).map(p => Number(p.id));
    expect(asked).toHaveLength(1);
    expect((await decideTrustProposal(b.engine, asked[0]!, 'accept', { confirmation: { via: 'tty' } })).status).toBe('accepted');
    const told = await confirmed(b);
    expect(told).toHaveLength(1);
    await staysOpen(b);
    expect(await confirmed(b)).toEqual(told);
  });

  for (const ended of [false, true]) scenario(`a fact that the owner writes on the page for everyone and confirms stays confirmed below a repetition that ${ended ? 'an older version ended' : 'waits'}`, async b => {
    const { copy } = await repeated(b);
    if (ended) await b.nightOf897(copy.id);
    await b.byHand(belowTheRepetition(b.text()));
    await b.confirm((await b.facts()).find(f => f.live && f.visibility === 'world')!.id);
    const told = await confirmed(b);
    expect(told).toHaveLength(1);
    await staysOpen(b);
    expect(await confirmed(b)).toEqual(told);
  });

  for (const ownConfirmed of [false, true]) scenario(`a fact that somebody writes on the page for everyone below a repetition is there for everyone again after an older version ended both${ownConfirmed ? ', the private one confirmed' : ''}`, async b => {
    const { own, copy } = await repeated(b);
    await b.byHand(belowTheRepetition(b.text()));
    if (ownConfirmed) await b.confirm(own.id);
    await b.nightOf897(copy.id, (await b.facts()).find(f => f.live && f.visibility === 'world')!.id);
    expect(await b.everyoneHears()).toBe(false);
    await staysOpen(b);
    expect((await b.facts()).filter(f => f.live).map(f => [f.visibility, f.row_num])).toEqual([['private', 1], ['private', 2], ['world', 3]]);
  });

  scenario('a fact that somebody writes on the page for everyone a day after an older version ended the repetition is there again after the next such night', async b => {
    const { copy } = await repeated(b);
    await b.nightOf897(copy.id);
    await b.byHand(belowTheRepetition(b.text()));
    await b.nightOf897((await b.facts()).find(f => f.live && f.visibility === 'world')!.id);
    await staysOpen(b);
  });

  scenario('a row that an agent writes while the repetition is saved anew waits with it', async b => {
    const { copy } = await repeated(b);
    await b.nightOf897(copy.id);
    await b.nightOf898();
    const expected_revision = (await b.op('get_page', { slug: KARIN }, b.ctx)).revision;
    await b.op('put_page', { slug: KARIN, content: belowTheRepetition(b.text()), expected_revision }, { ...b.ctx, remote: true });
    await settleManagedGitEffects(b.engine);
    const third = (await b.facts()).find(f => f.live && f.row_num === 3)!;
    expect(third.visibility).toBe('world');
    await b.nightOf897(third.id);
    for (let night = 0; night < 3; night++) {
      await b.night();
      expect(await b.everyoneHears()).toBe(false);
    }
  });

  scenario('a row that the owner took back stays a repeat of the one that waits when it is on the page again without a fact', async b => {
    await b.byHand(belowTheOwn(b.text()));
    await b.byHand(page);
    expect(await b.agentRepeats()).toBe('inserted');
    const copy = (await b.facts()).find(f => f.live && f.row_num === 2)!;
    expect(copy.visibility).toBe('private');
    await b.byHand(b.text().replace(/\| 2( \|.*\n)/, '$&| 3$1'));
    await b.set('DELETE FROM trust_proposals WHERE related_id <> $1', [copy.id]);
    await b.set('DELETE FROM facts WHERE row_num=3');
    for (let night = 0; night < 2; night++) {
      await b.night();
      expect(await b.everyoneHears()).toBe(false);
    }
  });

  scenario('a fact that somebody writes on the page for everyone stays there below two repetitions', async b => {
    await repeated(b);
    expect(await b.agentRepeats()).toBe('inserted');
    await b.byHand(b.text().replace(/\| 3( \|.*\n)/, (row, rest) => `${row}| 4${rest.replace('origin: user, told to an agent', '')}`));
    await staysOpen(b);
    expect((await b.facts()).filter(f => f.live).map(f => [f.visibility, f.row_num])).toEqual([['private', 1], ['private', 2], ['private', 3], ['world', 4]]);
  });

  scenario('a second repetition that has no fact of its own stays a repeat after the owner forgets his fact', async b => {
    const { own, copy } = await repeated(b);
    await b.nightOf897(copy.id);
    await b.night();
    await b.byHand(b.text().replace(/\| 2( \|.*\n)/, '$&| 3$1'));
    await b.set('UPDATE facts SET expired_at=now(), row_num=NULL WHERE row_num=3');
    await b.set("UPDATE trust_proposals SET status='superseded' WHERE related_id <> $1", [copy.id]);
    await b.byHand(b.text().replace(/\| 1 \|.*\n/, ''));
    await b.set('UPDATE facts SET expired_at=now(), row_num=NULL WHERE row_num=3');
    expect((await b.facts()).some(f => f.id === own.id && f.live)).toBe(false);
    for (let night = 0; night < 2; night++) {
      await b.night();
      expect(await b.everyoneHears()).toBe(false);
    }
  });

  for (const [when, before] of [
    ['an agent repeated it', async () => {}],
    ['an older version ended the repetition', (b: Brain, id: number) => b.nightOf897(id)],
    ['0.60.898.0 saved the repetition anew', async (b: Brain, id: number) => { await b.nightOf897(id); await b.nightOf898(); }],
  ] as const) scenario(`a fact that somebody writes on the page for everyone after ${when} stays there for everyone`, async b => {
    const { copy } = await repeated(b);
    await before(b, copy.id);
    await b.byHand(belowTheRepetition(b.text()));
    await staysOpen(b);
    expect((await b.facts()).filter(f => f.live).map(f => [f.visibility, f.row_num])).toEqual([['private', 1], ['private', 2], ['world', 3]]);
  });

  for (const [when, before] of [
    ['an older version ended it', async () => {}],
    ['0.60.898.0 saved it anew', (b: Brain) => b.nightOf898()],
    ['it came back', (b: Brain) => b.night()],
  ] as const) scenario(`a row that somebody deletes after ${when} and writes again for everyone is a new one`, async b => {
    const { own, copy } = await repeated(b);
    await b.nightOf897(copy.id);
    await before(b);
    const row = b.text().match(/\| 2 \|.*\n/)![0];
    await b.byHand(b.text().replace(row, ''));
    await b.night();
    expect((await b.facts()).filter(f => f.live)).toEqual([own]);
    await b.byHand(b.text().replace(/\| 1 \|.*\n/, `$&${row.replace(/origin: user, told to an agent/, '')}`));
    await staysOpen(b);
    expect((await b.facts()).find(f => f.id === copy.id)!.live).toBe(false);
  });
});
