defmodule GBrain.Sources.Adapters.Legistar do
  @moduledoc """
  Adapter for Granicus' [Legistar Web API](https://webapi.legistar.com/Help)
  — the JSON API behind every `<client>.legistar.com` portal.

  Used by ~hundreds of US municipalities + counties. We've validated
  against `sanjose` (City Council, BodyId 138). SF (`sfgov`) has a
  server-side public-API restriction we work around separately —
  see `docs/plans/civic-sources.md` ("SF Legistar API workaround").

  ## `adapter_config`

      adapter: legistar
      adapter_config:
        client: "sanjose"             # subdomain — webapi.legistar.com/v1/<client>/
        body_id: 138                  # BodyId from /Bodies — names a meeting body
        timezone: "America/Los_Angeles" # used to localize EventDate + EventTime
        # optional: extra OData filter clause appended to list_meetings,
        # used to satisfy clients that require a status filter
        # extra_filter: "EventAgendaStatusId gt 0"

  ## Translation

  Legistar fields → our `meeting_meta`:

  | meeting_meta    | Legistar source field                                |
  |-----------------|------------------------------------------------------|
  | `:id`           | `EventId` (as string)                                |
  | `:date`         | `EventDate` + `EventTime` localized to `timezone`    |
  | `:body`         | `EventBodyName`                                      |
  | `:title`        | `EventComment` (falls back to `EventBodyName`)       |
  | `:agenda_url`   | `EventAgendaFile`                                    |
  | `:minutes_url`  | `EventMinutesFile`                                   |
  | `:status`       | derived from date + agenda/minutes presence          |

  `fetch_agenda` builds a markdown digest from `EventItems` (the
  structured agenda items returned by `/Events/{id}?EventItems=1`)
  rather than parsing the PDF. The structured form is stabler and
  already tagged with item titles, mover/seconder, attachments,
  matter file numbers — everything the summarization layer wants.
  """

  @behaviour GBrain.Sources.Adapter

  @base_url "https://webapi.legistar.com/v1"

  @impl true
  def list_meetings(config, opts \\ []) do
    since = opts[:since] || DateTime.add(DateTime.utc_now(), -90 * 86_400, :second)
    until_dt = opts[:until] || DateTime.add(DateTime.utc_now(), 90 * 86_400, :second)
    limit = opts[:limit] || 100

    filter =
      [
        "EventBodyId eq #{require_int!(config, :body_id)}",
        "EventDate ge datetime'#{Date.to_iso8601(DateTime.to_date(since))}'",
        "EventDate lt datetime'#{Date.to_iso8601(DateTime.to_date(until_dt))}'",
        config[:extra_filter]
      ]
      |> Enum.reject(&is_nil/1)
      |> Enum.join(" and ")

    params = [
      {"$filter", filter},
      {"$top", to_string(limit)},
      {"$orderby", "EventDate desc"}
    ]

    case get_json(config, "/Events", params) do
      {:ok, events} when is_list(events) ->
        {:ok, Enum.map(events, &to_meeting_meta(&1, config))}

      {:ok, other} ->
        {:error, {:unexpected_response, other}}

      {:error, _} = err ->
        err
    end
  end

  @impl true
  def fetch_agenda(config, meeting_id) do
    path = "/Events/#{meeting_id}"

    case get_json(config, path, [{"EventItems", "1"}]) do
      {:ok, %{"EventItems" => items} = event} ->
        {:ok,
         %{
           text: render_agenda(event, items),
           attachments: collect_attachments(items)
         }}

      {:ok, other} ->
        {:error, {:unexpected_response, other}}

      {:error, _} = err ->
        err
    end
  end

  @impl true
  def fetch_minutes(config, meeting_id) do
    # Legistar's minutes are functionally the same shape as the
    # agenda — same EventItems, with action/vote fields populated
    # post-meeting. Fetch + render the same way; rely on the caller
    # to gate on `meeting.status == :concluded`.
    fetch_agenda(config, meeting_id)
    |> case do
      {:ok, %{text: text}} -> {:ok, %{text: text}}
      err -> err
    end
  end

  # ── Translation helpers ───────────────────────────────────────────

  defp to_meeting_meta(event, config) do
    %{
      id: to_string(Map.fetch!(event, "EventId")),
      date: parse_event_datetime(event, config),
      body: Map.get(event, "EventBodyName", ""),
      title: Map.get(event, "EventComment") || Map.get(event, "EventBodyName", ""),
      agenda_url: Map.get(event, "EventAgendaFile"),
      minutes_url: Map.get(event, "EventMinutesFile"),
      status: derive_status(event)
    }
  end

  # Legistar returns naive datetimes in `EventDate` (the day, time
  # zeroed) plus a separate `EventTime` string ("9:00 AM"). Combine
  # and localize to the source's timezone so consumers don't have to
  # second-guess UTC offsets.
  defp parse_event_datetime(event, config) do
    {:ok, naive} = NaiveDateTime.from_iso8601(Map.fetch!(event, "EventDate"))

    naive_with_time =
      case parse_event_time(Map.get(event, "EventTime")) do
        {:ok, %Time{} = t} -> NaiveDateTime.new!(NaiveDateTime.to_date(naive), t)
        :error -> naive
      end

    tz = config[:timezone] || "Etc/UTC"

    case DateTime.from_naive(naive_with_time, tz) do
      {:ok, dt} -> dt
      # Fall back to UTC if the timezone isn't loadable (e.g. test env
      # without the tzdata DB). Better than crashing on a bad tz config
      # in production data.
      _ -> DateTime.from_naive!(naive_with_time, "Etc/UTC")
    end
  end

  defp parse_event_time(nil), do: :error
  defp parse_event_time(""), do: :error

  defp parse_event_time(string) when is_binary(string) do
    # Legistar formats: "9:00 AM", "10:30 AM", "1:15 PM". 12h with am/pm.
    case Regex.run(~r/^(\d{1,2}):(\d{2})\s*([AaPp][Mm])$/, String.trim(string)) do
      [_, hh, mm, ampm] ->
        hour = String.to_integer(hh)
        minute = String.to_integer(mm)

        hour24 =
          case String.upcase(ampm) do
            "AM" -> if hour == 12, do: 0, else: hour
            "PM" -> if hour == 12, do: 12, else: hour + 12
          end

        Time.new(hour24, minute, 0)

      _ ->
        :error
    end
  end

  defp derive_status(event) do
    now = DateTime.utc_now()
    {:ok, naive} = NaiveDateTime.from_iso8601(Map.fetch!(event, "EventDate"))
    {:ok, event_dt} = DateTime.from_naive(naive, "Etc/UTC")

    cond do
      Map.get(event, "EventMinutesFile") not in [nil, ""] ->
        :concluded

      DateTime.compare(event_dt, now) == :lt ->
        :concluded

      true ->
        :scheduled
    end
  end

  # Build a markdown agenda document from the structured EventItems.
  # Stabler than parsing PDFs and already tagged with item titles,
  # mover/seconder, matter file numbers, attachments. The downstream
  # summarization layer reads this.
  defp render_agenda(event, items) do
    header = """
    # #{Map.get(event, "EventBodyName", "Meeting")} — #{format_date(event)}

    **Location:** #{Map.get(event, "EventLocation") || "n/a"}
    **Status:** #{Map.get(event, "EventAgendaStatusName") || "n/a"}
    """

    summary =
      case Map.get(event, "EventComment") do
        nil -> ""
        "" -> ""
        comment -> "\n> #{comment}\n"
      end

    body =
      items
      |> Enum.sort_by(&Map.get(&1, "EventItemAgendaSequence", 0))
      |> Enum.map(&render_item/1)
      |> Enum.join("\n\n")

    Enum.join([header, summary, "\n## Agenda items\n\n", body], "")
  end

  defp render_item(item) do
    title = Map.get(item, "EventItemTitle") || "(untitled)"
    matter_file = Map.get(item, "EventItemMatterFile")
    matter_name = Map.get(item, "EventItemMatterName")
    seq = Map.get(item, "EventItemAgendaSequence")

    head =
      [seq && "#{seq}.", matter_file, "—", title]
      |> Enum.reject(&is_nil/1)
      |> Enum.join(" ")

    matter_line =
      if matter_name && matter_name != title do
        "    - #{matter_name}"
      end

    [head, matter_line] |> Enum.reject(&is_nil/1) |> Enum.join("\n")
  end

  defp format_date(event) do
    {:ok, naive} = NaiveDateTime.from_iso8601(Map.fetch!(event, "EventDate"))
    Calendar.strftime(naive, "%A, %B %-d, %Y")
  end

  defp collect_attachments(items) do
    items
    |> Enum.flat_map(fn item ->
      Map.get(item, "EventItemMatterAttachments", []) || []
    end)
    |> Enum.map(fn att ->
      %{
        name: Map.get(att, "MatterAttachmentName") || "attachment",
        url: Map.get(att, "MatterAttachmentHyperlink"),
        content: nil
      }
    end)
    |> Enum.reject(&(&1.url in [nil, ""]))
  end

  # ── HTTP ──────────────────────────────────────────────────────────

  defp get_json(config, path, params) do
    client = require_string!(config, :client)
    url = "#{base_url()}/#{client}#{path}"

    req_opts = [
      url: url,
      params: params,
      receive_timeout: 30_000
    ]

    case req_module().get(req_opts) do
      {:ok, %{status: 200, body: body}} when is_list(body) or is_map(body) ->
        {:ok, body}

      {:ok, %{status: status, body: body}} ->
        {:error, {:http_error, status, body}}

      {:error, reason} ->
        {:error, {:transport, reason}}
    end
  end

  defp base_url do
    Application.get_env(:gbrain, __MODULE__, [])[:base_url] || @base_url
  end

  # Test seam: tests can pass a Req.Test stub; default is the real Req.
  defp req_module do
    Application.get_env(:gbrain, __MODULE__, [])[:req] || Req
  end

  defp require_string!(config, key) do
    case Map.get(config, key) do
      v when is_binary(v) and v != "" ->
        v

      other ->
        raise "legistar adapter_config.#{key}: expected non-empty string, got #{inspect(other)}"
    end
  end

  defp require_int!(config, key) do
    case Map.get(config, key) do
      v when is_integer(v) -> v
      other -> raise "legistar adapter_config.#{key}: expected integer, got #{inspect(other)}"
    end
  end
end
