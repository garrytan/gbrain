import { describe, it, expect, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useListNavigation } from './useListNavigation';

interface Item {
  id: number;
  name: string;
}

const items: Item[] = [
  { id: 1, name: 'Alice' },
  { id: 2, name: 'Bob' },
  { id: 3, name: 'Carol' },
];

describe('useListNavigation', () => {
  it('navigateNext advances to next filtered item', () => {
    const setSelectedId = vi.fn();
    const { result } = renderHook(() =>
      useListNavigation(items, 1, setSelectedId)
    );

    expect(result.current.filteredIndex).toBe(0);
    act(() => result.current.navigateNext());
    expect(setSelectedId).toHaveBeenCalledWith(2);
  });

  it('navigatePrev goes to previous filtered item', () => {
    const setSelectedId = vi.fn();
    const { result } = renderHook(() =>
      useListNavigation(items, 3, setSelectedId)
    );

    expect(result.current.filteredIndex).toBe(2);
    act(() => result.current.navigatePrev());
    expect(setSelectedId).toHaveBeenCalledWith(2);
  });

  it('navigateNext does nothing at end of list', () => {
    const setSelectedId = vi.fn();
    const { result } = renderHook(() =>
      useListNavigation(items, 3, setSelectedId)
    );

    act(() => result.current.navigateNext());
    expect(setSelectedId).not.toHaveBeenCalled();
  });

  it('navigatePrev does nothing at start of list', () => {
    const setSelectedId = vi.fn();
    const { result } = renderHook(() =>
      useListNavigation(items, 1, setSelectedId)
    );

    act(() => result.current.navigatePrev());
    expect(setSelectedId).not.toHaveBeenCalled();
  });

  it('works with custom getId (InboxQueue pattern)', () => {
    interface Conv {
      conversation_id: number;
      label: string;
    }
    const convs: Conv[] = [
      { conversation_id: 100, label: 'Sarah' },
      { conversation_id: 200, label: 'Mike' },
      { conversation_id: 300, label: 'Dave' },
    ];
    const setSelectedId = vi.fn();
    const { result } = renderHook(() =>
      useListNavigation(convs, 100, setSelectedId, c => c.conversation_id)
    );

    expect(result.current.filteredIndex).toBe(0);
    act(() => result.current.navigateNext());
    expect(setSelectedId).toHaveBeenCalledWith(200);
  });

  it('selectedId not in filtered list returns filteredIndex -1', () => {
    const setSelectedId = vi.fn();
    const { result } = renderHook(() =>
      useListNavigation(items, 999, setSelectedId)
    );

    expect(result.current.filteredIndex).toBe(-1);
  });
});
