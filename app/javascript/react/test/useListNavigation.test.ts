import { describe, it, expect, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useListNavigation } from '../shared/useListNavigation';

interface Item { id: number; name: string }

function setup(items: Item[], selectedId: number | null = null) {
  const setSelectedId = vi.fn();
  const { result, rerender } = renderHook(
    ({ items, selectedId }) => useListNavigation(items, selectedId, setSelectedId),
    { initialProps: { items, selectedId } },
  );
  return { result, rerender, setSelectedId };
}

describe('useListNavigation', () => {
  describe('removeItem', () => {
    it('removes item from list by ID and advances selection to next', () => {
      const items: Item[] = [
        { id: 1, name: 'A' },
        { id: 2, name: 'B' },
        { id: 3, name: 'C' },
      ];
      const setSelectedId = vi.fn();
      const { result } = renderHook(() =>
        useListNavigation(items, 2, setSelectedId),
      );

      const setItems = vi.fn();
      act(() => {
        result.current.removeItem(2, setItems);
      });

      // setItems should have been called with a function
      expect(setItems).toHaveBeenCalledTimes(1);
      const updater = setItems.mock.calls[0][0];
      const newList = updater(items);

      // Item 2 removed
      expect(newList).toEqual([
        { id: 1, name: 'A' },
        { id: 3, name: 'C' },
      ]);

      // Selection advanced to next item (id: 3, at index 1 which is min(1, 1))
      expect(setSelectedId).toHaveBeenCalledWith(3);
    });

    it('advances selection to previous item when removing last item in list', () => {
      const items: Item[] = [
        { id: 1, name: 'A' },
        { id: 2, name: 'B' },
        { id: 3, name: 'C' },
      ];
      const setSelectedId = vi.fn();
      const { result } = renderHook(() =>
        useListNavigation(items, 3, setSelectedId),
      );

      const setItems = vi.fn();
      act(() => {
        result.current.removeItem(3, setItems);
      });

      const updater = setItems.mock.calls[0][0];
      const newList = updater(items);

      expect(newList).toEqual([
        { id: 1, name: 'A' },
        { id: 2, name: 'B' },
      ]);

      // min(2, 1) = 1 → selects item at index 1 = id:2
      expect(setSelectedId).toHaveBeenCalledWith(2);
    });

    it('sets selectedId to null when list becomes empty', () => {
      const items: Item[] = [{ id: 1, name: 'A' }];
      const setSelectedId = vi.fn();
      const { result } = renderHook(() =>
        useListNavigation(items, 1, setSelectedId),
      );

      const setItems = vi.fn();
      act(() => {
        result.current.removeItem(1, setItems);
      });

      const updater = setItems.mock.calls[0][0];
      const newList = updater(items);

      expect(newList).toEqual([]);
      expect(setSelectedId).toHaveBeenCalledWith(null);
    });

    it('advances to first item when removing item at index 0 with items remaining', () => {
      const items: Item[] = [
        { id: 1, name: 'A' },
        { id: 2, name: 'B' },
        { id: 3, name: 'C' },
      ];
      const setSelectedId = vi.fn();
      const { result } = renderHook(() =>
        useListNavigation(items, 1, setSelectedId),
      );

      const setItems = vi.fn();
      act(() => {
        result.current.removeItem(1, setItems);
      });

      const updater = setItems.mock.calls[0][0];
      const newList = updater(items);

      expect(newList).toEqual([
        { id: 2, name: 'B' },
        { id: 3, name: 'C' },
      ]);

      // min(0, 1) = 0 → selects item at index 0 = id:2
      expect(setSelectedId).toHaveBeenCalledWith(2);
    });
  });
});
