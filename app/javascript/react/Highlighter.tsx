import React, { useState, useRef, useEffect, useCallback } from 'react';
import { createRoot } from 'react-dom/client';

// ─────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────

interface Char {
  text: string;
  bbox: { x: number; y: number; w: number; h: number };
}

interface Word {
  text: string;
  bbox: { x: number; y: number; w: number; h: number };
  chars: Char[];
}

interface Lane {
  y_top: number;
  y_bottom: number;
  word_indices: number[];
}

interface HighlightRegion {
  laneIndex: number;
  xStart: number;
  xEnd: number;
  yTop: number;
  yBottom: number;
}

interface HighlightOption {
  name: string;
  description: string;
  word_indices: number[];
}

interface HighlighterProps {
  postId?: number;
  postContext?: string;
  onSave?: (result: { highlightSetId: number; contentMediaId: number; url: string }) => void;
  onCancel?: () => void;
  highlightSetId?: number;
  contentMediaId?: number;
  mode?: 'standalone' | 'modal';
  csrfToken: string;
  saveRef?: React.MutableRefObject<(() => Promise<void>) | null>;
}

// ─────────────────────────────────────────────────
// Pure functions (exported for testing)
// ─────────────────────────────────────────────────

/** Compute the median inter-word gap for words in a lane (used for column detection). */
function medianGapInLane(lane: Lane, words: Word[]): number {
  const laneWords = lane.word_indices.map(i => words[i]).filter(Boolean);
  if (laneWords.length < 2) return Infinity;

  // Sort by x position
  const sorted = [...laneWords].sort((a, b) => a.bbox.x - b.bbox.x);
  const gaps: number[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const gap = sorted[i].bbox.x - (sorted[i - 1].bbox.x + sorted[i - 1].bbox.w);
    if (gap > 0) gaps.push(gap);
  }
  if (gaps.length === 0) return Infinity;

  gaps.sort((a, b) => a - b);
  return gaps[Math.floor(gaps.length / 2)];
}

/** Convert AI word indices to HighlightRegions by grouping contiguous indices per lane.
 *  Breaks regions at large horizontal gaps (e.g., table column boundaries). */
export function wordIndicesToRegions(
  wordIndices: number[],
  words: Word[],
  lanes: Lane[]
): HighlightRegion[] {
  if (!wordIndices.length || !words.length || !lanes.length) return [];

  const regions: HighlightRegion[] = [];
  const sorted = [...wordIndices].sort((a, b) => a - b);

  // Group indices by lane
  const byLane = new Map<number, number[]>();
  for (const idx of sorted) {
    if (idx < 0 || idx >= words.length) continue;
    const laneIndex = lanes.findIndex(l => l.word_indices.includes(idx));
    if (laneIndex === -1) continue;
    if (!byLane.has(laneIndex)) byLane.set(laneIndex, []);
    byLane.get(laneIndex)!.push(idx);
  }

  // Within each lane, group contiguous indices into regions,
  // but break at large horizontal gaps (column boundaries)
  for (const [laneIndex, indices] of byLane) {
    const lane = lanes[laneIndex];
    const medianGap = medianGapInLane(lane, words);
    // Column gap threshold: 4x the median inter-word gap, minimum 0.03 (3% of image width)
    const gapThreshold = Math.max(medianGap * 4, 0.03);

    let runStart = indices[0];
    let runEnd = indices[0];

    for (let i = 1; i < indices.length; i++) {
      // Check if contiguous within this lane's word order
      const prevPosInLane = lane.word_indices.indexOf(indices[i - 1]);
      const currPosInLane = lane.word_indices.indexOf(indices[i]);

      // Check horizontal gap between consecutive words
      const prevWord = words[indices[i - 1]];
      const currWord = words[indices[i]];
      const horizontalGap = currWord.bbox.x - (prevWord.bbox.x + prevWord.bbox.w);

      if (currPosInLane === prevPosInLane + 1 && horizontalGap < gapThreshold) {
        runEnd = indices[i];
      } else {
        regions.push(makeRegion(runStart, runEnd, laneIndex, words, lane));
        runStart = indices[i];
        runEnd = indices[i];
      }
    }
    regions.push(makeRegion(runStart, runEnd, laneIndex, words, lane));
  }

  return regions;
}

function makeRegion(
  startIdx: number,
  endIdx: number,
  laneIndex: number,
  words: Word[],
  lane: Lane
): HighlightRegion {
  const startWord = words[startIdx];
  const endWord = words[endIdx];
  return {
    laneIndex,
    xStart: startWord.bbox.x,
    xEnd: endWord.bbox.x + endWord.bbox.w,
    yTop: lane.y_top,
    yBottom: lane.y_bottom,
  };
}

