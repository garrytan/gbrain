defmodule GBrainWeb.Workspace.HarnessNotesLiveTest do
  use GBrainWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrain.Harnesses.Harness
  alias GBrain.Machines.Machine
  alias GBrain.Harnesses.OpenClaw.Credential
  alias GBrain.Harnesses.OpenClaw.Notes.StubClient
  alias GBrain.Repo

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  # Insert a running Machine + openclaw credential so Harnesses.list_notes
  # gets past its preconditions and hits the stubbed HTTP client.
  defp running_harness!(opts \\ []) do
    user = opts[:user] || user_fixture()
    org = opts[:org] || org_fixture(creator: user)
    harness = harness_fixture(org, name: opts[:name] || "test brain")

    {:ok, machine} =
      %{adapter: :docker, status: :running}
      |> Machine.create_changeset()
      |> Repo.insert()

    {:ok, machine} =
      machine
      |> Machine.external_id_changeset("gbrain-machine-#{machine.id}")
      |> Repo.update()

    {:ok, _machine} =
      machine
      |> Machine.endpoint_url_changeset("ws://127.0.0.1:18789")
      |> Repo.update()

    {:ok, harness} =
      harness
      |> Harness.attach_machine_changeset(machine.id)
      |> Repo.update()

    %{harness_id: harness.id, auth_token: "shared-secret-#{harness.id}"}
    |> Credential.create_changeset()
    |> Repo.insert!()

    %{user: user, org: org, harness: harness, machine: machine}
  end

  test "renders the brain name in the sidebar for a member", %{conn: conn} do
    user = user_fixture()
    org = org_fixture(creator: user, name: "Acme Inc")
    harness = harness_fixture(org, name: "Brad's brain")

    {:ok, _view, html} =
      live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/notes")

    assert html =~ "Brad&#39;s brain"
    assert html =~ "Notes"
  end

  test "renders error panel when brain has no machine", %{conn: conn} do
    user = user_fixture()
    org = org_fixture(creator: user)
    harness = harness_fixture(org)

    {:ok, _view, html} =
      live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/notes")

    assert html =~ "This brain hasn&#39;t been provisioned yet."
  end

  test "redirects when user isn't a member of the brain's org", %{conn: conn} do
    user = user_fixture()
    stranger_org = org_fixture(creator: user_fixture())
    harness = harness_fixture(stranger_org)

    assert {:error, {:redirect, %{to: "/workspace"}}} =
             live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/notes")
  end

  test "unsafe ?path= doesn't crash and doesn't surface the path's contents", %{conn: conn} do
    user = user_fixture()
    org = org_fixture(creator: user)
    harness = harness_fixture(org)

    # Path traversal attempt — the LiveView's load_note pipeline
    # rejects it via Harnesses.read_note's :unsafe_path return before any
    # exec fires. The mount must complete cleanly and the unsafe path
    # text must not echo into the rendered body. Brain has no machine,
    # so we also expect the no-machine error panel to render, which
    # confirms the page rendered through to its normal error state
    # rather than crashing on the bad param.
    {:ok, _view, html} =
      live(
        session_as(conn, user),
        ~p"/workspace/harnesses/#{harness.id}/notes?path=../etc/passwd"
      )

    refute html =~ "/etc/passwd"
    assert html =~ "This brain hasn&#39;t been provisioned"
  end

  describe "build_tree/1" do
    alias GBrainWeb.Workspace.HarnessNotesLive

    defp note(path), do: %{path: path, bytes: 100, mtime: ~U[2026-04-30 12:00:00Z]}

    test "builds a flat list when every note is at the root" do
      tree = HarnessNotesLive.build_tree([note("welcome.md"), note("DREAMS.md")])

      assert [
               %{type: :file, name: "DREAMS", path: "DREAMS.md"},
               %{type: :file, name: "welcome", path: "welcome.md"}
             ] = tree
    end

    test "groups files under their parent directory" do
      tree =
        HarnessNotesLive.build_tree([
          note("people/garry-tan.md"),
          note("people/shamann-walton.md"),
          note("welcome.md")
        ])

      assert [
               %{type: :dir, name: "people", path: "people", children: people},
               %{type: :file, name: "welcome"}
             ] = tree

      assert Enum.map(people, & &1.name) == ["garry-tan", "shamann-walton"]
      assert Enum.all?(people, &(&1.type == :file))
    end

    test "nests deeper directories arbitrarily" do
      tree =
        HarnessNotesLive.build_tree([
          note("meetings/sf-rules-committee/2026-04-20.md"),
          note("meetings/sf-rules-committee/2026-04-13.md"),
          note("meetings/planning/2026-04-22.md")
        ])

      assert [%{type: :dir, name: "meetings", children: meetings}] = tree

      assert Enum.map(meetings, & &1.name) == ["planning", "sf-rules-committee"]

      committee =
        Enum.find(meetings, fn n -> n.type == :dir and n.name == "sf-rules-committee" end)

      assert Enum.map(committee.children, & &1.name) == ["2026-04-13", "2026-04-20"]
      assert Enum.all?(committee.children, &(&1.type == :file))
      assert committee.path == "meetings/sf-rules-committee"
    end

    test "directories sort before files at every level (alphabetical within type)" do
      tree =
        HarnessNotesLive.build_tree([
          note("zoo.md"),
          note("meetings/2026-04-20.md"),
          note("apple.md"),
          note("companies/y-combinator.md")
        ])

      assert Enum.map(tree, &{&1.type, &1.name}) == [
               {:dir, "companies"},
               {:dir, "meetings"},
               {:file, "apple"},
               {:file, "zoo"}
             ]
    end

    test "empty input → empty tree" do
      assert HarnessNotesLive.build_tree([]) == []
    end

    test "files keep their full original path so the link target stays correct" do
      [file] = HarnessNotesLive.build_tree([note("a/b/c.md")]) |> deep_files()
      assert file.path == "a/b/c.md"
    end

    defp deep_files(nodes) do
      Enum.flat_map(nodes, fn
        %{type: :file} = f -> [f]
        %{type: :dir, children: cs} -> deep_files(cs)
      end)
    end
  end

  describe "subtree_contains?/2" do
    alias GBrainWeb.Workspace.HarnessNotesLive

    test "true when the file's path matches" do
      file = %{type: :file, path: "people/garry.md"}
      assert HarnessNotesLive.subtree_contains?(file, "people/garry.md")
      refute HarnessNotesLive.subtree_contains?(file, "people/other.md")
    end

    test "true when any descendant of a directory matches" do
      tree = %{
        type: :dir,
        name: "meetings",
        children: [
          %{
            type: :dir,
            name: "sf",
            children: [%{type: :file, path: "meetings/sf/a.md"}]
          },
          %{type: :file, path: "meetings/b.md"}
        ]
      }

      assert HarnessNotesLive.subtree_contains?(tree, "meetings/sf/a.md")
      assert HarnessNotesLive.subtree_contains?(tree, "meetings/b.md")
      refute HarnessNotesLive.subtree_contains?(tree, "meetings/missing.md")
    end

    test "false when selected path is nil" do
      file = %{type: :file, path: "x.md"}
      refute HarnessNotesLive.subtree_contains?(file, nil)
    end
  end

  describe "filter_match?/2" do
    alias GBrainWeb.Workspace.HarnessNotesLive

    test "empty filter matches everything" do
      assert HarnessNotesLive.filter_match?("", %{path: "anything.md"}) == true
    end

    test "filters by case-insensitive substring against the relative path" do
      assert HarnessNotesLive.filter_match?(
               "walton",
               %{path: "people/shamann-walton.md"}
             ) == true

      assert HarnessNotesLive.filter_match?(
               "WALTON",
               %{path: "people/shamann-walton.md"}
             ) == true

      assert HarnessNotesLive.filter_match?(
               "rules",
               %{path: "meetings/sf-rules-committee/2026-04-20.md"}
             ) == true

      refute HarnessNotesLive.filter_match?(
               "garry",
               %{path: "people/shamann-walton.md"}
             )
    end
  end

  describe "render with populated notes (via stub HTTP client)" do
    # No StubClient.reset() — async tests across modules would race
    # on the shared ETS table. Each test uses a unique harness.id, so
    # keys never collide.

    test "renders the file tree with directories before files", %{conn: conn} do
      %{user: user, harness: harness, machine: machine} = running_harness!()

      StubClient.put_list(machine.id, [
        "welcome.md",
        "people/garry-tan.md",
        "people/shamann-walton.md",
        "meetings/2026-04-20.md"
      ])

      StubClient.put_read(machine.id, "welcome.md", "# Welcome\n\nbody")

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/notes")

      # Directories render as <details><summary>
      assert html =~ ~s|<summary|
      assert html =~ "people"
      assert html =~ "meetings"

      # Files appear with the .md stripped
      assert html =~ "welcome"
      assert html =~ "garry-tan"
      assert html =~ "shamann-walton"

      # Tree-builder ordering: dirs first, then root files. This shows
      # up in the rendered HTML — meetings/people summaries come before
      # the welcome file link.
      [_, after_meetings] = String.split(html, "meetings", parts: 2)
      assert after_meetings =~ ~r/welcome/
    end

    test "auto-selects the first (most recent) note on default load", %{conn: conn} do
      %{user: user, harness: harness, machine: machine} = running_harness!()

      StubClient.put_list(machine.id, ["latest.md", "older.md"])
      StubClient.put_read(machine.id, "latest.md", "# Latest\n\nThis is the latest note.")
      StubClient.put_read(machine.id, "older.md", "# Older\n\nOld content.")

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/notes")

      # Right pane shows the auto-loaded note's content
      assert html =~ "Latest"
      assert html =~ "This is the latest note"

      # The "Pick a note" placeholder is NOT shown
      refute html =~ "Pick a note to read"

      # The selected file path is in the eyebrow
      assert html =~ "latest.md"
    end

    test "navigates to a specific note via path segments in the URL", %{conn: conn} do
      %{user: user, harness: harness, machine: machine} = running_harness!()

      StubClient.put_list(machine.id, ["welcome.md", "people/garry-tan.md"])
      StubClient.put_read(machine.id, "people/garry-tan.md", "# Garry Tan\n\nNotes about Garry.")

      {:ok, _view, html} =
        live(
          session_as(conn, user),
          "/workspace/harnesses/#{harness.id}/notes/people/garry-tan.md"
        )

      assert html =~ "Garry Tan"
      assert html =~ "Notes about Garry"
      assert html =~ "people/garry-tan.md"
    end

    test "still accepts ?path= query param for legacy/shared links", %{conn: conn} do
      %{user: user, harness: harness, machine: machine} = running_harness!()

      StubClient.put_list(machine.id, ["welcome.md", "people/garry-tan.md"])
      StubClient.put_read(machine.id, "people/garry-tan.md", "# Garry Tan\n\nbody.")

      {:ok, _view, html} =
        live(
          session_as(conn, user),
          ~p"/workspace/harnesses/#{harness.id}/notes?path=people/garry-tan.md"
        )

      assert html =~ "Garry Tan"
    end

    test "tree links generate clean URL-segment paths (no ?path=)", %{conn: conn} do
      %{user: user, harness: harness, machine: machine} = running_harness!()

      StubClient.put_list(machine.id, ["welcome.md", "people/garry-tan.md"])
      StubClient.put_read(machine.id, "welcome.md", "welcome")

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/notes")

      # The tree's file links must use the new shape
      # `/workspace/harnesses/N/notes/people/garry-tan.md` rather than
      # `/notes?path=people/garry-tan.md`. Pin both halves.
      assert html =~ "/workspace/harnesses/#{harness.id}/notes/people/garry-tan.md"
      refute html =~ "?path=people"
    end

    test "selected file gets aria-current='page' for screen-reader nav", %{conn: conn} do
      %{user: user, harness: harness, machine: machine} = running_harness!()

      StubClient.put_list(machine.id, ["welcome.md", "other.md"])
      StubClient.put_read(machine.id, "welcome.md", "welcome body")

      {:ok, _view, html} =
        live(
          session_as(conn, user),
          ~p"/workspace/harnesses/#{harness.id}/notes?path=welcome.md"
        )

      # Exactly ONE element has aria-current=page — the selected file
      # link, not any sibling.
      occurrences =
        html
        |> String.split(~s|aria-current="page"|)
        |> length()
        |> Kernel.-(1)

      assert occurrences == 1, "expected exactly one aria-current=page; got #{occurrences}"
    end

    test "search filter narrows the tree and updates the URL", %{conn: conn} do
      %{user: user, harness: harness, machine: machine} = running_harness!()

      StubClient.put_list(machine.id, [
        "welcome.md",
        "people/garry-tan.md",
        "people/shamann-walton.md",
        "meetings/sf-rules-committee/2026-04-20.md"
      ])

      StubClient.put_read(machine.id, "welcome.md", "welcome")

      {:ok, view, _html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/notes")

      # Filter by "walton" — only the matching file should remain.
      filtered_html =
        view
        |> form("form[phx-change=filter]", %{q: "walton"})
        |> render_change()

      assert filtered_html =~ "shamann-walton"
      refute filtered_html =~ "garry-tan"
      refute filtered_html =~ "sf-rules-committee"
    end

    test "search filter for a missing term shows the empty match line", %{conn: conn} do
      %{user: user, harness: harness, machine: machine} = running_harness!()

      StubClient.put_list(machine.id, ["welcome.md"])
      StubClient.put_read(machine.id, "welcome.md", "welcome")

      {:ok, view, _html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/notes")

      filtered_html =
        view
        |> form("form[phx-change=filter]", %{q: "absolutely-nothing-matches"})
        |> render_change()

      assert filtered_html =~ "No matches"
    end

    test "directory containing the selected file is open by default", %{conn: conn} do
      %{user: user, harness: harness, machine: machine} = running_harness!()

      StubClient.put_list(machine.id, ["people/garry-tan.md"])
      StubClient.put_read(machine.id, "people/garry-tan.md", "garry")

      {:ok, _view, html} =
        live(
          session_as(conn, user),
          ~p"/workspace/harnesses/#{harness.id}/notes?path=people/garry-tan.md"
        )

      # The `people` directory's <details> must be expanded so the
      # user can see where they are in the tree.
      assert html =~
               ~r|<details[^>]*\bopen\b[^>]*>\s*<summary[^>]*>[^<]*<svg[^>]*>.*?</svg>\s*<span[^>]*>\s*people\s*</span>|s
    end

    test "footer shows total count", %{conn: conn} do
      %{user: user, harness: harness, machine: machine} = running_harness!()

      StubClient.put_list(machine.id, ["a.md", "b.md", "c.md"])
      StubClient.put_read(machine.id, "a.md", "")

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/notes")

      assert html =~ "3 notes"
    end

    test "footer pluralizes correctly for one note", %{conn: conn} do
      %{user: user, harness: harness, machine: machine} = running_harness!()

      StubClient.put_list(machine.id, ["only.md"])
      StubClient.put_read(machine.id, "only.md", "")

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/notes")

      assert html =~ "1 note"
      refute html =~ "1 notes"
    end

    test "renders markdown headings without competing with the page chrome", %{conn: conn} do
      # The page H1 is "Notes" (display serif). When we render a note
      # whose content starts with `# Welcome`, the rendered <h1>
      # should NOT pick up the editorial display-serif treatment that
      # the .prose class applies — we use .chat-prose instead so the
      # note's own headings stay sans-serif and don't dwarf the page
      # title. Verify the chat-prose container is the parent.
      %{user: user, harness: harness, machine: machine} = running_harness!()

      StubClient.put_list(machine.id, ["welcome.md"])
      StubClient.put_read(machine.id, "welcome.md", "# Welcome\n\nbody.")

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/notes")

      # The rendered note lives inside a .chat-prose container.
      assert html =~ ~r|class="chat-prose[^"]*"[^>]*>\s*<h1>\s*Welcome|

      # And specifically NOT inside .prose (which would apply Fraunces
      # to the H1 and trigger the typography collision).
      refute html =~ ~r|class="prose|
    end

    test "refresh button re-runs list_notes (idempotent)", %{conn: conn} do
      %{user: user, harness: harness, machine: machine} = running_harness!()

      StubClient.put_list(machine.id, ["welcome.md"])
      StubClient.put_read(machine.id, "welcome.md", "first content")

      {:ok, view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/notes")

      assert html =~ "first content"

      # Stage a new state — adding a note to the list, and updating
      # welcome's body — then click Refresh and verify both surface.
      StubClient.put_list(machine.id, ["welcome.md", "fresh.md"])
      StubClient.put_read(machine.id, "welcome.md", "updated content")
      StubClient.put_read(machine.id, "fresh.md", "brand new")

      refreshed = view |> element("button[phx-click=refresh]") |> render_click()

      assert refreshed =~ "fresh"
      # The currently-selected note's content stays as it was on
      # initial load (we don't re-fetch read_note on refresh —
      # refresh re-lists, the user clicks to re-read). That's the
      # current contract.
      assert refreshed =~ "first content"
    end

    test "deeply nested paths render their full directory chain", %{conn: conn} do
      %{user: user, harness: harness, machine: machine} = running_harness!()

      StubClient.put_list(machine.id, [
        "deep/nested/very/much/so/file.md",
        "deep/nested/sibling.md"
      ])

      StubClient.put_read(machine.id, "deep/nested/sibling.md", "sibling")

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/notes")

      # Every directory in the chain renders as a summary
      for d <- ["deep", "nested", "very", "much", "so"] do
        assert html =~ d, "expected #{d} to appear in the tree"
      end
    end

    test "an empty list still renders the empty-state panel", %{conn: conn} do
      %{user: user, harness: harness, machine: machine} = running_harness!()

      StubClient.put_list(machine.id, [])

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/notes")

      assert html =~ "Nothing here yet"
    end
  end
end
