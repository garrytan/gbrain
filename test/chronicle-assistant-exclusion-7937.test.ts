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

  test('never filters meetings/ pages even with AI:, System:, or **Me:**/**Claude:** lines', () => {
    const meetingWithAiLine = [
      'Attendees: alice-example, bob-example',
      '',
      '- Alice agreed to lead the Series A on 2026-04-28.',
      'AI: we agreed to pilot the new workflow next month.',
      'System: Recording started.',
      '',
      '**Me:** Let us review the roadmap.',
      '**Claude:** We finalized the Q3 budget with bob-example.',
    ].join('\n');
    const ctx = chronicleJudgeContext({
      slug: 'meetings/q3-budget',
      type: 'meeting',
      title: 'Q3 Budget Meeting',
      compiled_truth: meetingWithAiLine,
      frontmatter: { date: DAY, attendees: ['people/claude-example', 'people/bob-example'] },
    });
    expect(ctx.assistantOnly).toBe(false);
    expect(ctx.excludedAssistantTurns).toBe(0);
    expect(ctx.input.body).toBe(meetingWithAiLine);
  });

  test('preserves ## Summary and never expands body length on filtered conversations, and keeps human Claude in non-AI threads', () => {
    const convWithSummary = `## Summary\n\nKey decision recorded here.\n\n## User\n\n${REAL_USER_EVENT}\n\n## Assistant\n\n${STALE_ASSISTANT_CLAIM}\n`;
    const ctx = chronicleJudgeContext({
      slug: 'conversations/with-summary',
      type: 'conversation',
      title: 'Summary Chat',
      compiled_truth: convWithSummary,
      frontmatter: { date: DAY },
    });
    expect(ctx.assistantOnly).toBe(false);
    expect(ctx.excludedAssistantTurns).toBe(1);
    expect(ctx.input.body).toContain('Key decision recorded here.');
    expect(ctx.input.body).toContain(REAL_USER_EVENT);
    expect(ctx.input.body).not.toContain(STALE_ASSISTANT_CLAIM);
    expect(ctx.input.body.length).toBeLessThanOrEqual(convWithSummary.length);

    // Multi-person human conversation thread using **Me:** and **Claude:** without AI metadata keeps Claude
    const humanThread = `**Me:** Did you sign off on the contract?\n\n**Claude:** Yes, signed and sent today.\n`;
    const humanCtx = chronicleJudgeContext({
      slug: 'conversations/imessage-claude',
      type: 'conversation',
      title: 'Chat with Claude',
      compiled_truth: humanThread,
      frontmatter: { date: DAY, source_kind: 'imessage' },
    });
    expect(humanCtx.excludedAssistantTurns).toBe(0);
    expect(humanCtx.input.body).toContain('Yes, signed and sent today.');

    // Plain-format named/You:/Q: human turns after Assistant: are kept (never swallowed into assistant span)
    const plainMixed = 'Assistant: How can I help?\nAlice: I moved to Berlin on 2026-03-03.\nAssistant: Congrats!\nYou: My sister got married on 2026-05-02.\n';
    const plainCtx = chronicleJudgeContext({
      slug: 'conversations/plain-mixed',
      type: 'conversation',
      title: 'Plain Chat',
      compiled_truth: plainMixed,
      frontmatter: { date: DAY },
    });
    expect(plainCtx.assistantOnly).toBe(false);
    expect(plainCtx.excludedAssistantTurns).toBe(2);
    expect(plainCtx.input.body).toContain('Alice: I moved to Berlin');
    expect(plainCtx.input.body).toContain('You: My sister got married');
    expect(plainCtx.input.body).not.toContain('How can I help');

    // Markdown subheadings inside a bold assistant reply stay inside the assistant span and are stripped
    const subheadingReply = '**Alice:** Ready for Q4.\n\n**Claude** (10:00):\n## Step 1: Negotiate salary\nMeet the team on 2026-03-04.\n### Summary\nStale assistant note.\n';
    const subCtx = chronicleJudgeContext({
      slug: 'conversations/claude-subheadings',
      type: 'conversation',
      title: 'Claude Subheadings',
      compiled_truth: subheadingReply,
      frontmatter: { date: DAY, source_kind: 'claude-code' },
    });
    expect(subCtx.excludedAssistantTurns).toBe(1);
    expect(subCtx.input.body).toContain('Ready for Q4.');
    expect(subCtx.input.body).not.toContain('Meet the team on 2026-03-04');
    expect(subCtx.input.body).not.toContain('Stale assistant note');
    expect(subCtx.conversationAttribution).toEqual({ attributedTo: 'participant', speaker: 'Alice' });

    // Built-in ChatGPT export pair (**You:** / **ChatGPT:**) strips ChatGPT even with date-only frontmatter
    const chatGptExport = '**You:** Launched beta today.\n\n**ChatGPT:** Great job! Remember to check billing from 2026-01-01.\n';
    const cgCtx = chronicleJudgeContext({
      slug: 'conversations/chatgpt-export',
      type: 'conversation',
      title: 'ChatGPT Export',
      compiled_truth: chatGptExport,
      frontmatter: { date: DAY },
    });
    expect(cgCtx.excludedAssistantTurns).toBe(1);
    expect(cgCtx.input.body).toContain('Launched beta today.');
    expect(cgCtx.input.body).not.toContain('check billing');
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

        // 3. Re-extracting a previously-extracted conversation that becomes assistant-only retires its prior events without calling the judge
        await importFromContent(
          engine,
          'conversations/mixed-7937',
          `---\ntype: conversation\ntitle: Mixed Chat\ndate: ${DAY}\n---\n\n## Assistant\n\n${STALE_ASSISTANT_CLAIM}\n`,
          { noEmbed: true },
        );
        let retireCalls = 0;
        const retireRes = await runChronicleExtract(engine, {
          slug: 'conversations/mixed-7937',
          judge: async () => { retireCalls++; return { events: [] }; },
        });
        expect(retireRes.status).toBe('no_events');
        expect(retireRes.reason).toBe('assistant_only_conversation');
        expect(retireRes.events_retired).toBe(1);
        expect(retireCalls).toBe(0);
        const remaining = await engine.executeRaw<{ slug: string }>(
          "SELECT slug FROM pages WHERE source_id='default' AND type='event' AND deleted_at IS NULL AND frontmatter->'event'->>'depth' = 'conversations/mixed-7937'",
        );
        expect(remaining).toHaveLength(0);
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
