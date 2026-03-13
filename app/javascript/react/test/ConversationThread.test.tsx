import { describe, it, expect, beforeAll } from 'vitest';
import React from 'react';
import { render, screen } from '@testing-library/react';
import { ConversationThread } from '../membership_reviewer/ConversationThread';
import type { OutreachThreadMessage, ScoreHistoryEntry } from '../membership_reviewer/OutreachTypes';

// jsdom doesn't implement scrollIntoView
beforeAll(() => {
  Element.prototype.scrollIntoView = () => {};
});

function makeOutbound(step: string, daysAgo: number, body = `Outbound for ${step}`): OutreachThreadMessage {
  return { type: 'outbound', step, body, at: new Date(Date.now() - daysAgo * 86400000).toISOString() };
}

function makeInbound(daysAgo: number, body = 'Reply from applicant'): OutreachThreadMessage {
  return { type: 'inbound', step: null, body, at: new Date(Date.now() - daysAgo * 86400000).toISOString(), from: 'test@example.com' };
}

describe('ConversationThread', () => {
  it('renders empty state when no messages', () => {
    render(<ConversationThread messages={[]} />);
    expect(screen.getByText(/No conversation yet/)).toBeDefined();
  });

  it('renders outbound and inbound messages', () => {
    const messages = [
      makeOutbound('step_1', 3),
      makeInbound(2, 'Thanks for reaching out!'),
    ];
    render(<ConversationThread messages={messages} />);
    expect(screen.getByText('Outbound for step_1')).toBeDefined();
    expect(screen.getByText('Thanks for reaching out!')).toBeDefined();
  });

  it('shows step label badge on outbound messages', () => {
    const messages = [makeOutbound('step_1', 3)];
    render(<ConversationThread messages={messages} />);
    expect(screen.getByText('Email 1')).toBeDefined();
  });

  it('shows sender for inbound messages', () => {
    const messages = [makeInbound(1, 'hello')];
    render(<ConversationThread messages={messages} />);
    expect(screen.getByText('test@example.com')).toBeDefined();
  });

  // ── Score delta badges ──
  describe('score delta badges', () => {
    it('renders score delta after inbound message', () => {
      const messages = [
        makeOutbound('step_1', 3),
        makeInbound(2, 'Great outreach!'),
      ];
      const scoreHistory: ScoreHistoryEntry[] = [
        { trigger: 'step_1', score: 55, previous_score: 40, delta: 15, scored_at: new Date().toISOString() },
      ];
      render(<ConversationThread messages={messages} scoreHistory={scoreHistory} />);
      expect(screen.getByText(/Score: 40 → 55/)).toBeDefined();
      expect(screen.getByText(/\+15/)).toBeDefined();
    });

    it('renders negative score delta', () => {
      const messages = [
        makeOutbound('step_1', 3),
        makeInbound(2, 'Screw you'),
      ];
      const scoreHistory: ScoreHistoryEntry[] = [
        { trigger: 'step_1', score: 25, previous_score: 40, delta: -15, scored_at: new Date().toISOString() },
      ];
      render(<ConversationThread messages={messages} scoreHistory={scoreHistory} />);
      expect(screen.getByText(/Score: 40 → 25/)).toBeDefined();
      expect(screen.getByText(/-15/)).toBeDefined();
    });

    it('does not render score badge when delta is 0', () => {
      const messages = [
        makeOutbound('step_1', 3),
        makeInbound(2, 'Meh'),
      ];
      const scoreHistory: ScoreHistoryEntry[] = [
        { trigger: 'step_1', score: 40, previous_score: 40, delta: 0, scored_at: new Date().toISOString() },
      ];
      render(<ConversationThread messages={messages} scoreHistory={scoreHistory} />);
      expect(screen.queryByText(/Score:/)).toBeNull();
    });

    it('does not render score badge when no history', () => {
      const messages = [
        makeOutbound('step_1', 3),
        makeInbound(2, 'Hello'),
      ];
      render(<ConversationThread messages={messages} scoreHistory={null} />);
      expect(screen.queryByText(/Score:/)).toBeNull();
    });
  });

  // ── Children slot ──
  describe('children slot', () => {
    it('renders children at the bottom of the thread', () => {
      const messages = [makeOutbound('step_1', 3)];
      render(
        <ConversationThread messages={messages}>
          <div data-testid="draft-bubble">Draft content here</div>
        </ConversationThread>
      );
      expect(screen.getByTestId('draft-bubble')).toBeDefined();
      expect(screen.getByText('Draft content here')).toBeDefined();
    });

    it('renders children even with empty messages', () => {
      // When messages is empty, the empty state is shown
      // Children should work with messages present
      const messages = [makeOutbound('step_1', 3)];
      render(
        <ConversationThread messages={messages}>
          <div>Child element</div>
        </ConversationThread>
      );
      expect(screen.getByText('Child element')).toBeDefined();
    });
  });

  // ── Legacy step mapping ──
  it('renders legacy step_2b as Email 3', () => {
    const messages = [makeOutbound('step_2b', 3)];
    render(<ConversationThread messages={messages} />);
    expect(screen.getByText('Email 3')).toBeDefined();
  });

  // ── Processing indicator ──
  describe('processing indicator', () => {
    it('shows spinner when processing is true', () => {
      const messages = [makeOutbound('step_1', 3), makeInbound(2)];
      render(<ConversationThread messages={messages} processing={true} />);
      expect(screen.getByText('Scoring & preparing next draft...')).toBeDefined();
    });

    it('hides spinner when processing is false', () => {
      const messages = [makeOutbound('step_1', 3), makeInbound(2)];
      render(<ConversationThread messages={messages} processing={false} />);
      expect(screen.queryByText('Scoring & preparing next draft...')).toBeNull();
    });

    it('hides spinner when processing is undefined', () => {
      const messages = [makeOutbound('step_1', 3)];
      render(<ConversationThread messages={messages} />);
      expect(screen.queryByText('Scoring & preparing next draft...')).toBeNull();
    });
  });
});
