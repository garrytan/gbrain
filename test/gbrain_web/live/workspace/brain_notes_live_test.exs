defmodule GBrainWeb.Workspace.BrainNotesLiveTest do
  use GBrainWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  test "renders the brain name in the sidebar for a member", %{conn: conn} do
    user = user_fixture()
    org = org_fixture(creator: user, name: "Acme Inc")
    brain = brain_fixture(org, name: "Brad's brain")

    {:ok, _view, html} =
      live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/notes")

    assert html =~ "Brad&#39;s brain"
    assert html =~ "Notes"
  end

  test "renders error panel when brain has no machine", %{conn: conn} do
    user = user_fixture()
    org = org_fixture(creator: user)
    brain = brain_fixture(org)

    {:ok, _view, html} =
      live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/notes")

    assert html =~ "This brain hasn&#39;t been provisioned yet."
  end

  test "redirects when user isn't a member of the brain's org", %{conn: conn} do
    user = user_fixture()
    stranger_org = org_fixture(creator: user_fixture())
    brain = brain_fixture(stranger_org)

    assert {:error, {:redirect, %{to: "/workspace"}}} =
             live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/notes")
  end

  test "unsafe ?path= doesn't crash and doesn't surface the path's contents", %{conn: conn} do
    user = user_fixture()
    org = org_fixture(creator: user)
    brain = brain_fixture(org)

    # Path traversal attempt — the LiveView's load_note pipeline
    # rejects it via Brains.read_note's :unsafe_path return before any
    # exec fires. The mount must complete cleanly and the unsafe path
    # text must not echo into the rendered body. Brain has no machine,
    # so we also expect the no-machine error panel to render, which
    # confirms the page rendered through to its normal error state
    # rather than crashing on the bad param.
    {:ok, _view, html} =
      live(
        session_as(conn, user),
        ~p"/workspace/brains/#{brain.id}/notes?path=../etc/passwd"
      )

    refute html =~ "/etc/passwd"
    assert html =~ "This brain hasn&#39;t been provisioned"
  end

  describe "build_categories/1" do
    alias GBrainWeb.Workspace.BrainNotesLive

    defp note(path), do: %{path: path, bytes: 100, mtime: ~U[2026-04-30 12:00:00Z]}

    test "groups notes by first path segment, in known-category order" do
      notes = [
        note("companies/y-combinator.md"),
        note("meetings/sf-rules-committee/2026-04-20.md"),
        note("people/garry-tan.md"),
        note("people/shamann-walton.md")
      ]

      cats = BrainNotesLive.build_categories(notes)
      ids = Enum.map(cats, fn {id, _} -> id end)

      # Known order from the @known_categories list — people first.
      assert ids == ["people", "companies", "meetings"]

      # Counts reflect what's in each.
      counts = Map.new(cats, fn {id, %{count: c}} -> {id, c} end)
      assert counts == %{"people" => 2, "companies" => 1, "meetings" => 1}
    end

    test "hides empty categories — fresh brain shows nothing" do
      assert BrainNotesLive.build_categories([]) == []
    end

    test "unknown top-level dirs land after known ones, alphabetically" do
      notes = [
        note("zoo/animal.md"),
        note("aardvark/note.md"),
        note("people/garry.md")
      ]

      ids = BrainNotesLive.build_categories(notes) |> Enum.map(fn {id, _} -> id end)
      assert ids == ["people", "aardvark", "zoo"]
    end

    test "top-level files land in '_other', last" do
      notes = [
        note("people/garry.md"),
        note("briefing.md"),
        note("DREAMS.md")
      ]

      ids = BrainNotesLive.build_categories(notes) |> Enum.map(fn {id, _} -> id end)
      assert ids == ["people", "_other"]
    end
  end

  describe "subgroup_notes/2" do
    alias GBrainWeb.Workspace.BrainNotesLive

    test "sub-groups meetings/<slug>/<file> under '<slug>'" do
      notes = [
        note("meetings/sf-rules-committee/2026-04-20.md"),
        note("meetings/sf-rules-committee/2026-04-13.md"),
        note("meetings/planning/2026-04-22.md")
      ]

      groups = BrainNotesLive.subgroup_notes(notes, "meetings")
      slugs = Enum.map(groups, fn {slug, _} -> slug end)

      # Sorted alphabetically; "_flat" sentinel only present if there
      # are flat files in the category — there aren't here.
      assert slugs == ["planning", "sf-rules-committee"]

      sf = Enum.find(groups, fn {s, _} -> s == "sf-rules-committee" end) |> elem(1)
      assert length(sf) == 2
    end

    test "flat files (no sub-dir) bucket under '_flat', sorted last" do
      notes = [
        note("people/garry-tan.md"),
        note("people/shamann-walton.md")
      ]

      groups = BrainNotesLive.subgroup_notes(notes, "people")
      assert [{"_flat", flat}] = groups
      assert length(flat) == 2
    end

    test "mixed flat + sub-grouped — '_flat' sorts last" do
      notes = [
        note("meetings/2026-04-20.md"),
        note("meetings/sf-rules-committee/2026-04-20.md")
      ]

      slugs =
        BrainNotesLive.subgroup_notes(notes, "meetings")
        |> Enum.map(fn {s, _} -> s end)

      assert slugs == ["sf-rules-committee", "_flat"]
    end
  end

  describe "filter_match?/2" do
    alias GBrainWeb.Workspace.BrainNotesLive

    test "empty filter matches everything" do
      assert BrainNotesLive.filter_match?("", %{path: "anything.md"}) == true
    end

    test "filters by case-insensitive substring against the relative path" do
      assert BrainNotesLive.filter_match?(
               "walton",
               %{path: "people/shamann-walton.md"}
             ) == true

      assert BrainNotesLive.filter_match?(
               "WALTON",
               %{path: "people/shamann-walton.md"}
             ) == true

      assert BrainNotesLive.filter_match?(
               "rules",
               %{path: "meetings/sf-rules-committee/2026-04-20.md"}
             ) == true

      refute BrainNotesLive.filter_match?(
               "garry",
               %{path: "people/shamann-walton.md"}
             )
    end
  end
end
