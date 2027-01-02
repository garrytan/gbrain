/**
 * Forgetting a private fact takes an agent's repetition of it along: the row that waits for the owner's answer, its question,
 * and what an edit, a night or a sync would make of them. A fact that somebody told for everyone in the same words stays.
 * Made-up data, no model call. PGLite, and Postgres through testBackends().
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resetGateway } from '../src/core/ai/gateway.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { createPgliteBackup, restorePgliteBackup } from '../src/core/backup/snapshot.ts';
import { purgeLinesFromDatabase, purgeMirrorPath, readPurgeRecord } from '../src/core/belief/purge-mirror.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { dropHeldFenceRows } from '../src/core/eligibility/stamp.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { extractFactsFromFenceText } from '../src/core/facts/extract-from-fence.ts';
import { parseFactsFenceFor } from '../src/core/facts-fence.ts';
import { factFenceItems, factPreimages, factRetireItem } from '../src/core/generations/adapters/fact-rows.ts';
import { FACT_FENCE_KIND, publishFenceGeneration, readFenceBlocks } from '../src/core/generations/fence.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { withCoordinatedWrite, withTrustPromotion } from '../src/core/persistence/context.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { askToWiden } from '../src/core/trust/fence-guard.ts';
import { decideTrustProposal } from '../src/core/trust/proposals.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { openFileBeliefBrain, withFileBeliefBrain, type BeliefBrain } from './helpers/belief-ledger.ts';
import { durableGitRepo, git } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { withoutOriginal } from './helpers/purge-restored.ts';
import { testBackends } from './helpers/test-backends.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

type Json = Record<string, any>;
const KARIN = 'people/karin-example', TEA = 'Karin Example likes tea';
const row = (n: number, visibility: string) => `| ${n} | ${TEA} | fact | 1.0 | ${visibility} | medium |  |  | chat |  |`;
const page = ['---', 'title: Karin Example', 'type: person', '---', 'Short.', '', '## Facts', '', '<!--- gbrain:facts:begin -->', '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
  `|${'---|'.repeat(10)}`, row(1, 'private'), '<!--- gbrain:facts:end -->', ''].join('\n');
/** The page that holds facts about people without a page of their own. */
const HOLDING = 'memory/unattributed', ALICE = 'people/alice-example', CHARLIE = 'people/charlie-example';
const heldRow = (n: number, visibility: string, who: string) => `${row(n, visibility)} ${who} |`;
const holdingPage = page.replace('Karin Example', 'Unattributed').replace('type: person', 'type: note').replace('| context |', '| context | entity |').replace('|---|', '|---|---|').replace(row(1, 'private'), heldRow(1, 'private', ALICE));
afterEach(() => resetGateway());

