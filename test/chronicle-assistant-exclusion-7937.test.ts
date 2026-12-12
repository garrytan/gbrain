/**
 * #7937: Life Chronicle deterministically strips assistant-authored turns before the judge reads
 * conversation pages and records deterministic speaker attribution on conversation-derived events,
 * without changing JUDGE_SYSTEM or ChronicleEventProposal schema.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { chronicleJudgeContext, runChronicleExtract, type ChronicleJudge } from '../src/core/chronicle/extract-events.ts';
import { randomUUID } from 'node:crypto';
import { importFromContent } from '../src/core/import-file.ts';
import { operationsByName } from '../src/core/operations.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

async function openBackend(kind: 'pglite' | 'postgres'): Promise<{ engine: BrainEngine; close: () => Promise<void> }> {
  if (kind === 'postgres') return isolatedPersistencePostgres(process.env.DATABASE_URL!);
  return isolatedSharedSkillsEngine();
}

const DAY = '2026-09-10';
const STALE_ASSISTANT_CLAIM = 'The client-example account has been waiting since 2026-09-07 with no answer.';
const REAL_USER_EVENT = 'alice-example answered client-example this morning and confirmed delivery.';

describe('#7937 deterministic chronicle assistant-turn exclusion and attribution', () => {
  test('chronicleJudgeContext strips assistant turns from mixed conversations and preserves human turns + speakers', () => {
    const body = `## User\n\n${REAL_USER_EVENT}\n\n## Assistant\n\n${STALE_ASSISTANT_CLAIM}\n`;
    const ctx = chronicleJudgeContext({
      slug: 'conversations/support-thread',
      type: 'conversation',
      title: 'Support Thread',
      compiled_truth: body,
      frontmatter: { date: DAY },
    });
    expect(ctx.input.body).toContain(REAL_USER_EVENT);
    expect(ctx.input.body).not.toContain(STALE_ASSISTANT_CLAIM);
    expect(ctx.assistantOnly).toBe(false);
    expect(ctx.excludedAssistantTurns).toBe(1);
    expect(ctx.conversationAttribution).toMatchObject({ attributedTo: 'user', speaker: 'User' });
  });

  test('does not strip a human attendee named Claude in a meetings/ transcript', () => {
    const body = `**Claude:** We finalized the Q3 budget with bob-example.\n\n**bob-example:** Confirmed and sent the sheet.\n`;
    const ctx = chronicleJudgeContext({
      slug: 'meetings/q3-budget',
      type: 'meeting',
      title: 'Q3 Budget Meeting',
      compiled_truth: body,
      frontmatter: { date: DAY, attendees: ['people/claude-example', 'people/bob-example'] },
    });
    expect(ctx.input.body).toContain('finalized the Q3 budget');
    expect(ctx.excludedAssistantTurns ?? 0).toBe(0);
  });

  for (const kind of testBackends()) {
    test(`extracts only human-turn events with deterministic attribution and skips assistant-only pages (${kind})`, async () => {
      const { engine, close } = await openBackend(kind);
      try {
        // 1. Mixed conversation: judge must never see the assistant's stale claim
        await importFromContent(
          engine,
          'conversations/mixed-7937',
          `---\ntype: conversation\ntitle: Mixed Chat\ndate: ${DAY}\n---\n\n## User\n\n${REAL_USER_EVENT}\n\n## Assistant\n\n${STALE_ASSISTANT_CLAIM}\n`,
          { noEmbed: true },
        );
        let seenBody = '';
        const judge: ChronicleJudge = async (input) => {
          seenBody = input.body;
          return {
            events: [{
              when: DAY,
              who: ['people/alice-example'],
              what: 'alice-example answered client-example and confirmed delivery',
              kind: 'event',
            }],
          };
        };
        const res = await runChronicleExtract(engine, { slug: 'conversations/mixed-7937', judge });
        expect(res.status).toBe('extracted');
        expect(res.events_written).toBe(1);
        expect(seenBody).toContain(REAL_USER_EVENT);
        expect(seenBody).not.toContain(STALE_ASSISTANT_CLAIM);

        const [evPage] = await engine.executeRaw<{ frontmatter: Record<string, any> }>(
          "SELECT frontmatter FROM pages WHERE source_id='default' AND type='event' AND deleted_at IS NULL LIMIT 1",
        );
        expect(evPage?.frontmatter?.attributed_to).toBe('user');
        expect(evPage?.frontmatter?.event?.attributed_to).toBe('user');
        expect(evPage?.frontmatter?.event?.speaker).toBe('User');

        // 2. Assistant-only conversation: returns no_events with 0 judge calls
        await importFromContent(
          engine,
          'conversations/assistant-only-7937',
          `---\ntype: conversation\ntitle: Assistant Post\ndate: ${DAY}\n---\n\n## Assistant\n\n${STALE_ASSISTANT_CLAIM}\n`,
          { noEmbed: true },
        );
        let calls = 0;
        const neverCalled: ChronicleJudge = async () => { calls++; return { events: [] }; };
        const onlyRes = await runChronicleExtract(engine, { slug: 'conversations/assistant-only-7937', judge: neverCalled });
        expect(onlyRes.status).toBe('no_events');
        expect(onlyRes.events_written).toBe(0);
        expect(calls).toBe(0);
      } finally {
        await close();
      }
    }, 60_000);

    test(`managed brain publishes conversation events with deterministic speaker attribution and skips assistant-only pages (${kind})`, async () => {
      await managedBrain(async ({ engine, ctx }) => {
        await operationsByName.put_page.handler(ctx, {
          slug: 'conversations/managed-7937',
          content: `---\ntype: conversation\ntitle: Managed Chat\ndate: ${DAY}\n---\n\n**alice-example:** Shipped the Q4 release today.\n\n**Assistant:** Reminder: bob-example has been waiting since 2026-09-01.\n`,
          request_id: randomUUID(),
        });
        let seenBody = '';
        const judge: ChronicleJudge = async (input) => {
          seenBody = input.body;
          return { events: [{ when: DAY, who: ['people/alice-example'], what: 'alice-example shipped the Q4 release', kind: 'milestone' }] };
        };
        const res = await runChronicleExtract(engine, { slug: 'conversations/managed-7937', judge });
        expect(res.status).toBe('extracted');
        expect(seenBody).not.toContain('waiting since 2026-09-01');
        const [evPage] = await engine.executeRaw<{ frontmatter: Record<string, any> }>(
          "SELECT frontmatter FROM pages WHERE source_id='default' AND type='event' AND deleted_at IS NULL LIMIT 1",
        );
        expect(evPage?.frontmatter?.event?.attributed_to).toBe('participant');
        expect(evPage?.frontmatter?.event?.speaker).toBe('alice-example');
      }, { databaseUrl: kind === 'postgres' ? process.env.DATABASE_URL : undefined });
    }, 90_000);
  }
});