/** Find the nearest character boundary x-position within a lane. */
export function findNearestCharBoundary(
  x: number,
  laneIndex: number,
  words: Word[],
  lanes: Lane[]
): number {
  if (laneIndex < 0 || laneIndex >= lanes.length) return x;
  const lane = lanes[laneIndex];
  let nearest = x;
  let minDist = Infinity;

  for (const wi of lane.word_indices) {
    const word = words[wi];
    if (!word) continue;

    // Check word boundaries
    for (const edge of [word.bbox.x, word.bbox.x + word.bbox.w]) {
      const dist = Math.abs(edge - x);
      if (dist < minDist) { minDist = dist; nearest = edge; }
    }

    // Check character boundaries
    for (const ch of word.chars || []) {
      for (const edge of [ch.bbox.x, ch.bbox.x + ch.bbox.w]) {
        const dist = Math.abs(edge - x);
        if (dist < minDist) { minDist = dist; nearest = edge; }
      }
    }
  }

  return nearest;
}

// ─────────────────────────────────────────────────
// Component
// ─────────────────────────────────────────────────

function Highlighter({ postContext: initialPostContext, highlightSetId: initialSetId, contentMediaId: initialContentMediaId, mode = 'standalone', onSave, onCancel, csrfToken, saveRef }: HighlighterProps) {
  const isModal = mode === 'modal';
  // Image state
  const [imagePreview, setImagePreview] = useState<string | null>(null);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [imageDimensions, setImageDimensions] = useState<{ w: number; h: number } | null>(null);
  const [naturalDimensions, setNaturalDimensions] = useState<{ w: number; h: number } | null>(null);

  // OCR state
  const [words, setWords] = useState<Word[]>([]);
  const [lanes, setLanes] = useState<Lane[]>([]);
  const [ocrLoading, setOcrLoading] = useState(false);
  const [noTextDetected, setNoTextDetected] = useState(false);

  // Highlight state
  const [highlights, setHighlights] = useState<HighlightRegion[]>([]);
  const [highlightOptions, setHighlightOptions] = useState<HighlightOption[]>([]);
  const [activeOptionIndices, setActiveOptionIndices] = useState<Set<number>>(new Set());
  const [selectedRegionIndex, setSelectedRegionIndex] = useState<number | null>(null);

  // Analysis controls
  const [intent, setIntent] = useState('');
  const [instructions, setInstructions] = useState('');
  const [postContext, setPostContext] = useState(initialPostContext || '');
  const [analyzing, setAnalyzing] = useState(false);
  const [hasAnalyzed, setHasAnalyzed] = useState(false);

  // Save state
  const [saving, setSaving] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [highlightSetId, setHighlightSetId] = useState<number | null>(initialSetId || null);
  const [contentMediaId, setContentMediaId] = useState<number | null>(null);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);

  // Drag state (refs for synchronous read in touch handlers — avoids stale closure on mobile)
  const dragModeRef = useRef<'select' | 'resize-left' | 'resize-right' | null>(null);
  const dragStateRef = useRef<{ laneIndex: number; startX: number; regionIndex?: number } | null>(null);
  const [hoveredLane, setHoveredLane] = useState<number | null>(null);

  // Error
  const [error, setError] = useState<string | null>(null);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const dprRef = useRef<number>(window.devicePixelRatio || 1);

  // ─────────────────────────────────────────────────
  // Load existing HighlightSet
  // ─────────────────────────────────────────────────
  useEffect(() => {
    if (!highlightSetId) return;
    fetch(`/admin/highlight_sets/${highlightSetId}`, {
      headers: { 'Accept': 'application/json' }
    })
      .then(r => r.json())
      .then(data => {
        setImageUrl(data.image_url);
        setWords(data.words || []);
        setLanes(data.lanes || []);
        setHighlightOptions(data.options || []);
        setActiveOptionIndices(new Set(Array.isArray(data.active_option_index) ? data.active_option_index : []));
        setHighlights(data.active_regions || []);
        setIntent(data.intent || '');
        setInstructions(data.instructions || '');
        setPostContext(data.post_context || '');
        setContentMediaId(data.content_media_id);
        if ((data.options || []).length > 0) setHasAnalyzed(true);
        if ((data.words || []).length === 0) setNoTextDetected(true);
      })
      .catch(e => setError(`Failed to load highlight set: ${e.message}`));
  }, []);

  // ─────────────────────────────────────────────────
  // Modal mode: auto-OCR existing ContentMedia
  // ─────────────────────────────────────────────────
  useEffect(() => {
    if (!isModal || !initialContentMediaId || highlightSetId) return;
    setOcrLoading(true);

    const doOcr = async () => {
      try {
        const res = await fetch('/admin/highlighter/ocr', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-CSRF-Token': csrfToken,
          },
          body: JSON.stringify({ content_media_id: initialContentMediaId }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'OCR failed');

        setHighlightSetId(data.highlight_set_id);
        setContentMediaId(data.content_media_id);
        setImageUrl(data.image_url);
        setWords(data.words || []);
        setLanes(data.lanes || []);
        if ((data.words || []).length === 0) {
          setNoTextDetected(true);
          setOcrLoading(false);
        } else {
          setOcrLoading(false);
          autoAnalyze(data.highlight_set_id, data.words || [], data.lanes || []);
        }
      } catch (e: any) {
        setError(e.message);
        setOcrLoading(false);
      }
    };
    doOcr();
  }, [isModal, initialContentMediaId]);

  // ─────────────────────────────────────────────────
  // File upload → OCR
  // ─────────────────────────────────────────────────
  const handleFileUpload = useCallback(async (file: File) => {
    setError(null);
    setOcrLoading(true);
    setNoTextDetected(false);

    // Show preview
    const reader = new FileReader();
    reader.onload = (e) => setImagePreview(e.target?.result as string);
    reader.readAsDataURL(file);

    const formData = new FormData();
    formData.append('file', file);

    try {
      const res = await fetch('/admin/highlighter/ocr', {
        method: 'POST',
        headers: { 'X-CSRF-Token': csrfToken },
        body: formData,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'OCR failed');

      setHighlightSetId(data.highlight_set_id);
      setContentMediaId(data.content_media_id);
      setImageUrl(data.image_url);
      setWords(data.words || []);
      setLanes(data.lanes || []);
      if ((data.words || []).length === 0) {
        setNoTextDetected(true);
        setOcrLoading(false);
      } else {
        // Auto-analyze immediately after OCR
        setOcrLoading(false);
        autoAnalyze(data.highlight_set_id, data.words || [], data.lanes || []);
      }
    } catch (e: any) {
      setError(e.message);
      setOcrLoading(false);
    }
  }, [csrfToken]);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    const file = e.dataTransfer.files[0];
    if (file && file.type.startsWith('image/')) handleFileUpload(file);
  }, [handleFileUpload]);

  const handleFileInput = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) handleFileUpload(file);
  }, [handleFileUpload]);

  // ─────────────────────────────────────────────────
  // AI Analysis
  // ─────────────────────────────────────────────────
  const DEFAULT_INTENT = 'highlight the most important and newsworthy content';

  const runAnalysis = useCallback(async (setId: number, intentText: string, currentWords: Word[], currentLanes: Lane[]) => {
    setAnalyzing(true);
    setError(null);

    try {
      const res = await fetch('/admin/highlighter/analyze', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken,
        },
        body: JSON.stringify({
          highlight_set_id: setId,
          intent: intentText,
          instructions: instructions.trim() || undefined,
          post_context: postContext.trim() || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Analysis failed');

      setHighlightOptions(data.options || []);
      setHasAnalyzed(true);

      // Auto-select first option
      if (data.options?.length > 0) {
        setActiveOptionIndices(new Set([0]));
        const regions = wordIndicesToRegions(data.options[0].word_indices, currentWords, currentLanes);
        setHighlights(regions);
      }
    } catch (e: any) {
      setError(e.message);
    } finally {
      setAnalyzing(false);
    }
  }, [instructions, postContext, csrfToken]);

  // Auto-analyze right after OCR completes
  const autoAnalyze = useCallback((setId: number, ocrWords: Word[], ocrLanes: Lane[]) => {
    runAnalysis(setId, DEFAULT_INTENT, ocrWords, ocrLanes);
  }, [runAnalysis]);

  const handleAnalyze = useCallback(async () => {
    if (!highlightSetId) return;
    const intentText = intent.trim() || DEFAULT_INTENT;
    runAnalysis(highlightSetId, intentText, words, lanes);
  }, [highlightSetId, intent, words, lanes, runAnalysis]);

  // ─────────────────────────────────────────────────
  // Option selection
  // ─────────────────────────────────────────────────
  const selectOption = useCallback((idx: number) => {
    setActiveOptionIndices(prev => {
      const next = new Set(prev);
      if (next.has(idx)) {
        next.delete(idx);
      } else {
        next.add(idx);
      }

      // Merge word_indices from all active options, dedup
      const allIndices = new Set<number>();
      next.forEach(i => {
        const opt = highlightOptions[i];
        if (opt) opt.word_indices.forEach(wi => allIndices.add(wi));
      });
      const regions = wordIndicesToRegions(Array.from(allIndices).sort((a, b) => a - b), words, lanes);
      setHighlights(regions);
      return next;
    });
    setSelectedRegionIndex(null);
  }, [highlightOptions, words, lanes]);

  // ─────────────────────────────────────────────────
  // Save & Export
  // ─────────────────────────────────────────────────
  const handleSave = useCallback(async () => {
    if (!highlightSetId) return;
    setSaving(true);
    setSaveMessage(null);

    try {
      const res = await fetch('/admin/highlighter/save_regions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken,
        },
        body: JSON.stringify({
          highlight_set_id: highlightSetId,
          active_regions: highlights,
          active_option_index: Array.from(activeOptionIndices),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Save failed');
      setSaveMessage('Highlights saved');
      setTimeout(() => setSaveMessage(null), 3000);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setSaving(false);
    }
  }, [highlightSetId, highlights, activeOptionIndices, csrfToken]);

  const handleExport = useCallback(async () => {
    if (!highlightSetId || highlights.length === 0) return;
    setExporting(true);
    setSaveMessage(null);

    try {
      // Save regions first
      await fetch('/admin/highlighter/save_regions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken,
        },
        body: JSON.stringify({
          highlight_set_id: highlightSetId,
          active_regions: highlights,
          active_option_index: Array.from(activeOptionIndices),
        }),
      });

      // Generate composite
      const res = await fetch('/admin/highlighter/composite', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken,
        },
        body: JSON.stringify({ highlight_set_id: highlightSetId }),
      });
      if (!res.ok) {
        const text = await res.text();
        let msg = 'Export failed';
        try { msg = JSON.parse(text).error || msg; } catch { /* non-JSON response */ }
        throw new Error(msg);
      }
      const data = await res.json();
      if (isModal && onSave) {
        onSave({ highlightSetId: data.highlight_set_id, contentMediaId: data.content_media_id, url: data.public_url });
      } else {
        // Download via server-side streaming endpoint (avoids CORS)
        window.location.href = `/admin/highlighter/download?highlight_set_id=${data.highlight_set_id}`;
        setSaveMessage('Image downloaded');
      }
    } catch (e: any) {
      setError(e.message);
    } finally {
      setExporting(false);
    }
  }, [highlightSetId, highlights, activeOptionIndices, csrfToken, isModal, onSave]);

  // Expose handleExport to parent via saveRef (for modal Save button)
  useEffect(() => {
    if (saveRef) saveRef.current = handleExport;
    return () => { if (saveRef) saveRef.current = null; };
  }, [saveRef, handleExport]);

  // ─────────────────────────────────────────────────
  // Canvas interaction: coordinate helpers + handlers
  // ─────────────────────────────────────────────────
  const getCanvasCoords = useCallback((clientX: number, clientY: number): { x: number; y: number } | null => {
    const canvas = canvasRef.current;
    if (!canvas || !imageDimensions) return null;
    const rect = canvas.getBoundingClientRect();
    return {
      x: (clientX - rect.left) / rect.width,
      y: (clientY - rect.top) / rect.height,
    };
  }, [imageDimensions]);

  const findLaneAt = useCallback((y: number): number => {
    return lanes.findIndex(l => y >= l.y_top && y <= l.y_bottom);
  }, [lanes]);

  const findRegionAt = useCallback((x: number, y: number): number => {
    return highlights.findIndex(r =>
      x >= r.xStart && x <= r.xEnd && y >= r.yTop && y <= r.yBottom
    );
  }, [highlights]);

  const findEdgeAt = useCallback((x: number, y: number): { regionIndex: number; side: 'left' | 'right' } | null => {
    const edgeThreshold = 0.01; // 1% of image width
    for (let i = 0; i < highlights.length; i++) {
      const r = highlights[i];
      if (y < r.yTop || y > r.yBottom) continue;
      if (Math.abs(x - r.xStart) < edgeThreshold) return { regionIndex: i, side: 'left' };
      if (Math.abs(x - r.xEnd) < edgeThreshold) return { regionIndex: i, side: 'right' };
    }
    return null;
  }, [highlights]);

  // Shared pointer logic (used by both mouse and touch handlers)
  const handlePointerDown = useCallback((clientX: number, clientY: number) => {
    const coords = getCanvasCoords(clientX, clientY);
    if (!coords) return;

    // Check for edge drag (resize)
    const edge = findEdgeAt(coords.x, coords.y);
    if (edge) {
      dragModeRef.current = edge.side === 'left' ? 'resize-left' : 'resize-right';
      dragStateRef.current = { laneIndex: highlights[edge.regionIndex].laneIndex, startX: coords.x, regionIndex: edge.regionIndex };
      setSelectedRegionIndex(edge.regionIndex);
      return;
    }

    // Check if clicking existing region (select it)
    const regionIdx = findRegionAt(coords.x, coords.y);
    if (regionIdx >= 0) {
      setSelectedRegionIndex(regionIdx);
      return;
    }

    // Start new selection drag
    const laneIdx = findLaneAt(coords.y);
    if (laneIdx >= 0) {
      dragModeRef.current = 'select';
      dragStateRef.current = { laneIndex: laneIdx, startX: coords.x };
      setSelectedRegionIndex(null);
    } else {
      setSelectedRegionIndex(null);
    }
  }, [getCanvasCoords, findEdgeAt, findRegionAt, findLaneAt, highlights]);

  const handlePointerMove = useCallback((clientX: number, clientY: number, altKey: boolean = false) => {
    const coords = getCanvasCoords(clientX, clientY);
    if (!coords) return;

    const currentDragState = dragStateRef.current;
    const currentDragMode = dragModeRef.current;
    if (!currentDragState || !currentDragMode) return;

    if (currentDragMode === 'select') {
      // Live preview: update temporary region
      const lane = lanes[currentDragState.laneIndex];
      if (!lane) return;

      const xMin = Math.min(currentDragState.startX, coords.x);
      const xMax = Math.max(currentDragState.startX, coords.x);

      // Snap to word boundaries
      const laneWords = lane.word_indices.map(i => words[i]).filter(Boolean);
      const selectedWords = laneWords.filter(w =>
        w.bbox.x + w.bbox.w > xMin && w.bbox.x < xMax
      );

      if (selectedWords.length > 0) {
        const xStart = Math.min(...selectedWords.map(w => w.bbox.x));
        const xEnd = Math.max(...selectedWords.map(w => w.bbox.x + w.bbox.w));
        const tempRegion: HighlightRegion = {
          laneIndex: currentDragState.laneIndex,
          xStart, xEnd,
          yTop: lane.y_top,
          yBottom: lane.y_bottom,
        };
        // Replace any in-progress temp region, or append new one
        setHighlights(prev => {
          if (currentDragState.regionIndex !== undefined) {
            return [...prev.slice(0, -1), tempRegion];
          }
          // First frame of drag — add temp
          if (prev.length === 0 || prev[prev.length - 1].laneIndex !== currentDragState.laneIndex ||
              Math.abs(prev[prev.length - 1].xStart - xStart) > 0.001) {
            return [...prev, tempRegion];
          }
          return [...prev.slice(0, -1), tempRegion];
        });
        // Mark that we've added a temp region (value irrelevant, just !== undefined)
        currentDragState.regionIndex = 0;
      }
    } else if (currentDragMode === 'resize-left' || currentDragMode === 'resize-right') {
      const regionIdx = currentDragState.regionIndex!;

      let newX = coords.x;
      if (!altKey) {
        newX = findNearestCharBoundary(coords.x, currentDragState.laneIndex, words, lanes);
      }

      setHighlights(prev => {
        const updated = [...prev];
        const region = { ...updated[regionIdx] };
        if (currentDragMode === 'resize-left') {
          region.xStart = Math.min(newX, region.xEnd - 0.005);
        } else {
          region.xEnd = Math.max(newX, region.xStart + 0.005);
        }
        updated[regionIdx] = region;
        return updated;
      });
    }
  }, [getCanvasCoords, lanes, words]);

  const handlePointerUp = useCallback(() => {
    dragModeRef.current = null;
    dragStateRef.current = null;
  }, []);

  // Mouse handlers (delegate to shared pointer logic)
  const handleMouseDown = useCallback((e: React.MouseEvent) => {
    handlePointerDown(e.clientX, e.clientY);
  }, [handlePointerDown]);

  const handleMouseMove = useCallback((e: React.MouseEvent) => {
    const coords = getCanvasCoords(e.clientX, e.clientY);
    if (coords) {
      // Mouse-only: update hovered lane and cursor
      setHoveredLane(findLaneAt(coords.y));
      const canvas = canvasRef.current;
      if (canvas) {
        const edge = findEdgeAt(coords.x, coords.y);
        canvas.style.cursor = edge ? 'col-resize' : (findLaneAt(coords.y) >= 0 ? 'text' : 'default');
      }
    }
    handlePointerMove(e.clientX, e.clientY, e.altKey);
  }, [getCanvasCoords, handlePointerMove, findLaneAt, findEdgeAt]);

  const handleMouseUp = useCallback(() => {
    handlePointerUp();
  }, [handlePointerUp]);

  // Touch handlers: registered imperatively with { passive: false } to guarantee
  // preventDefault() works on mobile Safari (React may register as passive)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) return;
      e.preventDefault();
      const touch = e.touches[0];
      handlePointerDown(touch.clientX, touch.clientY);
    };
    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length !== 1) return;
      e.preventDefault();
      const touch = e.touches[0];
      handlePointerMove(touch.clientX, touch.clientY);
    };
    const onTouchEnd = () => {
      handlePointerUp();
    };

    canvas.addEventListener('touchstart', onTouchStart, { passive: false });
    canvas.addEventListener('touchmove', onTouchMove, { passive: false });
    canvas.addEventListener('touchend', onTouchEnd, { passive: false });

    return () => {
      canvas.removeEventListener('touchstart', onTouchStart);
      canvas.removeEventListener('touchmove', onTouchMove);
      canvas.removeEventListener('touchend', onTouchEnd);
    };
  }, [handlePointerDown, handlePointerMove, handlePointerUp]);

  // ─────────────────────────────────────────────────
  // Keyboard: delete selected region
  // ─────────────────────────────────────────────────
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.key === 'Delete' || e.key === 'Backspace') && selectedRegionIndex !== null) {
        e.preventDefault();
        setHighlights(prev => prev.filter((_, i) => i !== selectedRegionIndex));
        setSelectedRegionIndex(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [selectedRegionIndex]);

  // ─────────────────────────────────────────────────
  // Canvas rendering
  // ─────────────────────────────────────────────────
  useEffect(() => {
    const canvas = canvasRef.current;
    const img = imageRef.current;
    if (!canvas || !img || !imageDimensions) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = dprRef.current;
    const w = imageDimensions.w;
    const h = imageDimensions.h;

    // Scale context so all drawing ops use CSS-pixel coordinates (retina-aware)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Clear
    ctx.clearRect(0, 0, w, h);

    // Draw image
    ctx.drawImage(img, 0, 0, w, h);

    // Draw hovered lane indicator
    if (hoveredLane !== null && hoveredLane >= 0 && hoveredLane < lanes.length) {
      const lane = lanes[hoveredLane];
      ctx.fillStyle = 'rgba(0, 0, 0, 0.03)';
      ctx.fillRect(0, lane.y_top * h, w, (lane.y_bottom - lane.y_top) * h);
    }

    // Draw highlight regions using multiply blend (real highlighter effect)
    ctx.save();
    ctx.globalCompositeOperation = 'multiply';
    highlights.forEach((region) => {
      const x = region.xStart * w;
      const y = region.yTop * h;
      const rw = (region.xEnd - region.xStart) * w;
      const rh = (region.yBottom - region.yTop) * h;

      ctx.fillStyle = 'rgb(255, 209, 102)'; // warm yellow-orange highlighter
      ctx.fillRect(x, y, rw, rh);
    });
    ctx.restore();

    // Edge handles on selected region (drawn in normal blend mode)
    if (selectedRegionIndex !== null && selectedRegionIndex < highlights.length) {
      const region = highlights[selectedRegionIndex];
      const x = region.xStart * w;
      const y = region.yTop * h;
      const rw = (region.xEnd - region.xStart) * w;
      const rh = (region.yBottom - region.yTop) * h;
      const handleW = 3;
      const handleH = rh * 0.6;
      const handleY = y + (rh - handleH) / 2;

      ctx.fillStyle = 'rgba(255, 120, 0, 0.9)';
      ctx.fillRect(x - handleW / 2, handleY, handleW, handleH);
      ctx.fillRect(x + rw - handleW / 2, handleY, handleW, handleH);
    }
  }, [imageDimensions, highlights, hoveredLane, selectedRegionIndex, lanes]);

  // ─────────────────────────────────────────────────
  // Image load handler
  // ─────────────────────────────────────────────────
  const handleImageLoad = useCallback(() => {
    const img = imageRef.current;
    if (!img) return;
    setNaturalDimensions({ w: img.naturalWidth, h: img.naturalHeight });
  }, []);

  // Smart scaling: fit to available width, but ensure text stays readable.
  // If fit-to-width would shrink text below ~11px, use a larger scale and scroll.
  const MIN_TEXT_HEIGHT_PX = 11;

  // Track container width so we re-scale on window resize
  const [containerWidth, setContainerWidth] = useState(0);

  useEffect(() => {
    const scrollContainer = scrollContainerRef.current;
    if (!scrollContainer) return;

    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        setContainerWidth(entry.contentRect.width);
      }
    });
    ro.observe(scrollContainer);
    return () => ro.disconnect();
  }, [imageUrl, imagePreview]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !naturalDimensions || !containerWidth) return;

    const fitScale = containerWidth / naturalDimensions.w;

    // Check if OCR text would be too small at fit-to-width scale
    let minReadableScale = 0;
    if (words.length > 0) {
      const wordHeights = words.map(w => w.bbox.h * naturalDimensions.h).filter(h => h > 0);
      if (wordHeights.length > 0) {
        wordHeights.sort((a, b) => a - b);
        const medianHeight = wordHeights[Math.floor(wordHeights.length / 2)];
        minReadableScale = MIN_TEXT_HEIGHT_PX / medianHeight;
      }
    }

    // Use the larger of fit-to-width and min-readable, but never upscale past 1:1
    const scale = Math.min(1, Math.max(fitScale, minReadableScale));
    const w = Math.round(naturalDimensions.w * scale);
    const h = Math.round(naturalDimensions.h * scale);

    // Scale canvas buffer by devicePixelRatio for retina-crisp rendering
    const dpr = window.devicePixelRatio || 1;
    dprRef.current = dpr;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;

    setImageDimensions({ w, h });
  }, [naturalDimensions, words, containerWidth]);

  // ─────────────────────────────────────────────────
  // Render
  // ─────────────────────────────────────────────────
  const displayUrl = imageUrl || imagePreview;
  const hasImage = !!displayUrl;
  const hasOcr = words.length > 0 || noTextDetected;

  return (
    <div className="space-y-4">
      {error && (
        <div className="p-3 rounded text-sm" style={{ background: '#fef2f2', color: '#991b1b', border: '1px solid #fecaca' }}>
          {error}
          <button onClick={() => setError(null)} className="ml-2 font-bold">&times;</button>
        </div>
      )}

      {saveMessage && (
        <div className="p-3 rounded text-sm" style={{ background: '#f0fdf4', color: '#166534', border: '1px solid #bbf7d0' }}>
          {saveMessage}
        </div>
      )}

      {/* Drop zone (when no image, standalone mode only) */}
      {!isModal && !hasImage && (
        <div
          onDrop={handleDrop}
          onDragOver={(e) => e.preventDefault()}
          className="border-2 border-dashed rounded-lg p-12 text-center cursor-pointer"
          style={{ borderColor: '#9ca3af', color: '#6b7280' }}
          onClick={() => document.getElementById('highlighter-file-input')?.click()}
        >
          <p className="text-lg mb-2">Drop an image here or click to upload</p>
          <p className="text-sm">Supports JPG, PNG, GIF, WebP</p>
          <input
            id="highlighter-file-input"
            type="file"
            accept="image/*"
            onChange={handleFileInput}
            className="hidden"
          />
        </div>
      )}

      {/* Loading indicator */}
      {(ocrLoading || (analyzing && !hasAnalyzed)) && (
        <div className="flex items-center gap-2 p-3 rounded" style={{ background: '#eff6ff', color: '#1e40af' }}>
          <Spinner /> {ocrLoading ? 'Reading text...' : 'Generating highlights...'}
        </div>
      )}

      {/* Main layout: image + controls
           Mobile: stacked vertically (image → buttons → controls)
           Desktop: side-by-side (image+buttons left, controls right) */}
      {hasImage && (
        <div className="flex flex-col md:flex-row gap-4 md:gap-6" style={{ alignItems: 'flex-start' }}>
          {/* Left column: Canvas + action buttons */}
          <div className="w-full md:flex-1 md:min-w-0">
            {/* Scrollable image area */}
            <div ref={scrollContainerRef} style={{ overflow: 'auto', maxHeight: '80vh' }}>
              <div ref={containerRef} className="relative inline-block">
                <img
                  ref={imageRef}
                  src={displayUrl!}
                  onLoad={handleImageLoad}
                  className="hidden"
                />
                <canvas
                  ref={canvasRef}
                  onMouseDown={handleMouseDown}
                  onMouseMove={handleMouseMove}
                  onMouseUp={handleMouseUp}
                  onMouseLeave={handleMouseUp}
                  style={{ display: imageDimensions ? 'block' : 'none', userSelect: 'none', touchAction: 'none' }}
                />
              </div>
            </div>

            {/* Action buttons — outside scroll container so always visible */}
            {highlights.length > 0 && !isModal && (
              <div className="flex flex-wrap gap-3 mt-3">
                <button
                  onClick={handleSave}
                  disabled={saving || !highlightSetId}
                  className="px-4 py-2 min-h-[44px] rounded text-sm font-medium"
                  style={{
                    background: '#f3f4f6',
                    border: '1px solid #d1d5db',
                    cursor: saving ? 'not-allowed' : 'pointer',
                  }}
                >
                  {saving ? 'Saving...' : 'Save Highlights'}
                </button>
                <button
                  onClick={handleExport}
                  disabled={exporting || !highlightSetId}
                  className="px-4 py-2 min-h-[44px] rounded text-sm font-medium text-white"
                  style={{
                    background: exporting ? '#9ca3af' : '#B04A32',
                    cursor: exporting ? 'not-allowed' : 'pointer',
                  }}
                >
                  {exporting ? 'Exporting...' : 'Export as Image'}
                </button>
                <span className="text-sm self-center" style={{ color: '#9ca3af' }}>
                  {highlights.length} region{highlights.length !== 1 ? 's' : ''} selected
                  {selectedRegionIndex !== null && ' (press Delete to remove)'}
                </span>
              </div>
            )}
            {/* Modal mode: region count indicator */}
            {isModal && highlights.length > 0 && (
              <div className="mt-2">
                <span className="text-sm" style={{ color: '#9ca3af' }}>
                  {highlights.length} region{highlights.length !== 1 ? 's' : ''} selected
                  {selectedRegionIndex !== null && ' (press Delete to remove)'}
                </span>
              </div>
            )}
          </div>

          {/* Right column: Controls panel (below image on mobile, beside on desktop) */}
          <div className="w-full md:w-[340px] md:flex-shrink-0 space-y-4">
            {/* Analysis controls */}
            {hasOcr && hasAnalyzed && (
              <div className="space-y-3">
                <div>
                  <label className="block text-sm font-medium mb-1" style={{ color: '#374151' }}>
                    Refine intent <span style={{ color: '#9ca3af' }}>(optional)</span>
                  </label>
                  <input
                    type="text"
                    value={intent}
                    onChange={(e) => setIntent(e.target.value)}
                    placeholder="e.g. key statistics, policy proposals"
                    className="w-full px-3 py-2 min-h-[44px] border rounded text-sm"
                    style={{ borderColor: '#d1d5db' }}
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium mb-1" style={{ color: '#374151' }}>
                    Special instructions <span style={{ color: '#9ca3af' }}>(optional)</span>
                  </label>
                  <textarea
                    value={instructions}
                    onChange={(e) => setInstructions(e.target.value)}
                    placeholder="e.g. focus on the numbers, ignore the header"
                    className="w-full px-3 py-2 border rounded text-sm"
                    style={{ borderColor: '#d1d5db', minHeight: '48px' }}
                    rows={2}
                  />
                </div>
                <div className="flex items-center gap-2">
                  <button
                    onClick={handleAnalyze}
                    disabled={analyzing || !highlightSetId}
                    className="px-4 py-2 min-h-[44px] rounded text-sm font-medium text-white"
                    style={{
                      background: analyzing ? '#9ca3af' : '#B04A32',
                      cursor: analyzing ? 'not-allowed' : 'pointer',
                    }}
                  >
                    {analyzing ? <><Spinner /> Analyzing...</> : 'Re-analyze'}
                  </button>
                  {noTextDetected && (
                    <span className="text-sm" style={{ color: '#9ca3af' }}>
                      No text detected. Draw manually.
                    </span>
                  )}
                </div>
              </div>
            )}

            {/* Highlight option tabs */}
            {highlightOptions.length > 0 && (
              <div className="space-y-2">
                {highlightOptions.map((opt, i) => {
                  const isActive = activeOptionIndices.has(i);
                  return (
                    <button
                      key={i}
                      onClick={() => selectOption(i)}
                      className="flex items-start gap-2 w-full text-left px-3 py-2 min-h-[44px] rounded text-sm"
                      style={{
                        background: isActive ? '#fef3c7' : '#f3f4f6',
                        border: `1px solid ${isActive ? '#f59e0b' : '#e5e7eb'}`,
                      }}
                    >
                      <span style={{
                        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                        width: 16, height: 16, marginTop: 1, flexShrink: 0, borderRadius: 3,
                        border: `1.5px solid ${isActive ? '#d97706' : '#9ca3af'}`,
                        background: isActive ? '#d97706' : 'transparent',
                        color: '#fff', fontSize: 11, lineHeight: 1,
                      }}>
                        {isActive ? '\u2713' : ''}
                      </span>
                      <span>
                        <span className="font-medium" style={{ color: isActive ? '#92400e' : '#374151' }}>
                          {opt.name}
                        </span>
                        <span className="block text-xs mt-0.5" style={{ color: '#6b7280' }}>
                          {opt.description}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            )}

            {/* Upload different image (standalone only) */}
            {!isModal && (
              <button
                onClick={() => {
                  setImagePreview(null);
                  setImageUrl(null);
                  setImageDimensions(null);
                  setNaturalDimensions(null);
                  setWords([]);
                  setLanes([]);
                  setHighlights([]);
                  setHighlightOptions([]);
                  setActiveOptionIndices(new Set());
                  setHighlightSetId(null);
                  setContentMediaId(null);
                  setHasAnalyzed(false);
                  setNoTextDetected(false);
                  setIntent('');
                  setInstructions('');
                  setSaveMessage(null);
                }}
                className="text-sm underline min-h-[44px]"
                style={{ color: '#6b7280' }}
              >
                Upload a different image
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────
// Spinner
// ─────────────────────────────────────────────────
function Spinner() {
  return (
    <svg className="animate-spin h-4 w-4 inline-block mr-1" viewBox="0 0 24 24" fill="none">
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
    </svg>
  );
}

// ─────────────────────────────────────────────────
// Auto-mount
// ─────────────────────────────────────────────────
function mountHighlighter(el: Element) {
  if (el.hasAttribute('data-react-mounted')) return;
  el.setAttribute('data-react-mounted', 'true');

  const csrfToken = el.getAttribute('data-csrf-token') ||
    document.querySelector('meta[name="csrf-token"]')?.getAttribute('content') || '';
  const highlightSetId = el.getAttribute('data-highlight-set-id');

  const root = createRoot(el);
  root.render(
    <Highlighter
      csrfToken={csrfToken}
      highlightSetId={highlightSetId ? parseInt(highlightSetId, 10) : undefined}
    />
  );
}

function initHighlighterComponents() {
  document.querySelectorAll('[data-react-component="Highlighter"]').forEach(mountHighlighter);
}

document.addEventListener('DOMContentLoaded', initHighlighterComponents);
document.addEventListener('turbo:load', initHighlighterComponents);
document.addEventListener('turbo:render', initHighlighterComponents);

export { Highlighter };