class Brain {
  constructor(readonly engine: BrainEngine, readonly ctx: OperationContext, readonly root: string) {}
  get guest(): OperationContext { return { ...this.ctx, remote: true, takesHoldersAllowList: ['world'] }; }
  slug = KARIN;
  who = KARIN;
  get file() { return join(this.root, `${this.slug}.md`); }
  op = (name: string, params: Json, ctx = this.ctx) => operationsByName[name]!.handler(ctx, { ...(operationsByName[name]!.mutating ? { request_id: randomUUID() } : {}), ...params }) as Promise<Json>;
  told = async (params: Json, ctx = this.ctx) => (await this.op('remember', { entity: this.who, fact: TEA, kind: 'preference', provenance: 'chat', ...params }, ctx)).status as string;
  forget = async (id: number) => { await settleManagedGitEffects(this.engine); await this.op('forget', { id: String(id) }); await settleManagedGitEffects(this.engine); };
  purge = async (id: number) => {
    await settleManagedGitEffects(this.engine);
    const dry = await this.op('purge_fact', { id, dry_run: true });
    await this.op('purge_fact', { id, confirm: dry.confirm_token, expected_revision: dry.expected_revision });
    await settleManagedGitEffects(this.engine);
  };
  facts = async () => (await this.engine.executeRaw<{ id: number; visibility: string; live: boolean; who: string }>('SELECT id, visibility, expired_at IS NULL AS live, entity_slug AS who FROM facts WHERE fact=$1 ORDER BY id', [TEA])).map(f => ({ ...f, id: Number(f.id) }));
  live = async () => (await this.facts()).filter(f => f.live);
  asked = async () => (await this.engine.executeRaw<{ id: number }>("SELECT id FROM trust_proposals WHERE status='pending'")).map(p => Number(p.id));
  withdrawn = async () => (await this.engine.executeRaw<{ visibility: string }>('SELECT visibility FROM fact_withdrawals ORDER BY visibility')).map(w => w.visibility);
  /** The reads that give another reader these words. */
  shown = async () => {
    const found: string[] = [];
    for (const [name, params] of [['get_page', { slug: this.slug }], ['search', { query: 'Karin tea' }], ['recall', { entity: this.who }], ['get_versions', { slug: this.slug, include_body: true }]] as const) {
      if (JSON.stringify(await this.op(name, params, this.guest)).includes(TEA)) found.push(name);
    }
    return found;
  };
  night = async () => {
    await settleManagedGitEffects(this.engine);
    await runExtractFacts(this.engine, { sourceId: 'default', deferEmbedding: true });
    await settleManagedGitEffects(this.engine);
  };
  sync = async () => {
    await settleManagedGitEffects(this.engine);
    await performManagedSync(this.engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true });
    await settleManagedGitEffects(this.engine);
  };
  byHand = async (content: string) => {
    await settleManagedGitEffects(this.engine);
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, content);
    git(this.root, 'add', '-A', '.');
    git(this.root, 'commit', '-qm', 'by hand');
    await this.sync();
  };
  text = () => readFileSync(this.file, 'utf8');
  edits = 0;
  edit = () => this.byHand(this.text().replace(/Short\.( \d+)?/, `Short. ${++this.edits}`));
  /** What `forget` of the private fact did before it took the repetition along. */
  forgottenBefore = async () => {
    await settleManagedGitEffects(this.engine);
    await this.engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
      await tx.executeRaw("INSERT INTO fact_withdrawals(source_id,visibility,subject,fact_hash,withdrawn_at) VALUES ('default','private',$1,gbrain_fact_fingerprint($2),now())", [this.who, TEA]);
      await tx.executeRaw("UPDATE facts SET expired_at=now(), valid_until=now() WHERE fact=$1 AND visibility='private'", [TEA]);
    }, TEST_WRITE_ATTRIBUTION));
  };
  /** What the nightly run of 0.60.897.0 did with a later row in the words of an earlier private one. */
  nightOf897 = async (id: number) => {
    await settleManagedGitEffects(this.engine);
    await this.engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
      const stored = (await tx.getPage(this.slug, { sourceId: 'default' }))!, retire = await factPreimages(tx, 'default', [id]);
      const rows = extractFactsFromFenceText(parseFactsFenceFor(this.text(), { slug: this.slug }).facts, this.slug, 'default').filter(f => f.row_num !== 2);
      expect((await publishFenceGeneration(tx, { kind: FACT_FENCE_KIND, sourceId: 'default', slug: this.slug, read: readFenceBlocks(stored, 'facts'), writer: 'extract_facts', items: factFenceItems(rows), retire: retire.map(factRetireItem) })).state).not.toBe('held');
      await tx.expireAndDetachFact('default', id);
    }, TEST_WRITE_ATTRIBUTION));
  };
}

