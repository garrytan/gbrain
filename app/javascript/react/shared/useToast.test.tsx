import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, act, renderHook } from '@testing-library/react';
import { useToast, Toast } from './useToast';

describe('useToast', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('starts with null toast', () => {
    const { result } = renderHook(() => useToast());
    expect(result.current.toast).toBeNull();
  });

  it('shows toast on showToast call', () => {
    const { result } = renderHook(() => useToast());
    act(() => { result.current.showToast('Approved'); });
    expect(result.current.toast).toBe('Approved');
  });

  it('clears toast after default 2500ms', () => {
    const { result } = renderHook(() => useToast());
    act(() => { result.current.showToast('Hello'); });
    expect(result.current.toast).toBe('Hello');
    act(() => { vi.advanceTimersByTime(2500); });
    expect(result.current.toast).toBeNull();
  });

  it('respects custom duration', () => {
    const { result } = renderHook(() => useToast(1000));
    act(() => { result.current.showToast('Quick'); });
    expect(result.current.toast).toBe('Quick');
    act(() => { vi.advanceTimersByTime(999); });
    expect(result.current.toast).toBe('Quick');
    act(() => { vi.advanceTimersByTime(1); });
    expect(result.current.toast).toBeNull();
  });
});

describe('Toast', () => {
  it('renders nothing when message is null', () => {
    const { container } = render(<Toast message={null} />);
    expect(container.innerHTML).toBe('');
  });

  it('renders toast with message and checkmark', () => {
    render(<Toast message="Saved!" />);
    expect(screen.getByText('Saved!')).toBeTruthy();
    expect(screen.getByText('\u2713')).toBeTruthy();
  });

  it('has correct CSS classes for positioning', () => {
    render(<Toast message="Test" />);
    const el = screen.getByText('Test').closest('div');
    expect(el?.className).toContain('fixed');
    expect(el?.className).toContain('bottom-5');
    expect(el?.className).toContain('right-5');
  });
});
