import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { addMember } from '../src/core/access/members.ts';
import { __setChatTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { parseFactsFence, renderFactsTable } from '../src/core/facts-fence.ts';
import { runFactsPipeline } from '../src/core/facts/backstop.ts';
import { preserveOmittedFactsFence } from '../src/core/facts/preserve-put-fences.ts';
import { emptyFenceBlock } from '../src/core/generations/fence.ts';
import { operationsByName } from '../src/core/operations.ts';
import { OperationError, type OperationContext } from '../src/core/ops/contract.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { renderTakesFence } from '../src/core/takes-fence.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const sourceId = 'default';
const first = 'Acme Example opened a new office.';
const second = 'Acme Example ships orders on Fridays.';
const secret = 'Private ledger note canary6467.';
const prose = (slug: string, text = 'Original draft.') => `---\ntitle: ${slug}\ntype: note\n---\n# ${slug}\n\n${text}`;
const fence = (...claims: string[]) => `## Facts\n\n${renderFactsTable(claims.map((claim, i) => ({
  rowNum: i + 1, claim, kind: 'fact', confidence: 0.8, visibility: claim === secret ? 'private' : 'world',
  notability: 'medium', active: true,
})))}`;

async function refusal(write: Promise<unknown>) {
  try { await write; } catch (error) {
    if (error instanceof OperationError) return error;
    throw error;
  }
  throw new Error('Expected a refusal');
}

test('a marker in either section or a defective stored section leaves the caller input unchanged', () => {
  const slug = 'notes/fence-integrity';
  const incoming = { body: 'New prose.', tail: '' };
  const valid = { body: fence(first), tail: '' };
  for (const tail of [emptyFenceBlock('facts'), '<!--- gbrain:facts:begin -->', '<!--- gbrain:facts:end -->']) {
    expect(preserveOmittedFactsFence({ ...incoming, tail }, valid, slug)).toEqual({ ...incoming, tail, preserved: false });
  }
  const typoComment = preserveOmittedFactsFence({ ...incoming, tail: '<!-- gbrain:facts:typo -->' }, valid, slug);
  expect(typoComment.preserved).toBe(true);
  expect(typoComment.body).toContain(first);
  for (const stored of [
    { body: `${fence(first)}\n\n${fence(second)}`, tail: '' },
    { ...valid, tail: '<!--- gbrain:facts:begin -->' },
    { ...valid, tail: fence(second) },
    { body: fence(first).replace('0.8', 'high'), tail: '' },
  ]) expect(preserveOmittedFactsFence(incoming, stored, slug)).toEqual({ ...incoming, preserved: false });
});

test('preservation keeps the original section placement and CRLF without duplicating the heading', () => {
  const stored = { body: `Start\n\n${fence(first)}\n\nEnd`, tail: fence(second).replace('| 1 |', '| 2 |') };
  const incoming = { body: 'Start\r\n\r\nEnd', tail: 'Updated\r\n\r\n## Facts\r\n' };
  const result = preserveOmittedFactsFence(incoming, stored, 'notes/sections');
  expect(result.body).toBe(stored.body);
  expect(result.tail).toBe(`Updated\r\n\r\n${stored.tail.replaceAll('\n', '\r\n')}`);
});

for (const backend of testBackends()) {
  describe(`GST-6467 remote put_page facts fences (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    beforeAll(async () => {
      configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
      ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
    }, 120_000);
    afterAll(async () => {
      resetGateway();
      await disposePersistenceConsumer(engine);
      await close();
    });

    const call = (name: string, params: Record<string, unknown>, remote = true) => {
      const ctx: OperationContext = { engine, config: { engine: backend, embedding_disabled: true }, remote, sourceId,
        dryRun: false, logger: { info() {}, warn() {}, error() {} }, deferEmbeds: true, writeWaitMs: 30_000 };
      return operationsByName[name]!.handler(ctx, params) as Promise<Record<string, unknown>>;
    };
    const snapshot = async (slug: string) => (await engine.readPageSnapshot(slug, { sourceId }))!;
    const get = (slug: string) => call('get_page', { slug, include_content: true });
    const seed = (slug: string, block = '') => call('put_page', { slug, content: `${prose(slug)}\n\n${block}` }, false);
    const put = async (slug: string, content: string, force = false, remote = true) =>
      call('put_page', { slug, content, ...(force ? { force } : { expected_revision: (await snapshot(slug)).revision }) }, remote);
    const remember = (entity: string, fact: string, extra = {}) =>
      call('remember', { entity, fact, visibility: 'world', provenance: 'fixture', ...extra });
    const active = async (slug: string) => (await engine.executeRaw<{ fact: string }>(
      `SELECT fact FROM facts WHERE source_id=$1 AND source_markdown_slug=$2 AND expired_at IS NULL ORDER BY row_num`,
      [sourceId, slug])).map(r => r.fact);
    const holds = (slug: string) => engine.executeRaw(
      `SELECT kind FROM derived_generations WHERE source_id=$1 AND owner_key=$2 AND kind='fact_fence'
        AND state='held' AND held_reason='fence_absent'`, [sourceId, `page:${slug}`]);
    const verify = async (slug: string, claims: string[]) => {
      const { page } = await snapshot(slug);
      expect(parseFactsFence(page.compiled_truth).facts.filter(f => f.active).map(f => f.claim)).toEqual(claims);
      expect(await active(slug)).toEqual(claims);
      expect(await holds(slug)).toEqual([]);
    };
    const mcp = async (name: string, params: Record<string, unknown>, stdioMember?: string, error = false) => {
      const res = await dispatchToolCall(engine, name, params, { remote: true, transport: 'stdio', sourceId, stdioMember,
        takesHoldersAllowList: ['world'], writeWaitMs: 30_000 });
      expect(res.isError === true, res.content[0]?.text).toBe(error);
      expect(JSON.stringify(res)).not.toContain(secret);
      return JSON.parse(res.content[0]!.text) as Record<string, unknown>;
    };

    test('a revision-bound prose edit keeps a remembered world row in the page, projection and remote read', async () => {
      const slug = 'notes/world';
      await seed(slug);
      await remember(slug, first);
      expect(await put(slug, prose(slug, 'Updated draft.'))).toMatchObject({ facts_fence_preserved: true, noop: false });
      await verify(slug, [first]);
      const view = await get(slug);
      expect(view.content).toContain('Updated draft.');
      expect(view.content).toContain(first);
    });

    test('omission preserves both mixed-visibility rows verbatim without private text or counts', async () => {
      const slug = 'notes/mixed';
      await seed(slug, fence(first, secret));
      const receipt = await put(slug, prose(slug, 'Revised.'));
      expect(receipt.facts_fence_preserved).toBe(true);
      expect(JSON.stringify(receipt)).not.toMatch(/canary6467|private_rows_kept|privateRowsKept|facts_fence_count/);
      expect((await snapshot(slug)).page.compiled_truth).toContain(fence(first, secret));
      await verify(slug, [first, secret]);
      const view = await get(slug);
      expect(view.content).toContain(first);
      expect(JSON.stringify(view)).not.toContain(secret);
    });

    test('a restricted-origin extraction remains private on its origin after a member updates the prose', async () => {
      const slug = 'notes/restricted-origin';
      const member = 'alice-example';
      await addMember(engine, member);
      const note = (text: string) => prose(slug, text).replace('type: note', `type: note\nreadable_by: [member:${member}]`);
      await call('put_page', { slug, content: note('Restricted draft.') }, false);
      await seed('people/target-example');
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      __setChatTransportForTests(async () => ({
        text: JSON.stringify({ facts: [{ fact: secret, kind: 'fact', entity: 'people/target-example', confidence: 1,
          notability: 'high', valid_from: '2026-05-01' }] }), blocks: [], stopReason: 'end', model: 'test:stub', providerId: 'test',
        usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
      }));
      try {
        await runFactsPipeline('Synthetic restricted ledger note.', { engine, sourceId, sourceSlug: slug,
          requestId: crypto.randomUUID(), source: 'mcp:extract_facts', sessionId: 'pipe:example', mode: 'inline', remote: false });
      } finally {
        __setChatTransportForTests(null);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      }
      const before = await snapshot(slug);
      expect(before.page.compiled_truth).toContain(secret);
      const receipt = await mcp('put_page', { slug, content: note('Revised draft.'), expected_revision: before.revision }, member);
      expect(receipt.facts_fence_preserved).toBe(true);
      expect(JSON.stringify(receipt)).not.toContain('private_rows_kept');
      await verify(slug, [secret]);
      expect(await engine.executeRaw(`SELECT entity_slug, visibility FROM facts WHERE source_id=$1 AND source_markdown_slug=$2
        AND expired_at IS NULL`, [sourceId, slug])).toEqual([{ entity_slug: slug, visibility: 'private' }]);
      await mcp('get_page', { slug, include_content: true }, member);
    });

    test('matching prose leaves the original mid-page placement, version history and revision alone', async () => {
      const slug = 'notes/noop';
      await seed(slug, `${fence(first)}\n\nClosing paragraph.`);
      const before = await snapshot(slug);
      const versions = await engine.getVersions(slug, { sourceId });
      const receipt = await put(slug, `${prose(slug)}\n\nClosing paragraph.`);
      expect(receipt.noop).toBe(true);
      expect(receipt.facts_fence_preserved).toBeUndefined();
      expect((await snapshot(slug)).revision).toBe(before.revision);
      expect(await engine.getVersions(slug, { sourceId })).toEqual(versions);
    });

    async function afterRemember(slug: string, replace = false) {
      await seed(slug);
      const saved = await remember(slug, first);
      const stale = (await get(slug)).content as string;
      expect(stale).toContain(first);
      const next = await remember(slug, second, replace ? { replaces: saved.id } : {});
      if (replace) expect(next.status).toBe('superseded');
      return stale.replace('Original draft.', 'Updated draft.');
    }

    test('force with prose only carries a concurrent remember from the locked page', async () => {
      const slug = 'notes/force-omit';
      await afterRemember(slug);
      expect((await put(slug, prose(slug, 'Revised.'), true)).facts_fence_preserved).toBe(true);
      await verify(slug, [first, second]);
    });

    test('force with a stale fence cannot overwrite a concurrent remember', async () => {
      const slug = 'notes/force-stale';
      const stale = await afterRemember(slug);
      const before = await snapshot(slug);
      const error = await refusal(put(slug, stale, true));
      expect(error.code).toBe('revision_conflict');
      expect(JSON.stringify(error.toJSON())).not.toContain(second);
      expect((await snapshot(slug)).revision).toBe(before.revision);
      await verify(slug, [first, second]);
    });

    test('force cannot undo a concurrent replaces and reactivate the old fact', async () => {
      const slug = 'notes/force-superseded';
      const stale = await afterRemember(slug, true);
      await expect(put(slug, stale, true)).rejects.toMatchObject({ code: 'revision_conflict' });
      await verify(slug, [second]);
      const rows = parseFactsFence((await snapshot(slug)).page.compiled_truth).facts;
      expect(rows[0]).toMatchObject({ active: false, supersededBy: rows[1]!.rowNum });
    });

    test('force accepts an unchanged fence after the hidden-row merge, not a changed confidence', async () => {
      const slug = 'notes/force-same';
      await seed(slug, fence(first, secret));
      const edited = ((await get(slug)).content as string).replace('Original draft.', 'New draft.');
      expect(edited).not.toContain(secret);
      const receipt = await put(slug, edited, true);
      expect(receipt.noop).toBe(false);
      expect(receipt.facts_fence_preserved).toBeUndefined();
      const error = await refusal(put(slug, edited.replace('0.8', '0.6'), true));
      expect(error.code).toBe('revision_conflict');
      expect(JSON.stringify(error.toJSON())).not.toContain(secret);
      await verify(slug, [first, secret]);
    });

    test('retired empty fence rejects stale forced repopulation and matches private-only fence (no privacy oracle)', async () => {
      const retiredSlug = 'notes/retired-empty-oracle';
      await seed(retiredSlug, fence(first));
      const stale = await get(retiredSlug);
      await call('put_page', {
        slug: retiredSlug,
        content: `${prose(retiredSlug, 'Retired.')}\n\n${emptyFenceBlock('facts')}`,
        expected_revision: (await snapshot(retiredSlug)).revision,
      });
      await verify(retiredSlug, []);

      // Stale forced repopulation after retirement refuses cleanly with terminal revision_conflict.
      const staleErr = await refusal(call('put_page', { slug: retiredSlug, content: String(stale.content), force: true }));
      expect(staleErr.code).toBe('revision_conflict');
      await verify(retiredSlug, []);

      // Privacy oracle check: genuinely empty fence vs private-only fence behave identically on forced writes.
      const privSlug = 'notes/private-only-oracle';
      await seed(privSlug, fence(secret));
      const privView = await get(privSlug);
      expect(String(privView.content)).not.toContain(secret);

      for (const slug of [retiredSlug, privSlug]) {
        const addErr = await refusal(call('put_page', { slug, content: `${prose(slug, 'Forced add.')}\n\n${fence(second)}`, force: true }));
        expect(addErr.code).toBe('revision_conflict');
        expect(addErr.message).not.toContain(secret);
        const echo = await call('put_page', { slug, content: `${prose(slug, 'Forced empty echo.')}\n\n${emptyFenceBlock('facts')}`, force: true });
        expect(echo.status).toBe('created_or_updated');
      }
      await verify(retiredSlug, []);
      await verify(privSlug, [secret]);
    });

    test('noncanonical comment marker on a mixed-visibility page still preserves both world and private rows', async () => {
      const slug = 'notes/mixed-typo-comment';
      await seed(slug, fence(first, secret));
      const rev = (await snapshot(slug)).revision;
      await call('put_page', {
        slug,
        content: `${prose(slug, 'Updated with note.')}\n\n<!-- gbrain:facts:typo -->\n`,
        expected_revision: rev,
      });
      await verify(slug, [first, secret]);
    });

    test('force can add a first fence', async () => {
      const slug = 'notes/force-new';
      await seed(slug);
      await put(slug, `${prose(slug)}\n\n${fence(first)}`, true);
      await verify(slug, [first]);
    });

    test('revision-bound explicit edits, partial deletions and empty fences are authoritative', async () => {
      const slug = 'notes/edits';
      const revised = 'Acme Example closed the office.';
      await seed(slug, fence(first, second));
      for (const claims of [[revised, second], [revised], []]) {
        const block = claims.length ? fence(...claims) : emptyFenceBlock('facts');
        expect((await put(slug, `${prose(slug)}\n\n${block}`)).facts_fence_preserved).toBeUndefined();
        await verify(slug, claims);
      }
    });

    test('validation precedes both carry and force conflict checks, with no hidden text', async () => {
      const slug = 'notes/malformed';
      await seed(slug, fence(first, secret));
      for (const force of [false, true]) {
        const error = await refusal(put(slug, `${prose(slug)}\n\n${fence(first).replace('0.8', 'high')}`, force));
        expect(error).toMatchObject({ canonicalCode: 'invalid_fence', reason: 'confidence_out_of_range' });
        expect(error.toJSON()).toMatchObject({ error: 'invalid_params' });
        expect(JSON.stringify(error.toJSON())).not.toContain(secret);
      }
      await verify(slug, [first, secret]);
    });

    test('wrapping stored rows in markdown code refuses; unrelated examples do not prevent preservation', async () => {
      const slug = 'notes/quoted';
      const quote = (claim: string) => `${prose(slug)}\n\n\`\`\`markdown\n${fence(claim)}\n\`\`\``;
      await seed(slug, fence(first));
      await expect(put(slug, quote(first))).rejects.toMatchObject({ canonicalCode: 'invalid_fence', reason: 'quoted_fence_rows' });
      expect((await put(slug, quote('Example only.'))).facts_fence_preserved).toBe(true);
      await verify(slug, [first]);
    });

    test('timeline facts stay below the sentinel beside CRLF prose and a protected takes fence', async () => {
      const slug = 'notes/timeline';
      const takes = renderTakesFence([{ rowNum: 1, claim: 'Example take.', holder: 'world', weight: 0.7, kind: 'take', active: true }]);
      const rest = `## Takes\n\n${takes}\n\n<!-- timeline -->\n\nTimeline text.`;
      await seed(slug, `${rest}\n\n${fence(first)}`);
      const edited = `${prose(slug, 'New draft.')}\n\n<!-- timeline -->\n\nTimeline text.\n\n## Facts\n\n\`\`\`ts\nunclosed`;
      expect((await put(slug, edited.replaceAll('\n', '\r\n'))).facts_fence_preserved).toBe(true);
      const { page } = await snapshot(slug);
      expect(page.compiled_truth).toContain('New draft.');
      expect(page.compiled_truth).toContain('Example take.');
      expect(page.compiled_truth).not.toContain(first);
      expect(page.timeline?.match(/## Facts/g)).toHaveLength(1);
      expect(page.timeline).toContain(first);
      expect(page.timeline?.indexOf(first)).toBeLessThan(page.timeline!.indexOf('```ts'));
      expect(await active(slug)).toEqual([first]);
    });

    test('local omission still holds the absent fence generation', async () => {
      const slug = 'notes/local';
      await seed(slug, fence(first));
      expect((await put(slug, prose(slug, 'Local edit.'), false, false)).facts_fence_preserved).toBeUndefined();
      expect((await snapshot(slug)).page.compiled_truth).not.toContain(first);
      expect(await holds(slug)).toHaveLength(1);
      const guarded = 'notes/local-hidden';
      await seed(guarded, fence(first));
      const receipt = await call('put_page', { slug: guarded, expected_revision: (await snapshot(guarded)).revision,
        content: prose(guarded, 'Local ingestion.'), keep_hidden_rows: true }, false);
      expect(receipt.facts_fence_preserved).toBeUndefined();
      expect((await snapshot(guarded)).page.compiled_truth).not.toContain(first);
      expect(await holds(guarded)).toHaveLength(1);
    });

    test('put_pages applies preservation to a prose-only child', async () => {
      const slug = 'notes/batch';
      await seed(slug, fence(first));
      const batch = await call('put_pages', { request_id: crypto.randomUUID(), pages: [
        { slug, content: prose(slug, 'Batch edit.'), expected_revision: (await snapshot(slug)).revision },
      ] });
      expect(batch.state).toBe('committed');
      expect((batch.pages as Array<{ facts_fence_preserved?: boolean }>)[0]?.facts_fence_preserved).toBe(true);
      expect((await snapshot(slug)).page.compiled_truth).toContain('Batch edit.');
      await verify(slug, [first]);
    });

    test('MCP remember, put_page and get_page preserve new facts and reject a stale forced fence', async () => {
      const slug = 'notes/mcp';
      await mcp('put_page', { slug, content: prose(slug) });
      const save = (fact: string) => mcp('remember', { entity: slug, fact, visibility: 'world', provenance: 'fixture' });
      await save(first);
      const read = () => mcp('get_page', { slug, include_content: true });
      const before = await read();
      expect(before.content).toContain(first);
      const receipt = await mcp('put_page', { slug, content: prose(slug, 'Revised.'), expected_revision: before.revision });
      expect(receipt.facts_fence_preserved).toBe(true);
      const after = await read();
      expect(after.content).toContain('Revised.');
      expect(after.content).toContain(first);
      await save(second);
      const stale = await mcp('put_page', { slug, content: before.content, force: true }, undefined, true);
      expect(stale.code).toBe('revision_conflict');
      expect(stale.message).toContain('expected_revision');
      expect(stale.message).toContain('omit the ## Facts fence');
      expect((await read()).content).toContain(second);
    });
  });
}
