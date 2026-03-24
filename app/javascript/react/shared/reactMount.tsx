/**
 * Shared React mounting utility for Turbo Drive applications.
 *
 * Solves two problems:
 * 1. Turbo caches DOM with data-react-mounted="true" but destroys JS context,
 *    preventing re-mount on cache restore.
 * 2. Uncaught React errors crash the entire component tree with no recovery.
 *
 * Usage:
 *   import { mountReactComponent } from './shared/reactMount';
 *
 *   // In your mount function, replace createRoot + root.render with:
 *   mountReactComponent(container, <MyComponent {...props} />, 'MyComponent');
 *
 * The utility handles:
 * - Root tracking (Map<HTMLElement, Root>)
 * - turbo:before-cache cleanup (remove data-react-mounted for clean snapshots)
 * - Error boundary wrapping (fallback UI + console.error + localStorage cleanup)
 *
 * esbuild note: Each React component is built as a separate IIFE bundle, so
 * this module is duplicated N times. We use window globals to share one Map
 * and one event listener across all bundles.
 */
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { Sentry } from './sentryInit';

// ── Root tracking (shared across all esbuild bundles via window global) ──────

declare global {
  interface Window {
    __reactMountedRoots?: Map<HTMLElement, Root>;
    __reactMountCleanupRegistered?: boolean;
  }
}

const mountedRoots: Map<HTMLElement, Root> =
  (window.__reactMountedRoots ??= new Map());

/**
 * Mount a React component into a container element with root tracking
 * and error boundary protection.
 *
 * Each component file keeps its own init function (discovery + data-react-mounted
 * check) and mount function (prop extraction). Only the createRoot + root.render
 * call is replaced with this utility.
 */
export function mountReactComponent(
  container: HTMLElement,
  jsx: React.ReactNode,
  componentName?: string,
): void {
  const existing = mountedRoots.get(container);
  if (existing) {
    existing.unmount();
  }
  const root = createRoot(container);
  mountedRoots.set(container, root);
  root.render(
    <ReactMountErrorBoundary componentName={componentName || 'Component'}>
      {jsx}
    </ReactMountErrorBoundary>
  );
}

// ── Turbo cache cleanup ────────────────────────────────────────────────────────
//
// turbo:before-cache fires before Turbo snapshots the DOM for its page cache.
// IMPORTANT: Turbo also fires this on the INITIAL page load (to cache the page
// for back-button restoration). We must NOT call root.unmount() here because:
//   1. On initial load, it would destroy the live component the user is viewing
//   2. React warns: "Attempted to synchronously unmount a root while React was
//      already rendering" — a race condition
//
// Instead, we only remove data-react-mounted attributes so the cached snapshot
// is clean. When Turbo restores from cache, init functions find elements without
// data-react-mounted and mount fresh components.
//
// On navigation, Turbo replaces the DOM — orphaned React roots are garbage
// collected naturally with the removed elements.
//
//   Page loads → components mount → data-react-mounted set
//        │
//        ▼
//   turbo:before-cache fires (initial cache OR navigation)
//        ├── for each tracked element:
//        │   ├── [data-turbo-permanent] → SKIP (keep root + attr intact)
//        │   └── [normal] → remove data-react-mounted, delete from Map
//        │   NOTE: do NOT call root.unmount() — roots stay alive
//        │
//        ├─→ [initial load] Components continue rendering normally
//        │
//        ├─→ [permanent elements] Root stays alive across navigations
//        │   └── mount function checks mountedRoots.has(container) → skips
//        │
//        └─→ [navigation] Turbo replaces DOM → old non-permanent roots GC'd
//                │
//                ▼
//            User navigates back → Turbo restores cached DOM
//                └── turbo:load → init functions find clean elements → mount fresh

if (!window.__reactMountCleanupRegistered) {
  window.__reactMountCleanupRegistered = true;
  document.addEventListener('turbo:before-cache', () => {
    mountedRoots.forEach((_root, el) => {
      // Skip turbo-permanent elements — they persist across navigations
      // and their React roots should stay alive.
      if (el.hasAttribute('data-turbo-permanent')) return;
      el.removeAttribute('data-react-mounted');
    });
    // Only remove non-permanent entries from the Map
    mountedRoots.forEach((_root, el) => {
      if (!el.hasAttribute('data-turbo-permanent')) {
        mountedRoots.delete(el);
      }
    });
  });
}

// ── Error boundary ─────────────────────────────────────────────────────────────

interface ErrorBoundaryProps {
  children: React.ReactNode;
  componentName: string;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
}

class ReactMountErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    // Clear AdminBar expand state to break persistent crash loops.
    // Harmless no-op for other components (key simply doesn't exist).
    try { localStorage.removeItem('adminbar-expanded'); } catch { /* noop */ }
    console.error(`[${this.props.componentName}] Render error:`, error, info.componentStack);
    Sentry.captureException(error, {
      contexts: { react: { componentStack: info.componentStack || '' } },
      tags: { component: this.props.componentName },
    });
  }

  render(): React.ReactNode {
    if (this.state.hasError) {
      return (
        <div
          style={{
            padding: '8px 12px',
            background: '#1f2937',
            color: '#fff',
            fontSize: '12px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
          }}
        >
          <span style={{ opacity: 0.7 }}>
            {this.props.componentName} error — try reloading the page
          </span>
          <button
            onClick={() => this.setState({ hasError: false, error: null })}
            style={{
              padding: '2px 8px',
              background: '#6366f1',
              color: '#fff',
              border: 'none',
              borderRadius: '4px',
              cursor: 'pointer',
              fontSize: '12px',
              flexShrink: 0,
            }}
          >
            Retry
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

// Export for testing
export { mountedRoots, ReactMountErrorBoundary };
