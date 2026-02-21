import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useHashSelection } from '../shared/useHashSelection';

describe('useHashSelection', () => {
  beforeEach(() => {
    window.location.hash = '';
  });

  afterEach(() => {
    window.location.hash = '';
  });

  it('writes hash when selectedId changes', () => {
    const setSelectedId = vi.fn();
    const { rerender } = renderHook(
      ({ selectedId }) => useHashSelection('conv', selectedId, setSelectedId),
      { initialProps: { selectedId: 42 as number | null } },
    );

    expect(window.location.hash).toBe('#conv-42');

    rerender({ selectedId: 99 });
    expect(window.location.hash).toBe('#conv-99');
  });

  it('reads hash on mount and calls setSelectedId', () => {
    window.location.hash = '#email-77';
    const setSelectedId = vi.fn();

    renderHook(() => useHashSelection('email', null, setSelectedId));

    expect(setSelectedId).toHaveBeenCalledWith(77);
  });

  it('returns parsed initial hash ID for use during data load', () => {
    window.location.hash = '#membership-123';
    const setSelectedId = vi.fn();

    const { result } = renderHook(() =>
      useHashSelection('membership', null, setSelectedId),
    );

    expect(result.current).toBe(123);
  });

  it('returns null when no matching hash on mount', () => {
    window.location.hash = '';
    const setSelectedId = vi.fn();

    const { result } = renderHook(() =>
      useHashSelection('conv', null, setSelectedId),
    );

    expect(result.current).toBeNull();
  });

  it('responds to hashchange events (back/forward)', async () => {
    const setSelectedId = vi.fn();
    renderHook(() => useHashSelection('conv', null, setSelectedId));

    // Simulate browser back/forward
    act(() => {
      window.location.hash = '#conv-55';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });

    expect(setSelectedId).toHaveBeenCalledWith(55);
  });

  it('ignores hash with wrong prefix', () => {
    window.location.hash = '#email-42';
    const setSelectedId = vi.fn();

    renderHook(() => useHashSelection('conv', null, setSelectedId));

    expect(setSelectedId).not.toHaveBeenCalled();
  });

  it('does not write hash when selectedId is null', () => {
    window.location.hash = '';
    const setSelectedId = vi.fn();

    renderHook(() => useHashSelection('conv', null, setSelectedId));

    expect(window.location.hash).toBe('');
  });
});
