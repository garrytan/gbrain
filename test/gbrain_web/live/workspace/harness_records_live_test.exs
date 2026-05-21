defmodule GBrainWeb.Workspace.HarnessRecordsLiveTest do
  @moduledoc """
  Coverage for `/workspace/harnesses/:id/records[/*slug]`.

  Two layers:

    1. Pure-helper unit tests for the public functions
       (`group_by_directory/1`, `normalize_backlink/1`,
       `extract_wiki_links/1`, `format_relative_time/1,2`). These don't
       need an LV at all — the LV exposes them with `@doc` for this
       purpose.
    2. LiveView mount + handle_params + handle_event coverage. Uses the
       same setup_authorized pattern as `brain_browser_lives_test.exs`
       (Machine attached, Credential row, session sign-in). Stubs the
       gbrain MCP via `StubClient.put_gbrain_call/3` so the index can
       render the success branch.
  """

  use GBrainWeb.ConnCase, async: false

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrainWeb.Workspace.HarnessRecordsLive
  alias GBrain.Harnesses.Harness
  alias GBrain.Harnesses.OpenClaw.Credential
  alias GBrain.Harnesses.OpenClaw.Notes.StubClient
  alias GBrain.Machines.Machine
  alias GBrain.Repo

  # ── Unit: group_by_directory/1 ──────────────────────────────────────

  describe "group_by_directory/1" do
    test "groups flat top-level pages under (root) label `Top-level`" do
      pages = [
        %{slug: "welcome", title: "Welcome", type: "note", updated_at: nil},
        %{slug: "scratch", title: "Scratch", type: "note", updated_at: nil}
      ]

      assert [%{dir: "(root)", label: "Top-level", count: 2, pages: items}] =
               HarnessRecordsLive.group_by_directory(pages)

      assert Enum.map(items, & &1.title) == ["Scratch", "Welcome"]
    end

    test "groups by directory prefix and humanises the label" do
      pages = [
        %{slug: "people/garry-tan", title: "Garry Tan", type: "person", updated_at: nil},
        %{slug: "people/jamie", title: "Jamie", type: "person", updated_at: nil},
        %{slug: "concepts/zoning", title: "Zoning", type: "concept", updated_at: nil}
      ]

      groups = HarnessRecordsLive.group_by_directory(pages)

      assert Enum.map(groups, & &1.dir) == ["concepts", "people"]
      assert Enum.find(groups, &(&1.dir == "people")).label == "People"
      assert Enum.find(groups, &(&1.dir == "concepts")).count == 1
    end

    test "two-level directories collapse into chevron-separated label" do
      pages = [
        %{
          slug: "media/articles/intro",
          title: "Intro",
          type: "note",
          updated_at: nil
        }
      ]

      [group] = HarnessRecordsLive.group_by_directory(pages)
      assert group.dir == "media/articles"
      # chevron separator (›) joins humanised segments.
      assert group.label == "Media › Articles"
    end

    test "root group sorts after named directories" do
      pages = [
        %{slug: "welcome", title: "Welcome", type: "note", updated_at: nil},
        %{slug: "people/garry", title: "Garry", type: "person", updated_at: nil}
      ]

      dirs = HarnessRecordsLive.group_by_directory(pages) |> Enum.map(& &1.dir)
      assert dirs == ["people", "(root)"]
    end

    test "humanises snake-case and kebab-case segments" do
      pages = [
        %{slug: "case_studies/foo", title: "Foo", type: "note", updated_at: nil},
        %{slug: "town-planning/bar", title: "Bar", type: "note", updated_at: nil}
      ]

      labels = HarnessRecordsLive.group_by_directory(pages) |> Enum.map(& &1.label)
      assert "Case Studies" in labels
      assert "Town Planning" in labels
    end
  end

  # ── Unit: normalize_backlink/1 ──────────────────────────────────────

  describe "normalize_backlink/1" do
    test "passes through canonical {slug, title, excerpt}" do
      input = %{"slug" => "people/garry", "title" => "Garry", "excerpt" => "Founder"}

      assert HarnessRecordsLive.normalize_backlink(input) ==
               %{slug: "people/garry", title: "Garry", excerpt: "Founder"}
    end

    test "accepts `path` as a legacy alias for slug" do
      input = %{"path" => "people/jamie", "title" => "Jamie"}

      assert %{slug: "people/jamie", title: "Jamie", excerpt: ""} =
               HarnessRecordsLive.normalize_backlink(input)
    end

    test "accepts `snippet` as an alias for excerpt" do
      input = %{"slug" => "x", "title" => "x", "snippet" => "snip"}
      assert %{excerpt: "snip"} = HarnessRecordsLive.normalize_backlink(input)
    end

    test "falls back to slug when title is missing" do
      input = %{"slug" => "people/garry"}

      assert %{slug: "people/garry", title: "people/garry", excerpt: ""} =
               HarnessRecordsLive.normalize_backlink(input)
    end

    test "non-map input becomes a stub map with empty strings" do
      assert HarnessRecordsLive.normalize_backlink("garbage") ==
               %{slug: "", title: "", excerpt: ""}

      assert HarnessRecordsLive.normalize_backlink(nil) ==
               %{slug: "", title: "", excerpt: ""}
    end
  end

  # ── Unit: extract_wiki_links/1 ──────────────────────────────────────

  describe "extract_wiki_links/1" do
    test "pulls bare [[slug]] targets out of markdown" do
      body = "See [[people/garry]] and [[concepts/founder-mode]]."

      assert HarnessRecordsLive.extract_wiki_links(body) ==
               ["people/garry", "concepts/founder-mode"]
    end

    test "strips display-text suffix after `|`" do
      body = "Refer to [[people/jamie|Jamie Tan]]"
      assert HarnessRecordsLive.extract_wiki_links(body) == ["people/jamie"]
    end

    test "ignores empty link targets" do
      body = "[[]] and [[ok]]"
      assert HarnessRecordsLive.extract_wiki_links(body) == ["ok"]
    end

    test "returns empty list on no matches" do
      assert HarnessRecordsLive.extract_wiki_links("no links here") == []
    end

    test "non-binary input returns []" do
      assert HarnessRecordsLive.extract_wiki_links(nil) == []
      assert HarnessRecordsLive.extract_wiki_links(:atom) == []
      assert HarnessRecordsLive.extract_wiki_links(42) == []
    end
  end

  # ── Unit: format_relative_time ──────────────────────────────────────

  describe "format_relative_time/1" do
    test "nil → empty string" do
      assert HarnessRecordsLive.format_relative_time(nil) == ""
    end

    test "unparseable string → empty string" do
      assert HarnessRecordsLive.format_relative_time("not a date") == ""
    end

    test "non-string, non-DateTime → empty string" do
      assert HarnessRecordsLive.format_relative_time(:foo) == ""
      assert HarnessRecordsLive.format_relative_time(123) == ""
    end

    test "ISO-8601 string is parsed and rendered" do
      iso = DateTime.utc_now() |> DateTime.add(-30, :second) |> DateTime.to_iso8601()
      assert HarnessRecordsLive.format_relative_time(iso) == "just now"
    end

    test "DateTime delegates to the 2-arity form" do
      dt = DateTime.utc_now() |> DateTime.add(-30, :second)
      # Just-now bucket (<60s).
      assert HarnessRecordsLive.format_relative_time(dt) == "just now"
    end
  end

  describe "format_relative_time/2 bucket boundaries" do
    setup do
      %{now: ~U[2026-05-20 12:00:00Z]}
    end

    test "<60s → 'just now'", %{now: now} do
      assert HarnessRecordsLive.format_relative_time(
               DateTime.add(now, -30, :second),
               now
             ) == "just now"
    end

    test "<1h → minutes", %{now: now} do
      assert HarnessRecordsLive.format_relative_time(
               DateTime.add(now, -5 * 60, :second),
               now
             ) == "5m ago"
    end

    test "<24h → hours", %{now: now} do
      assert HarnessRecordsLive.format_relative_time(
               DateTime.add(now, -3 * 3600, :second),
               now
             ) == "3h ago"
    end

    test "<7d → days", %{now: now} do
      assert HarnessRecordsLive.format_relative_time(
               DateTime.add(now, -2 * 86_400, :second),
               now
             ) == "2d ago"
    end

    test "≥7d → ISO date", %{now: now} do
      old = DateTime.add(now, -30 * 86_400, :second)

      assert HarnessRecordsLive.format_relative_time(old, now) ==
               Calendar.strftime(old, "%Y-%m-%d")
    end
  end

  # ── Integration: LV mount + handle_params + handle_event ────────────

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
               live(conn, ~p"/workspace/harnesses/#{harness.id}/records")
    end

    test "non-member → redirected to /workspace", %{conn: conn} do
      user = user_fixture()
      org = org_fixture()
      harness = harness_fixture(org)

      conn =
        conn
        |> Phoenix.ConnTest.init_test_session(%{})
        |> Plug.Conn.put_session(:user_id, user.id)

      assert {:error, {:redirect, _}} =
               live(conn, ~p"/workspace/harnesses/#{harness.id}/records")
    end

    test "missing harness id → redirect", %{conn: conn} do
      user = user_fixture()

      conn =
        conn
        |> Phoenix.ConnTest.init_test_session(%{})
        |> Plug.Conn.put_session(:user_id, user.id)

      assert {:error, {:redirect, _}} =
               live(conn, ~p"/workspace/harnesses/9_999_999/records")
    end
  end

  describe "index (no slug)" do
    test "load-error branch renders the error panel chrome", %{conn: conn} do
      # No StubClient stage = `list_pages` MCP call returns 502 = LV
      # falls into `:error` branch and renders the friendly panel.
      {conn, harness, _machine} = setup_authorized(conn)

      {:ok, _view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/records")

      assert html =~ "Couldn&#39;t load pages."
      # Refresh button stays visible even in the error branch.
      assert html =~ "Refresh"
      assert html =~ "Pages"
    end

    test "empty list → empty-state panel", %{conn: conn} do
      {conn, harness, machine} = setup_authorized(conn)
      StubClient.put_gbrain_call(machine.id, "list_pages", %{"pages" => []})

      {:ok, _view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/records")

      assert html =~ "No pages yet"
      assert html =~ "cross-linked markdown pages"
    end

    test "populated list renders each page row with title, slug, group chip", %{conn: conn} do
      {conn, harness, machine} = setup_authorized(conn)

      StubClient.put_gbrain_call(machine.id, "list_pages", %{
        "pages" => [
          %{
            "slug" => "people/garry-tan",
            "title" => "Garry Tan",
            "type" => "person",
            "updated_at" => DateTime.utc_now() |> DateTime.to_iso8601()
          },
          %{
            "slug" => "welcome",
            "title" => "Welcome",
            "type" => "note"
          }
        ]
      })

      {:ok, _view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/records")

      assert html =~ "Garry Tan"
      assert html =~ "people/garry-tan"
      # The directory chip humanises "people" → "People".
      assert html =~ "People"
      # The non-note type renders as a chip.
      assert html =~ "person"
      assert html =~ "Welcome"
    end

    test "rejects null and empty slugs defensively", %{conn: conn} do
      {conn, harness, machine} = setup_authorized(conn)

      StubClient.put_gbrain_call(machine.id, "list_pages", %{
        "pages" => [
          %{"slug" => nil, "title" => "should-be-skipped"},
          %{"slug" => "", "title" => "also-skipped"},
          %{"slug" => "keepme", "title" => "Keep Me"}
        ]
      })

      {:ok, _view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/records")

      refute html =~ "should-be-skipped"
      refute html =~ "also-skipped"
      assert html =~ "Keep Me"
    end

    test "refresh event reloads pages", %{conn: conn} do
      {conn, harness, machine} = setup_authorized(conn)
      StubClient.put_gbrain_call(machine.id, "list_pages", %{"pages" => []})

      {:ok, view, _html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/records")

      # Stage a new response then click Refresh — the page list should
      # update without re-mounting.
      StubClient.put_gbrain_call(machine.id, "list_pages", %{
        "pages" => [%{"slug" => "fresh", "title" => "Fresh Page", "type" => "note"}]
      })

      html = view |> element("button", "Refresh") |> render_click()
      assert html =~ "Fresh Page"
    end
  end

  describe "page detail (with slug)" do
    test "renders selected page body + title", %{conn: conn} do
      {conn, harness, machine} = setup_authorized(conn)
      StubClient.put_gbrain_call(machine.id, "list_pages", %{"pages" => []})

      StubClient.put_gbrain_call(machine.id, "get_page", %{
        "slug" => "welcome",
        "title" => "Welcome To The Brain",
        "compiled_truth" => "# Hello\n\nWelcome body.",
        "type" => "note",
        "tags" => ["intro"],
        "frontmatter" => %{"status" => "draft", "source" => "manual"}
      })

      {:ok, _view, html} =
        live(conn, ~p"/workspace/harnesses/#{harness.id}/records/welcome")

      assert html =~ "Welcome To The Brain"
      assert html =~ "Welcome body."
      # tag chip renders.
      assert html =~ "intro"
      # frontmatter dl is rendered when non-empty.
      assert html =~ "status"
      assert html =~ "draft"
      assert html =~ "← All pages"
    end

    test "extracts wiki links from body when get_page doesn't provide them", %{conn: conn} do
      {conn, harness, machine} = setup_authorized(conn)
      StubClient.put_gbrain_call(machine.id, "list_pages", %{"pages" => []})

      StubClient.put_gbrain_call(machine.id, "get_page", %{
        "slug" => "notes",
        "title" => "Notes",
        "compiled_truth" => "See [[people/garry]] for context."
      })

      {:ok, _view, html} =
        live(conn, ~p"/workspace/harnesses/#{harness.id}/records/notes")

      assert html =~ "Links from this page"
      assert html =~ "people/garry"
    end

    test "renders timeline when present", %{conn: conn} do
      {conn, harness, machine} = setup_authorized(conn)
      StubClient.put_gbrain_call(machine.id, "list_pages", %{"pages" => []})

      StubClient.put_gbrain_call(machine.id, "get_page", %{
        "slug" => "people/garry",
        "title" => "Garry",
        "compiled_truth" => "Founder summary.",
        "timeline" => "- 2026-05-01 said hi"
      })

      {:ok, _view, html} =
        live(conn, ~p"/workspace/harnesses/#{harness.id}/records/people/garry")

      assert html =~ "Timeline"
      assert html =~ "said hi"
    end

    test "get_page error falls back to the index view (no selected page)", %{conn: conn} do
      {conn, harness, machine} = setup_authorized(conn)
      StubClient.put_gbrain_call(machine.id, "list_pages", %{"pages" => []})

      # No `get_page` stub → stub returns 502 → LV puts flash + nils
      # selected → the body shows the empty-state index, not the
      # page-detail layout.
      {:ok, view, html} =
        live(conn, ~p"/workspace/harnesses/#{harness.id}/records/missing-page")

      # The LV used `put_flash` + assigned selected=nil; flash renders
      # on the next interaction, but the empty-state body is already
      # rendered (since selected=nil → cond hits @pages == []).
      assert html =~ "No pages yet"
      refute html =~ "← All pages"

      # The flash is in the socket's assigns even before next render.
      flash = Phoenix.LiveView.Utils.get_flash(:sys.get_state(view.pid).socket)
      assert flash["error"] == "Couldn't read that page."
    end

    test "multi-segment slug joins with `/`", %{conn: conn} do
      {conn, harness, machine} = setup_authorized(conn)
      StubClient.put_gbrain_call(machine.id, "list_pages", %{"pages" => []})

      StubClient.put_gbrain_call(machine.id, "get_page", %{
        "slug" => "media/articles/intro",
        "title" => "Intro Article",
        "compiled_truth" => "Body."
      })

      {:ok, _view, html} =
        live(conn, ~p"/workspace/harnesses/#{harness.id}/records/media/articles/intro")

      assert html =~ "Intro Article"

      # Assert the request the LV sent through the stub used the
      # slash-joined slug form (not the raw segment list).
      assert Enum.any?(StubClient.gbrain_calls(machine.id), fn
               {"get_page", %{"slug" => "media/articles/intro"}} -> true
               _ -> false
             end)
    end
  end

  describe "page chrome — title suffix" do
    test "title contains harness name and ' — Pages'", %{conn: conn} do
      {conn, harness, _machine} = setup_authorized(conn)
      {:ok, _view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/records")

      assert html =~ harness.name
      assert html =~ " — Pages"
    end
  end
end
