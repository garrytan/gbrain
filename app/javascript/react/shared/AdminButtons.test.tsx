import { describe, it, expect, vi } from 'vitest';
import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { ActionButton, Spinner, PortalOverlay } from './AdminButtons';

describe('Spinner', () => {
  it('applies custom className', () => {
    const { container } = render(<Spinner className="h-6 w-6" />);
    const svg = container.querySelector('svg');
    expect(svg?.className.baseVal).toContain('h-6 w-6');
  });

  it('uses default className when none provided', () => {
    const { container } = render(<Spinner />);
    const svg = container.querySelector('svg');
    expect(svg?.className.baseVal).toContain('h-4 w-4');
  });
});

describe('ActionButton', () => {
  it('renders children when not loading', () => {
    render(<ActionButton onClick={() => {}}>Save</ActionButton>);
    expect(screen.getByText('Save')).toBeTruthy();
  });

  it('shows Spinner and loadingText when loading', () => {
    render(<ActionButton onClick={() => {}} loading loadingText="Saving...">Save</ActionButton>);
    expect(screen.getByText('Saving...')).toBeTruthy();
    expect(screen.queryByText('Save')).toBeNull();
  });

  it('calls onClick on click', () => {
    const onClick = vi.fn();
    render(<ActionButton onClick={onClick}>Go</ActionButton>);
    fireEvent.click(screen.getByText('Go'));
    expect(onClick).toHaveBeenCalledOnce();
  });

  it('gates onClick behind window.confirm when confirm prop is set', () => {
    const onClick = vi.fn();
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<ActionButton onClick={onClick} confirm="Are you sure?">Delete</ActionButton>);
    fireEvent.click(screen.getByText('Delete'));
    expect(confirmSpy).toHaveBeenCalledWith('Are you sure?');
    expect(onClick).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  it('calls onClick when confirm is accepted', () => {
    const onClick = vi.fn();
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<ActionButton onClick={onClick} confirm="Sure?">Delete</ActionButton>);
    fireEvent.click(screen.getByText('Delete'));
    expect(onClick).toHaveBeenCalledOnce();
    confirmSpy.mockRestore();
  });

  it('does not call onClick when disabled', () => {
    const onClick = vi.fn();
    render(<ActionButton onClick={onClick} disabled>Nope</ActionButton>);
    fireEvent.click(screen.getByText('Nope'));
    expect(onClick).not.toHaveBeenCalled();
  });

  it('passes title attribute to button', () => {
    render(<ActionButton onClick={() => {}} title="My tooltip">Btn</ActionButton>);
    expect(screen.getByTitle('My tooltip')).toBeTruthy();
  });

  it('applies loading style when loading', () => {
    render(<ActionButton onClick={() => {}} loading loadingText="...">X</ActionButton>);
    const btn = screen.getByRole('button');
    expect(btn.className).toContain('opacity-75');
    expect(btn.className).toContain('cursor-wait');
  });

  it('applies disabled style when disabled', () => {
    render(<ActionButton onClick={() => {}} disabled>X</ActionButton>);
    const btn = screen.getByRole('button');
    expect(btn.className).toContain('opacity-50');
    expect(btn.className).toContain('cursor-not-allowed');
  });
});

describe('PortalOverlay', () => {
  it('renders children into document.body', () => {
    const { baseElement } = render(
      <div data-testid="parent">
        <PortalOverlay>
          <div data-testid="portaled">Hello</div>
        </PortalOverlay>
      </div>
    );
    // The portaled content should be a direct child of body, not inside the parent div
    const parent = screen.getByTestId('parent');
    const portaled = screen.getByTestId('portaled');
    expect(parent.contains(portaled)).toBe(false);
    expect(baseElement.contains(portaled)).toBe(true);
  });
});
