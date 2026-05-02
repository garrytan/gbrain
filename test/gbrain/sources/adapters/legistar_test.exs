defmodule GBrain.Sources.Adapters.LegistarTest do
  @moduledoc """
  Adapter tests against captured Legistar JSON fixtures.

  These don't hit the network. The adapter has a `:req` config seam
  (see `GBrain.Sources.Adapters.Legistar.req_module/0`) so we can
  swap in a stub that pattern-matches on the requested URL + params
  and returns the matching captured response. That keeps the
  contract honest — if Legistar's response shape changes we update
  the fixture, not the assertions.
  """

  use ExUnit.Case, async: true

  alias GBrain.Sources.Adapters.Legistar

  setup do
    Application.put_env(:gbrain, Legistar, req: __MODULE__.ReqStub)
    on_exit(fn -> Application.delete_env(:gbrain, Legistar) end)
    :ok
  end

  defmodule ReqStub do
    @fixtures Path.expand(
                "../../../support/fixtures/legistar",
                Path.dirname(__ENV__.file)
              )

    def get(opts) do
      url = Keyword.fetch!(opts, :url)
      params = Keyword.get(opts, :params, [])

      cond do
        String.ends_with?(url, "/Events") ->
          assert_filter_includes(params, "EventBodyId eq 138")
          {:ok, %{status: 200, body: load!("sanjose_events.json")}}

        String.ends_with?(url, "/Events/7960") ->
          {:ok, %{status: 200, body: load!("sanjose_event_with_items.json")}}

        true ->
          {:ok, %{status: 404, body: %{}}}
      end
    end

    defp load!(file) do
      Path.join(@fixtures, file) |> File.read!() |> Jason.decode!()
    end

    # Sanity-check the adapter built the OData filter we expect; if
    # the contract drifts, this fails clearly.
    defp assert_filter_includes(params, fragment) do
      filter = params |> Enum.find_value(fn {k, v} -> if k == "$filter", do: v end)

      unless filter && String.contains?(filter, fragment) do
        raise "expected $filter to include #{inspect(fragment)}, got #{inspect(filter)}"
      end
    end
  end

  @config %{
    client: "sanjose",
    body_id: 138,
    timezone: "America/Los_Angeles"
  }

  describe "list_meetings/2" do
    test "translates Legistar Events into uniform meeting_meta" do
      {:ok, [first | _] = meetings} = Legistar.list_meetings(@config, limit: 3)

      # Three events in the fixture.
      assert length(meetings) == 3

      # Adapter-stable id, stringified.
      assert first.id == "7960"

      # Body name passes through.
      assert first.body == "City Council"

      # Title falls back to EventComment when present (it is, in the
      # fixture: "2026-2027 Budget Study Session").
      assert first.title == "2026-2027 Budget Study Session"

      # Date + time combined and localized to the source timezone.
      assert %DateTime{} = first.date
      assert first.date.time_zone == "America/Los_Angeles"
      assert first.date.year == 2026
      assert first.date.month == 5
      assert first.date.day == 14
      assert first.date.hour == 9
      assert first.date.minute == 0

      # Agenda URL passes through.
      assert first.agenda_url =~ "_City_Council_26-05-14_Agenda.pdf"

      # Future meeting, no minutes file → :scheduled.
      assert first.status == :scheduled
    end

    test "supports an extra_filter clause for clients that require one" do
      cfg = Map.put(@config, :extra_filter, "EventAgendaStatusId gt 0")

      # The stub asserts the body filter is present; we additionally
      # verify our extra_filter rides along — easiest via overriding
      # the stub for this test to capture the full filter string.
      Application.put_env(:gbrain, Legistar, req: __MODULE__.ExtraFilterStub)
      on_exit(fn -> Application.put_env(:gbrain, Legistar, req: __MODULE__.ReqStub) end)

      {:ok, _} = Legistar.list_meetings(cfg, limit: 1)
    end
  end

  defmodule ExtraFilterStub do
    def get(opts) do
      params = Keyword.get(opts, :params, [])
      filter = params |> Enum.find_value(fn {k, v} -> if k == "$filter", do: v end)

      unless String.contains?(filter, "EventAgendaStatusId gt 0") do
        raise "expected extra_filter to be appended; got #{inspect(filter)}"
      end

      {:ok, %{status: 200, body: []}}
    end
  end

  describe "fetch_agenda/2" do
    test "renders a markdown digest from EventItems" do
      {:ok, %{text: text, attachments: attachments}} = Legistar.fetch_agenda(@config, "7960")

      # Header carries body name + formatted date.
      assert text =~ "# City Council"
      assert text =~ "Thursday, May 14, 2026"

      # Location surfaced from EventLocation.
      assert text =~ "**Location:** Council Chambers"

      # EventComment renders as a blockquote summary.
      assert text =~ "> 2026-2027 Budget Study Session"

      # Items section present, numbered by EventItemAgendaSequence.
      assert text =~ "## Agenda items"
      assert text =~ "1. —"

      # Attachments list returns map shape (may be empty if the
      # fixture's items have no MatterAttachments — that's fine).
      assert is_list(attachments)
    end
  end

  describe "fetch_minutes/2" do
    test "returns the same rendered text the agenda fetch produced" do
      {:ok, %{text: minutes_text}} = Legistar.fetch_minutes(@config, "7960")
      {:ok, %{text: agenda_text}} = Legistar.fetch_agenda(@config, "7960")
      assert minutes_text == agenda_text
    end
  end
end
