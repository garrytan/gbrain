/**
 * #11534: a late batch frozen at the same generation as a newer, already
 * published batch must be skipped, not retire the newer batch's facts on a
 * page that did not change.
 */
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { buildConversationPage, conversationGeneration, submitConversationPages } from '../src/core/facts/conversation-publication.ts';
import { currentConversationVersionToken } from '../src/commands/extract-conversation-facts.ts';
import { maintenancePreflight } from '../src/core/persistence/prepared-maintenance.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { TERMINAL_AUDIT_SOURCE } from '../src/core/facts/audit-sources.ts';
import { managedBrain } from './helpers/managed-brain.ts';

const SLUGS = ['meetings/orchid-sync', 'meetings/bramble-sync'];

test('a late full replacement does not expire a newer batch on an unchanged page', async () => {
  await managedBrain(async ({ engine, ctx }) => {
    for (const slug of SLUGS) {
      const content = `---\ntype: meeting\ntitle: Sync\n---\n**Lead:** Record the results.\n**Clerk:** Results recorded for ${slug}.\n`;
      await submitPageMutation(ctx, { operation: 'put_page', params: { slug, request_id: randomUUID(), content } });
      await disposePersistenceConsumer(engine);
    }
    const authority = (await maintenancePreflight(engine, 'default'))!;
    const freeze = async (slug: string, fact: string) => {
      const page = (await engine.getPage(slug, { sourceId: 'default' }))!;
      const versionToken = await currentConversationVersionToken(engine, page);
      const generation = await conversationGeneration(engine, authority, { slug, page, versionToken, since: null, segmentLimit: 0 });
      return buildConversationPage(engine, { engine: engine.kind },
        { slug, generation, attempt: 0, versionToken, since: null, segmentLimit: 0, scope: 'full' }, [
          { fact, kind: 'fact', source: 'cli:extract-conversation-facts', row_num: 0, source_markdown_slug: slug },
          { fact: 'EXTRACTION_COMPLETE', kind: 'fact', source: TERMINAL_AUDIT_SOURCE, row_num: 1, source_markdown_slug: slug,
            source_session: `${TERMINAL_AUDIT_SOURCE}:${slug}:${versionToken}` },
        ], { newestEnd: null, visibility: 'private' });
    };
    const a = await freeze(SLUGS[0]!, 'The garden reopened.');
    const b = await freeze(SLUGS[0]!, 'The orchard won a ribbon.');
    const other = await freeze(SLUGS[1]!, 'The bakery opens at dawn.');
    expect(a.generation).toBe(b.generation);

    const first = await submitConversationPages(engine, authority, [b, other]);
    const late = await submitConversationPages(engine, authority, [a]);
    const rows = await engine.executeRaw<{ fact: string; active: boolean }>(
      `SELECT fact, expired_at IS NULL AS active FROM facts WHERE source_id='default' AND source_markdown_slug=$1
         AND fact IN ($2,$3) ORDER BY fact`, [SLUGS[0], a.rows[0]!.fact, b.rows[0]!.fact]);
    expect(first).toMatchObject({ committed: 2 });
    expect({ pages: late.pages, rows }).toMatchObject({
      pages: [{ status: 'skipped', reason: 'revision_conflict' }],
      rows: [{ fact: b.rows[0]!.fact, active: true }],
    });
    expect(rows.length).toBe(1);
  });
}, 120_000);
