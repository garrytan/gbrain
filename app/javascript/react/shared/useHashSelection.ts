import { useEffect, useRef } from 'react';

/**
 * Syncs selectedId ↔ URL hash for deep-linkable list views.
 *
 * Hash format: #{prefix}-{id}  (e.g. #conv-100, #email-42, #membership-123)
 *
 * - Writes hash when selectedId changes
 * - Reads hash on mount and on browser back/forward (hashchange event)
 * - Returns the ID parsed from the current hash (or null), so callers can
 *   use it during initial data load before calling setSelectedId themselves.
 */
export function useHashSelection(
  prefix: string,
  selectedId: number | null,
  setSelectedId: (id: number) => void,
): number | null {
  const pattern = new RegExp(`^#${prefix}-(\\d+)$`);
  const initialRef = useRef<number | null>(null);

  // Parse hash once on first call (synchronous, for use during initial data load)
  if (initialRef.current === null) {
    const match = window.location.hash.match(pattern);
    initialRef.current = match ? Number(match[1]) : -1; // -1 = "checked, nothing found"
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
      if (match) setSelectedId(Number(match[1]));
    };
    readHash();
    window.addEventListener('hashchange', readHash);
    return () => window.removeEventListener('hashchange', readHash);
  }, [pattern, setSelectedId]);

  return initialRef.current === -1 ? null : initialRef.current;
}
