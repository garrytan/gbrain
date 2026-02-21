import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom';
import { MobileOverlay, MobileHeaderBar } from './MobileLayout';

// Mock HTMLDialogElement methods (jsdom doesn't implement them)
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
    this.setAttribute('open', '');
  });
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
    this.removeAttribute('open');
    this.dispatchEvent(new Event('close'));
  });
});

describe('MobileOverlay', () => {
  it('calls showModal when open=true', () => {
    render(
      <MobileOverlay open={true} onClose={vi.fn()} title="Test" mode="fullscreen">
        <div>Content</div>
      </MobileOverlay>
    );
    expect(HTMLDialogElement.prototype.showModal).toHaveBeenCalled();
  });

  it('does not call showModal when open=false', () => {
    render(
      <MobileOverlay open={false} onClose={vi.fn()} title="Test" mode="fullscreen">
        <div>Content</div>
      </MobileOverlay>
    );
    expect(HTMLDialogElement.prototype.showModal).not.toHaveBeenCalled();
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

  it('calls onClose when dialog fires native close event', () => {
    const onClose = vi.fn();
    const { container } = render(
      <MobileOverlay open={true} onClose={onClose} title="Test" mode="fullscreen">
        <div>Content</div>
      </MobileOverlay>
    );
    const dialog = container.querySelector('dialog')!;
    fireEvent(dialog, new Event('close'));
    expect(onClose).toHaveBeenCalled();
  });

  it('drawer mode applies narrower width', () => {
    const { container } = render(
      <MobileOverlay open={true} onClose={vi.fn()} title="Sidebar" mode="drawer">
        <div>Content</div>
      </MobileOverlay>
    );
    const dialog = container.querySelector('dialog') as HTMLElement;
    expect(dialog.style.width).toBe('280px');
  });

  it('fullscreen mode fills viewport', () => {
    const { container } = render(
      <MobileOverlay open={true} onClose={vi.fn()} title="Preview" mode="fullscreen">
        <div>Content</div>
      </MobileOverlay>
    );
    const dialog = container.querySelector('dialog') as HTMLElement;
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
