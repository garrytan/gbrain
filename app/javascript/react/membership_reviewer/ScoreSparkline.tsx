import React from 'react';
import type { ScoreHistoryEntry } from './OutreachTypes';

interface ScoreSparklineProps {
  scoreHistory: ScoreHistoryEntry[];
  currentScore: number | null;
}

export function ScoreSparkline({ scoreHistory, currentScore }: ScoreSparklineProps) {
  if (!scoreHistory.length && currentScore === null) return null;

  // Build points from history
  const scores = scoreHistory.map(h => h.score);
  if (currentScore !== null && (scores.length === 0 || scores[scores.length - 1] !== currentScore)) {
    scores.push(currentScore);
  }

  if (scores.length < 2) {
    // Single score, no sparkline needed — just show the number
    return (
      <span className="text-sm font-mono">
        {currentScore ?? scores[0]}
      </span>
    );
  }

  // SVG sparkline
  const width = 80;
  const height = 24;
  const padding = 2;
  const dataMin = Math.min(...scores);
  const dataMax = Math.max(...scores);
  const dataRange = dataMax - dataMin || 1;
  const pad = dataRange * 0.15;
  const min = dataMin - pad;
  const max = dataMax + pad;
  const range = max - min;

  const points = scores.map((s, i) => {
    const x = padding + (i / (scores.length - 1)) * (width - padding * 2);
    const y = height - padding - ((s - min) / range) * (height - padding * 2);
    return `${x},${y}`;
  }).join(' ');

  const lastScore = scores[scores.length - 1];
  const prevScore = scores[scores.length - 2];
  const delta = lastScore - prevScore;
  const deltaColor = delta > 0 ? 'text-green-600' : delta < 0 ? 'text-red-600' : 'text-gray-500';

  return (
    <span className="inline-flex items-center gap-1.5">
      <svg width={width} height={height} className="inline-block">
        <polyline
          points={points}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          className="text-slate-400"
        />
        {/* Endpoint dot */}
        <circle
          cx={padding + ((scores.length - 1) / (scores.length - 1)) * (width - padding * 2)}
          cy={height - padding - ((lastScore - min) / range) * (height - padding * 2)}
          r="2"
          className="fill-slate-600"
        />
      </svg>
      <span className="text-sm font-mono">{lastScore}</span>
      {delta !== 0 && (
        <span className={`text-xs font-mono ${deltaColor}`}>
          {delta > 0 ? '+' : ''}{delta}
        </span>
      )}
    </span>
  );
}
