defmodule Mix.Tasks.Gbrain.Harness.Tail do
  @moduledoc """
  Tail a brain's activity bus to stdout. Same data the
  `/ministry/harnesses/:id/activity` LiveView shows, terminal face — for
  use by humans on the CLI and by agents reading transcripts.

      HARNESS=3 mix gbrain.harness.tail
      HARNESS=3 mix gbrain.harness.tail --kinds chat_error,lifecycle

  Opts:

    * `--kinds <csv>` — only print events whose `:kind` is in the
      list. Default: print all.
    * `--limit <n>` — exit after N events. Default: stream forever
      (Ctrl-C to stop).

  No persistence: anything emitted before the task starts is gone.
  Run this *before* poking the brain to see what happens. Pairs well
  with `mix gbrain.harness.ask` in another terminal.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Stream a brain's live activity bus to stdout"

  @impl Mix.Task
  def run(args) do
    Mix.Task.run("app.start")

    harness_id = parse_harness_id()
    {opts, _, _} = OptionParser.parse(args, strict: [kinds: :string, limit: :integer])

    kinds_filter =
      case Keyword.get(opts, :kinds) do
        nil ->
          :all

        csv ->
          csv
          |> String.split(",", trim: true)
          |> Enum.map(&(&1 |> String.trim() |> String.to_atom()))
          |> MapSet.new()
      end

    limit = Keyword.get(opts, :limit)

    case GBrain.Harnesses.get(harness_id) do
      nil ->
        Mix.raise("No harness with id #{harness_id}")

      harness ->
        :ok = GBrain.Harnesses.AdminBus.subscribe(harness.id)

        Mix.shell().info(
          IO.ANSI.bright() <>
            "Tailing brain ##{harness.id} (#{harness.name}) — Ctrl-C to stop." <>
            IO.ANSI.reset()
        )

        loop(0, limit, kinds_filter)
    end
  end

  defp loop(count, limit, _kinds) when is_integer(limit) and count >= limit, do: :ok

  defp loop(count, limit, kinds) do
    receive do
      {:admin_event, event} ->
        if include?(event, kinds) do
          IO.puts(format(event))
          loop(count + 1, limit, kinds)
        else
          loop(count, limit, kinds)
        end
    end
  end

  defp include?(_event, :all), do: true
  defp include?(%{kind: kind}, %MapSet{} = kinds), do: MapSet.member?(kinds, kind)

  defp format(%{kind: kind, source: source, summary: summary, at: at} = event) do
    base =
      [
        IO.ANSI.faint(),
        format_at(at),
        IO.ANSI.reset(),
        " ",
        kind_color(kind),
        String.pad_trailing(Atom.to_string(kind), 22),
        IO.ANSI.reset(),
        " [",
        IO.ANSI.faint(),
        Atom.to_string(source),
        IO.ANSI.reset(),
        "] ",
        summary
      ]
      |> IO.iodata_to_binary()

    case Map.get(event, :detail) do
      nil -> base
      m when m == %{} -> base
      detail -> base <> "\n  " <> inspect(detail, pretty: true, limit: :infinity)
    end
  end

  defp kind_color(:chat_error), do: IO.ANSI.red()
  defp kind_color(:chat_user_message), do: IO.ANSI.cyan()
  defp kind_color(:chat_assistant_reply), do: IO.ANSI.green()
  defp kind_color(:lifecycle), do: IO.ANSI.yellow()
  defp kind_color(:pairing), do: IO.ANSI.magenta()
  defp kind_color(_), do: ""

  defp format_at(%DateTime{} = at), do: Calendar.strftime(at, "%H:%M:%S")
  defp format_at(_), do: "?"

  defp parse_harness_id do
    case System.get_env("HARNESS") do
      nil ->
        Mix.raise("Pass HARNESS=<id>")

      str ->
        case Integer.parse(str) do
          {n, ""} -> n
          _ -> Mix.raise("BRAIN must be an integer (got #{inspect(str)})")
        end
    end
  end
end
