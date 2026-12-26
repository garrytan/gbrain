/** A brain with a person page and one note whose two facts are read from it, for the tests of facts a person owns (#13276). */
import { expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { configureGateway, __setChatTransportForTests } from '../../src/core/ai/gateway.ts';
import { runExtractFacts } from '../../src/core/cycle/extract-facts.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { runFactsBackstop } from '../../src/core/facts/backstop.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { operationsByName } from '../../src/core/operations.ts';
import { purgeDeletedPagesCoordinated } from '../../src/core/persistence/purge-deleted.ts';
import { setRowTier } from '../../src/core/trust/page-handlers.ts';
import { settleManagedGitEffects } from './managed-brain.ts';

export const PERSON = 'people/alice-example', NOTE = 'meetings/quarterly-review';
export const MINE = 'Alice Example leads finance at Acme Example';
export const OTHER = 'Alice Example will visit the harbor office in the spring';
export const TEXT = `${MINE}. ${OTHER}. The remaining time covered the quarterly budget review and open invoices in some detail.`;
export const KEYS = { ANTHROPIC_API_KEY: 'synthetic' };

export interface OwnedFactsBrain {
  engine: BrainEngine;
  op(name: string, params: Record<string, unknown>, remote?: boolean): Promise<any>;
  settle(): Promise<void>;
  /** Stores a page, as `put_page` or a sync does. */
  put(slug: string, title: string, type: string, text: string, frontmatter?: Record<string, string>): Promise<void>;
  /** Stores the note and extracts its two facts. */
  note(): Promise<void>;
  /** Makes the note private. */
  hideNote(): Promise<void>;
  own(how: string): Promise<void>;
  dream(): Promise<void>;
  /** The retention purge, 96 hours after the deletion. */
  expire(): Promise<Awaited<ReturnType<typeof purgeDeletedPagesCoordinated>>>;
  remove(slug: string, purge?: boolean): Promise<any>;
  recall(remote?: boolean): Promise<string[]>;
  personPage(): Promise<string>;
}

export async function ownedFactsBrain(engine: BrainEngine, ctx: object, managed: boolean, personPage: boolean): Promise<OwnedFactsBrain> {
  configureGateway({ embedding_disabled: true, env: KEYS } as never);
  __setChatTransportForTests((async (request: { messages: unknown }) => ({ text: JSON.stringify({ facts: [MINE, OTHER].filter(fact => JSON.stringify(request.messages).includes(fact))
    .map(fact => ({ fact, kind: 'fact', entity: PERSON, confidence: 0.95, notability: 'high' })) }), blocks: [], stopReason: 'end', model: 'anthropic:claude-sonnet-4-6', providerId: 'anthropic',
    usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 } })) as never);
  await engine.setConfig('facts.extraction_model', 'anthropic:claude-sonnet-4-6');
  await engine.setConfig('embedding_disabled', 'true');
  await engine.setConfig('facts.default_visibility', 'world');
  const op: OwnedFactsBrain['op'] = async (name, params, remote = false) => operationsByName[name]!.handler({ ...ctx, remote } as never, params);
  const settle = async () => { if (managed) await settleManagedGitEffects(engine); };
  /** An unmanaged brain imports the page, as a sync does. */
  const put = async (slug: string, title: string, type: string, text: string, frontmatter: Record<string, string> = {}) => {
    const content = `---\ntitle: ${title}\ntype: ${type}\n${Object.entries(frontmatter).map(([k, v]) => `${k}: ${v}\n`).join('')}---\n${text}\n`;
    if (managed) {
      const snapshot = await engine.readPageSnapshot(slug, { sourceId: 'default' });
      await op('put_page', { slug, content, ...(snapshot ? { expected_revision: snapshot.revision } : {}), request_id: randomUUID() });
      await settle();
      return;
    }
    const [source] = await engine.executeRaw<{ local_path: string | null }>("SELECT local_path FROM sources WHERE id='default'");
    const root = source!.local_path;
    if (root) {
      mkdirSync(join(root, slug, '..'), { recursive: true });
      writeFileSync(join(root, `${slug}.md`), content);
    }
    expect(await importFromContent(engine, slug, content, { sourceId: 'default', ...(root ? { sourcePath: `${slug}.md` } : {}), noEmbed: true })).toMatchObject({ status: 'imported' });
  };
  if (personPage) await put(PERSON, 'Alice Example', 'person', 'Alice Example is a synthetic person.');
  return {
    engine, op, settle, put,
    hideNote: () => put(NOTE, 'Quarterly review', 'meeting', TEXT, { date: '2026-03-02', visibility: 'private' }),
    note: async () => {
      await put(NOTE, 'Quarterly review', 'meeting', TEXT, { date: '2026-03-02' });
      await runFactsBackstop({ slug: NOTE, type: 'meeting', compiled_truth: TEXT, frontmatter: { date: '2026-03-02' } } as never, { engine, sourceId: 'default', sessionId: `put_page:${NOTE}`, source: 'mcp:put_page',
        mode: 'inline', notabilityFilter: 'high-only', ...(managed ? { operationContext: ctx, remote: false } : {}) } as never);
      await settle();
    },
    own: async how => {
      if (how === 'confirmed') {
        const [row] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1 AND expired_at IS NULL', [MINE]);
        expect(await setRowTier(engine, { table: 'facts', id: Number(row!.id), sourceId: 'default', tier: 'user_confirmed', ceiling: 'user_confirmed' })).toBe(true);
      } else await op('remember', { fact: MINE, entity: PERSON, visibility: 'world', provenance: 'the user, by phone', request_id: randomUUID(), ...(how.includes('conclusion') ? { content_origin: 'inferred' } : {}) }, how.includes('connected agent'));
      await settle();
    },
    dream: async () => { await runExtractFacts(engine, { sourceId: 'default', deferEmbedding: true } as never); await settle(); },
    expire: async () => {
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE deleted_at IS NOT NULL");
      await engine.executeRaw('UPDATE persistence_brain SET enabled=$1 WHERE singleton=1', [managed]);
      const result = await purgeDeletedPagesCoordinated(engine, 72, { allowBulkPurge: true });
      await settle();
      return result;
    },
    remove: async (slug, purge = false) => {
      const snapshot = await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true });
      const result = await op('delete_page', { slug, expected_revision: snapshot!.revision, request_id: randomUUID(), ...(purge ? { purge: true } : {}) });
      await settle();
      return result;
    },
    recall: async remote => { const found = JSON.stringify((await op('recall', { limit: 50 }, remote)).facts); return [MINE, OTHER].filter(fact => found.includes(fact)); },
    personPage: async () => (await engine.readPageSnapshot(PERSON, { sourceId: 'default' }))?.page.compiled_truth ?? '',
  };
}
