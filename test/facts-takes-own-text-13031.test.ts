/**
 * Ways a rewrite of a page's facts or takes table used to lose or miss text (#13031). Each test states what should happen: refuse the write, or keep the text. Case 1 is the purge, because it
 * also edits the saved versions and cannot be undone. Both engines; synthetic data only.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runRepairCommand } from '../src/commands/repair.ts';
import { insertProposal } from '../src/core/ai/decide/proposals-store.ts';
import { writeSpeakerSidecar } from '../src/core/context/session-speaker.ts';
import { FACTS_FENCE_BEGIN as FB, FACTS_FENCE_END as FE } from '../src/core/facts-fence.ts';
import { applyProposalAction } from '../src/core/facts/proposal-supersede.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { operationsByName } from '../src/core/operations.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { TAKES_FENCE_BEGIN as TB, TAKES_FENCE_END as TE } from '../src/core/takes-fence.ts';
import { managedBrain, type ManagedBrain } from './helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

const slug = 'people/alice-example';
const FH = '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|';
const REORDERED = '| # | kind | claim | visibility | confidence | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|';
const row = (n: number, claim: string) => `| ${n} | ${claim} | fact | 1.0 | world | medium | 2026-01-01 |  | test |  |`;
const UNREADABLE = '| x | hand kept row |'; // most cells are missing, so the parser skips it
const NOTE = 'My own note in the table.';
const page = (body: string) => `---\ntitle: Alice Example\ntype: person\n---\n# Alice Example\n\n${body}\n`;
const facts = (lines: string[], header = FH) => `## Facts\n\n${FB}\n${header}\n${lines.join('\n')}\n${FE}`;
const op = ({ ctx }: Pick<ManagedBrain, 'ctx'>, name: string, params: object) =>
  operationsByName[name]!.handler(ctx, { request_id: randomUUID(), ...params }) as Promise<Record<string, any>>;
const stored = async (engine: ManagedBrain['engine']) => { const p = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.page; return `${p.compiled_truth}\n${p.timeline}`; };
/** The local tool call of a brain that is not managed. */
const local = async (engine: ManagedBrain['engine'], name: string, params: Record<string, unknown>) =>
  JSON.parse(((await dispatchToolCall(engine, name, params, { remote: false })) as { content: Array<{ text: string }> }).content[0]!.text) as Record<string, any>;
