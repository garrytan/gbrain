/**
 * 1. Protects: `gbrain think --take` never puts a sentence made from a private page, a private fact or someone else's take
 *    on a page that others read (its file, its takes, a remote read). The owner is told why, still has the answer, and can
 *    put the take on a private page.
 * 2. Fails when: persist-take.ts stops asking what the answer was made from, or starts refusing answers made only from
 *    open pages, from the anchor page itself or from takes the same person already holds.
 * 3. Existing coverage: test/model-input-privacy.test.ts pins `--save`; test/think-persist-take.test.ts and
 *    test/think-save-managed.test.ts pin how a take is written.
 * 4. Real seams: runThink's own gather with a stubbed model, a managed and an unmanaged checkout, remote takes_list, on
 *    PGLite and Postgres (DATABASE_URL).
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { runThink } from '../src/core/think/index.ts';
import { persistTakeFromSynthesis } from '../src/core/think/persist-take.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const ALICE = 'people/alice-example';
const DIARY = 'notes/alice-diary';
const SECRET = 'Alice Example is being treated for a serious illness.';
const OPEN = 'Alice Example runs the harbour yard.';

const put = (ctx: OperationContext, slug: string, front: string, body: string) =>
  operationsByName.put_page!.handler(ctx, { slug, content: `---\n${front}\n---\n\n${body}\n`, request_id: randomUUID() });

async function take(engine: BrainEngine, question: string, answer: string, anchor: string) {
  const result = await runThink(engine, { question, anchor, remote: false, sourceId: 'default', stubResponse: { answer, citations: [], gaps: [] } });
  const read = result.taint_refs!.flatMap(ref => 'slug' in ref ? [ref.slug] : []);
  return { read, result, persisted: await persistTakeFromSynthesis(engine, result, { anchor, sourceId: 'default' }) };
}

/** Every take a remote reader gets who may read the owner's takes, but no private page. */
async function remoteTakes(engine: BrainEngine): Promise<string> {
  const auth = { token: 't', clientId: 'agent-x', principal: { kind: 'oauth_client', id: 'agent-x' }, scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
  const result = await dispatchToolCall(engine, 'takes_list', {}, { remote: true, transport: 'http', sourceId: 'default', auth, takesHoldersAllowList: ['world', 'self'] } as never);
  expect(result.isError).toBeFalsy();
  return result.content.map(part => (part as { text?: string }).text ?? '').join('\n');
}

for (const backend of testBackends()) describe(`[${backend}] a take made by think`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  test('goes on an open page only when everything the answer was made from is open', () => managedBrain(async ({ engine, ctx, root }) => {
    await engine.setConfig('sync.repo_path', root);
    const file = (slug: string) => existsSync(join(root, `${slug}.md`)) ? readFileSync(join(root, `${slug}.md`), 'utf8') : '';
    await put(ctx, ALICE, 'type: person\ntitle: Alice Example', `${OPEN} She likes boats.`);

    const open = await take(engine, 'what does alice example run', OPEN, ALICE);
    expect(open.read).toEqual([ALICE]);
    expect(open.persisted).toMatchObject({ take_row: 1, warnings: [] });
    const second = await take(engine, 'does alice example run the harbour yard', 'Alice Example will keep the harbour yard.', ALICE);
    expect(second.persisted).toMatchObject({ take_row: 2, warnings: [] });

    await put(ctx, DIARY, 'type: note\ntitle: Alice diary\nvisibility: private', `${SECRET} She asked me to tell nobody about the illness.`);
    const hidden = await take(engine, 'how is alice example with her illness', SECRET, ALICE);
    expect(hidden.read).toContain(DIARY);
    expect(hidden.result.answer).toContain(SECRET);
    expect(hidden.persisted.take_row).toBeNull();
    expect(hidden.persisted.warnings).toEqual([expect.stringMatching(/^TAKE_SKIPPED_PRIVATE_INPUT: .*people\/alice-example.*--save/)]);
    await settleManagedGitEffects(engine);
    expect(file(ALICE)).not.toContain(SECRET);
    expect(await remoteTakes(engine)).toContain(OPEN);
    expect(await remoteTakes(engine)).not.toContain(SECRET);

    const kept = await take(engine, 'how is alice example with her illness', SECRET, DIARY);
    expect(kept.persisted).toMatchObject({ take_row: 1, warnings: [] });
    expect(await engine.executeRaw('SELECT p.slug FROM takes t JOIN pages p ON p.id=t.page_id WHERE t.claim=$1', [SECRET])).toEqual([{ slug: DIARY }]);
    expect(await remoteTakes(engine)).not.toContain(SECRET);
    expect(file(DIARY)).toContain(`| 1 | ${SECRET} | take |`);
  }, { databaseUrl }), 240_000);

  test('is judged the same on a brain without managed persistence', async () => {
    const lease = await isolatedSharedSkillsEngine(databaseUrl);
    try {
      const { engine } = lease;
      const page = async (slug: string, body: string, visibility?: string) => Number((await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: body, frontmatter: visibility ? { visibility } : {} })).id);
      const anchor = await page(ALICE, OPEN);
      const diary = await page(DIARY, SECRET, 'private');
      const [fact] = await engine.executeRaw<{ id: number }>(`INSERT INTO facts (source_id, fact, kind, source, visibility) VALUES ('default', $1, 'fact', 'test', 'private') RETURNING id`, [SECRET]);
      const [mine] = await engine.executeRaw<{ id: number }>(`INSERT INTO takes (page_id, row_num, claim, kind, holder) VALUES ($1, 1, $2, 'take', 'self') RETURNING id`, [anchor, OPEN]);
      const [hers] = await engine.executeRaw<{ id: number }>(`INSERT INTO takes (page_id, row_num, claim, kind, holder) VALUES ($1, 2, 'Boats are safe.', 'take', 'people/bob-example') RETURNING id`, [anchor]);
      const [mineOnDiary] = await engine.executeRaw<{ id: number }>(`INSERT INTO takes (page_id, row_num, claim, kind, holder) VALUES ($1, 1, $2, 'take', 'self') RETURNING id`, [diary, SECRET]);
      const persist = async (taint_refs: unknown[], extra: object = {}) => (await persistTakeFromSynthesis(engine, { answer: SECRET, synthesisOk: true, taint_refs, ...extra } as never, { anchor: ALICE })).warnings.map(w => w.split(':')[0]);
      // Without a checkout every accepted take ends in the same later warning: only the check before it differs.
      for (const refs of [[{ table: 'pages', id: anchor }], [{ table: 'takes', id: mine!.id }]]) expect(await persist(refs)).toEqual(['TAKE_MIRROR_UNAVAILABLE']);
      for (const refs of [[{ table: 'pages', sourceId: 'default', slug: DIARY }], [{ table: 'facts', id: fact!.id }], [{ table: 'takes', id: hers!.id }], [{ table: 'takes', id: mineOnDiary!.id }]])
        expect(await persist(refs)).toEqual(['TAKE_SKIPPED_PRIVATE_INPUT']);
      // A page that says visibility: world is read by others, whatever another key on it says.
      await engine.executeRaw(`UPDATE pages SET frontmatter = '{"visibility":"world","access":"private"}'::jsonb WHERE id=$1`, [anchor]);
      expect(await persist([{ table: 'pages', sourceId: 'default', slug: DIARY }])).toEqual(['TAKE_SKIPPED_PRIVATE_INPUT']);
      await engine.executeRaw(`UPDATE pages SET frontmatter = '{}'::jsonb WHERE id=$1`, [anchor]);
      expect(await persist([], { quotes_hidden: true })).toEqual(['TAKE_SKIPPED_PRIVATE_INPUT']);
      expect(await persist([], { room_extra: [{ table: 'pages', sourceId: 'default', slug: DIARY }] })).toEqual(['TAKE_SKIPPED_PRIVATE_INPUT']);
    } finally { await lease.close(); }
  }, 120_000);
});
