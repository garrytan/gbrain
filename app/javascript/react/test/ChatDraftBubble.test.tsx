import { describe, it, expect, vi } from 'vitest';
import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { ChatDraftBubble } from '../membership_reviewer/ChatDraftBubble';
import type { ChatDraftState } from '../membership_reviewer/ChatDraftBubble';

function renderBubble(overrides: Partial<Parameters<typeof ChatDraftBubble>[0]> = {}) {
  const defaults = {
    state: 'no_outreach' as ChatDraftState,
    stepLabel: 'Email 1',
    lastSentAt: null,
    editSubject: '',
    editBody: '',
    onEditSubject: vi.fn(),
    onEditBody: vi.fn(),
    onGenerateWithCorrections: vi.fn(),
    onGenerate: vi.fn(),
    onSend: vi.fn(),
    loadingAction: null,
    autosaveStatus: 'idle' as const,
  };
  return render(<ChatDraftBubble {...defaults} {...overrides} />);
}

describe('ChatDraftBubble', () => {
  // ── NO_OUTREACH ──
  describe('no_outreach state', () => {
    it('renders "Ready to start outreach" label', () => {
      renderBubble({ state: 'no_outreach' });
      expect(screen.getByText('Ready to start outreach')).toBeDefined();
    });

    it('shows instructions textarea when "Add instructions" clicked', () => {
      renderBubble({ state: 'no_outreach' });
      fireEvent.click(screen.getByText('Add instructions'));
      expect(screen.getByPlaceholderText(/Ask about their housing/)).toBeDefined();
    });

    it('calls onGenerateWithCorrections on submit', () => {
      const onGenerate = vi.fn();
      renderBubble({ state: 'no_outreach', onGenerateWithCorrections: onGenerate });
      fireEvent.click(screen.getByText('Add instructions'));
      const textarea = screen.getByPlaceholderText(/Ask about their housing/);
      fireEvent.change(textarea, { target: { value: 'mention their startup' } });
      fireEvent.click(screen.getByText('Generate with instructions'));
      expect(onGenerate).toHaveBeenCalledWith('mention their startup');
    });
  });

  // ── GENERATING ──
  describe('generating state', () => {
    it('shows spinner and step label', () => {
      renderBubble({ state: 'generating', stepLabel: 'Email 3' });
      expect(screen.getByText('Generating Email 3...')).toBeDefined();
    });
  });

  // ── DRAFT_READY ──
  describe('draft_ready state', () => {
    it('renders editable subject and body', () => {
      renderBubble({
        state: 'draft_ready',
        stepLabel: 'Email 2',
        editSubject: 'Hello there',
        editBody: 'Welcome to the community',
      });
      expect(screen.getByDisplayValue('Hello there')).toBeDefined();
      expect(screen.getByDisplayValue('Welcome to the community')).toBeDefined();
      expect(screen.getByText('Draft: Email 2')).toBeDefined();
    });

    it('calls onEditSubject when subject changed', () => {
      const onEditSubject = vi.fn();
      renderBubble({ state: 'draft_ready', onEditSubject });
      const input = screen.getByLabelText(/Subject/);
      fireEvent.change(input, { target: { value: 'New subject' } });
      expect(onEditSubject).toHaveBeenCalledWith('New subject');
    });

    it('calls onEditBody when body changed', () => {
      const onEditBody = vi.fn();
      renderBubble({ state: 'draft_ready', onEditBody });
      const textarea = screen.getByLabelText(/Body/);
      fireEvent.change(textarea, { target: { value: 'New body' } });
      expect(onEditBody).toHaveBeenCalledWith('New body');
    });

    it('shows autosave status', () => {
      renderBubble({ state: 'draft_ready', autosaveStatus: 'saved' });
      expect(screen.getByText('Saved')).toBeDefined();
    });

    it('shows corrections textarea when Corrections clicked', () => {
      renderBubble({ state: 'draft_ready' });
      fireEvent.click(screen.getByText('Corrections'));
      expect(screen.getByPlaceholderText(/Ask about their housing/)).toBeDefined();
    });
  });

  // ── AWAITING_REPLY ──
  describe('awaiting_reply state', () => {
    it('shows "Awaiting reply" label', () => {
      renderBubble({ state: 'awaiting_reply' });
      expect(screen.getByText(/Awaiting reply/)).toBeDefined();
    });

    it('shows time ago when lastSentAt provided', () => {
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
      renderBubble({ state: 'awaiting_reply', lastSentAt: twoHoursAgo });
      expect(screen.getByText(/Awaiting reply.*2h ago/)).toBeDefined();
    });

    it('shows simulate reply on localhost (dev mode)', () => {
      // jsdom hostname is 'localhost' — simulate reply should appear
      renderBubble({ state: 'awaiting_reply', onSimulateReply: vi.fn() });
      expect(screen.getByText('Simulate Reply')).toBeDefined();
    });

    it('does NOT show simulate reply when callback not provided', () => {
      renderBubble({ state: 'awaiting_reply' });
      expect(screen.queryByText('Simulate Reply')).toBeNull();
    });
  });

  // ── REPLY_RECEIVED ──
  describe('reply_received state', () => {
    it('shows "New reply received" label', () => {
      renderBubble({ state: 'reply_received' });
      expect(screen.getByText('New reply received')).toBeDefined();
    });

    it('shows instructions textarea when "Add instructions" clicked', () => {
      renderBubble({ state: 'reply_received' });
      fireEvent.click(screen.getByText('Add instructions'));
      expect(screen.getByPlaceholderText(/Ask about their housing/)).toBeDefined();
    });
  });

  // ── Inline action buttons ──
  describe('inline action buttons', () => {
    it('shows Generate button in no_outreach state', () => {
      renderBubble({ state: 'no_outreach', stepLabel: 'Email 1' });
      expect(screen.getByText('Generate Email 1')).toBeDefined();
    });

    it('calls onGenerate when Generate clicked', () => {
      const onGenerate = vi.fn();
      renderBubble({ state: 'no_outreach', onGenerate });
      fireEvent.click(screen.getByText('Generate Email 1'));
      expect(onGenerate).toHaveBeenCalled();
    });

    it('shows Send Now and Regenerate in draft_ready state', () => {
      renderBubble({ state: 'draft_ready' });
      expect(screen.getByText('Send Now')).toBeDefined();
      expect(screen.getByText('Regenerate')).toBeDefined();
    });

    it('calls onSend when Send Now clicked', () => {
      const onSend = vi.fn();
      renderBubble({ state: 'draft_ready', onSend });
      fireEvent.click(screen.getByText('Send Now'));
      expect(onSend).toHaveBeenCalled();
    });

    it('shows Follow Up button in awaiting_reply state', () => {
      renderBubble({ state: 'awaiting_reply' });
      expect(screen.getByText('Follow Up')).toBeDefined();
    });

    it('shows Generate button in reply_received state', () => {
      renderBubble({ state: 'reply_received', stepLabel: 'Email 3' });
      expect(screen.getByText('Generate Email 3')).toBeDefined();
    });
  });

  // ── data-testid ──
  it('renders with data-testid for all states', () => {
    const states: ChatDraftState[] = ['no_outreach', 'generating', 'draft_ready', 'awaiting_reply', 'reply_received'];
    for (const state of states) {
      const { unmount } = renderBubble({ state });
      expect(screen.getByTestId('chat-draft-bubble')).toBeDefined();
      unmount();
    }
  });

  // ── X delete button visibility (T10, T11) ──
  describe('delete button visibility', () => {
    it('shows X button when emailStatus is deletable (T10)', () => {
      const onDelete = vi.fn();
      for (const emailStatus of ['generated', 'generating', 'pending', 'failed', 'approved']) {
        const state = emailStatus === 'generated' ? 'draft_ready' as const
          : emailStatus === 'generating' ? 'generating' as const
          : emailStatus === 'approved' ? 'awaiting_reply' as const
          : 'draft_ready' as const;
        const { unmount } = renderBubble({ state, onDelete, emailStatus });
        expect(screen.getByTestId('delete-draft-btn')).toBeDefined();
        unmount();
      }
    });

    it('hides X button when emailStatus is sent, sending, or absent (T11)', () => {
      const onDelete = vi.fn();
      // sent status — no X button
      const { unmount: u1 } = renderBubble({ state: 'awaiting_reply', onDelete, emailStatus: 'sent' });
      expect(screen.queryByTestId('delete-draft-btn')).toBeNull();
      u1();

      // sending status — no X button
      const { unmount: u2 } = renderBubble({ state: 'awaiting_reply', onDelete, emailStatus: 'sending' });
      expect(screen.queryByTestId('delete-draft-btn')).toBeNull();
      u2();

      // no emailStatus — no X button
      const { unmount: u3 } = renderBubble({ state: 'draft_ready', onDelete });
      expect(screen.queryByTestId('delete-draft-btn')).toBeNull();
      u3();
    });

    it('calls onDelete when X clicked', () => {
      const onDelete = vi.fn();
      renderBubble({ state: 'draft_ready', onDelete, emailStatus: 'generated' });
      fireEvent.click(screen.getByTestId('delete-draft-btn'));
      expect(onDelete).toHaveBeenCalledOnce();
    });
  });
});