const refused = (run: Promise<unknown>) => run.then(() => false, () => true);

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  describe(`text in a rewritten table (${backend})`, () => {
    let close = async () => {};
    afterEach(async () => { await close(); close = async () => {}; });
    async function plain() {
      const opened = await isolatedSharedSkillsEngine(databaseUrl);
      close = opened.close;
      return opened.engine;
    }

    test('1. a purge keeps a note in the table, on the page and in every saved version', () => managedBrain(async b => {
      const body = (x: string) => page(`${x}\n\n${facts([row(1, 'Alice works at Acme'), row(2, 'Alice likes tea'), NOTE])}`);
      await op(b, 'put_page', { slug, content: body('First text.') });
      await op(b, 'put_page', { slug, content: body('Second text.'), expected_revision: (await b.engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision });
      const [f] = await b.engine.executeRaw<{ id: number }>("SELECT id FROM facts WHERE fact='Alice likes tea'");
      const dry = await op(b, 'purge_fact', { id: Number(f!.id), dry_run: true });
      await op(b, 'purge_fact', { id: Number(f!.id), confirm: dry.confirm_token, expected_revision: dry.expected_revision });
      const [v] = await b.engine.executeRaw<{ versions: number; noted: number; purged: number }>(`SELECT count(*)::int AS versions,
        count(*) FILTER (WHERE strpos(v.compiled_truth, $2) > 0)::int AS noted, count(*) FILTER (WHERE strpos(v.compiled_truth, 'likes tea') > 0)::int AS purged
        FROM page_versions v JOIN pages p ON p.id = v.page_id WHERE p.slug = $1`, [slug, NOTE]);
      const text = await stored(b.engine);
      expect({ live: text.includes(NOTE), gone: !text.includes('likes tea'), noted: v!.noted, purged: v!.purged }).toEqual({ live: true, gone: true, noted: v!.versions, purged: 0 });
    }, { databaseUrl }), 180_000);

    test('2. saving a fact or a take refuses, or keeps the note and 1,200', () => managedBrain(async b => {
      const takes = `## Takes\n\n${TB}\n| # | claim | kind | who | weight | since | source | resolved | quality | evidence | value | unit | by | mine |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|---|\n| 1 | Acme hits target | bet | world | 0.7 | 2026-01 | memo | 2026-04-30 | correct | Q2 | 1,200 | usd | alice-example | my cell |\n${TE}`;
      await op(b, 'put_page', { slug, content: page(`${facts([row(1, 'Alice works at Acme'), NOTE])}\n\n${takes}`) });
      await refused(op(b, 'remember', { fact: 'Alice moved to Paris', entity: slug, provenance: 'test', visibility: 'world', wait_ms: 30_000 }));
      await refused(op(b, 'takes_add', { slug, claim: 'New take', kind: 'take', holder: 'world', weight: 0.5 }));
      const text = await stored(b.engine);
      expect({ note: text.includes(NOTE), column: text.includes('my cell'), number: text.includes('1,200') }).toEqual({ note: true, column: true, number: true });
    }, { databaseUrl }), 180_000);

    test('3. repair duplicate-facts keeps a row it cannot read', async () => {
      const engine = await plain();
      const same = 'Alice Example prefers email.';
      await local(engine, 'put_page', { slug, content: page(facts([row(1, same), row(2, same)])) });
      await importFromContent(engine, slug, page(facts([row(1, same), row(2, same), UNREADABLE])), { noEmbed: true, sourceId: 'default' });
      const repair = async (args: string[]) => {
        const lines: string[] = [], log = console.log;
        console.log = (...a: unknown[]) => { lines.push(a.join(' ')); };
        try { await runRepairCommand(engine, ['duplicate-facts', ...args, '--json']); } finally { console.log = log; }
        return JSON.parse(lines.join('\n')).results[0];
      };
      expect(await stored(engine)).toContain('hand kept row');
      const preview = await repair([]);
      if (preview.residuals.copies_to_retire > 0) await repair(['--apply', '--expect', preview.preview_hash, '--yes']);
      expect(await stored(engine)).toContain('hand kept row');
    }, 180_000);

    test('4. accepting a proposal ends the old fact in the page too, or refuses and leaves it pending', async () => {
      const engine = await plain();
      const lines = [row(1, 'Alice leads research'), row(2, 'Alice leads design')];
      await local(engine, 'put_page', { slug, content: page(facts(lines)) });
      const id = async (fact: string) => Number((await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact = $1', [fact]))[0]!.id);
      const proposal = (await insertProposal(engine, { source_id: 'default', sweep_id: 'sweep-1', pair_index: 0, new_fact_id: await id('Alice leads design'), old_fact_id: await id('Alice leads research'),
        direction: 'new_supersedes_old', p_supersede: 0.8, threshold: 0.8, proposal_floor: 0.5, model_resolved: 'jev-1.13.0' }))!;
      await importFromContent(engine, slug, page(facts([...lines, UNREADABLE])), { noEmbed: true, sourceId: 'default' });
      const answer = await applyProposalAction(engine, proposal, 'accept').then(r => r.status as string, () => 'refused');
      const struck = (await stored(engine)).includes('~~Alice leads research~~');
      const [p] = await engine.executeRaw<{ status: string }>('SELECT status FROM decide_proposals WHERE id = $1', [proposal]);
      expect({ answer, struck, status: p!.status }).toEqual(struck ? { answer: 'accepted', struck, status: 'accepted' } : { answer: 'refused', struck, status: 'pending' });
    }, 180_000);

    test('5. forget refuses, or strikes the fact, when the table has reordered columns and an unreadable row', async () => {
      const engine = await plain();
      const claim = 'Alice dislikes purple umbrellas.';
      await local(engine, 'put_page', { slug, content: page(facts([row(1, claim)])) });
      const broken = page(facts([`| 1 | fact | ${claim} | world | 1.0 | medium | 2026-01-01 |  | test |  |`, '| x | broken |'], REORDERED));
      await importFromContent(engine, slug, broken, { noEmbed: true, sourceId: 'default' });
      expect(await stored(engine)).toContain('| x | broken |');
      const [f] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact = $1 AND expired_at IS NULL', [claim]);
      const answer = await local(engine, 'forget', { id: String(f!.id) }).catch(() => ({ expired: false }));
      expect({ forgotten: answer.expired === true, struck: (await stored(engine)).includes(`~~${claim}~~`) }).toEqual(answer.expired === true ? { forgotten: true, struck: true } : { forgotten: false, struck: false });
    }, 180_000);

    test('6. a connected agent that sends a page back without the table is refused, and the note stays', async () => {
      const engine = await plain();
      await importFromContent(engine, slug, page(facts([row(1, 'Alice works at Acme'), NOTE])), { noEmbed: true, sourceId: 'default' });
      await engine.executeRaw("INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, scope, source_id) VALUES ('example-client', 'x', 'example-client', 'read write', 'default')");
      const auth = { clientId: 'example-client', token: 'example', scopes: ['read', 'write'], sourceId: 'default', principal: { kind: 'oauth_client' as const, id: 'example-client' } };
      const asAgent = async (name: string, params: Record<string, unknown>) =>
        JSON.parse(((await dispatchToolCall(engine, name, params, { remote: true, transport: 'http', auth, sourceId: 'default' })) as { content: Array<{ text: string }> }).content[0]!.text) as Record<string, any>;
      const read = await asAgent('get_page', { slug, include_content: true });
      expect(read.content).not.toContain(NOTE);
      const answer = await asAgent('put_page', { slug, content: page('Rewritten.'), expected_revision: read.revision, request_id: randomUUID() });
      expect(await stored(engine)).toContain(NOTE);
      expect(answer.reason).toBe('target_fence_malformed');
    }, 180_000);

    test('7. adding a take keeps the resolution cells of a take without a quality', () => managedBrain(async b => {
      const takes = `## Takes\n\n${TB}\n| # | claim | kind | who | weight | since | source | resolved | quality | evidence | value | unit | by |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|\n| 1 | Acme hits target | bet | world | 0.7 | 2026-01 | memo | 2026-04-30 |  | Q2 letter | 12 | USD | people/bob-example |\n${TE}`;
      await op(b, 'put_page', { slug, content: page(takes) });
      const cells = ['2026-04-30', 'Q2 letter', '| 12 |', 'USD', 'people/bob-example'];
      for (const cell of cells) expect(await stored(b.engine)).toContain(cell);
      await refused(op(b, 'takes_add', { slug, claim: 'New take', kind: 'take', holder: 'world', weight: 0.5 }));
      const text = await stored(b.engine);
      expect(cells.filter(cell => !text.includes(cell))).toEqual([]);
    }, { databaseUrl }), 180_000);

    test('8. repair agent-session-facts keeps a takes row it cannot read', async () => {
      const base = mkdtempSync(join(tmpdir(), 'own-text-'));
      try {
        const corpus = join(base, 'corpus');
        mkdirSync(join(corpus, 'sourced'), { recursive: true });
        writeFileSync(join(corpus, 'sess-agent.txt'), '[user]\nPlease triage the open issues.\n\n[assistant]\nOn it.');
        writeSpeakerSidecar(corpus, 'sess-agent', { principal: 'worker-a', source: 'env' }, 'claude');
        const claim = 'Alice prefers terse updates';
        const content = page(`## Takes\n\n${TB}\n| # | claim | kind | who | weight | since | source |\n|---|---|---|---|---|---|---|\n| 1 | ${claim} | fact | self | 0.8 | 2026-10 | hook:writeback |\n| 2 | My own unrelated take | take | world | n/a | 2026-10 | memo |\n${TE}`);
        await managedBrain(async ({ engine }) => {
          await engine.setConfig('dream.synthesize.session_corpus_dir', corpus);
          await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
            const [take] = await tx.executeRaw<{ id: number }>(`INSERT INTO takes (page_id,row_num,claim,kind,holder,weight,since_date,source,active)
              SELECT id,1,$1,'fact','self',0.8,'2026-10-01','hook:writeback',true FROM pages WHERE slug=$2 AND source_id='default' RETURNING id`, [claim, slug]);
            await tx.executeRaw(`INSERT INTO facts (source_id,entity_slug,fact,kind,visibility,source,source_session,attributed_to,consolidated_into,consolidated_at)
              VALUES ('default',$1,$2,'preference','private','hook:writeback','sess-agent','user',$3,now())`, [slug, claim, take!.id]);
          }, TEST_WRITE_ATTRIBUTION));
          const repair = async (args: string[]) => {
            const lines: string[] = [], log = console.log;
            console.log = (...a: unknown[]) => { lines.push(a.join(' ')); };
            try { await runRepairCommand(engine, ['agent-session-facts', ...args, '--json']); } finally { console.log = log; }
            return JSON.parse(lines.join('\n')).results[0];
          };
          const preview = await repair([]);
          expect(preview.residuals.takes_to_retire).toBe(1);
          await refused(repair(preview.apply_command.split(' ').slice(3)));
          expect(await stored(engine)).toContain('My own unrelated take');
        }, { databaseUrl, setup: async ({ engine, root }) => {
          await importFromContent(engine, slug, content, { noEmbed: true, sourceId: 'default' });
          await engine.executeRaw("UPDATE pages SET source_path=$1 WHERE slug=$2 AND source_id='default'", [`${slug}.md`, slug]);
          mkdirSync(join(root, 'people'), { recursive: true });
          writeFileSync(join(root, `${slug}.md`), content);
        } });
      } finally { rmSync(base, { recursive: true, force: true }); }
    }, 180_000);
  });
}
