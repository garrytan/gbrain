defmodule Mix.Tasks.Gbrain.Timeline.Backfill do
  @moduledoc """
  Copy `openclaw_messages` into `timeline_events` + `timeline_text_messages`.

  ## Usage

      mix gbrain.timeline.backfill                  # all brains
      mix gbrain.timeline.backfill HARNESS=42       # one brain
      mix gbrain.timeline.backfill DRY_RUN=true     # report only

  Idempotent — re-running skips rows already present (matched on
  `(harness_id, occurred_at, :text_message)`). Wraps
  `GBrain.Timeline.Backfill.run/1`.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Backfill timeline_events from openclaw_messages"

  def run(args) do
    Mix.Task.run("app.start")

    opts = [
      dry_run: parse_bool(arg(args, "DRY_RUN")),
      harness_id: parse_int(arg(args, "HARNESS"))
    ]

    %{migrated: m, skipped: s} = GBrain.Timeline.Backfill.run(opts)

    prefix = if opts[:dry_run], do: "[DRY RUN] ", else: ""
    Mix.shell().info("#{prefix}backfill complete — migrated=#{m} skipped=#{s}")
  end

  defp arg(args, key) do
    args
    |> Enum.find_value(fn a ->
      case String.split(a, "=", parts: 2) do
        [^key, v] -> v
        _ -> nil
      end
    end)
  end

  defp parse_bool(nil), do: false
  defp parse_bool("true"), do: true
  defp parse_bool("1"), do: true
  defp parse_bool(_), do: false

  defp parse_int(nil), do: nil

  defp parse_int(s) do
    case Integer.parse(s) do
      {n, ""} -> n
      _ -> Mix.raise("HARNESS must be an integer; got #{inspect(s)}")
    end
  end
end
