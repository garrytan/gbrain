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
  # Every `inference_usage` row carries an `inference_key_id` FK to
  # the `inference_keys` row whose credential the proxy actually used.
  # Classification is a join on that FK + a group by `key_source`.
  # No read-time reconstruction, no retroactive reclassification on
  # customer key changes.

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
    from(u in Usage,
      join: k in GBrain.Inference.Key,
      on: k.id == u.inference_key_id,
      where: u.inserted_at >= ^since,
      where: u.status == @completed_status,
      where: u.consumer_type == "harness",
      group_by: [u.consumer_id, k.key_source],
      select: %{
        consumer_id: u.consumer_id,
        key_source: k.key_source,
        cost_cents: type(coalesce(sum(u.cost_cents), 0), :integer),
        calls: count(u.id)
      }
    )
    |> Repo.all()
    |> Enum.reduce(%{}, fn row, acc ->
      entry =
        Map.get(acc, row.consumer_id, %{
          harness_id: row.consumer_id,
          calls: 0,
          platform_cents: 0,
          byok_cents: 0,
          byok?: false
        })

      key =
        case row.key_source do
          "customer" -> :byok_cents
          _ -> :platform_cents
        end

      updated =
        entry
        |> Map.update!(:calls, &(&1 + row.calls))
        |> Map.update!(key, &(&1 + row.cost_cents))
        |> Map.update!(:byok?, &(&1 or row.key_source == "customer"))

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
    from(u in Usage,
      join: k in GBrain.Inference.Key,
      on: k.id == u.inference_key_id,
      where: u.inserted_at >= ^since,
      where: u.status == @completed_status,
      group_by: k.key_source,
      select: %{
        key_source: k.key_source,
        cost_cents: type(coalesce(sum(u.cost_cents), 0), :integer),
        calls: count(u.id)
      }
    )
    |> Repo.all()
    |> Enum.reduce(%{platform_cents: 0, byok_cents: 0, calls: 0}, fn row, acc ->
      case row.key_source do
        "customer" ->
          %{acc | byok_cents: acc.byok_cents + row.cost_cents, calls: acc.calls + row.calls}

        _ ->
          %{
            acc
            | platform_cents: acc.platform_cents + row.cost_cents,
              calls: acc.calls + row.calls
          }
      end
    end)
  end
end
