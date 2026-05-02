defmodule Mix.Tasks.Gbrain.Sources.Fetch do
  @moduledoc """
  Smoke-test a source by listing its upcoming meetings and dumping
  the agenda for the next one.

      mix gbrain.sources.fetch SOURCE=san-jose-city-council

  Optional:

      mix gbrain.sources.fetch SOURCE=san-jose-city-council LIMIT=10
      mix gbrain.sources.fetch SOURCE=san-jose-city-council MEETING=7960

  When `MEETING` is supplied, skip the listing and print just that
  meeting's agenda (used to debug a specific event the worker
  flagged).

  Hits the live portal — used to verify an adapter against real data
  during development, not for production runs. The catalog is loaded
  at compile-time, so a freshly-PRed source folder needs `mix compile`
  before this task sees it.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Smoke-test a source — list upcoming meetings + dump next agenda"

  @impl Mix.Task
  def run(_args) do
    Mix.Task.run("app.start")

    id = System.get_env("SOURCE") || Mix.raise("SOURCE=<source-id> is required")
    source = GBrain.Sources.get(id) || Mix.raise("No source with id #{id}")

    Mix.shell().info(IO.ANSI.format([:bright, "Source: ", :reset, source.id]))
    Mix.shell().info("  jurisdiction: #{source.jurisdiction}")
    Mix.shell().info("  body:         #{source.body}")
    Mix.shell().info("  adapter:      #{source.adapter}")
    Mix.shell().info("  portal:       #{source.portal_url || "n/a"}")
    Mix.shell().info("")

    case System.get_env("MEETING") do
      nil ->
        list_and_show(source)

      meeting_id ->
        show_agenda(source, meeting_id)
    end
  end

  defp list_and_show(source) do
    limit = (System.get_env("LIMIT") || "5") |> String.to_integer()

    case GBrain.Sources.list_meetings(source, limit: limit) do
      {:ok, []} ->
        Mix.shell().info("(no meetings in the default ±90-day window)")

      {:ok, meetings} ->
        Mix.shell().info(IO.ANSI.format([:bright, "Upcoming meetings", :reset]))

        for m <- meetings do
          date = Calendar.strftime(m.date, "%a %b %-d %Y %-I:%M %p %Z")
          Mix.shell().info("  #{m.id}  #{date}  — #{m.title}  [#{m.status}]")
        end

        first = hd(meetings)
        Mix.shell().info("")
        show_agenda(source, first.id)

      {:error, reason} ->
        Mix.shell().error("list_meetings failed: #{inspect(reason)}")
    end
  end

  defp show_agenda(source, meeting_id) do
    Mix.shell().info(IO.ANSI.format([:bright, "Agenda for #{meeting_id}", :reset]))

    case GBrain.Sources.fetch_agenda(source, meeting_id) do
      {:ok, %{text: text, attachments: atts}} ->
        Mix.shell().info(text)
        Mix.shell().info("")
        Mix.shell().info("Attachments: #{length(atts)}")

      {:error, reason} ->
        Mix.shell().error("fetch_agenda failed: #{inspect(reason)}")
    end
  end
end
