import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { TokenDisplay, accumulateUsage } from '../TokenDisplay';
import type { TokenUsage } from '../TokenDisplay';

describe('TokenDisplay', () => {
  const usage: TokenUsage = {
    inputTokens: 2340,
    outputTokens: 1205,
    model: 'claude-sonnet-4-6',
  };

  it('renders token counts for admin', () => {
    render(<TokenDisplay isAdmin={true} usage={usage} />);
    expect(screen.getByTestId('token-display')).toBeInTheDocument();
    expect(screen.getByText(/2,340 in/)).toBeInTheDocument();
    expect(screen.getByText(/1,205 out/)).toBeInTheDocument();
  });

  it('does not render for non-admin', () => {
    render(<TokenDisplay isAdmin={false} usage={usage} />);
    expect(screen.queryByTestId('token-display')).not.toBeInTheDocument();
  });

  it('formats large numbers with commas', () => {
    const largeUsage: TokenUsage = { inputTokens: 1234567, outputTokens: 890123, model: 'claude-opus-4-6' };
    render(<TokenDisplay isAdmin={true} usage={largeUsage} />);
    expect(screen.getByText(/1,234,567 in/)).toBeInTheDocument();
    expect(screen.getByText(/890,123 out/)).toBeInTheDocument();
  });

  it('calculates cost from known rates', () => {
    // sonnet: $3/MTok input, $15/MTok output
    // 2340 * 3 / 1M + 1205 * 15 / 1M = 0.00702 + 0.018075 = 0.025095
    render(<TokenDisplay isAdmin={true} usage={usage} />);
    expect(screen.getByText(/~\$0\.0251/)).toBeInTheDocument();
  });

  it('accumulates running total across messages', () => {
    const totalUsage: TokenUsage = { inputTokens: 5000, outputTokens: 3000 };
    render(<TokenDisplay isAdmin={true} usage={usage} totalUsage={totalUsage} />);
    expect(screen.getByText(/total: 5,000 in \/ 3,000 out/)).toBeInTheDocument();
  });

  it('handles nil/missing token data gracefully', () => {
    render(<TokenDisplay isAdmin={true} usage={null} />);
    expect(screen.queryByTestId('token-display')).not.toBeInTheDocument();
  });
});

describe('accumulateUsage', () => {
  it('returns next when prev is null', () => {
    const next: TokenUsage = { inputTokens: 100, outputTokens: 50, model: 'claude-sonnet-4-6' };
    expect(accumulateUsage(null, next)).toEqual(next);
  });

  it('sums tokens from prev and next', () => {
    const prev: TokenUsage = { inputTokens: 100, outputTokens: 50 };
    const next: TokenUsage = { inputTokens: 200, outputTokens: 100 };
    const result = accumulateUsage(prev, next);
    expect(result.inputTokens).toBe(300);
    expect(result.outputTokens).toBe(150);
  });
});
