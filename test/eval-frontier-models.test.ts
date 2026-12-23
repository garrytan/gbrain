/**
 * The eval seat list (`src/core/eval/frontier-models.json`): every seat names a
 * model this checkout can call and price, and an eval's seat never becomes a
 * user's default.
 *
 * A pull request that updates the list fails here until the new model has its
 * recipe and price rows.
 */
import { describe, expect, test } from 'bun:test';
import { frontierModel, type FrontierSeat } from '../src/core/eval/frontier-models.ts';
import frontier from '../src/core/eval/frontier-models.json' with { type: 'json' };
import { getRecipe } from '../src/core/ai/recipes/index.ts';
import { canonicalLookup } from '../src/core/model-pricing.ts';

const SEATS = Object.keys(frontier.models) as FrontierSeat[];

describe('eval frontier seats', () => {
  test('holds the seats evals read, with a check date', () => {
    expect(SEATS.sort()).toEqual(['anthropic/haiku', 'anthropic/opus', 'anthropic/sonnet', 'google/frontier', 'google/judge', 'openai/frontier']);
    expect(frontier.checked).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test.each(SEATS)('%s is a chat model its recipe lists and the price table knows', seat => {
    const id = frontierModel(seat);
    const [provider, model] = id.split(':') as [string, string];
    expect(getRecipe(provider)?.touchpoints.chat?.models).toContain(model);
    expect(canonicalLookup(id)?.output).toBeGreaterThan(0);
  });
});
