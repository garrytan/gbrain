import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor } from '@testing-library/react';
import React from 'react';

// Reset module state between tests (mountedRoots Map persists otherwise)
let mountReactComponent: typeof import('../shared/reactMount').mountReactComponent;
let mountedRoots: typeof import('../shared/reactMount').mountedRoots;
let ReactMountErrorBoundary: typeof import('../shared/reactMount').ReactMountErrorBoundary;

beforeEach(async () => {
  // Fresh module import each test to reset the mountedRoots Map
  vi.resetModules();
  // Clear window globals from previous test (shared across esbuild bundles)
  delete (window as any).__reactMountedRoots;
  delete (window as any).__reactMountCleanupRegistered;
  const mod = await import('../shared/reactMount');
  mountReactComponent = mod.mountReactComponent;
  mountedRoots = mod.mountedRoots;
  ReactMountErrorBoundary = mod.ReactMountErrorBoundary;
});

afterEach(() => {
  document.body.innerHTML = '';
});

function createContainer(id = 'test-container'): HTMLDivElement {
  const el = document.createElement('div');
  el.id = id;
  document.body.appendChild(el);
  return el;
}

function TestComponent({ label }: { label: string }) {
  return <div data-testid="test-component">{label}</div>;
}

describe('mountReactComponent', () => {
  it('C1: creates root, renders component, and tracks it', async () => {
    const container = createContainer();

    act(() => {
      mountReactComponent(container, <TestComponent label="hello" />, 'TestComponent');
    });

    await waitFor(() => {
      expect(screen.getByTestId('test-component')).toHaveTextContent('hello');
    });
    expect(mountedRoots.size).toBe(1);
    expect(mountedRoots.has(container)).toBe(true);
  });

  it('C2: turbo:before-cache removes data-react-mounted and clears Map (without unmounting)', () => {
    const container1 = createContainer('container-1');
    container1.setAttribute('data-react-mounted', 'true');
    const container2 = createContainer('container-2');
    container2.setAttribute('data-react-mounted', 'true');

    act(() => {
      mountReactComponent(container1, <TestComponent label="one" />, 'Test1');
      mountReactComponent(container2, <TestComponent label="two" />, 'Test2');
    });
    expect(mountedRoots.size).toBe(2);

    // Fire turbo:before-cache
    act(() => {
      document.dispatchEvent(new Event('turbo:before-cache'));
    });

    // Map cleared and attributes removed (for clean cache snapshot)
    expect(mountedRoots.size).toBe(0);
    expect(container1.hasAttribute('data-react-mounted')).toBe(false);
    expect(container2.hasAttribute('data-react-mounted')).toBe(false);
    // Components stay alive — we do NOT unmount (avoids race with React rendering)
    expect(container1.innerHTML).not.toBe('');
    expect(container2.innerHTML).not.toBe('');
  });

  it('C3: after cache cleanup, element can be re-mounted on new container', async () => {
    const container = createContainer();
    container.setAttribute('data-react-mounted', 'true');

    act(() => {
      mountReactComponent(container, <TestComponent label="first" />, 'Test');
    });
    await waitFor(() => {
      expect(screen.getByTestId('test-component')).toHaveTextContent('first');
    });

    // Simulate turbo:before-cache (clears attributes and Map, but doesn't unmount)
    act(() => {
      document.dispatchEvent(new Event('turbo:before-cache'));
    });
    expect(container.hasAttribute('data-react-mounted')).toBe(false);
    expect(mountedRoots.size).toBe(0);

    // Simulate Turbo replacing DOM: remove old container, add new one
    // (in real Turbo, the DOM is replaced with the cached/fetched page)
    container.remove();
    const newContainer = createContainer();

    // Re-mount on new container (simulating what happens after turbo:load)
    act(() => {
      mountReactComponent(newContainer, <TestComponent label="second" />, 'Test');
    });
    await waitFor(() => {
      expect(screen.getByTestId('test-component')).toHaveTextContent('second');
    });
    expect(mountedRoots.size).toBe(1);
  });

  it('C4: re-mounting on same container unmounts previous root first', async () => {
    const container = createContainer();

    act(() => {
      mountReactComponent(container, <TestComponent label="first" />, 'Test');
    });
    expect(mountedRoots.size).toBe(1);

    // Mount again on same container (e.g., turbo:render without turbo:before-cache)
    act(() => {
      mountReactComponent(container, <TestComponent label="second" />, 'Test');
    });
    expect(mountedRoots.size).toBe(1);
    await waitFor(() => {
      expect(screen.getByTestId('test-component')).toHaveTextContent('second');
    });
  });

  it('C5: turbo:before-cache is safe even if root was already unmounted externally', () => {
    const container = createContainer();
    container.setAttribute('data-react-mounted', 'true');

    act(() => {
      mountReactComponent(container, <TestComponent label="test" />, 'Test');
    });

    // Manually unmount the root (simulating some external cleanup)
    const root = mountedRoots.get(container)!;
    act(() => { root.unmount(); });

    // turbo:before-cache should not throw (it only removes attributes, no unmount)
    expect(() => {
      document.dispatchEvent(new Event('turbo:before-cache'));
    }).not.toThrow();

    expect(mountedRoots.size).toBe(0);
    expect(container.hasAttribute('data-react-mounted')).toBe(false);
  });
});

