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
end
