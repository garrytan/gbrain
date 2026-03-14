import { useEffect, useRef } from 'react';
import { apiFetch } from '../shared/helpers';
import type { MembershipData } from './ReviewerTypes';

interface ListItem {
  id: number;
}

/**
 * Pre-fetches review_detail for adjacent items (N-1 and N+1) after the current
 * detail loads successfully. Stores results in a cache Map that the caller can
 * check before making a network request.
 */
export function useAdjacentPreFetch(
  listItems: ListItem[],
  selectedId: number | null,
  detail: MembershipData | null,
  detailUrl: string,
  csrfToken: string,
): Map<number, MembershipData> {
  const cache = useRef(new Map<number, MembershipData>());
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    // Cancel stale pre-fetches
    abortRef.current?.abort();
    if (!detail || !selectedId) return;

    const idx = listItems.findIndex(i => i.id === selectedId);
    if (idx < 0) return;

    const adjacentIds: number[] = [];
    if (idx > 0) adjacentIds.push(listItems[idx - 1].id);
    if (idx < listItems.length - 1) adjacentIds.push(listItems[idx + 1].id);

    // Skip IDs already cached
    const toFetch = adjacentIds.filter(id => !cache.current.has(id));
    if (toFetch.length === 0) return;

    const controller = new AbortController();
    abortRef.current = controller;

    toFetch.forEach(id => {
      const url = detailUrl.replace(':id', String(id));
      apiFetch(url, csrfToken, { signal: controller.signal })
        .then(r => r.json())
        .then((data: MembershipData) => {
          if (!controller.signal.aborted) {
            cache.current.set(id, data);
          }
        })
        .catch(() => {}); // Silently ignore aborted/failed pre-fetches
    });

    return () => controller.abort();
  }, [detail, selectedId, listItems, detailUrl, csrfToken]);

  return cache.current;
}
