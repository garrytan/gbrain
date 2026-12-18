/**
 * Config-driven thinking-by-default override (companion to gbrain#4172 and the
 * ollama thinking recipe test).
 *
 * A recipe cannot enumerate the models reachable through an openai-compatible
 * proxy (`litellm:`, a custom base_url), so a proxy-backed model that reasons
 * by default has no recipe `thinking_by_default` to raise its output cap, and
 * `think`/`dream` truncate with empty content. `config.provider_thinking`
 * (keyed `recipe` or `recipe:modelId`, the same selector grammar as
 * provider_chat_options) lets an operator mark it without editing recipe
 * source. The override wins over the recipe.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { getProviderCapabilities, setThinkingOverrides } from '../../src/core/ai/capabilities.ts';

afterEach(() => setThinkingOverrides({}));

describe('config-driven thinking_by_default override', () => {
  test('a proxy model is not thinking-by-default without an override', () => {
    expect(getProviderCapabilities('litellm:Qwen3.8-Flash-Next').supportsThinking).toBe(false);
  });

  test('recipe:modelId override marks exactly that model', () => {
    setThinkingOverrides({ 'litellm:Qwen3.8-Flash-Next': true });
    expect(getProviderCapabilities('litellm:Qwen3.8-Flash-Next').supportsThinking).toBe(true);
    expect(getProviderCapabilities('litellm:some-instruct-model').supportsThinking).toBe(false);
  });

  test('a recipe-wide override marks every model of the recipe', () => {
    setThinkingOverrides({ litellm: true });
    expect(getProviderCapabilities('litellm:Qwen3.8-Flash-Next').supportsThinking).toBe(true);
    expect(getProviderCapabilities('litellm:anything-else').supportsThinking).toBe(true);
  });

  test('recipe:modelId wins over the recipe-wide key', () => {
    setThinkingOverrides({ litellm: true, 'litellm:plain-instruct': false });
    expect(getProviderCapabilities('litellm:plain-instruct').supportsThinking).toBe(false);
    expect(getProviderCapabilities('litellm:Qwen3.8-Flash-Next').supportsThinking).toBe(true);
  });

  test('clearing overrides restores recipe behaviour', () => {
    setThinkingOverrides({ 'litellm:Qwen3.8-Flash-Next': true });
    setThinkingOverrides(undefined);
    expect(getProviderCapabilities('litellm:Qwen3.8-Flash-Next').supportsThinking).toBe(false);
  });
});
