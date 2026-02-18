import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, waitFor, fireEvent, act } from '@testing-library/react';
import React from 'react';
import { wordIndicesToRegions, findNearestCharBoundary } from '../Highlighter';

const makeWord = (text: string, x: number, y: number, w: number, h: number, chars: any[] = []) => ({
  text, bbox: { x, y, w, h }, chars,
});

const words = [
  makeWord("Hello", 0.1, 0.1, 0.15, 0.05, [
    { text: "H", bbox: { x: 0.10, y: 0.1, w: 0.03, h: 0.05 } },
    { text: "e", bbox: { x: 0.13, y: 0.1, w: 0.03, h: 0.05 } },
    { text: "l", bbox: { x: 0.16, y: 0.1, w: 0.03, h: 0.05 } },
    { text: "l", bbox: { x: 0.19, y: 0.1, w: 0.03, h: 0.05 } },
    { text: "o", bbox: { x: 0.22, y: 0.1, w: 0.03, h: 0.05 } },
  ]),
  makeWord("world", 0.3, 0.1, 0.12, 0.05),
  makeWord("foo", 0.1, 0.3, 0.08, 0.05),
  makeWord("bar", 0.25, 0.3, 0.07, 0.05),
];

const lanes = [
  { y_top: 0.08, y_bottom: 0.17, word_indices: [0, 1] },
  { y_top: 0.28, y_bottom: 0.37, word_indices: [2, 3] },
];

describe('wordIndicesToRegions', () => {
  it('returns empty array for empty inputs', () => {
    expect(wordIndicesToRegions([], words, lanes)).toEqual([]);
    expect(wordIndicesToRegions([0], [], lanes)).toEqual([]);
    expect(wordIndicesToRegions([0], words, [])).toEqual([]);
  });

  it('creates a single region for contiguous word indices', () => {
    const regions = wordIndicesToRegions([0, 1], words, lanes);
    expect(regions).toHaveLength(1);
    expect(regions[0].laneIndex).toBe(0);
    expect(regions[0].xStart).toBeCloseTo(0.1);
    expect(regions[0].xEnd).toBeCloseTo(0.42); // 0.3 + 0.12
    expect(regions[0].yTop).toBeCloseTo(0.08);
    expect(regions[0].yBottom).toBeCloseTo(0.17);
  });

  it('creates separate regions for non-contiguous indices', () => {
    const regions = wordIndicesToRegions([0, 3], words, lanes);
    expect(regions).toHaveLength(2);
    expect(regions[0].laneIndex).toBe(0); // "Hello" is in lane 0
    expect(regions[1].laneIndex).toBe(1); // "bar" is in lane 1
  });

  it('creates separate regions for words on different lanes', () => {
    const regions = wordIndicesToRegions([0, 2], words, lanes);
    expect(regions).toHaveLength(2);
    expect(regions[0].laneIndex).toBe(0);
    expect(regions[1].laneIndex).toBe(1);
  });

  it('handles single word index', () => {
    const regions = wordIndicesToRegions([2], words, lanes);
    expect(regions).toHaveLength(1);
    expect(regions[0].xStart).toBeCloseTo(0.1);
    expect(regions[0].xEnd).toBeCloseTo(0.18); // 0.1 + 0.08
    expect(regions[0].laneIndex).toBe(1);
  });

  it('ignores out-of-range indices', () => {
    const regions = wordIndicesToRegions([0, 99, -1], words, lanes);
    expect(regions).toHaveLength(1);
    expect(regions[0].xStart).toBeCloseTo(0.1);
  });

  it('breaks regions at large horizontal gaps (table column boundaries)', () => {
    // Simulate a table row: "Judge Tong is" (x=0.1-0.5) then "07/27/2025" (x=0.8-0.95)
    const tableWords = [
      makeWord("Judge", 0.10, 0.1, 0.10, 0.05),
      makeWord("Tong", 0.21, 0.1, 0.08, 0.05),
      makeWord("is", 0.30, 0.1, 0.04, 0.05),
      makeWord("07/27/2025", 0.80, 0.1, 0.15, 0.05), // far away — different column
    ];
    const tableLanes = [
      { y_top: 0.08, y_bottom: 0.17, word_indices: [0, 1, 2, 3] },
    ];
    // All 4 words selected — should break into 2 regions due to large gap before date
    const regions = wordIndicesToRegions([0, 1, 2, 3], tableWords, tableLanes);
    expect(regions).toHaveLength(2);
    expect(regions[0].xStart).toBeCloseTo(0.10); // "Judge"
    expect(regions[0].xEnd).toBeCloseTo(0.34);   // "is" right edge
    expect(regions[1].xStart).toBeCloseTo(0.80); // "07/27/2025"
    expect(regions[1].xEnd).toBeCloseTo(0.95);
  });

  it('does not break regions at normal inter-word gaps', () => {
    // Words with normal spacing should stay as one region
    const normalWords = [
      makeWord("The", 0.10, 0.1, 0.06, 0.05),
      makeWord("quick", 0.17, 0.1, 0.08, 0.05),
      makeWord("brown", 0.26, 0.1, 0.08, 0.05),
      makeWord("fox", 0.35, 0.1, 0.05, 0.05),
    ];
    const normalLanes = [
      { y_top: 0.08, y_bottom: 0.17, word_indices: [0, 1, 2, 3] },
    ];
    const regions = wordIndicesToRegions([0, 1, 2, 3], normalWords, normalLanes);
    expect(regions).toHaveLength(1);
  });
});

