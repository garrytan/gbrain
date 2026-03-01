import React from 'react';

// ─── Token Display (Admin Only) ───────────────────────────────
//
// Shows per-message token usage and estimated cost.
// Accumulates a running total across the conversation.

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  model?: string;
}

// Pricing per 1M tokens (input/output) as of 2025
const MODEL_PRICING: Record<string, { input: number; output: number }> = {
  'claude-opus-4-6': { input: 15, output: 75 },
  'claude-sonnet-4-6': { input: 3, output: 15 },
  'claude-haiku-4-5-20251001': { input: 0.8, output: 4 },
};

function formatNumber(n: number): string {
  return n.toLocaleString();
}

function estimateCost(usage: TokenUsage): string {
  const pricing = usage.model ? MODEL_PRICING[usage.model] : null;
  if (!pricing) return '';
  const cost = (usage.inputTokens * pricing.input + usage.outputTokens * pricing.output) / 1_000_000;
  return `~$${cost.toFixed(4)}`;
}

function modelShortName(model?: string): string {
  if (!model) return '';
  if (model.includes('opus')) return 'opus';
  if (model.includes('sonnet')) return 'sonnet';
  if (model.includes('haiku')) return 'haiku';
  return model;
}

export function TokenDisplay({
  isAdmin,
  usage,
  totalUsage,
}: {
  isAdmin: boolean;
  usage?: TokenUsage | null;
  totalUsage?: TokenUsage | null;
}) {
  if (!isAdmin || !usage) return null;

  const modelName = modelShortName(usage.model);
  const cost = estimateCost(usage);

  return (
    <div className="text-[10px] text-hills/60 mt-1 flex items-center gap-2" data-testid="token-display">
      <span>
        {modelName && `${modelName} | `}
        {formatNumber(usage.inputTokens)} in / {formatNumber(usage.outputTokens)} out
        {cost && ` | ${cost}`}
      </span>
      {totalUsage && (
        <span className="border-l border-fog-dark pl-2">
          total: {formatNumber(totalUsage.inputTokens)} in / {formatNumber(totalUsage.outputTokens)} out
        </span>
      )}
    </div>
  );
}

export function accumulateUsage(prev: TokenUsage | null, next: TokenUsage): TokenUsage {
  if (!prev) return { ...next };
  return {
    inputTokens: prev.inputTokens + next.inputTokens,
    outputTokens: prev.outputTokens + next.outputTokens,
    model: next.model || prev.model,
  };
}
