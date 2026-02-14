import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock react-dom/client before importing the module
vi.mock('react-dom/client', () => ({
  createRoot: vi.fn(() => ({
    render: vi.fn(),
    unmount: vi.fn(),
  })),
}));

// Mock the Highlighter component
vi.mock('../Highlighter', () => ({
  Highlighter: (props: any) => {
    // Store props on window for test assertions
    (window as any).__highlighterProps = props;
    return null;
  },
}));

import { openHighlighterModal } from '../HighlighterModal';
import { createRoot } from 'react-dom/client';

describe('openHighlighterModal', () => {
  let mockRoot: { render: ReturnType<typeof vi.fn>; unmount: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    mockRoot = { render: vi.fn(), unmount: vi.fn() };
    vi.mocked(createRoot).mockReturnValue(mockRoot as any);
  });

  afterEach(() => {
    // Clean up any modal containers
    document.querySelectorAll('#highlighter-modal').forEach(el => el.remove());
    delete (window as any).__highlighterProps;
  });

  it('creates a modal container in the DOM', () => {
    openHighlighterModal({ mediaId: 42, csrfToken: 'test-token' });

    const container = document.getElementById('highlighter-modal');
    expect(container).not.toBeNull();
  });

  it('calls createRoot with the container element', () => {
    openHighlighterModal({ mediaId: 42, csrfToken: 'test-token' });

    const container = document.getElementById('highlighter-modal');
    expect(createRoot).toHaveBeenCalledWith(container);
  });

  it('renders the modal component', () => {
    openHighlighterModal({ mediaId: 42, csrfToken: 'test-token' });

    expect(mockRoot.render).toHaveBeenCalledTimes(1);
  });

  it('exposes openHighlighterModal on window', () => {
    expect(window.openHighlighterModal).toBe(openHighlighterModal);
  });
});