describe('findNearestCharBoundary', () => {
  it('returns input x when lane index is invalid', () => {
    expect(findNearestCharBoundary(0.5, -1, words, lanes)).toBe(0.5);
    expect(findNearestCharBoundary(0.5, 99, words, lanes)).toBe(0.5);
  });

  it('snaps to nearest word boundary', () => {
    // x = 0.09 should snap to word "Hello" left edge at 0.1
    const result = findNearestCharBoundary(0.09, 0, words, lanes);
    expect(result).toBeCloseTo(0.1);
  });

  it('snaps to nearest character boundary when closer', () => {
    // x = 0.14 should snap to "e" right edge at 0.16 or "e" left edge at 0.13
    const result = findNearestCharBoundary(0.14, 0, words, lanes);
    expect(result).toBeCloseTo(0.13); // "e" starts at 0.13
  });

  it('considers only words in the specified lane', () => {
    // x = 0.11 in lane 1 should snap to "foo" at 0.1, not "Hello" at 0.1
    const result = findNearestCharBoundary(0.11, 1, words, lanes);
    expect(result).toBeCloseTo(0.1); // "foo" starts at 0.1
  });
});

// ─────────────────────────────────────────────────
// Component tests: canvas display after async load
// ─────────────────────────────────────────────────

describe('Highlighter canvas display after async load', () => {
  let observedElements: Element[];

  beforeEach(() => {
    observedElements = [];

    // Mock ResizeObserver — fires callback immediately on observe
    global.ResizeObserver = vi.fn((cb: ResizeObserverCallback) => ({
      observe: vi.fn((el: Element) => {
        observedElements.push(el);
        cb(
          [{ contentRect: { width: 800, height: 600, x: 0, y: 0, top: 0, left: 0, bottom: 600, right: 800, toJSON: () => {} } } as ResizeObserverEntry],
          {} as ResizeObserver
        );
      }),
      unobserve: vi.fn(),
      disconnect: vi.fn(),
    })) as any;

    // Mock canvas getContext (jsdom doesn't support canvas)
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      clearRect: vi.fn(),
      drawImage: vi.fn(),
      fillRect: vi.fn(),
      fillStyle: '',
      save: vi.fn(),
      restore: vi.fn(),
      globalCompositeOperation: 'source-over',
      setTransform: vi.fn(),
    })) as any;

    // Mock image natural dimensions (jsdom always returns 0)
    Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', {
      get: () => 1000, configurable: true,
    });
    Object.defineProperty(HTMLImageElement.prototype, 'naturalHeight', {
      get: () => 800, configurable: true,
    });
  });

  it('attaches ResizeObserver and shows canvas after highlight set loads', async () => {
    // Mock the highlight set fetch
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        image_url: 'https://cdn.example.com/test.png',
        words: [{ text: 'Hello', bbox: { x: 0.1, y: 0.1, w: 0.15, h: 0.05 }, chars: [] }],
        lanes: [{ y_top: 0.08, y_bottom: 0.17, word_indices: [0] }],
        options: [],
        active_option_index: [],
        active_regions: [],
      }),
    } as Response);

    const { Highlighter } = await import('../Highlighter');
    const { container } = render(
      <Highlighter csrfToken="test" highlightSetId={42} />
    );

    // Before fetch resolves: no image container, no canvas
    expect(container.querySelector('canvas')).toBeNull();

    // Wait for fetch to resolve → imageUrl set → scroll container renders
    // → ResizeObserver attaches to it
    await waitFor(() => {
      expect(observedElements.length).toBeGreaterThan(0);
    });

    // Trigger image load (jsdom doesn't fire it automatically)
    const img = container.querySelector('img')!;
    expect(img).toBeTruthy();
    await act(async () => {
      fireEvent.load(img);
    });

    // Canvas should now be visible (display: block) since both
    // containerWidth (from ResizeObserver) and naturalDimensions (from img load) are set
    await waitFor(() => {
      const canvas = container.querySelector('canvas');
      expect(canvas).toBeTruthy();
      expect(canvas!.style.display).toBe('block');
    });
  });
});
