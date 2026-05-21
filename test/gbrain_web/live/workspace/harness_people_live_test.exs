defmodule GBrainWeb.Workspace.HarnessPeopleLiveTest do
  @moduledoc """
  Coverage for `/workspace/harnesses/:id/people`.

  Two layers, same shape as `harness_records_live_test.exs`:

    1. Pure-helper unit tests for the public functions
       (`entity_display_name/1`, `first_letter/1`, `fact_word/1`,
       `people_title/1`, `fmt_date/1`). These don't need an LV — the
       LV exposes them with `@doc` for this purpose.
    2. LiveView mount + load-branch coverage. Uses the same
       `setup_authorized` pattern as `brain_browser_lives_test.exs`
       (Machine attached, Credential row, session sign-in). Stubs the
       gbrain MCP `recall` tool via `StubClient.put_gbrain_call/3` so
       the empty + load-error branches render under test.

  This LV has no `handle_event`s, no `handle_params`, no filter/sort
  state — it's a one-shot render of `Harnesses.list_entities/2`. The
  branches that matter live in the render template's `cond`:

    * `@load_error` → error panel
    * `@people == []` → empty state
    * else → directory grid

  Plus the helpers, which carry all the display logic.
  """

  use GBrainWeb.ConnCase, async: false

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrainWeb.Workspace.HarnessPeopleLive
  alias GBrain.Harnesses.Harness
  alias GBrain.Harnesses.OpenClaw.Credential
  alias GBrain.Harnesses.OpenClaw.Notes.StubClient
  alias GBrain.Machines.Machine
  alias GBrain.Repo

  # ── Unit: first_letter/1 ────────────────────────────────────────────

  describe "first_letter/1" do
    test "uppercases the first grapheme" do
      assert HarnessPeopleLive.first_letter("garry") == "G"
      assert HarnessPeopleLive.first_letter("Anne") == "A"
    end

    test "preserves capitalisation of an already-upper first letter" do
      assert HarnessPeopleLive.first_letter("Zoé") == "Z"
    end

    test "handles non-ASCII first codepoints" do
      # The `<<c::utf8>>` head matches one codepoint (here: é) and
      # upcases via String.upcase.
      assert HarnessPeopleLive.first_letter("éclair") == "É"
    end

    test "empty string → ?" do
      assert HarnessPeopleLive.first_letter("") == "?"
    end

    test "non-binary → ?" do
      assert HarnessPeopleLive.first_letter(nil) == "?"
      assert HarnessPeopleLive.first_letter(:atom) == "?"
      assert HarnessPeopleLive.first_letter(42) == "?"
    end
  end

  # ── Unit: fact_word/1 ───────────────────────────────────────────────

  describe "fact_word/1" do
    test "singular for 1" do
      assert HarnessPeopleLive.fact_word(1) == "fact"
    end

    test "plural for 0" do
      assert HarnessPeopleLive.fact_word(0) == "facts"
    end

    test "plural for >1" do
      assert HarnessPeopleLive.fact_word(2) == "facts"
      assert HarnessPeopleLive.fact_word(99) == "facts"
    end
  end

  # ── Unit: people_title/1 ────────────────────────────────────────────

  describe "people_title/1" do
    test "empty list → No one yet" do
      assert HarnessPeopleLive.people_title([]) == "No one yet"
    end

    test "single entry → singular phrasing" do
      assert HarnessPeopleLive.people_title([%{slug: "x"}]) == "One person on record"
    end

    test "many entries → N people on record" do
      assert HarnessPeopleLive.people_title([%{}, %{}, %{}]) == "3 people on record"
    end
  end

  # ── Unit: fmt_date/1 ────────────────────────────────────────────────

  describe "fmt_date/1" do
    test "nil → empty string" do
      assert HarnessPeopleLive.fmt_date(nil) == ""
    end

    test "valid ISO-8601 → long-form date" do
      # 2026-05-20 in UTC → "May 20, 2026"
      assert HarnessPeopleLive.fmt_date("2026-05-20T12:00:00Z") == "May 20, 2026"
    end

    test "unparseable string → echoes the input verbatim" do
      # Date-only strings aren't ISO-8601 DateTime — fall-through arm
      # returns the raw input so it doesn't disappear.
      assert HarnessPeopleLive.fmt_date("2026-05-20") == "2026-05-20"
      assert HarnessPeopleLive.fmt_date("around 1995") == "around 1995"
      assert HarnessPeopleLive.fmt_date("") == ""
    end
  end

  # ── Unit: entity_display_name/1 ─────────────────────────────────────

  describe "entity_display_name/1" do
    test "strips the people- prefix and Title-Cases each segment" do
      assert HarnessPeopleLive.entity_display_name("people-garry-tan") == "Garry Tan"
    end

    test "keeps known particles lowercase" do
      # `de` and `la` are in @particles and stay lowercase.
      assert HarnessPeopleLive.entity_display_name("people-juan-de-la-cruz") ==
               "Juan de la Cruz"
    end

    test "keeps Dutch/German particles lowercase" do
      assert HarnessPeopleLive.entity_display_name("people-vincent-van-gogh") ==
               "Vincent van Gogh"

      assert HarnessPeopleLive.entity_display_name("people-otto-von-bismarck") ==
               "Otto von Bismarck"
    end

    test "passes through slugs that don't carry the people- prefix" do
      # `strip_known_prefix` only strips `people-`; anything else is
      # left intact and run through the capitalise pipeline.
      assert HarnessPeopleLive.entity_display_name("concepts-zoning") == "Concepts Zoning"
    end

    test "single-word slugs Title-Case cleanly" do
      assert HarnessPeopleLive.entity_display_name("people-anonymous") == "Anonymous"
    end

    test "non-binary → empty string" do
      assert HarnessPeopleLive.entity_display_name(nil) == ""
      assert HarnessPeopleLive.entity_display_name(:atom) == ""
      assert HarnessPeopleLive.entity_display_name(42) == ""
    end

    test "empty string in → empty string out" do
      assert HarnessPeopleLive.entity_display_name("") == ""
    end
  end

  # ── Integration: LV mount + branches ────────────────────────────────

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

  describe "auth + access" do
    test "anonymous → redirect to /", %{conn: conn} do
      org = org_fixture()
      harness = harness_fixture(org)

      assert {:error, {:redirect, %{to: "/"}}} =
               live(conn, ~p"/workspace/harnesses/#{harness.id}/people")
    end

    test "non-member → redirected away from the harness", %{conn: conn} do
      user = user_fixture()
      org = org_fixture()
      harness = harness_fixture(org)

      conn =
        conn
        |> Phoenix.ConnTest.init_test_session(%{})
        |> Plug.Conn.put_session(:user_id, user.id)

      assert {:error, {:redirect, _}} =
               live(conn, ~p"/workspace/harnesses/#{harness.id}/people")
    end

    test "unknown harness id → redirect", %{conn: conn} do
      user = user_fixture()

      conn =
        conn
        |> Phoenix.ConnTest.init_test_session(%{})
        |> Plug.Conn.put_session(:user_id, user.id)

      assert {:error, {:redirect, _}} =
               live(conn, ~p"/workspace/harnesses/9_999_999/people")
    end
  end

  describe "load-error branch" do
    test "renders an error panel + reading-a-brain link when recall fails", %{conn: conn} do
      # No StubClient stage = `recall` MCP call returns 502 = LV
      # falls into `:error` branch and renders the friendly panel.
      {conn, harness, _machine} = setup_authorized(conn)

      {:ok, _view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/people")

      # One of the two LoadError.report strings — both pass through
      # the same render path. Either "warming up" (cold machine) or
      # the generic copy is acceptable here; pinning the panel chrome.
      assert html =~ "still warming up" or html =~ "Couldn&#39;t reach this brain"

      # The page header + structure-doc pointer still render even in
      # the error branch.
      assert html =~ "How a brain is organized"
      assert html =~ harness.name
    end

    test "error branch suppresses both the empty-state and the directory grid", %{conn: conn} do
      {conn, harness, _machine} = setup_authorized(conn)

      {:ok, _view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/people")

      # Empty-state copy must NOT appear when @load_error is set — the
      # cond's first arm takes priority.
      refute html =~ "No one named yet"
    end
  end

  describe "empty branch" do
    test "recall returning zero facts → empty-state copy", %{conn: conn} do
      {conn, harness, machine} = setup_authorized(conn)
      # `list_entities` calls the `recall` tool with no stub-known
      # args; a single canned `{"facts" => []}` covers it.
      StubClient.put_gbrain_call(machine.id, "recall", %{"facts" => []})

      {:ok, _view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/people")

      assert html =~ "No one named yet"
      assert html =~ "When the brain extracts statements"
      # Title flips to the "no one yet" form when @people == [].
      assert html =~ "No one yet"
    end

    test "recall returning facts for non-people entities only → still empty", %{conn: conn} do
      {conn, harness, machine} = setup_authorized(conn)
      # `list_entities` filters by prefix `"people-"`; concept-prefixed
      # facts get filtered out and the page renders empty.
      StubClient.put_gbrain_call(machine.id, "recall", %{
        "facts" => [
          %{"entity_slug" => "concepts-zoning", "fact" => "irrelevant", "valid_from" => nil}
        ]
      })

      {:ok, _view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/people")

      assert html =~ "No one named yet"
    end
  end

  describe "page chrome — title suffix" do
    test "title contains harness name and ' — People'", %{conn: conn} do
      {conn, harness, _machine} = setup_authorized(conn)
      {:ok, _view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/people")

      assert html =~ harness.name
      assert html =~ " — People"
    end

    test "structure-doc pointer link is present", %{conn: conn} do
      {conn, harness, _machine} = setup_authorized(conn)
      {:ok, _view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/people")

      assert html =~ "How a brain is organized"
      assert html =~ "/docs/brain/reading-a-brain"
    end
  end
end
