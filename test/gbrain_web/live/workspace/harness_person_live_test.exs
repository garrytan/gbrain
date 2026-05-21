defmodule GBrainWeb.Workspace.HarnessPersonLiveTest do
  @moduledoc """
  Coverage for `/workspace/harnesses/:id/people/:slug`.

  Two layers, same shape as `harness_records_live_test.exs`:

    1. Pure-helper unit tests for the public functions
       (`fact_word/1`, `notability_eyebrow/1`, `fmt_date_compact/1`,
       `person_title/1`). They were promoted from `defp` so the LV's
       string-shaping rules can be pinned without a render.
    2. LiveView mount coverage. Authorized happy path stubs the
       gbrain MCP `recall` call via `StubClient.put_gbrain_call/3`;
       the load-error branch leaves the harness without a machine
       so `list_facts/2` hits `{:error, :no_machine}` and the LV
       falls into the error panel.

  The chrome-only branches (anonymous, non-`people-` slug) were
  previously covered by `harness_person_chat_chrome_test.exs`;
  this file keeps tight equivalents so the full surface lives in
  one place.
  """

  use GBrainWeb.ConnCase, async: false

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrainWeb.Workspace.HarnessPersonLive
  alias GBrain.Harnesses.Harness
  alias GBrain.Harnesses.OpenClaw.Credential
  alias GBrain.Harnesses.OpenClaw.Notes.StubClient
  alias GBrain.Machines.Machine
  alias GBrain.Repo

  # ── Unit: fact_word/1 ───────────────────────────────────────────────

  describe "fact_word/1" do
    test "singular for 1" do
      assert HarnessPersonLive.fact_word(1) == "fact"
    end

    test "plural for 0 and for anything > 1" do
      assert HarnessPersonLive.fact_word(0) == "facts"
      assert HarnessPersonLive.fact_word(2) == "facts"
      assert HarnessPersonLive.fact_word(73) == "facts"
    end
  end

  # ── Unit: notability_eyebrow/1 ──────────────────────────────────────

  describe "notability_eyebrow/1" do
    test "joins notability + kind with ` · `" do
      assert HarnessPersonLive.notability_eyebrow(%{
               "notability" => "high",
               "kind" => "event"
             }) == "Central · Event"

      assert HarnessPersonLive.notability_eyebrow(%{
               "notability" => "low",
               "kind" => "commitment"
             }) == "Passing · Commitment"
    end

    test "renders just one part when the other is missing" do
      assert HarnessPersonLive.notability_eyebrow(%{"notability" => "high"}) == "Central"
      assert HarnessPersonLive.notability_eyebrow(%{"kind" => "belief"}) == "Belief"
      assert HarnessPersonLive.notability_eyebrow(%{"kind" => "preference"}) == "Preference"
    end

    test "unknown notability/kind collapse to nil" do
      assert HarnessPersonLive.notability_eyebrow(%{"notability" => "medium"}) == nil
      assert HarnessPersonLive.notability_eyebrow(%{"kind" => "rumour"}) == nil
      assert HarnessPersonLive.notability_eyebrow(%{}) == nil
    end

    test "skips empty/nil fields cleanly" do
      assert HarnessPersonLive.notability_eyebrow(%{"notability" => nil, "kind" => "event"}) ==
               "Event"

      assert HarnessPersonLive.notability_eyebrow(%{"notability" => "high", "kind" => ""}) ==
               "Central"
    end
  end

  # ── Unit: fmt_date_compact/1 ────────────────────────────────────────

  describe "fmt_date_compact/1" do
    test "nil → empty string" do
      assert HarnessPersonLive.fmt_date_compact(nil) == ""
    end

    test "ISO-8601 string is parsed and rendered as human date" do
      assert HarnessPersonLive.fmt_date_compact("2026-05-01T12:00:00Z") == "May 1, 2026"
    end

    test "unparseable string passes through unchanged" do
      assert HarnessPersonLive.fmt_date_compact("not a date") == "not a date"
    end
  end

  # ── Unit: person_title/1 ────────────────────────────────────────────

  describe "person_title/1" do
    test "capitalises each segment of a `people-` slug" do
      assert HarnessPersonLive.person_title("people-matt-mahan") == "Matt Mahan"
      assert HarnessPersonLive.person_title("people-jane-doe") == "Jane Doe"
    end

    test "preserves middle-initial-shaped segments" do
      assert HarnessPersonLive.person_title("people-frank-m-taylor") == "Frank M Taylor"
    end

    test "leaves particles (van/der/von/de/la) lowercase" do
      assert HarnessPersonLive.person_title("people-ludwig-van-beethoven") ==
               "Ludwig van Beethoven"

      assert HarnessPersonLive.person_title("people-otto-von-bismarck") ==
               "Otto von Bismarck"

      assert HarnessPersonLive.person_title("people-charles-de-gaulle") ==
               "Charles de Gaulle"
    end

    test "non-people slug passes through unchanged" do
      assert HarnessPersonLive.person_title("some-tag") == "some-tag"
      assert HarnessPersonLive.person_title("concepts-zoning") == "concepts-zoning"
    end
  end

  # ── Integration helpers ────────────────────────────────────────────

  defp running_machine!(harness) do
    {:ok, machine} =
      %{adapter: :docker, status: :running}
      |> Machine.create_changeset()
      |> Repo.insert()

    {:ok, machine} =
      machine
      |> Machine.external_id_changeset("gbrain-machine-#{machine.id}")
      |> Repo.update()

    {:ok, machine} =
      machine
      |> Machine.endpoint_url_changeset("http://127.0.0.1:#{28_000 + machine.id}")
      |> Repo.update()

    {:ok, _harness} =
      harness
      |> Harness.attach_machine_changeset(machine.id)
      |> Repo.update()

    machine
  end

  defp setup_authorized(conn) do
    user = user_fixture()
    org = org_fixture(creator: user)
    harness = harness_fixture(org)
    machine = running_machine!(harness)

    %{harness_id: harness.id, auth_token: "shared-secret-#{harness.id}"}
    |> Credential.create_changeset()
    |> Repo.insert!()

    conn =
      conn
      |> Phoenix.ConnTest.init_test_session(%{})
      |> Plug.Conn.put_session(:user_id, user.id)

    {conn, Repo.reload!(harness), machine}
  end

  defp signed_in(conn, user) do
    conn
    |> Phoenix.ConnTest.init_test_session(%{})
    |> Plug.Conn.put_session(:user_id, user.id)
  end

  # ── Integration: auth + slug guard ─────────────────────────────────

  describe "auth + slug guard" do
    test "anonymous → redirect", %{conn: conn} do
      org = org_fixture()
      harness = harness_fixture(org)

      assert {:error, {:redirect, %{to: "/"}}} =
               live(conn, ~p"/workspace/harnesses/#{harness.id}/people/people-jane-doe")
    end

    test "non-member → redirect to /workspace", %{conn: conn} do
      user = user_fixture()
      org = org_fixture()
      harness = harness_fixture(org)
      conn = signed_in(conn, user)

      assert {:error, {:redirect, %{to: to}}} =
               live(conn, ~p"/workspace/harnesses/#{harness.id}/people/people-jane-doe")

      assert to =~ "/workspace"
    end

    test "non-people slug → push_navigate to /timeline?entity=<slug>", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      conn = signed_in(conn, user)

      assert {:error, {:live_redirect, %{to: to}}} =
               live(conn, ~p"/workspace/harnesses/#{harness.id}/people/some-tag")

      assert to =~ "/timeline?entity=some-tag"
    end

    test "non-people slug containing special characters is URI-encoded", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      conn = signed_in(conn, user)

      # `concepts-founder-mode` is a perfectly fine slug shape — it
      # just isn't in the people namespace, so the LV punts to the
      # entity-scoped Timeline.
      assert {:error, {:live_redirect, %{to: to}}} =
               live(conn, ~p"/workspace/harnesses/#{harness.id}/people/concepts-founder-mode")

      assert to =~ "/timeline?entity=concepts-founder-mode"
    end
  end

  # ── Integration: load_error branch ─────────────────────────────────

  describe "load_error branch" do
    test "harness with no machine → error panel + empty fact list", %{conn: conn} do
      # No machine attached → `list_facts/2` returns
      # `{:error, :no_machine}` → LoadError.report → load_error assigned.
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      conn = signed_in(conn, user)

      {:ok, _view, html} =
        live(conn, ~p"/workspace/harnesses/#{harness.id}/people/people-jane-doe")

      # The user-safe fallback (or "warming up" copy if the harness
      # was just created). Both render through the error panel.
      assert html =~ "Couldn&#39;t reach this brain" or html =~ "warming up"

      # Even with no facts, the header still renders with the name and
      # a plural-zero copy.
      assert html =~ "Jane Doe"
      assert html =~ "0 facts on record"
    end
  end

  # ── Integration: happy path ────────────────────────────────────────

  describe "people slug + successful load" do
    test "empty fact list → empty-state copy + name-aware headline", %{conn: conn} do
      {conn, harness, machine} = setup_authorized(conn)
      StubClient.put_gbrain_call(machine.id, "recall", %{"facts" => []})

      {:ok, _view, html} =
        live(conn, ~p"/workspace/harnesses/#{harness.id}/people/people-jane-doe")

      # Header still renders the name + plural-zero counter.
      assert html =~ "Jane Doe"
      assert html =~ "0 facts on record"
      # Empty-state copy from the `defp empty_state/1` component.
      assert html =~ "Nothing on record for Jane Doe yet"
      # And no load_error panel should be present.
      refute html =~ "Couldn&#39;t reach this brain"
    end

    test "populated fact list → chronological feed + per-fact eyebrow", %{conn: conn} do
      {conn, harness, machine} = setup_authorized(conn)

      StubClient.put_gbrain_call(machine.id, "recall", %{
        "facts" => [
          %{
            "fact" => "Announced re-election bid at City Hall.",
            "valid_from" => "2026-05-01T18:00:00Z",
            "notability" => "high",
            "kind" => "event",
            "source_session" => "sess-abcdef1234567890"
          },
          %{
            "fact" => "Has previously argued against rent control.",
            "valid_from" => "2025-11-12T15:30:00Z",
            "notability" => "low",
            "kind" => "belief"
          }
        ]
      })

      {:ok, _view, html} =
        live(conn, ~p"/workspace/harnesses/#{harness.id}/people/people-matt-mahan")

      # Name rendered, count pluralised correctly.
      assert html =~ "Matt Mahan"
      assert html =~ "2 facts on record"

      # Both fact bodies render.
      assert html =~ "Announced re-election bid at City Hall."
      assert html =~ "Has previously argued against rent control."

      # Per-fact eyebrows.
      assert html =~ "Central · Event"
      assert html =~ "Passing · Belief"

      # Compact dates rendered through fmt_date_compact/1.
      assert html =~ "May 1, 2026"
      assert html =~ "Nov 12, 2025"

      # Source-session disclosure (truncated to first 8 chars).
      assert html =~ "ingest sess-abc"

      # Section header for the feed.
      assert html =~ "Everything on record"

      # Quiet pivot link to the timeline view.
      assert html =~ "See Matt Mahan on the timeline"

      # And we hit the docs link.
      assert html =~ "How a brain is organized"
    end

    test "fact_count == 1 uses the singular noun", %{conn: conn} do
      {conn, harness, machine} = setup_authorized(conn)

      StubClient.put_gbrain_call(machine.id, "recall", %{
        "facts" => [
          %{
            "fact" => "Only fact on record.",
            "valid_from" => "2026-04-10T09:00:00Z"
          }
        ]
      })

      {:ok, _view, html} =
        live(conn, ~p"/workspace/harnesses/#{harness.id}/people/people-solo-person")

      assert html =~ "1 fact on record"
      # No eyebrow when neither notability nor kind is present.
      refute html =~ "Central"
      refute html =~ "Passing"
    end

    test "page title combines person name and harness name", %{conn: conn} do
      {conn, harness, machine} = setup_authorized(conn)
      StubClient.put_gbrain_call(machine.id, "recall", %{"facts" => []})

      {:ok, view, _html} =
        live(conn, ~p"/workspace/harnesses/#{harness.id}/people/people-jane-doe")

      # page_title is in the LV's socket assigns; LiveView renders it
      # into the document title via :page_title in the layout.
      title = page_title(view)
      assert title =~ "Jane Doe"
      assert title =~ harness.name
    end

    test "calls gbrain `recall` with the slug as entity_slug + limit 500", %{conn: conn} do
      {conn, harness, machine} = setup_authorized(conn)
      StubClient.put_gbrain_call(machine.id, "recall", %{"facts" => []})

      {:ok, _view, _html} =
        live(conn, ~p"/workspace/harnesses/#{harness.id}/people/people-jane-doe")

      # Assert the LV sent the right MCP args. `entity_slug` matches
      # the URL slug; `limit` matches @default_limit; `order` is :newest.
      # Keys are stringified by `Harnesses.stringify_keys/1` before the
      # JSON-post; the values stay as-is (the JSON encoder takes them
      # over the wire).
      assert Enum.any?(StubClient.gbrain_calls(machine.id), fn
               {"recall", args} when is_map(args) ->
                 args["entity_slug"] == "people-jane-doe" and
                   args["limit"] == 500 and
                   args["order"] == :newest

               _ ->
                 false
             end)
    end
  end
end
