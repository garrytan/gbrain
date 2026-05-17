defmodule GBrain.Inference.Reports do
  @moduledoc """
  Aggregate queries against `inference_usage` for the operator surface
  (mix tasks today; admin LiveView dashboards later). SQL aggregates
  tokens per (provider, model); Elixir multiplies by hardcoded rates
  from `GBrain.Inference.Pricing`. No JOIN, no empty-table footgun.
  """

  alias GBrain.Repo
  alias GBrain.Inference.{Pricing, Usage}
  import Ecto.Query

  @type consumer :: GBrain.Inference.consumer()
  @type summary :: %{
          calls: integer(),
          input_tokens: integer(),
          output_tokens: integer(),
          cost_cents: integer(),
          by_model: [%{model: String.t(), calls: integer(), cost_cents: integer()}]
        }

  @completed_status "ok"

  @doc """
  Aggregated usage for one consumer over a window. Returns calls + raw
  token counts + computed dollar cost.
  """
  @spec summary(consumer(), DateTime.t()) :: summary()
  def summary({kind, id}, %DateTime{} = since) do
    consumer_type = Atom.to_string(kind)

    rows =
      from(u in Usage,
        where: u.consumer_type == ^consumer_type,
        where: u.consumer_id == ^id,
        where: u.inserted_at >= ^since,
        where: u.status == @completed_status,
        group_by: [u.provider, u.model],
        select: %{
          provider: u.provider,
          model: u.model,
          input_tokens: type(coalesce(sum(u.input_tokens), 0), :integer),
          output_tokens: type(coalesce(sum(u.output_tokens), 0), :integer),
          cache_read_input_tokens: type(coalesce(sum(u.cache_read_input_tokens), 0), :integer),
          cache_creation_input_tokens:
            type(coalesce(sum(u.cache_creation_input_tokens), 0), :integer),
          calls: count(u.id)
        }
      )
      |> Repo.all()

    by_model =
      rows
      |> Enum.map(fn row ->
        %{model: row.model, calls: row.calls, cost_cents: Pricing.cost_cents(row)}
      end)
      |> Enum.sort_by(& &1.calls, :desc)

    %{
      calls: rows |> Enum.map(& &1.calls) |> Enum.sum(),
      input_tokens: rows |> Enum.map(& &1.input_tokens) |> Enum.sum(),
      output_tokens: rows |> Enum.map(& &1.output_tokens) |> Enum.sum(),
      cost_cents: by_model |> Enum.map(& &1.cost_cents) |> Enum.sum(),
      by_model: by_model
    }
  end

  @doc """
  Top consumers by spend over a window. SQL groups tokens by
  (consumer, provider, model); Elixir computes cost + folds per
  consumer + sorts.
  """
  @spec hot(DateTime.t(), pos_integer()) :: [
          %{
            consumer_type: String.t(),
            consumer_id: integer(),
            calls: integer(),
            cost_cents: integer()
          }
        ]
  def hot(%DateTime{} = since, limit \\ 25) do
    from(u in Usage,
      where: u.inserted_at >= ^since,
      where: u.status == @completed_status,
      group_by: [u.consumer_type, u.consumer_id, u.provider, u.model],
      select: %{
        consumer_type: u.consumer_type,
        consumer_id: u.consumer_id,
        provider: u.provider,
        model: u.model,
        input_tokens: type(coalesce(sum(u.input_tokens), 0), :integer),
        output_tokens: type(coalesce(sum(u.output_tokens), 0), :integer),
        cache_read_input_tokens: type(coalesce(sum(u.cache_read_input_tokens), 0), :integer),
        cache_creation_input_tokens:
          type(coalesce(sum(u.cache_creation_input_tokens), 0), :integer),
        calls: count(u.id)
      }
    )
    |> Repo.all()
    |> Enum.reduce(%{}, fn row, acc ->
      key = {row.consumer_type, row.consumer_id}
      cost = Pricing.cost_cents(row)

      Map.update(
        acc,
        key,
        %{calls: row.calls, cost_cents: cost},
        fn existing ->
          %{
            calls: existing.calls + row.calls,
            cost_cents: existing.cost_cents + cost
          }
        end
      )
    end)
    |> Enum.map(fn {{ct, ci}, v} ->
      %{consumer_type: ct, consumer_id: ci, calls: v.calls, cost_cents: v.cost_cents}
    end)
    |> Enum.sort_by(& &1.cost_cents, :desc)
    |> Enum.take(limit)
  end

  # ── Cost split: platform vs BYOK ──────────────────────────────────
  #
  # The proxy decides at call-time whether to swap in the customer's
  # BYOK key or fall back to the platform key. Today we don't tag
  # the resulting `inference_usage` row with that decision, so we
  # reconstruct it on read by checking each call's `(harness,
  # provider)` against the customer's currently-stored BYOK
  # provider:
  #
  #   * customer.inference_provider == row.provider  → BYOK row
  #     (the customer is paying their provider direct)
  #   * otherwise                                    → platform row
  #     (we'd have substituted our key, so it's on our bill)
  #
  # Known limitation: if a customer rotates their BYOK provider or
  # removes their key, historical rows get reclassified. The fix is
  # a `billed_to` column populated at insert time. Until then this
  # is correct for the steady-state case (most rows; we don't churn
  # BYOK providers).

  @type harness_cost_row :: %{
          harness_id: integer(),
          calls: integer(),
          platform_cents: integer(),
          byok_cents: integer(),
          byok?: boolean()
        }

  @doc """
  Per-harness cost rollup for the window, with each row's spend
  split into platform vs BYOK. Sorted by total cost (descending).

  Includes only harness consumers; non-harness consumer types
  (none today) are filtered out.
  """
  @spec by_harness(DateTime.t()) :: [harness_cost_row()]
  def by_harness(%DateTime{} = since) do
    rows = raw_per_consumer_provider_model(since)
    byok_index = byok_classification(rows)

    rows
    |> Enum.reduce(%{}, fn row, acc ->
      cost = Pricing.cost_cents(row)
      byok? = Map.get(byok_index, {row.consumer_id, row.provider}, false)

      entry =
        Map.get(acc, row.consumer_id, %{
          harness_id: row.consumer_id,
          calls: 0,
          platform_cents: 0,
          byok_cents: 0,
          byok?: false
        })

      updated =
        entry
        |> Map.update!(:calls, &(&1 + row.calls))
        |> Map.update!(:byok?, &(&1 or byok?))
        |> Map.update!(
          if(byok?, do: :byok_cents, else: :platform_cents),
          &(&1 + cost)
        )

      Map.put(acc, row.consumer_id, updated)
    end)
    |> Map.values()
    |> Enum.sort_by(&(&1.platform_cents + &1.byok_cents), :desc)
  end

  @doc """
  Totals for the window: platform_cents (out of our pockets) and
  byok_cents (out of the customer's). Use this for the headline
  numbers — `platform_cents` is the only one we're billed for.
  """
  @spec totals(DateTime.t()) :: %{
          platform_cents: integer(),
          byok_cents: integer(),
          calls: integer()
        }
  def totals(%DateTime{} = since) do
    by_harness(since)
    |> Enum.reduce(%{platform_cents: 0, byok_cents: 0, calls: 0}, fn row, acc ->
      %{
        platform_cents: acc.platform_cents + row.platform_cents,
        byok_cents: acc.byok_cents + row.byok_cents,
        calls: acc.calls + row.calls
      }
    end)
  end

  # Pull the granular usage aggregate (one row per consumer/provider/
  # model triple) for the window. Same shape Pricing.cost_cents/1
  # expects.
  defp raw_per_consumer_provider_model(since) do
    from(u in Usage,
      where: u.inserted_at >= ^since,
      where: u.status == @completed_status,
      where: u.consumer_type == "harness",
      group_by: [u.consumer_id, u.provider, u.model],
      select: %{
        consumer_id: u.consumer_id,
        provider: u.provider,
        model: u.model,
        input_tokens: type(coalesce(sum(u.input_tokens), 0), :integer),
        output_tokens: type(coalesce(sum(u.output_tokens), 0), :integer),
        cache_read_input_tokens: type(coalesce(sum(u.cache_read_input_tokens), 0), :integer),
        cache_creation_input_tokens:
          type(coalesce(sum(u.cache_creation_input_tokens), 0), :integer),
        calls: count(u.id)
      }
    )
    |> Repo.all()
  end

  # Build a lookup: {harness_id, provider} -> true | false
  # "true" means a call from this harness against this provider
  # would have been swapped to the customer's BYOK key by the
  # proxy. Driven entirely by the customer's currently-stored
  # `inference_provider`.
  defp byok_classification(rows) do
    harness_ids =
      rows
      |> Enum.map(& &1.consumer_id)
      |> Enum.uniq()

    customer_provider_by_harness =
      from(h in GBrain.Harnesses.Harness,
        join: o in GBrain.Orgs.Org,
        on: o.id == h.org_id,
        join: c in GBrain.Customers.Customer,
        on: c.user_id == o.payor_user_id,
        where: h.id in ^harness_ids,
        where: not is_nil(c.inference_provider) and c.inference_provider != "",
        select: {h.id, c.inference_provider}
      )
      |> Repo.all()
      |> Map.new()

    for row <- rows, into: %{} do
      configured = Map.get(customer_provider_by_harness, row.consumer_id)
      byok? = is_binary(configured) and configured == row.provider
      {{row.consumer_id, row.provider}, byok?}
    end
  end
end
