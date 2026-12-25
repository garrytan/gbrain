/**
 * gbrain#13757: the pack upgrade to gbrain-base-v2 keeps iMessage pages,
 * imported images and saved answers as what they are, and gives the granular
 * Slack, email and iMessage collector types their plain name, so the features
 * that select pages by type still find them. Anything else unknown still
 * becomes a note. Runs on PGLite and, with DATABASE_URL, Postgres.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import type { OperationContext } from '../src/core/operations.ts';
import { runUnifyTypes } from '../src/core/schema-pack/unify-types-handler.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const TALK = Array.from({ length: 8 }, (_, i) => `**${i % 2 ? 'Bob Example' : 'Alice Example'}** (2026-12-01 10:0${i}): Line ${i} about planning a visit in the spring.`).join('\n\n');
const PAGES: Array<[slug: string, before: string, after: string]> = [
  ['imessage/a', 'imessage', 'imessage'], ['imessage/b', 'imessage-daily', 'imessage'],
  ['photos/a', 'image', 'image'], ['answers/a', 'synthesis', 'synthesis'],
  ['slack/a', 'slack-dm-day', 'slack'], ['slack/b', 'slack-thread', 'slack'], ['mails/a', 'email-digest', 'email'],
  ['notes/a', 'note', 'note'], ['trips/a', 'field-report', 'note'],
];

for (const backend of testBackends()) {
  describe(`#13757 the pack upgrade keeps page types (${backend})`, () => {
    test('each page has the right type afterwards, and conversation facts still find the conversations', async () => {
      const home = mkdtempSync(join(tmpdir(), 'gbrain-pack-types-'));
      const { engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined);
      try {
        await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
          const ctx = { engine, config: { engine: engine.kind, embedding_disabled: true }, sourceId: 'default', remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as OperationContext;
          for (const [slug, type] of PAGES) await engine.putPage(slug, { type: type as never, title: slug, compiled_truth: TALK, timeline: '', frontmatter: {} });
          await runUnifyTypes(ctx, { target_pack: 'gbrain-base-v2', apply: true });
          const pages = await Promise.all(PAGES.map(async ([slug]) => (await engine.getPage(slug, { sourceId: 'default' }))!));
          expect(pages.map(page => [page.slug, page.type as string])).toEqual(PAGES.map(([slug, , after]) => [slug, after]));
          const changed = PAGES.filter(([, before, after]) => before !== after);
          expect(pages.filter(page => page.frontmatter?.legacy_type !== undefined).map(page => [page.slug, page.frontmatter!.legacy_type])).toEqual(changed.map(([slug, before]) => [slug, before]));
          const { pages_considered } = await runExtractConversationFactsCore(engine, { sourceId: 'default', dryRun: true, sleepMs: 0 });
          expect(pages_considered).toBe(5);
        });
      } finally { await close(); rmSync(home, { recursive: true, force: true }); }
    }, 120_000);
  });
}
