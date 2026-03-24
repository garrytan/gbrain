import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import React from 'react';

// ─── WriterChat component tests ───────────────────────────────────
// Tests for the Writer Chat feature:
//   - Tab hiding when no body (outline-only mode)
//   - Research view structured rendering
//   - EditNoteCard type labels including revise_research
//   - Button label changes for outline-only mode
//   - Streaming mode passthrough
//   - Mobile responsive layout

describe('WriterChat', () => {
  let WriterChat: any;

  beforeEach(async () => {
    vi.resetModules();
    // Mock marked and DOMPurify
    vi.mock('marked', () => ({
      marked: { parse: (s: string) => s, setOptions: vi.fn() },
    }));
    vi.mock('dompurify', () => ({
      default: { sanitize: (s: string) => s },
    }));
    // Mock shared chatUtils imports
    vi.mock('../shared/chatUtils', () => ({
      parseSSEChunk: vi.fn(),
      streamingReducer: (state: any, action: any) => {
        switch (action.type) {
          case 'STREAM_START':
            return { isStreaming: true, blocks: [], mode: 'thinking', doneHtml: null, error: null };
          default:
            return state || { isStreaming: false, blocks: [], mode: 'thinking', doneHtml: null, error: null };
        }
      },
      INITIAL_STREAMING_STATE: { isStreaming: false, blocks: [], mode: 'thinking', doneHtml: null, error: null },
      StreamingMessage: ({ blocks, mode }: { blocks: any[]; mode: string }) => (
        <div data-testid="streaming-message" data-mode={mode}>{blocks.length} blocks</div>
      ),
    }));

    const mod = await import('../WriterChat');
    WriterChat = mod.default;
  });

  const baseProps = {
    conversationId: 1,
    messages: [],
    csrfToken: 'test-token',
    executeUrl: '/admin/posts/1/execute_writer_plan',
    streamUrl: '/chat/conversations/1/messages/stream',
    backUrl: '/admin/posts/1/edit',
    isJobRunning: false,
  };

  const postWithBody = {
    id: 1,
    title: 'Test Post',
    subtitle: '',
    body: '## Section One\n\nContent here.',
    body_html: '<h2>Section One</h2><p>Content here.</p>',
    tldr: 'Test TLDR',
    generated_at: '2026-03-17T00:00:00Z',
    generation_status: 'generated',
    generation_tier: 'mega',
    channels: [],
  };

  const postOutlineOnly = {
    ...postWithBody,
    body: '',
    body_html: '',
  };

  const sampleOutline = {
    article_type: 'policy_argument',
    hook: 'Opening hook',
    closing: 'Closing thought',
    sections: [
      { header: 'The Problem', theme: 'Housing crisis', key_points: ['Point A', 'Point B'] },
      { header: 'The Solution', theme: 'Build more', key_points: ['Point C'] },
    ],
  };

  const sampleResearch = {
    briefing: {
      topic_summary: 'SF housing crisis summary.',
      sections: [
        {
          title: 'Housing Supply',
          summary: 'SF builds too few homes.',
          items: [
            { type: 'statistic' as const, content: 'Only 500 units built', source_label: 'SF Planning' },
            { type: 'quote' as const, content: 'We need more housing', source_label: 'Mayor', speaker: 'London Breed' },
          ],
        },
      ],
      key_figures: [
        { name: 'Jane Kim', role: 'Former Supervisor', key_facts: ['Opposed housing'], key_quotes: [], source_urls: [] },
      ],
      open_questions: [
        { question: 'Will AB 2011 change things?', context: 'New state law' },
      ],
      narrative_threads: [
        { angle: 'YIMBY momentum', supporting_evidence: ['3 ballot wins'], potential_strength: 'strong' as const },
      ],
    },
    key_facts: ['Fact 1', 'Fact 2'],
    sources: [{ title: 'SF Chronicle', url: 'https://sfchronicle.com', source_type: 'article' }],
  };

  // ─── Tab visibility ──────────────────────────────────────────

  describe('tab visibility', () => {
    it('shows Draft tab when post has body', () => {
      render(
        <WriterChat {...baseProps} post={postWithBody} outline={sampleOutline}
          research={sampleResearch} editPlan={null} />
      );
      expect(screen.getByText('Draft')).toBeTruthy();
      expect(screen.getByText('Research')).toBeTruthy();
      expect(screen.getByText('Outline')).toBeTruthy();
    });

    it('hides Draft tab when post has no body (outline-only)', () => {
      render(
        <WriterChat {...baseProps} post={postOutlineOnly} outline={sampleOutline}
          research={sampleResearch} editPlan={null} />
      );
      expect(screen.queryByText('Draft')).toBeNull();
      expect(screen.getByText('Research')).toBeTruthy();
      expect(screen.getByText('Outline')).toBeTruthy();
    });

    it('defaults to Outline tab when no body', () => {
      render(
        <WriterChat {...baseProps} post={postOutlineOnly} outline={sampleOutline}
          research={sampleResearch} editPlan={null} />
      );
      // Outline content visible by default
      expect(screen.getByText('The Problem')).toBeTruthy();
      expect(screen.getByText('The Solution')).toBeTruthy();
    });

    it('shows "Apply Changes" button when no body', () => {
      render(
        <WriterChat {...baseProps} post={postOutlineOnly} outline={sampleOutline}
          research={sampleResearch} editPlan={null} />
      );
      expect(screen.getByText(/Apply Changes/)).toBeTruthy();
    });

    it('shows "Regenerate" button when body exists', () => {
      render(
        <WriterChat {...baseProps} post={postWithBody} outline={sampleOutline}
          research={sampleResearch} editPlan={null} />
      );
      expect(screen.getByText(/Regenerate/)).toBeTruthy();
    });
  });

  // ─── Research view ────────────────────────────────────────────

  describe('ResearchView rendering', () => {
    it('renders topic summary from structured briefing', () => {
      render(
        <WriterChat {...baseProps} post={postOutlineOnly} outline={sampleOutline}
          research={sampleResearch} editPlan={null} />
      );
      fireEvent.click(screen.getByText('Research'));
      expect(screen.getByText('SF housing crisis summary.')).toBeTruthy();
    });

    it('renders section titles and summaries', () => {
      render(
        <WriterChat {...baseProps} post={postOutlineOnly} outline={sampleOutline}
          research={sampleResearch} editPlan={null} />
      );
      fireEvent.click(screen.getByText('Research'));
      expect(screen.getByText('Housing Supply')).toBeTruthy();
      expect(screen.getByText('SF builds too few homes.')).toBeTruthy();
    });

    it('renders item content', () => {
      render(
        <WriterChat {...baseProps} post={postOutlineOnly} outline={sampleOutline}
          research={sampleResearch} editPlan={null} />
      );
      fireEvent.click(screen.getByText('Research'));
      expect(screen.getByText('Only 500 units built')).toBeTruthy();
      expect(screen.getByText('We need more housing')).toBeTruthy();
    });

    it('renders key figures', () => {
      render(
        <WriterChat {...baseProps} post={postOutlineOnly} outline={sampleOutline}
          research={sampleResearch} editPlan={null} />
      );
      fireEvent.click(screen.getByText('Research'));
      expect(screen.getByText('Jane Kim')).toBeTruthy();
    });

    it('renders open questions', () => {
      render(
        <WriterChat {...baseProps} post={postOutlineOnly} outline={sampleOutline}
          research={sampleResearch} editPlan={null} />
      );
      fireEvent.click(screen.getByText('Research'));
      expect(screen.getByText('Will AB 2011 change things?')).toBeTruthy();
    });

    it('renders narrative threads', () => {
      render(
        <WriterChat {...baseProps} post={postOutlineOnly} outline={sampleOutline}
          research={sampleResearch} editPlan={null} />
      );
      fireEvent.click(screen.getByText('Research'));
      expect(screen.getByText('YIMBY momentum')).toBeTruthy();
    });

    it('handles null research gracefully', () => {
      render(
        <WriterChat {...baseProps} post={postOutlineOnly} outline={sampleOutline}
          research={null} editPlan={null} />
      );
      fireEvent.click(screen.getByText('Research'));
      expect(screen.getByText(/No research data/)).toBeTruthy();
    });
  });

  // ─── Edit plan with revise_research ────────────────────────────

  describe('EditNoteCard types', () => {
    const planWithAllTypes = {
      strategy: 'quality_upgrade',
      notes_summary: 'Mixed edit plan',
      edits: [
        { type: 'revise_section' as const, section_index: 0, section_header: 'The Problem', editorial_notes: 'Sharpen the lede', status: 'pending' },
        { type: 'enhance_outline' as const, editorial_notes: 'Add evidence section', status: 'pending' },
        { type: 'revise_research' as const, editorial_notes: 'Add permit data', status: 'pending' },
        { type: 'source_audit' as const, status: 'pending' },
      ],
    };

    it('renders all four edit types in Edit Plan tab', () => {
      render(
        <WriterChat {...baseProps} post={postWithBody} outline={sampleOutline}
          research={sampleResearch} editPlan={planWithAllTypes} />
      );
      // Switch to Edit Plan tab
      fireEvent.click(screen.getByText('Edit Plan'));

      // Each edit card shows its type label and notes
      expect(screen.getByText(/Sharpen the lede/)).toBeTruthy();
      expect(screen.getByText(/Add evidence section/)).toBeTruthy();
      expect(screen.getByText(/Add permit data/)).toBeTruthy();
    });

    it('shows edit count in button', () => {
      render(
        <WriterChat {...baseProps} post={postWithBody} outline={sampleOutline}
          research={sampleResearch} editPlan={planWithAllTypes} />
      );
      expect(screen.getByText(/4 edits/)).toBeTruthy();
    });
  });

  // ─── Generation progress ──────────────────────────────────────

  describe('isActiveProcessing', () => {
    let isActiveProcessing: (status: string | null | undefined) => boolean;

    beforeEach(async () => {
      const mod = await import('../WriterChat');
      isActiveProcessing = mod.isActiveProcessing;
    });

    it('returns true for standard PROCESSING_STATUSES', () => {
      expect(isActiveProcessing('generating')).toBe(true);
      expect(isActiveProcessing('phase_1_research')).toBe(true);
      expect(isActiveProcessing('phase_2_write')).toBe(true);
      expect(isActiveProcessing('step_1_urls')).toBe(true);
    });

    it('returns true for writer_step_N_of_M dynamic statuses', () => {
      expect(isActiveProcessing('writer_step_1_of_3')).toBe(true);
      expect(isActiveProcessing('writer_step_2_of_5')).toBe(true);
      expect(isActiveProcessing('writer_step_10_of_10')).toBe(true);
    });

    it('returns false for terminal statuses', () => {
      expect(isActiveProcessing('generated')).toBe(false);
      expect(isActiveProcessing('failed')).toBe(false);
      expect(isActiveProcessing('edited')).toBe(false);
      expect(isActiveProcessing(null)).toBe(false);
      expect(isActiveProcessing(undefined)).toBe(false);
    });

    it('returns false for invalid writer_step patterns', () => {
      expect(isActiveProcessing('writer_step_abc')).toBe(false);
      expect(isActiveProcessing('writer_step_')).toBe(false);
    });
  });

  describe('generation progress', () => {
    it('shows progress banner when isJobRunning is true', () => {
      render(
        <WriterChat {...baseProps} isJobRunning={true} post={postWithBody} outline={sampleOutline}
          research={sampleResearch} editPlan={null} />
      );
      expect(screen.getByText('Generating...')).toBeTruthy();
    });

    it('hides progress banner when isJobRunning is false', () => {
      render(
        <WriterChat {...baseProps} isJobRunning={false} post={postWithBody} outline={sampleOutline}
          research={sampleResearch} editPlan={null} />
      );
      expect(screen.queryByText('Generating...')).toBeNull();
    });

    it('shows Executing... in button when job is running', () => {
      render(
        <WriterChat {...baseProps} isJobRunning={true} post={postWithBody} outline={sampleOutline}
          research={sampleResearch} editPlan={null} />
      );
      expect(screen.getByText('Executing...')).toBeTruthy();
    });

    it('disables Execute button when job is running', () => {
      const plan = {
        strategy: 'quality_upgrade',
        notes_summary: 'Test plan',
        edits: [
          { type: 'revise_section' as const, section_index: 0, section_header: 'Intro', editorial_notes: 'Fix it', status: 'pending' },
        ],
      };
      render(
        <WriterChat {...baseProps} isJobRunning={true} post={postWithBody} outline={sampleOutline}
          research={sampleResearch} editPlan={plan} />
      );
      const btn = screen.getByText('Executing...').closest('button');
      expect(btn?.disabled).toBe(true);
    });
  });

  // ─── Mobile layout ────────────────────────────────────────────

  describe('mobile layout', () => {
    it('renders Chat and Content mobile tabs', () => {
      render(
        <WriterChat {...baseProps} post={postWithBody} outline={sampleOutline}
          research={sampleResearch} editPlan={null} />
      );
      expect(screen.getByText('Chat')).toBeTruthy();
      expect(screen.getByText('Content')).toBeTruthy();
    });

    it('defaults to Chat tab on mobile', () => {
      render(
        <WriterChat {...baseProps} post={postWithBody} outline={sampleOutline}
          research={sampleResearch} editPlan={null} />
      );
      const chatBtn = screen.getByText('Chat');
      expect(chatBtn.className).toContain('text-earth-dark');
    });
  });

  // ─── User message styling ────────────────────────────────────

  describe('message styling', () => {
    it('renders user messages with fog background bubble', () => {
      const propsWithMessages = {
        ...baseProps,
        messages: [
          { id: 1, role: 'user' as const, content: 'Hello writer', created_at: '2026-03-17T00:00:00Z' },
        ],
      };
      render(
        <WriterChat {...propsWithMessages} post={postWithBody} outline={sampleOutline}
          research={sampleResearch} editPlan={null} />
      );
      const userMsg = screen.getByText('Hello writer');
      // Should be inside a fog-colored bubble
      expect(userMsg.closest('.bg-fog')).toBeTruthy();
    });

    it('renders assistant messages without bubble wrapper', () => {
      const propsWithMessages = {
        ...baseProps,
        messages: [
          { id: 1, role: 'assistant' as const, content: 'Here is my analysis', created_at: '2026-03-17T00:00:00Z' },
        ],
      };
      render(
        <WriterChat {...propsWithMessages} post={postWithBody} outline={sampleOutline}
          research={sampleResearch} editPlan={null} />
      );
      const assistantMsg = screen.getByText('Here is my analysis');
      // Should have chat-message class, no bg-fog/60
      expect(assistantMsg.closest('.chat-message')).toBeTruthy();
      expect(assistantMsg.closest('[class*="bg-fog"]')).toBeNull();
    });
  });
});
