defmodule GBrain.Inference.Pricing do
  @moduledoc """
  Hardcoded provider pricing, in cents per million tokens.

  Providers don't return cost in their responses — only token counts.
  Computing dollars is on us. We do it as a pure function over a
  hardcoded map rather than a runtime table because:

    * Prices change ~2-3 times a year. A PR is the right cadence.
    * A runtime table is a deploy-time footgun ("I deployed but caps
      don't fire because nobody seeded prices").
    * Cap math becomes a pure function — easier to test, no JOINs.
    * Adding per-tenant overrides later is a new (small) table; this
      module remains the default fallback.

  Update prices via PR. Each entry's `last_verified` is the source-of-
  truth date — bump it when you check the provider's pricing page.
  """

  @type rate :: %{
          input_cents_per_million: pos_integer(),
          output_cents_per_million: pos_integer() | nil,
          cache_read_cents_per_million: pos_integer() | nil,
          cache_write_cents_per_million: pos_integer() | nil,
          last_verified: Date.t()
        }

  # Anthropic prompt-cache conventions: cache_read = 10% of input,
  # cache_write = 125% of input.
  @rates %{
    {"anthropic", "claude-haiku-4-5-20251001"} => %{
      input_cents_per_million: 100,
      output_cents_per_million: 500,
      cache_read_cents_per_million: 10,
      cache_write_cents_per_million: 125,
      last_verified: ~D[2026-05-11]
    },
    {"anthropic", "claude-sonnet-4-6"} => %{
      input_cents_per_million: 300,
      output_cents_per_million: 1500,
      cache_read_cents_per_million: 30,
      cache_write_cents_per_million: 375,
      last_verified: ~D[2026-05-11]
    },
    {"openai", "text-embedding-3-small"} => %{
      input_cents_per_million: 2,
      output_cents_per_million: nil,
      cache_read_cents_per_million: nil,
      cache_write_cents_per_million: nil,
      last_verified: ~D[2026-05-11]
    },
    {"openai", "text-embedding-3-large"} => %{
      input_cents_per_million: 13,
      output_cents_per_million: nil,
      cache_read_cents_per_million: nil,
      cache_write_cents_per_million: nil,
      last_verified: ~D[2026-05-11]
    }
  }

  @doc """
  Pricing for a (provider, model) pair, or nil if we don't know the
  model. Callers must treat nil as "unknown cost" and decide what to
  do — `cost_cents/1` returns 0 for unknown models so caps fail-open
  to "no enforcement," not fail-closed.
  """
  @spec rate(String.t(), String.t()) :: rate() | nil
  def rate(provider, model) when is_binary(provider) and is_binary(model) do
    Map.get(@rates, {provider, model})
  end

  @doc """
  Compute the cents-cost of a single inference call. Unknown models
  return 0 (the cap mechanism then doesn't fire — caller should log).
  """
  @spec cost_cents(map()) :: integer()
  def cost_cents(%{provider: provider, model: model} = call) do
    case rate(provider, model) do
      nil ->
        0

      r ->
        compute_cost_cents(call, r)
    end
  end

  def cost_cents(_), do: 0

  defp compute_cost_cents(call, rate) do
    [
      {Map.get(call, :input_tokens), rate.input_cents_per_million},
      {Map.get(call, :output_tokens), rate.output_cents_per_million},
      {Map.get(call, :cache_read_input_tokens), rate.cache_read_cents_per_million},
      {Map.get(call, :cache_creation_input_tokens), rate.cache_write_cents_per_million}
    ]
    |> Enum.reduce(0, fn
      {nil, _}, acc -> acc
      {_, nil}, acc -> acc
      {tokens, cents}, acc -> acc + tokens * cents
    end)
    |> div(1_000_000)
  end

  @doc "List of all models we have rates for. Useful for ops + tests."
  @spec known_models() :: [{String.t(), String.t()}]
  def known_models, do: Map.keys(@rates)

  @doc """
  Full rate table, flattened to a list for rendering. Each entry has
  `{provider, model, rate}` shape. Sorted by `(provider, model)`.

  Used by `/ministry/inference` to render the pricing-reference table
  — so the operator can see *which* dated snapshot of rates the
  dollar totals on the page are derived from.
  """
  @spec all() :: [{String.t(), String.t(), rate()}]
  def all do
    @rates
    |> Enum.map(fn {{provider, model}, rate} -> {provider, model, rate} end)
    |> Enum.sort_by(fn {p, m, _} -> {p, m} end)
  end
end