const holdingBrain = (content: string) => async (b: Brain) => {
  await b.engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id='default'`);
  b.slug = HOLDING;
  b.who = ALICE;
  await b.byHand(content);
};

for (const backend of testBackends()) describe(backend, () => {
  const scenario = (name: string, run: (b: Brain) => Promise<void>, first: (b: Brain) => Promise<void> = b => b.byHand(page)) => test(name, () => managedBrain(async ({ engine, ctx, root }) => {
    await engine.setConfig('embedding_disabled', 'true');
    const b = new Brain(engine, ctx, root);
    await first(b);
    await run(b);
  }, { databaseUrl: backend === 'postgres' ? process.env.DATABASE_URL : undefined, setup: ({ root }) => { writeFileSync(join(root, 'README.md'), 'Example.\n'); durableGitRepo(root, ['README.md']); } }), 120_000);

  const repeated = async (b: Brain) => {
    expect(await b.told({ content_origin: 'user_said' }, b.guest)).toBe('inserted');
    const [own, copy] = await b.live();
    expect([own!.visibility, copy!.visibility]).toEqual(['private', 'private']);
    expect(await b.asked()).toHaveLength(1);
    expect(await b.shown()).toEqual([]);
    return { own: own!.id, copy: copy!.id };
  };
  const gone = async (b: Brain) => {
    expect(await b.live()).toEqual([]);
    expect(await b.shown()).toEqual([]);
  };
  const staysGone = async (b: Brain, steps: Array<'edit' | 'night' | 'sync'>) => {
    await gone(b);
    for (const step of steps) { await b[step](); await gone(b); }
  };

  for (const steps of [['edit', 'night', 'sync', 'edit'], ['night', 'edit', 'night'], ['sync', 'edit', 'night']] as const) {
    scenario(`forgetting a private fact takes its repetition and the question along: ${steps.join(', ')}`, async b => {
      const { own } = await repeated(b);
      await b.forget(own);
      expect(await b.asked()).toEqual([]);
      expect(b.text()).not.toMatch(new RegExp(`\\| ${TEA} \\|`));
      await staysGone(b, [...steps]);
      expect(await b.asked()).toEqual([]);
    });
  }

  scenario('forgetting the repetition takes the private fact it repeats along too', async b => {
    const { copy } = await repeated(b);
    await b.forget(copy);
    expect(await b.asked()).toEqual([]);
    await staysGone(b, ['edit', 'night']);
  });

  scenario('a repetition whose question the owner refused goes with the fact', async b => {
    const { own } = await repeated(b);
    await decideTrustProposal(b.engine, (await b.asked())[0]!, 'reject', { confirmation: { via: 'tty' } });
    await b.forget(own);
    await staysGone(b, ['edit', 'night']);
  });

  scenario('a fact forgotten before the repetition went along stays away, and the question closes when it is forgotten again', async b => {
    const { own } = await repeated(b);
    await b.forgottenBefore();
    await staysGone(b, ['night', 'sync']);
    await b.forget(own);
    expect(await b.asked()).toEqual([]);
    await staysGone(b, ['edit', 'night']);
  });

  scenario('a fact forgotten before the repetition went along stays away through an edit', async b => {
    await repeated(b);
    await b.forgottenBefore();
    await staysGone(b, ['edit', 'night', 'edit']);
  });

  for (const where of ['below the repetition', 'above it'] as const) scenario(`a fact that somebody wrote for everyone ${where} stays when the private one is forgotten`, async b => {
    const { own } = await repeated(b);
    await b.byHand(where === 'above it' ? b.text().replace(row(1, 'private'), `${row(1, 'private')}\n${row(3, 'world')}`) : b.text().replace('<!--- gbrain:facts:end -->', `${row(3, 'world')}\n<!--- gbrain:facts:end -->`));
    expect((await b.live()).map(f => f.visibility)).toEqual(['private', 'private', 'world']);
    await b.forget(own);
    expect(await b.withdrawn()).toEqual(['private']);
    expect(await b.asked()).toEqual([]);
    for (const step of ['night', 'edit', 'night'] as const) {
      await b[step]();
      expect([...new Set((await b.live()).map(f => f.visibility))]).toEqual(['world']);
      expect(await b.shown()).toContain('recall');
    }
    await b.forget((await b.live())[0]!.id);
    expect(await b.withdrawn()).toEqual(['private', 'world']);
    await staysGone(b, ['edit', 'night']);
  });

  scenario('a repetition that the owner opened for everyone stays when the private fact is forgotten', async b => {
    const { own } = await repeated(b);
    expect((await decideTrustProposal(b.engine, (await b.asked())[0]!, 'accept', { confirmation: { via: 'tty' } })).status).toBe('accepted');
    await b.forget(own);
    expect(await b.withdrawn()).toEqual(['private']);
    for (const step of ['night', 'edit', 'night'] as const) { await b[step](); expect(await b.shown()).toContain('recall'); }
  });

  scenario('forgetting a fact told for everyone ends no private one in its words', async b => {
    await b.byHand(page.replace(row(1, 'private'), `${row(1, 'private')}\n${row(2, 'world')}`));
    const [own, open] = await b.live();
    await b.forget(open!.id);
    expect(await b.withdrawn()).toEqual(['world']);
    for (const step of ['night', 'edit', 'night'] as const) { await b[step](); expect((await b.live()).map(f => f.id)).toEqual([own!.id]); }
    expect(await b.shown()).toEqual([]);
  });

  scenario('the same words about somebody without a page are refused after the fact is forgotten, never saved as gone', async b => {
    const { own } = await repeated(b);
    await b.forget(own);
    const before = await b.facts();
    for (const [params, ctx] of [[{ entity: 'Bob Example', visibility: 'world' }, b.ctx], [{ entity: 'Bob Example', visibility: 'private' }, b.ctx], [{ entity: 'Bob Example', content_origin: 'user_said' }, b.guest]] as const)
      await expect(b.told(params, ctx)).rejects.toThrow('fact_withdrawn');
    expect(await b.facts()).toEqual(before);
    expect((await b.op('remember', { entity: 'Bob Example', fact: 'Bob Example likes tea', kind: 'preference', provenance: 'chat', visibility: 'world' })).status).toBe('inserted');
    expect((await b.op('recall', { entity: 'bob-example' })).facts).toHaveLength(1);
  });

  for (const how of ['forget', 'purge'] as const) scenario(`another reader hears nothing of a private fact after ${how} when it tells the same words of somebody without a page`, async b => {
    const [own] = await b.live();
    await b[how](own!.id);
    await expect(b.told({ entity: 'Bob Example', visibility: 'private' })).rejects.toThrow(how === 'forget' ? 'fact_withdrawn' : 'was purged');
    for (const [who, visibility] of [['Bob Example', 'world'], ...(how === 'forget' ? [['Charlie Example', 'private']] : [])] as const) expect(await b.told({ entity: who, visibility }, b.guest)).toBe('inserted');
  });

  scenario("forgetting a private fact leaves a member's own note in the same words as it was", async b => {
    const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(b.engine), transaction: fn => b.engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
    await addMember(b.engine, 'bob-example');
    const client = await provider.registerClientManual('bob', ['client_credentials'], 'read write', [], 'default');
    await bindCredential(b.engine, { kind: 'client', id: client.clientId }, { member: 'bob-example' });
    const { access_token } = await provider.exchangeClientCredentials(client.clientId, client.clientSecret ?? '');
    const bob = async (op: string, params: Json) => {
      const out = await dispatchToolCall(b.engine, op, params, { remote: true, transport: 'http', auth: await provider.verifyAccessToken(access_token) as unknown as AuthInfo, sourceId: 'default', takesHoldersAllowList: ['world'] });
      return JSON.parse(out.content[0]!.text) as Json;
    };
    const tell = async () => (await bob('remember', { entity: KARIN, fact: TEA, provenance: 'chat', request_id: randomUUID() })).status;
    const [own] = await b.live();
    expect(await tell()).toBe('inserted');
    const note = (await b.live()).find(f => f.id !== own!.id)!, line = () => readFileSync(join(b.root, 'memory/members/bob-example.md'), 'utf8');
    await settleManagedGitEffects(b.engine);
    expect(line()).toContain(`| ${TEA} |`);
    expect(await b.told({ content_origin: 'user_said' }, b.guest)).toBe('inserted');
    await b.forget(own!.id);
    for (const step of ['night', 'sync', 'edit', 'night'] as const) {
      await b[step]();
      expect((await b.live()).map(f => f.id)).toEqual([note.id]);
      expect(line()).toContain(`| ${TEA} |`);
      expect(await b.shown()).toEqual([]);
    }
    expect(await tell()).toBe('duplicate');
  });

  scenario('forgetting a fact told for everyone strikes no row about somebody else in the same words', async b => {
    await b.forget((await b.live()).find(f => f.who === ALICE)!.id);
    expect(b.text()).toMatch(new RegExp(`\\| 1 \\| ~~${TEA}~~ \\|.*${ALICE} \\|\\n\\| 2 \\| ${TEA} \\|.*bob-example \\|`));
  }, holdingBrain(holdingPage.replace(heldRow(1, 'private', ALICE), `${heldRow(1, 'world', ALICE)}\n${heldRow(2, 'world', 'bob-example')}`)));

  scenario('a private fact that nobody repeated is taken back alone', async b => {
    await b.forget((await b.live())[0]!.id);
    expect(await b.withdrawn()).toEqual(['private']);
    await staysGone(b, ['edit', 'night']);
  });

  for (const first of ['', 'after it was forgotten'] as const) scenario(`purging a private fact takes its repetition along ${first}`.trim(), async b => {
    const { own } = await repeated(b);
    if (first) await b.forget(own);
    await b.purge(own);
    expect(await b.facts()).toEqual([]);
    expect(b.text()).not.toContain(TEA);
    for (const step of ['edit', 'night', 'sync', 'edit'] as const) {
      await b[step]();
      expect(await b.facts()).toEqual([]);
      expect(await b.shown()).toEqual([]);
    }
  });

  scenario('a fact that somebody wrote for everyone stays when the private one is purged', async b => {
    const { own } = await repeated(b);
    await b.byHand(b.text().replace('<!--- gbrain:facts:end -->', `${row(3, 'world')}\n<!--- gbrain:facts:end -->`));
    await b.purge(own);
    for (const step of ['night', 'edit', 'night'] as const) { await b[step](); expect(await b.shown()).toContain('recall'); }
  });

  for (const how of ['forget', 'purge'] as const) scenario(`${how} of a private fact about somebody without a page takes its repetition along, and nothing that is told of somebody else`, async b => {
    const { own } = await repeated(b);
    b.who = CHARLIE;
    expect(await b.told({ visibility: 'world' })).toBe('inserted');
    await settleManagedGitEffects(b.engine);
    const charlies = (await b.live()).filter(f => f.who === CHARLIE);
    expect(charlies.map(f => f.visibility)).toEqual(['world']);
    const onlyCharlies = async () => {
      expect(await b.live()).toEqual(charlies);
      const said = async (name: string, params: Json) => JSON.stringify(await b.op(name, params, b.guest));
      expect(await said('recall', { entity: CHARLIE })).toContain(TEA);
      expect(await said('recall', { entity: ALICE })).not.toContain(TEA);
      for (const read of [await said('get_page', { slug: HOLDING }), await said('get_versions', { slug: HOLDING, include_body: true }), await said('search', { query: 'Karin tea' })]) expect(read).not.toContain(ALICE);
      expect(await said('get_page', { slug: HOLDING })).toContain(CHARLIE);
      const rows = b.text().split('\n').filter(line => line.includes(`| ${TEA} |`));
      expect(rows.map(line => line.includes(CHARLIE))).toEqual([true]);
    };
    await b[how](own);
    expect(await b.asked()).toEqual([]);
    await onlyCharlies();
    for (const step of ['edit', 'night', 'sync', 'edit', 'night'] as const) { await b[step](); await onlyCharlies(); }
    if (how === 'forget') return;
    expect((await b.facts()).map(f => f.who)).toEqual([CHARLIE]);
    const versions = await b.engine.executeRaw<{ text: string }>("SELECT v.compiled_truth || COALESCE(v.timeline, '') AS text FROM page_versions v JOIN pages p ON p.id=v.page_id WHERE p.slug=$1", [HOLDING]);
    expect(versions.filter(v => v.text.includes(ALICE))).toEqual([]);
    expect(versions.some(v => v.text.includes(CHARLIE))).toBe(true);
  }, holdingBrain(holdingPage));

  scenario('a row about somebody else stays with every reader when its fact has another number, and where a cut starts inside it', async b => {
    const { own } = await repeated(b);
    b.who = CHARLIE;
    expect(await b.told({ visibility: 'world' })).toBe('inserted');
    await settleManagedGitEffects(b.engine);
    const charlies = (await b.live()).find(f => f.who === CHARLIE)!;
    await b.engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw('UPDATE facts SET row_num=7 WHERE id=$1', [charlies.id]), TEST_WRITE_ATTRIBUTION));
    const check = async () => {
      const text = JSON.stringify(await b.op('get_page', { slug: HOLDING }, b.guest));
      expect(text).toContain(`| 3 | ${TEA} |`);
      expect(text).not.toContain(ALICE);
      const cuts = [`${heldRow(2, 'world', ALICE).slice(8)}\nAfter the table.`, `${heldRow(3, 'world', CHARLIE).slice(8)}\nAfter the table.`, `Before the table.\n${heldRow(2, 'world', ALICE).slice(0, -6)}`, `Before the table.\n${heldRow(3, 'world', CHARLIE)}`];
      const left = await dropHeldFenceRows(b.engine, cuts.map(chunk_text => ({ source_id: 'default', slug: HOLDING, chunk_text })));
      expect(left.map(cut => cut.chunk_text)).toEqual(['After the table.', cuts[1]!, 'Before the table.', cuts[3]!]);
    };
    await check();
    await b.forget(own);
    await check();
  }, holdingBrain(holdingPage));

  for (const how of ['forget', 'purge'] as const) for (const before of ['forgotten', 'ended by an older night'] as const) scenario(`${how} takes a repetition along that was ${before} before, though the owner confirmed the same of somebody else`, async b => {
    const { own, copy } = await repeated(b);
    if (before === 'forgotten') await b.forgottenBefore();
    b.who = CHARLIE;
    expect(await b.told({ visibility: 'world' })).toBe('inserted');
    const charlies = (await b.live()).filter(f => f.who === CHARLIE);
    expect(charlies).toHaveLength(1);
    await settleManagedGitEffects(b.engine);
    await b.engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => withTrustPromotion(tx, 'user_confirmed', () => tx.executeRaw("UPDATE facts SET trust_tier='user_confirmed' WHERE id=$1", [charlies[0]!.id])), TEST_WRITE_ATTRIBUTION));
    if (before !== 'forgotten') await b.nightOf897(copy);
    await b[how](own);
    for (const step of ['night', 'edit', 'night', 'sync'] as const) {
      expect(await b.live()).toEqual(charlies);
      expect(b.text().split('\n').filter(line => line.includes(`| ${TEA} |`)).map(line => line.includes(CHARLIE))).toEqual([true]);
      for (const [name, params] of [['get_page', { slug: HOLDING }], ['recall', { entity: ALICE }], ['search', { query: 'Karin tea' }]] as const) expect(JSON.stringify(await b.op(name, params, b.guest))).not.toContain(name === 'recall' ? TEA : ALICE);
      await b[step]();
    }
  }, holdingBrain(holdingPage));

  scenario('forgetting a fact once more strikes the row of its repetition, when its own row was struck before', async b => {
    const { own } = await repeated(b);
    await b.forgottenBefore();
    await b.byHand(b.text().replace(`| 1 | ${TEA} |`, `| 1 | ~~${TEA}~~ |`));
    expect(b.text()).toContain(`| 2 | ${TEA} |`);
    await b.forget(own);
    expect(b.text()).toContain(`| 2 | ~~${TEA}~~ |`);
    await staysGone(b, ['night', 'edit', 'night', 'sync']);
  }, holdingBrain(holdingPage));

  for (const how of ['forget', 'purge'] as const) scenario(`${how} once more ends a repetition about somebody without a page that an edit gave a fact of its own before`, async b => {
    const { own, copy } = await repeated(b);
    await b.forgottenBefore();
    await b.byHand(b.text().replace(`| 1 | ${TEA} |`, `| 1 | ~~${TEA}~~ |`));
    await b.engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
      await tx.executeRaw('UPDATE facts SET row_num=NULL WHERE id=$1', [copy]);
      await tx.executeRaw(`INSERT INTO facts(source_id,entity_slug,fact,kind,visibility,notability,confidence,source,source_markdown_slug,row_num,trust_tier,write_origin)
        SELECT source_id,entity_slug,fact,kind,'world',notability,confidence,source,$2,2,trust_tier,write_origin FROM facts WHERE id=$1`, [copy, HOLDING]);
    }, TEST_WRITE_ATTRIBUTION));
    expect((await b.live()).map(f => f.visibility)).toEqual(['world']);
    await b[how](own);
    expect(await b.asked()).toEqual([]);
    await staysGone(b, ['night', 'edit', 'night', 'sync']);
    b.who = CHARLIE;
    expect(await b.told({ visibility: 'world', fact: 'Charlie Example has a blue kettle' })).toBe('inserted');
  }, holdingBrain(holdingPage));

  scenario('a fact about somebody without a page that was repeated is taken back for everyone too, and saying it again is refused', async b => {
    const { own } = await repeated(b);
    await b.forget(own);
    expect(await b.withdrawn()).toEqual(['private', 'world']);
    await expect(b.told({ content_origin: 'user_said' }, b.guest)).rejects.toThrow('fact_withdrawn');
    await staysGone(b, ['night', 'edit', 'night']);
  }, holdingBrain(holdingPage));

  for (const how of ['forget', 'purge'] as const) scenario(`${how} takes a repetition along whose row still has the name from before the person had a page`, async b => {
    const { own } = await repeated(b);
    await settleManagedGitEffects(b.engine);
    await b.byHand(b.text().split('\n').map(line => line.startsWith('| 2 |') ? line.replace(ALICE, 'alice-example') : line).join('\n'));
    await b.engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw("UPDATE facts SET entity_slug=$1 WHERE entity_slug='alice-example'", [ALICE]), TEST_WRITE_ATTRIBUTION));
    await b[how](own);
    for (const step of ['night', 'edit', 'night', 'sync'] as const) {
      expect(how === 'purge' ? await b.facts() : await b.live()).toEqual([]);
      expect(b.text()).not.toContain(how === 'purge' ? TEA : `| ${TEA} |`);
      expect(await b.shown()).toEqual([]);
      await b[step]();
    }
  }, holdingBrain(holdingPage));

  scenario('a purge takes the rows about a name without a page along too', async b => {
    expect((await b.live()).map(f => f.who).sort()).toEqual(['alice-example', ALICE]);
    await b.purge((await b.live()).find(f => f.who === ALICE)!.id);
    for (const step of ['night', 'edit', 'night', 'sync'] as const) {
      expect(await b.facts()).toEqual([]);
      expect(b.text()).not.toContain(TEA);
      const versions = await b.engine.executeRaw<{ text: string }>("SELECT v.compiled_truth || COALESCE(v.timeline, '') AS text FROM page_versions v JOIN pages p ON p.id=v.page_id WHERE p.slug=$1", [HOLDING]);
      expect(versions.filter(v => v.text.includes(TEA))).toEqual([]);
      await b[step]();
    }
  }, holdingBrain(holdingPage.replace(heldRow(1, 'private', ALICE), `${heldRow(1, 'world', ALICE)}\n${heldRow(2, 'world', 'alice-example')}`)));
});

describe('a restored brain', () => {
  const SOURCE = 'restored-example';
  test('a replayed purge takes the repetition along, and nothing that is told of somebody else', async () => {
    await withFileBeliefBrain(SOURCE, async fb => {
      const state = async (b: BeliefBrain) => {
        const text = (await b.engine.executeRaw<{ text: string }>('SELECT compiled_truth AS text FROM pages WHERE slug=$1', [HOLDING])).concat(await b.engine.executeRaw<{ text: string }>('SELECT v.compiled_truth AS text FROM page_versions v JOIN pages p ON p.id=v.page_id WHERE p.slug=$1', [HOLDING])).map(p => p.text);
        return { alice: text.filter(t => t.includes(ALICE)).length, charlie: text[0]!.includes(CHARLIE),
          tombstones: (await b.engine.executeRaw<{ t: string }>("SELECT visibility || ' ' || subject AS t FROM fact_purges ORDER BY 1")).map(r => r.t) };
      };
      await fb.open(async b => {
        await b.put(HOLDING, holdingPage.replace(heldRow(1, 'private', ALICE), [heldRow(1, 'private', ALICE), heldRow(2, 'world', ALICE), heldRow(3, 'world', CHARLIE)].join('\n')));
        const ids = (await b.engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1 ORDER BY row_num', [TEA])).map(f => Number(f.id));
        expect(ids).toHaveLength(3);
        await b.engine.transaction(tx => withCoordinatedWrite(tx, [SOURCE], async () => {
          await tx.executeRaw("UPDATE facts SET visibility='private' WHERE id=$1", [ids[1]]);
          // Somebody else's row is in the text and not read into the facts yet.
          await tx.executeRaw('DELETE FROM facts WHERE id=$1', [ids[2]]);
await askToWiden(tx, SOURCE, HOLDING, new Map([[2, { from: 'private', copy: { id: ids[0]!, trust_tier: 'user_confirmed' } }]]) as never);
        }, TEST_WRITE_ATTRIBUTION));
      });
      const archive = join(fb.home, 'example.gbrain-backup'), into = join(fb.home, 'restored');
      await createPgliteBackup({ root: fb.home, output: archive });
      const live = await fb.open(async b => {
        const [own] = await b.engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1 AND row_num=1', [TEA]), purge = operationsByName.purge_fact!;
        const dry = await purge.handler(b.ctx, { id: Number(own!.id), dry_run: true }) as Json;
        await purge.handler(b.ctx, { id: Number(own!.id), confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id: randomUUID() });
        const facts = (lines: Awaited<ReturnType<typeof purgeLinesFromDatabase>>) => lines.flatMap(line => line.kind === 'intent' ? line.facts.map(f => `${f.visibility} ${f.subject} ${f.added === true}`) : []).sort();
        expect(facts(await purgeLinesFromDatabase(b.engine))).toEqual(facts(readPurgeRecord(purgeMirrorPath()).lines));
        return state(b);
      });
      expect(live).toEqual({ alice: 0, charlie: true, tombstones: [`private ${HOLDING}`, `private ${ALICE}`, `world ${ALICE}`] });
      await withoutOriginal(fb.home, () => restorePgliteBackup({ archive, into }));
      const { brain, close } = await openFileBeliefBrain(join(into, '.gbrain', 'brain.pglite'), SOURCE, join(into, 'content'));
      try { expect(await state(brain)).toEqual(live); } finally { await close(); }
    });
  }, 300_000);
});
