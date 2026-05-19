defmodule GBrain.Inference.PricingTest do
  @moduledoc """
  Asserts every rate in `GBrain.Inference.Pricing.@rates` produces the
  cost we expect — a typo in cents-per-million silently changes what
  customers get charged, so each entry gets a fixture.

  Costs are computed by `cost_cents/1` using integer division
  (truncation toward zero). The fixtures here are sized to land at
  whole-cent boundaries so the assertions don't depend on the rounding
  shape — easier to read, harder to drift.
  """
  use ExUnit.Case, async: true

  alias GBrain.Inference.Pricing

  describe "cost_cents/1 — anthropic claude-haiku-4-5-20251001" do
    test "1M input @ 100¢/M + 1M output @ 500¢/M = 600¢" do
      assert Pricing.cost_cents(%{
               provider: "anthropic",
               model: "claude-haiku-4-5-20251001",
               input_tokens: 1_000_000,
               output_tokens: 1_000_000
             }) == 600
    end

    test "cache_read at 10¢/M, cache_write at 125¢/M" do
      assert Pricing.cost_cents(%{
               provider: "anthropic",
               model: "claude-haiku-4-5-20251001",
               cache_read_input_tokens: 1_000_000,
               cache_creation_input_tokens: 1_000_000
             }) == 135
    end

    test "sub-cent calls round to 0 (integer division)" do
      assert Pricing.cost_cents(%{
               provider: "anthropic",
               model: "claude-haiku-4-5-20251001",
               input_tokens: 100,
               output_tokens: 200
             }) == 0
    end
  end

  describe "cost_cents/1 — anthropic claude-sonnet-4-6" do
    test "1M input @ 300¢/M + 1M output @ 1500¢/M = 1800¢" do
      assert Pricing.cost_cents(%{
               provider: "anthropic",
               model: "claude-sonnet-4-6",
               input_tokens: 1_000_000,
               output_tokens: 1_000_000
             }) == 1800
    end

    test "cache_read 30¢/M, cache_write 375¢/M" do
      assert Pricing.cost_cents(%{
               provider: "anthropic",
               model: "claude-sonnet-4-6",
               cache_read_input_tokens: 1_000_000,
               cache_creation_input_tokens: 1_000_000
             }) == 405
    end
  end

  describe "cost_cents/1 — openai text-embedding-3-small" do
    test "1M input = 2¢; output_cents nil → ignored even with output_tokens set" do
      assert Pricing.cost_cents(%{
               provider: "openai",
               model: "text-embedding-3-small",
               input_tokens: 1_000_000,
               output_tokens: 9_999_999
             }) == 2
    end
  end

  describe "cost_cents/1 — openai text-embedding-3-large" do
    test "1M input = 13¢" do
      assert Pricing.cost_cents(%{
               provider: "openai",
               model: "text-embedding-3-large",
               input_tokens: 1_000_000
             }) == 13
    end
  end

  describe "cost_cents/1 — unknown / malformed" do
    test "unknown model returns 0 (fail-open for caps)" do
      assert Pricing.cost_cents(%{
               provider: "anthropic",
               model: "claude-future-model",
               input_tokens: 1_000_000,
               output_tokens: 1_000_000
             }) == 0
    end

    test "unknown provider returns 0" do
      assert Pricing.cost_cents(%{
               provider: "cohere",
               model: "command-r",
               input_tokens: 1_000_000
             }) == 0
    end

    test "missing provider+model returns 0" do
      assert Pricing.cost_cents(%{input_tokens: 1_000_000}) == 0
    end

    test "nil tokens are skipped (not counted as zero-cost calls erroring)" do
      assert Pricing.cost_cents(%{
               provider: "anthropic",
               model: "claude-haiku-4-5-20251001",
               input_tokens: nil,
               output_tokens: 1_000_000,
               cache_read_input_tokens: nil,
               cache_creation_input_tokens: nil
             }) == 500
    end
  end

  describe "known_models/0" do
    test "returns every (provider, model) tuple we have a rate for" do
      models = Pricing.known_models()
      assert {"anthropic", "claude-haiku-4-5-20251001"} in models
      assert {"anthropic", "claude-sonnet-4-6"} in models
      assert {"openai", "text-embedding-3-small"} in models
      assert {"openai", "text-embedding-3-large"} in models
    end

    test "every known model has a non-nil rate from rate/2" do
      for {provider, model} <- Pricing.known_models() do
        assert is_map(Pricing.rate(provider, model)),
               "missing rate for #{provider}/#{model}"
      end
    end
  end

  describe "rate/2" do
    test "returns nil for unknown" do
      assert Pricing.rate("anthropic", "claude-future") == nil
    end

    test "haiku rate has all four cents-per-million fields populated" do
      r = Pricing.rate("anthropic", "claude-haiku-4-5-20251001")
      assert is_integer(r.input_cents_per_million)
      assert is_integer(r.output_cents_per_million)
      assert is_integer(r.cache_read_cents_per_million)
      assert is_integer(r.cache_write_cents_per_million)
    end
  end
end
