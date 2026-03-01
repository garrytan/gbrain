import { useEffect, useRef } from 'react';

/**
 * Syncs selectedId ↔ URL hash for deep-linkable list views.
 *
 * Hash format: #{prefix}-{id}  (e.g. #conv-100, #email-42, #membership-123)
 *
 * For string IDs (e.g. "idea_123"), the hash is #{prefix}-{stringId}.
 *
 * - Writes hash when selectedId changes
 * - Reads hash on mount and on browser back/forward (hashchange event)
 * - Returns the ID parsed from the current hash (or null), so callers can
 *   use it during initial data load before calling setSelectedId themselves.
 */
export function useHashSelection(
  prefix: string,
  selectedId: number | string | null,
  setSelectedId: (id: number | string) => void,
): number | string | null {
  const pattern = new RegExp(`^#${prefix}-(.+)$`);
  const initialRef = useRef<number | string | null | undefined>(undefined);

  // Parse hash once on first call (synchronous, for use during initial data load)
  if (initialRef.current === undefined) {
    const match = window.location.hash.match(pattern);
    if (match) {
      const val = match[1];
      // If it looks numeric, parse as number; otherwise keep as string
      initialRef.current = /^\d+$/.test(val) ? Number(val) : val;
    } else {
      initialRef.current = null;
    }
  }

  // Write hash when selection changes
  useEffect(() => {
    if (selectedId !== null) {
      const desired = `${prefix}-${selectedId}`;
      if (window.location.hash !== `#${desired}`) {
        window.location.hash = desired;
      }
    }
  }, [selectedId, prefix]);

  // Read hash on mount + listen for back/forward
  useEffect(() => {
    const readHash = () => {
      const match = window.location.hash.match(pattern);
      if (match) {
        const val = match[1];
        setSelectedId(/^\d+$/.test(val) ? Number(val) : val);
      }
    };
    readHash();
    window.addEventListener('hashchange', readHash);
    return () => window.removeEventListener('hashchange', readHash);
  }, [pattern, setSelectedId]);

  return initialRef.current === undefined ? null : initialRef.current;
}
