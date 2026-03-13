import { describe, it, expect } from 'vitest';
import React from 'react';
import { render, screen } from '@testing-library/react';
import { ScoreSparkline } from '../membership_reviewer/ScoreSparkline';
import type { ScoreHistoryEntry } from '../membership_reviewer/OutreachTypes';

function makeEntry(score: number, trigger = 'test', delta: number | null = null): ScoreHistoryEntry {
  return { score, trigger, delta, previous_score: null, scored_at: new Date().toISOString() };
}

describe('ScoreSparkline', () => {
  it('renders single score as number only (no SVG)', () => {
    const { container } = render(
      <ScoreSparkline scoreHistory={[makeEntry(42)]} currentScore={42} />
    );
    expect(screen.getByText('42')).toBeDefined();
    expect(container.querySelector('svg')).toBeNull();
  });

  it('renders SVG sparkline with two different scores', () => {
    const history = [makeEntry(50), makeEntry(75)];
    const { container } = render(
      <ScoreSparkline scoreHistory={history} currentScore={75} />
    );
    const svg = container.querySelector('svg');
    expect(svg).not.toBeNull();
    expect(screen.getByText('75')).toBeDefined();
  });

  it('handles negative scores without crashing', () => {
    const history = [makeEntry(0), makeEntry(-62)];
    const { container } = render(
      <ScoreSparkline scoreHistory={history} currentScore={-62} />
    );
    const svg = container.querySelector('svg');
    expect(svg).not.toBeNull();
    // Should show the negative score (appears in both score display and delta)
    expect(screen.getAllByText(/-62/).length).toBeGreaterThanOrEqual(1);
    // Polyline should have distinct y-coordinates (not flat)
    const polyline = container.querySelector('polyline');
    const points = polyline?.getAttribute('points') || '';
    const yValues = points.split(' ').map(p => parseFloat(p.split(',')[1]));
    expect(yValues.length).toBe(2);
    expect(yValues[0]).not.toBe(yValues[1]);
  });

  it('handles identical scores (flat line, no crash)', () => {
    const history = [makeEntry(50), makeEntry(50)];
    const { container } = render(
      <ScoreSparkline scoreHistory={history} currentScore={50} />
    );
    const svg = container.querySelector('svg');
    expect(svg).not.toBeNull();
  });

  it('returns null when no history and no score', () => {
    const { container } = render(
      <ScoreSparkline scoreHistory={[]} currentScore={null} />
    );
    expect(container.innerHTML).toBe('');
  });
});
