import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom';
import { MobileOverlay, MobileHeaderBar } from './MobileLayout';

beforeEach(() => {
  document.body.style.overflow = '';
  (window as any).__scrollLock = { count: 0, overflow: '' };
  (window as any).__overlayStack = [];
});

afterEach(() => {
  document.body.style.overflow = '';
});

describe('MobileOverlay', () => {
  it('renders a dialog when open=true', () => {
    render(
      <MobileOverlay open={true} onClose={vi.fn()} title="Test" mode="fullscreen">
        <div>Content</div>
      </MobileOverlay>
    );
    expect(screen.getByRole('dialog', { name: 'Test' })).toBeInTheDocument();
  });

  it('does not render when open=false', () => {
    render(
      <MobileOverlay open={false} onClose={vi.fn()} title="Test" mode="fullscreen">
        <div>Content</div>
      </MobileOverlay>
    );
    expect(screen.queryByRole('dialog', { name: 'Test' })).not.toBeInTheDocument();
  });

  it('renders title text', () => {
    render(
      <MobileOverlay open={true} onClose={vi.fn()} title="User Context" mode="fullscreen">
        <div>Content</div>
      </MobileOverlay>
    );
    expect(screen.getByText('User Context')).toBeInTheDocument();
  });

  it('renders children', () => {
    render(
      <MobileOverlay open={true} onClose={vi.fn()} title="Test" mode="fullscreen">
        <div data-testid="child">Hello</div>
      </MobileOverlay>
    );
    expect(screen.getByTestId('child')).toBeInTheDocument();
  });

  it('calls onClose when close button is clicked', () => {
    const onClose = vi.fn();
    render(
      <MobileOverlay open={true} onClose={onClose} title="Test" mode="fullscreen">
        <div>Content</div>
      </MobileOverlay>
    );
    fireEvent.click(screen.getByLabelText('Close'));
    expect(onClose).toHaveBeenCalled();
  });

  it('calls onClose when backdrop is clicked', () => {
    const onClose = vi.fn();
    render(
      <MobileOverlay open={true} onClose={onClose} title="Test" mode="fullscreen">
        <div>Content</div>
      </MobileOverlay>
    );
    fireEvent.click(screen.getByTestId('mobile-overlay-backdrop'));
    expect(onClose).toHaveBeenCalled();
  });

  it('calls onClose when Escape is pressed', () => {
    const onClose = vi.fn();
    render(
      <MobileOverlay open={true} onClose={onClose} title="Test" mode="fullscreen">
        <div>Content</div>
      </MobileOverlay>
    );
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  it('locks body scroll while open', () => {
    render(
      <MobileOverlay open={true} onClose={vi.fn()} title="Test" mode="fullscreen">
        <div>Content</div>
      </MobileOverlay>
    );
    expect(document.body.style.overflow).toBe('hidden');
  });

  it('restores body scroll when closed', () => {
    const { rerender } = render(
      <MobileOverlay open={true} onClose={vi.fn()} title="Test" mode="fullscreen">
        <div>Content</div>
      </MobileOverlay>
    );
    rerender(
      <MobileOverlay open={false} onClose={vi.fn()} title="Test" mode="fullscreen">
        <div>Content</div>
      </MobileOverlay>
    );
    expect(document.body.style.overflow).toBe('');
  });

  it('drawer mode applies narrower width', () => {
    render(
      <MobileOverlay open={true} onClose={vi.fn()} title="Sidebar" mode="drawer">
        <div>Content</div>
      </MobileOverlay>
    );
    const dialog = screen.getByRole('dialog', { name: 'Sidebar' }) as HTMLElement;
    expect(dialog.style.width).toBe('280px');
  });

  it('fullscreen mode fills viewport', () => {
    render(
      <MobileOverlay open={true} onClose={vi.fn()} title="Preview" mode="fullscreen">
        <div>Content</div>
      </MobileOverlay>
    );
    const dialog = screen.getByRole('dialog', { name: 'Preview' }) as HTMLElement;
    expect(dialog.style.width).toBe('100%');
    expect(dialog.style.height).toBe('100%');
  });
});

describe('MobileHeaderBar', () => {
  it('renders title', () => {
    render(
      <MobileHeaderBar title="Inbox" onOpenSidebar={vi.fn()} onOpenInfo={vi.fn()} />
    );
    expect(screen.getByText('Inbox')).toBeInTheDocument();
  });

  it('calls onOpenSidebar when hamburger is clicked', () => {
    const onOpen = vi.fn();
    render(
      <MobileHeaderBar title="Inbox" onOpenSidebar={onOpen} onOpenInfo={vi.fn()} />
    );
    fireEvent.click(screen.getByTestId('mobile-hamburger'));
    expect(onOpen).toHaveBeenCalled();
  });

  it('calls onOpenInfo when info icon is clicked', () => {
    const onInfo = vi.fn();
    render(
      <MobileHeaderBar title="Inbox" onOpenSidebar={vi.fn()} onOpenInfo={onInfo} />
    );
    fireEvent.click(screen.getByTestId('mobile-info'));
    expect(onInfo).toHaveBeenCalled();
  });
});
