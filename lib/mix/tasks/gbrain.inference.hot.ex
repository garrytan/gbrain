defmodule Mix.Tasks.Gbrain.Inference.Hot do
  @moduledoc """
  Fleet-wide "who's burning a shitload right now?" report. Shows top
  consumers by inference cost over a window (default: last 24h).

      mix gbrain.inference.hot
      mix gbrain.inference.hot --since=1h
      mix gbrain.inference.hot --since=month --limit=50

  Use this to spot runaway brains or harnesses before they exceed
  their monthly cap. Pair with `mix gbrain.{brain,harness}.inference.shutoff`
  to cut a row off immediately.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Top consumers by inference spend over a window"

  @default_limit 25

  @impl Mix.Task
  def run(args) do
    Mix.Task.run("app.start")

    since = parse_since(args)

    limit =
      case Mix.Tasks.Gbrain.Inference.CLI.parse_flag(args, "--limit") do
        nil -> @default_limit
        str -> String.to_integer(str)
      end

    rows = GBrain.Inference.Reports.hot(since, limit)

    Mix.shell().info(
      "\n#{IO.ANSI.bright()}Top #{limit} consumers by inference spend since #{Mix.Tasks.Gbrain.Inference.CLI.format_dt(since)}#{IO.ANSI.reset()}"
    )

    case rows do
      [] ->
        Mix.shell().info("  (no inference calls in this window)")

      list ->
        header =
          "  " <>
            String.pad_trailing("consumer", 16) <>
            String.pad_trailing("calls", 10) <>
            "cost"

        Mix.shell().info(header)
        Mix.shell().info("  " <> String.duplicate("-", 40))

        Enum.each(list, fn r ->
          consumer = "#{r.consumer_type} ##{r.consumer_id}"

          Mix.shell().info(
            "  " <>
              String.pad_trailing(consumer, 16) <>
              String.pad_trailing(to_string(r.calls), 10) <>
              "$#{Mix.Tasks.Gbrain.Inference.CLI.format_cents(r.cost_cents)}"
          )
        end)
    end
  end

  # Hot's default window is 24h (recency-biased), not "month-to-date".
  # The whole point of this command is "who's burning right NOW?"
  defp parse_since(args) do
    case Mix.Tasks.Gbrain.Inference.CLI.parse_flag(args, "--since") do
      nil -> DateTime.add(DateTime.utc_now(), -24 * 3600, :second)
      raw -> Mix.Tasks.Gbrain.Inference.CLI.parse_duration(raw)
    end
  end
end
