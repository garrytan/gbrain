defmodule GBrain.Inference.Reports do
  @moduledoc """
  Aggregate queries against `inference_usage` for the operator surface
  (mix tasks today; admin LiveView dashboards later). Pure functions —
  no GenServer state — backed by the same Postgres rows that the proxy
  writes on every call.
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

  @doc """
  Aggregated usage for one consumer over a window. Returns calls + raw
  token counts + computed dollar cost (cents) joined against current
  `inference_pricing`.
  """
  @spec summary(consumer(), DateTime.t()) :: summary()
  def summary({kind, id}, %DateTime{} = since) do
    consumer_type = Atom.to_string(kind)

    base =
      from(u in Usage,
        left_join: p in Pricing,
        on: p.provider == u.provider and p.model == u.model,
        where: u.consumer_type == ^consumer_type,
        where: u.consumer_id == ^id,
        where: u.inserted_at >= ^since,
        where: u.status == "ok"
      )

    totals =
      base
      |> select(
        [u, p],
        %{
          calls: count(u.id),
          input_tokens: coalesce(sum(u.input_tokens), 0),
          output_tokens: coalesce(sum(u.output_tokens), 0),
          cost_micro:
            fragment(
              "COALESCE(SUM(COALESCE(? * ?, 0) + COALESCE(? * ?, 0) + COALESCE(? * ?, 0) + COALESCE(? * ?, 0)), 0)",
              u.input_tokens,
              p.input_cents_per_million,
              u.output_tokens,
              p.output_cents_per_million,
              u.cache_read_input_tokens,
              p.cache_read_cents_per_million,
              u.cache_creation_input_tokens,
              p.cache_write_cents_per_million
            )
        }
      )
      |> Repo.one()

    by_model =
      base
      |> group_by([u, _], u.model)
      |> select(
        [u, p],
        %{
          model: u.model,
          calls: count(u.id),
          cost_micro:
            fragment(
              "COALESCE(SUM(COALESCE(? * ?, 0) + COALESCE(? * ?, 0) + COALESCE(? * ?, 0) + COALESCE(? * ?, 0)), 0)",
              u.input_tokens,
              p.input_cents_per_million,
              u.output_tokens,
              p.output_cents_per_million,
              u.cache_read_input_tokens,
              p.cache_read_cents_per_million,
              u.cache_creation_input_tokens,
              p.cache_write_cents_per_million
            )
        }
      )
      |> order_by([u, _], desc: count(u.id))
      |> Repo.all()
      |> Enum.map(fn row ->
        %{model: row.model, calls: row.calls, cost_cents: div(row.cost_micro, 1_000_000)}
      end)

    %{
      calls: totals.calls,
      input_tokens: totals.input_tokens,
      output_tokens: totals.output_tokens,
      cost_cents: div(totals.cost_micro, 1_000_000),
      by_model: by_model
    }
  end

  @doc """
  Top consumers by spend over a window. Returns a list of
  `{consumer_type, consumer_id, calls, cost_cents}` sorted desc.
  Useful for `mix gbrain.inference.hot` — "who's burning the most?"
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
      left_join: p in Pricing,
      on: p.provider == u.provider and p.model == u.model,
      where: u.inserted_at >= ^since,
      where: u.status == "ok",
      group_by: [u.consumer_type, u.consumer_id],
      select: %{
        consumer_type: u.consumer_type,
        consumer_id: u.consumer_id,
        calls: count(u.id),
        cost_micro:
          fragment(
            "COALESCE(SUM(COALESCE(? * ?, 0) + COALESCE(? * ?, 0) + COALESCE(? * ?, 0) + COALESCE(? * ?, 0)), 0)",
            u.input_tokens,
            p.input_cents_per_million,
            u.output_tokens,
            p.output_cents_per_million,
            u.cache_read_input_tokens,
            p.cache_read_cents_per_million,
            u.cache_creation_input_tokens,
            p.cache_write_cents_per_million
          )
      },
      order_by: [
        desc:
          fragment(
            "COALESCE(SUM(COALESCE(? * ?, 0) + COALESCE(? * ?, 0)), 0)",
            u.input_tokens,
            p.input_cents_per_million,
            u.output_tokens,
            p.output_cents_per_million
          )
      ],
      limit: ^limit
    )
    |> Repo.all()
    |> Enum.map(fn row ->
      %{
        consumer_type: row.consumer_type,
        consumer_id: row.consumer_id,
        calls: row.calls,
        cost_cents: div(row.cost_micro, 1_000_000)
      }
    end)
  end
end
