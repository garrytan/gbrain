import React, { useMemo, useCallback } from 'react';

/**
 * Shared hook for j/k keyboard navigation and item removal over a filtered list.
 *
 * Without this, j/k walks the full unfiltered list — pressing j from the last
 * visible item jumps to an invisible one. This hook ensures navigation only
 * visits items that are actually shown in the sidebar.
 *
 * `removeItem` removes an item by ID from the caller's state array and advances
 * the selection to the next item (or previous if the removed item was last, or
 * null if the list becomes empty). The caller handles refetchCounts separately.
 *
 * @param filteredItems  The items currently visible in the sidebar
 * @param selectedId     Currently selected item ID (or null)
 * @param setSelectedId  Setter for the selected ID
 * @param getId          Extract the ID from an item (default: item.id)
 */
export function useListNavigation<T>(
  filteredItems: T[],
  selectedId: number | string | null,
  setSelectedId: (id: number | string | null) => void,
  getId: (item: T) => number | string = (item: any) => item.id,
) {
  const filteredIndex = useMemo(
    () => filteredItems.findIndex(item => getId(item) === selectedId),
    [filteredItems, selectedId, getId],
  );

  const navigateNext = useCallback(() => {
    if (filteredIndex < filteredItems.length - 1) {
      setSelectedId(getId(filteredItems[filteredIndex + 1]));
    }
  }, [filteredItems, filteredIndex, setSelectedId, getId]);

  const navigatePrev = useCallback(() => {
    if (filteredIndex > 0) {
      setSelectedId(getId(filteredItems[filteredIndex - 1]));
    }
  }, [filteredItems, filteredIndex, setSelectedId, getId]);

  const removeItem = useCallback((itemId: number | string, setItems: React.Dispatch<React.SetStateAction<T[]>>) => {
    setItems(prev => {
      const idx = prev.findIndex(item => getId(item) === itemId);
      const next = prev.filter(item => getId(item) !== itemId);
      if (next.length === 0) {
        setSelectedId(null);
      } else {
        const newIdx = Math.min(idx, next.length - 1);
        setSelectedId(getId(next[newIdx]));
      }
      return next;
    });
  }, [getId, setSelectedId]);

  return { filteredIndex, navigateNext, navigatePrev, removeItem };
}
