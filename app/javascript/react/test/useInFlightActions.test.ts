import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useInFlightActions } from '../shared/useInFlightActions';

describe('useInFlightActions', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('markInFlight + isInFlight returns true, clearInFlight removes it', () => {
    const { result } = renderHook(() => useInFlightActions());

    expect(result.current.isInFlight(42)).toBe(false);

    act(() => result.current.markInFlight(42));
    expect(result.current.isInFlight(42)).toBe(true);
    expect(result.current.isInFlight(99)).toBe(false);

    act(() => result.current.clearInFlight(42));
    expect(result.current.isInFlight(42)).toBe(false);
  });

  it('hasAnyInFlight reflects set state', () => {
    const { result } = renderHook(() => useInFlightActions());

    expect(result.current.hasAnyInFlight()).toBe(false);

    act(() => result.current.markInFlight(1));
    expect(result.current.hasAnyInFlight()).toBe(true);

    act(() => result.current.markInFlight(2));
    act(() => result.current.clearInFlight(1));
    expect(result.current.hasAnyInFlight()).toBe(true);

    act(() => result.current.clearInFlight(2));
    expect(result.current.hasAnyInFlight()).toBe(false);
  });

  it('beforeunload fires when set is non-empty', () => {
    const { result } = renderHook(() => useInFlightActions());
    const preventDefault = vi.fn();

    act(() => result.current.markInFlight(1));

    const event = new Event('beforeunload') as BeforeUnloadEvent;
    Object.defineProperty(event, 'preventDefault', { value: preventDefault });
    window.dispatchEvent(event);

    expect(preventDefault).toHaveBeenCalled();
  });

  it('beforeunload does NOT fire when set is empty', () => {
    renderHook(() => useInFlightActions());
    const preventDefault = vi.fn();

    const event = new Event('beforeunload') as BeforeUnloadEvent;
    Object.defineProperty(event, 'preventDefault', { value: preventDefault });
    window.dispatchEvent(event);

    expect(preventDefault).not.toHaveBeenCalled();
  });
});
