defmodule GBrain.Inference.Reports do
  @moduledoc """
  Aggregate queries against `inference_usage` for the operator surface
  (admin LiveViews + mix tasks). SQL aggregates tokens; Elixir applies
  pricing via `Inference.Pricing`.

  Attribution is on every row:

    * `harness_id` — the tenant that made the call.
    * `paid_by_org_id` — NULL means the env system key paid (we eat
      the cost); populated means that org's customer-key paid.

  No JOIN through any keys table is needed — `paid_by_org_id IS NULL`
  is the platform-vs-customer-key predicate.
  """

  alias GBrain.Repo
  alias GBrain.Inference.{Pricing, Usage}
  import Ecto.Query

  @type summary :: %{
          calls: integer(),
          input_tokens: integer(),
          output_tokens: integer(),
          cost_cents: integer(),
          by_model: [%{model: String.t(), calls: integer(), cost_cents: integer()}]
        }

  @completed_status "ok"

  @doc """
  Aggregated usage for one harness over a window.
  """
  @spec summary(integer(), DateTime.t()) :: summary()
  def summary(harness_id, %DateTime{} = since) when is_integer(harness_id) do
    rows =
      from(u in Usage,
        where: u.harness_id == ^harness_id,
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
  Top harnesses by spend over a window. Cost computed in Elixir.
  """
  @spec hot(DateTime.t(), pos_integer()) :: [
          %{
            harness_id: integer(),
            calls: integer(),
            cost_cents: integer()
          }
        ]
  def hot(%DateTime{} = since, limit \\ 25) do
    from(u in Usage,
      where: u.inserted_at >= ^since,
      where: u.status == @completed_status,
      group_by: [u.harness_id, u.provider, u.model],
      select: %{
        harness_id: u.harness_id,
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
      cost = Pricing.cost_cents(row)

      Map.update(
        acc,
        row.harness_id,
        %{calls: row.calls, cost_cents: cost},
        fn existing ->
          %{
            calls: existing.calls + row.calls,
            cost_cents: existing.cost_cents + cost
          }
        end
      )
    end)
    |> Enum.map(fn {harness_id, v} ->
      %{harness_id: harness_id, calls: v.calls, cost_cents: v.cost_cents}
    end)
    |> Enum.sort_by(& &1.cost_cents, :desc)
    |> Enum.take(limit)
  end

  # ── Cost split: platform vs customer-key ──────────────────────────────────
  #
  # Stamped at write time on every row as `paid_by_org_id` (NULL = we
  # paid via the env system key; populated = that org paid via customer-key).
  # No JOIN through any keys table at read time.

  @type harness_cost_row :: %{
          harness_id: integer(),
          calls: integer(),
          platform_cents: integer(),
          customer_cents: integer(),
          customer_paid?: boolean()
        }

  @doc """
  Per-harness cost rollup for the window, split into platform vs customer-key.
  Sorted by total cost (descending).
  """
  @spec by_harness(DateTime.t()) :: [harness_cost_row()]
  def by_harness(%DateTime{} = since) do
    from(u in Usage,
      where: u.inserted_at >= ^since,
      where: u.status == @completed_status,
      group_by: [u.harness_id, u.paid_by_org_id, u.provider, u.model],
      select: %{
        harness_id: u.harness_id,
        paid_by_org_id: u.paid_by_org_id,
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
      cost = Pricing.cost_cents(row)
      customer_paid? = not is_nil(row.paid_by_org_id)

      entry =
        Map.get(acc, row.harness_id, %{
          harness_id: row.harness_id,
          calls: 0,
          platform_cents: 0,
          customer_cents: 0,
          customer_paid?: false
        })

      bucket = if customer_paid?, do: :customer_cents, else: :platform_cents

      updated =
        entry
        |> Map.update!(:calls, &(&1 + row.calls))
        |> Map.update!(bucket, &(&1 + cost))
        |> Map.update!(:customer_paid?, &(&1 or customer_paid?))

      Map.put(acc, row.harness_id, updated)
    end)
    |> Map.values()
    |> Enum.sort_by(&(&1.platform_cents + &1.customer_cents), :desc)
  end

  @doc """
  Totals for the window: platform_cents (out of our pockets) and
  customer_cents (out of customers' pockets). Headline numbers.
  """
  @spec totals(DateTime.t()) :: %{
          platform_cents: integer(),
          customer_cents: integer(),
          calls: integer()
        }
  def totals(%DateTime{} = since) do
    from(u in Usage,
      where: u.inserted_at >= ^since,
      where: u.status == @completed_status,
      group_by: [u.paid_by_org_id, u.provider, u.model],
      select: %{
        paid_by_org_id: u.paid_by_org_id,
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
    |> Enum.reduce(%{platform_cents: 0, customer_cents: 0, calls: 0}, fn row, acc ->
      cost = Pricing.cost_cents(row)
      customer_paid? = not is_nil(row.paid_by_org_id)
      bucket = if customer_paid?, do: :customer_cents, else: :platform_cents

      acc
      |> Map.update!(bucket, &(&1 + cost))
      |> Map.update!(:calls, &(&1 + row.calls))
    end)
  end

  @doc """
  Per-provider rollup for the window. Two rows in normal operation
  (anthropic + openai), one for each customer-vs-system pair.
  Used by the stack-chart on /ministry/inference.
  """
  @spec by_provider(DateTime.t()) :: [
          %{
            provider: String.t(),
            customer_paid?: boolean(),
            cost_cents: integer(),
            calls: integer()
          }
        ]
  def by_provider(%DateTime{} = since) do
    from(u in Usage,
      where: u.inserted_at >= ^since,
      where: u.status == @completed_status,
      group_by: [u.provider, u.paid_by_org_id, u.model],
      select: %{
        provider: u.provider,
        paid_by_org_id: u.paid_by_org_id,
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
      cost = Pricing.cost_cents(row)
      customer_paid? = not is_nil(row.paid_by_org_id)
      key = {row.provider, customer_paid?}

      Map.update(acc, key, %{cost_cents: cost, calls: row.calls}, fn e ->
        %{cost_cents: e.cost_cents + cost, calls: e.calls + row.calls}
      end)
    end)
    |> Enum.map(fn {{provider, customer_paid?}, v} ->
      %{
        provider: provider,
        customer_paid?: customer_paid?,
        cost_cents: v.cost_cents,
        calls: v.calls
      }
    end)
    |> Enum.sort_by(&{&1.provider, &1.customer_paid?})
  end
end
