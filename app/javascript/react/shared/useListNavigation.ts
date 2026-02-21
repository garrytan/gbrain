import { useMemo, useCallback } from 'react';

/**
 * Shared hook for j/k keyboard navigation over a filtered list.
 *
 * Without this, j/k walks the full unfiltered list — pressing j from the last
 * visible item jumps to an invisible one. This hook ensures navigation only
 * visits items that are actually shown in the sidebar.
 *
 * @param filteredItems  The items currently visible in the sidebar
 * @param selectedId     Currently selected item ID (or null)
 * @param setSelectedId  Setter for the selected ID
 * @param getId          Extract the ID from an item (default: item.id)
 */
export function useListNavigation<T>(
  filteredItems: T[],
  selectedId: number | null,
  setSelectedId: (id: number) => void,
  getId: (item: T) => number = (item: any) => item.id,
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

  return { filteredIndex, navigateNext, navigatePrev };
}