describe('ReactMountErrorBoundary', () => {
  function CrashingComponent(): React.ReactElement {
    throw new Error('Test crash');
  }

  it('D1: renders children normally when no error', () => {
    render(
      <ReactMountErrorBoundary componentName="Test">
        <div data-testid="child">Working</div>
      </ReactMountErrorBoundary>,
    );

    expect(screen.getByTestId('child')).toHaveTextContent('Working');
  });

  it('D2: catches child error, shows fallback, logs to console, clears localStorage', () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    // Mock localStorage to verify removeItem is called
    const store: Record<string, string> = { 'adminbar-expanded': '1' };
    const mockLS = {
      getItem: vi.fn((key: string) => store[key] ?? null),
      setItem: vi.fn((key: string, val: string) => { store[key] = val; }),
      removeItem: vi.fn((key: string) => { delete store[key]; }),
      clear: vi.fn(() => { Object.keys(store).forEach(k => delete store[k]); }),
      get length() { return Object.keys(store).length; },
      key: vi.fn((i: number) => Object.keys(store)[i] ?? null),
    };
    Object.defineProperty(window, 'localStorage', { value: mockLS, writable: true, configurable: true });

    render(
      <ReactMountErrorBoundary componentName="AdminBar">
        <CrashingComponent />
      </ReactMountErrorBoundary>,
    );

    // Fallback UI shown
    expect(screen.getByText(/AdminBar error/)).toBeInTheDocument();
    expect(screen.getByText('Retry')).toBeInTheDocument();

    // localStorage cleared
    expect(mockLS.removeItem).toHaveBeenCalledWith('adminbar-expanded');
    expect(store['adminbar-expanded']).toBeUndefined();

    // Error logged to console
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining('[AdminBar] Render error:'),
      expect.any(Error),
      expect.any(String),
    );

    consoleSpy.mockRestore();
  });

  it('D3: retry button re-renders children successfully', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let shouldCrash = true;

    function MaybeCrash() {
      if (shouldCrash) throw new Error('Test crash');
      return <div data-testid="recovered">Recovered</div>;
    }

    render(
      <ReactMountErrorBoundary componentName="Test">
        <MaybeCrash />
      </ReactMountErrorBoundary>,
    );

    expect(screen.getByText(/Test error/)).toBeInTheDocument();

    // Fix the component and retry
    shouldCrash = false;
    act(() => {
      screen.getByText('Retry').click();
    });

    await waitFor(() => {
      expect(screen.getByTestId('recovered')).toHaveTextContent('Recovered');
    });

    consoleSpy.mockRestore();
  });

  it('D4: repeated error after retry shows fallback again', () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    render(
      <ReactMountErrorBoundary componentName="Test">
        <CrashingComponent />
      </ReactMountErrorBoundary>,
    );

    expect(screen.getByText(/Test error/)).toBeInTheDocument();

    // Click retry — will crash again
    act(() => {
      screen.getByText('Retry').click();
    });

    // Fallback still shown
    expect(screen.getByText(/Test error/)).toBeInTheDocument();

    consoleSpy.mockRestore();
  });
});
