import { useRef, useEffect } from 'react';

/**
 * Per-item in-flight action tracking with beforeunload guard.
 *
 * Replaces the old boolean `actionInFlightRef` pattern that blocked ALL
 * keyboard shortcuts while ANY action was in-flight. This tracks by ID
 * so concurrent actions on different items don't block each other.
 *
 *   ┌──────────┐  markInFlight(id)  ┌───────────┐  clearInFlight(id)  ┌───────────┐
 *   │  IDLE    │──────────────────▶│ IN-FLIGHT  │───────────────────▶│ CONFIRMED │
 *   │          │                   │ (in Set)   │                    │ (removed) │
 *   └──────────┘                   └─────┬──────┘                    └───────────┘
 *                                        │ on error
 *                                        ▼
 *                                  ┌───────────┐
 *                                  │ ROLLED    │
 *                                  │ BACK      │
 *                                  └───────────┘
 *
 * If the user closes the tab while actions are pending, the browser
 * shows a "Changes may not be saved" dialog (Gmail pattern).
 */
export function useInFlightActions() {
  const ref = useRef<Set<number | string>>(new Set());

  useEffect(() => {
    const handler = (e: BeforeUnloadEvent) => {
      if (ref.current.size > 0) e.preventDefault();
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, []);

  return {
    isInFlight: (id: number | string) => ref.current.has(id),
    markInFlight: (id: number | string) => { ref.current.add(id); },
    clearInFlight: (id: number | string) => { ref.current.delete(id); },
    hasAnyInFlight: () => ref.current.size > 0,
  };
}
