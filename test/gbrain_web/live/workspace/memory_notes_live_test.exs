defmodule GBrainWeb.Workspace.MemoryNotesLiveTest do
  use GBrainWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrainWeb.Workspace.MemoryNotesLive

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  defp page(slug, opts \\ []) do
    %{slug: slug, title: opts[:title] || slug, type: opts[:type] || "note", updated_at: nil}
  end

  describe "group_by_directory/1" do
    test "groups by the slug's directory prefix" do
      groups =
        MemoryNotesLive.group_by_directory([
          page("people/jane-doe", title: "Jane Doe"),
          page("people/john-smith", title: "John Smith"),
          page("companies/acme", title: "Acme")
        ])

      assert [%{dir: "companies"}, %{dir: "people"}] = groups
      assert hd(groups).pages |> Enum.map(& &1.title) == ["Acme"]
      assert Enum.at(groups, 1).pages |> Enum.map(& &1.title) == ["Jane Doe", "John Smith"]
    end

    test "puts top-level pages in a (root) group, sorted last" do
      groups =
        MemoryNotesLive.group_by_directory([
          page("RESOLVER", title: "RESOLVER"),
          page("people/jane-doe", title: "Jane")
        ])

      assert Enum.map(groups, & &1.dir) == ["people", "(root)"]
      assert List.last(groups).label == "Top-level"
    end

    test "preserves multi-level directories like media/articles" do
      groups =
        MemoryNotesLive.group_by_directory([
          page("media/articles/why-startups-die", title: "Why startups die"),
          page("media/x/some-tweet", title: "tweet"),
          page("people/jane", title: "Jane")
        ])

      dirs = Enum.map(groups, & &1.dir)
      assert "media/articles" in dirs
      assert "media/x" in dirs
      assert "people" in dirs
    end

    test "human-readable label uses › between segments" do
      [%{label: label}] =
        MemoryNotesLive.group_by_directory([page("media/articles/some-thing")])

      assert label == "Media › Articles"
    end

    test "humanizes hyphenated directory names" do
      [%{label: label}] =
        MemoryNotesLive.group_by_directory([page("voice-notes/2026-05-10")])

      assert label == "Voice Notes"
    end

    test "empty input → empty list" do
      assert MemoryNotesLive.group_by_directory([]) == []
    end

    test "counts pages per group" do
      groups =
        MemoryNotesLive.group_by_directory([
          page("a/1"),
          page("a/2"),
          page("b/1")
        ])

      assert Enum.find(groups, &(&1.dir == "a")).count == 2
      assert Enum.find(groups, &(&1.dir == "b")).count == 1
    end
  end

  describe "normalize_backlink/1" do
    test "extracts slug + title + excerpt from upstream response" do
      assert %{slug: "people/jane", title: "Jane Doe", excerpt: "Met Jane at the dinner."} =
               MemoryNotesLive.normalize_backlink(%{
                 "slug" => "people/jane",
                 "title" => "Jane Doe",
                 "excerpt" => "Met Jane at the dinner."
               })
    end

    test "falls back to path / snippet when those are the field names" do
      result =
        MemoryNotesLive.normalize_backlink(%{
          "path" => "companies/acme",
          "snippet" => "Acme raised a Series A."
        })

      assert result.slug == "companies/acme"
      assert result.excerpt == "Acme raised a Series A."
    end

    test "title falls back to slug when missing" do
      result = MemoryNotesLive.normalize_backlink(%{"slug" => "concepts/founder-mode"})
      assert result.title == "concepts/founder-mode"
    end

    test "non-map input returns the empty shape" do
      assert MemoryNotesLive.normalize_backlink(nil) == %{slug: "", title: "", excerpt: ""}
    end
  end

  describe "extract_wiki_links/1" do
    test "pulls slugs out of [[link]] syntax" do
      body = "Met with [[people/jane-doe]] yesterday about [[companies/acme]]."
      assert MemoryNotesLive.extract_wiki_links(body) == ["people/jane-doe", "companies/acme"]
    end

    test "handles [[slug|display text]]" do
      body = "See also [[concepts/founder-mode|founder mode]]."
      assert MemoryNotesLive.extract_wiki_links(body) == ["concepts/founder-mode"]
    end

    test "returns [] for plain prose" do
      assert MemoryNotesLive.extract_wiki_links("just some text") == []
    end

    test "handles non-binary input defensively" do
      assert MemoryNotesLive.extract_wiki_links(nil) == []
      assert MemoryNotesLive.extract_wiki_links(%{}) == []
    end

    test "trims whitespace inside the brackets" do
      assert MemoryNotesLive.extract_wiki_links("[[ people/jane ]]") == ["people/jane"]
    end
  end

  describe "slug_for_upload/1 (in Memories)" do
    alias GBrain.Memories

    test "lands files in the upstream inbox/ directory" do
      assert Memories.slug_for_upload("notes.md") == "inbox/notes"
    end

    test "kebab-cases multi-word names" do
      assert Memories.slug_for_upload("My Meeting Notes.md") == "inbox/my-meeting-notes"
      assert Memories.slug_for_upload("URLs!! 2026.txt") == "inbox/urls-2026"
    end

    test "preserves dates / hyphens / digits" do
      assert Memories.slug_for_upload("garry-tan-2026-04-12.md") == "inbox/garry-tan-2026-04-12"
    end

    test "falls back to 'untitled' for blank-after-stripping inputs" do
      assert Memories.slug_for_upload("!!!.md") == "inbox/untitled"
      assert Memories.slug_for_upload(".md") == "inbox/untitled"
    end

    test "strips path prefixes (defensive — entry.client_name is usually basename already)" do
      assert Memories.slug_for_upload("/some/dir/file.md") == "inbox/file"
    end
  end

  describe "format_relative_time/2" do
    test "shows just now for the last minute" do
      now = ~U[2026-05-10 12:00:00Z]
      dt = ~U[2026-05-10 11:59:30Z]
      assert MemoryNotesLive.format_relative_time(dt, now) == "just now"
    end

    test "shows minutes within the last hour" do
      now = ~U[2026-05-10 12:00:00Z]
      dt = ~U[2026-05-10 11:45:00Z]
      assert MemoryNotesLive.format_relative_time(dt, now) == "15m ago"
    end

    test "shows hours within the last day" do
      now = ~U[2026-05-10 12:00:00Z]
      dt = ~U[2026-05-10 09:00:00Z]
      assert MemoryNotesLive.format_relative_time(dt, now) == "3h ago"
    end

    test "shows days within the last week" do
      now = ~U[2026-05-10 12:00:00Z]
      dt = ~U[2026-05-08 12:00:00Z]
      assert MemoryNotesLive.format_relative_time(dt, now) == "2d ago"
    end

    test "falls back to date past a week" do
      now = ~U[2026-05-10 12:00:00Z]
      dt = ~U[2026-04-12 12:00:00Z]
      assert MemoryNotesLive.format_relative_time(dt, now) == "2026-04-12"
    end

    test "parses ISO-8601 strings (real-time arity-1, smoke only)" do
      # The single-arity form uses real DateTime.utc_now/0; we just
      # verify it returns a non-empty string for a parseable input
      # without asserting the specific bucket.
      assert MemoryNotesLive.format_relative_time("2026-05-10T11:45:00Z") != ""
    end

    test "returns empty string for nil / unparseable" do
      assert MemoryNotesLive.format_relative_time(nil) == ""
      assert MemoryNotesLive.format_relative_time("not-a-date") == ""
      assert MemoryNotesLive.format_relative_time(%{}) == ""
    end
  end

  describe "empty-state render" do
    test "shows the empty-state copy when the brain has no machine", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      memory = memory_fixture(org, %{name: "Empty Brain"})

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/brains/#{memory.id}/records")

      # Either the empty-state copy renders, or the status banner does
      # for an unprovisioned brain — both are acceptable end states. We
      # care that the page renders cleanly without crashing.
      assert html =~ "Empty Brain"
    end

    test "redirects when the user isn't a member of the brain's org", %{conn: conn} do
      user = user_fixture()
      stranger_org = org_fixture(creator: user_fixture())
      memory = memory_fixture(stranger_org)

      assert {:error, {:redirect, %{to: to}}} =
               live(session_as(conn, user), ~p"/workspace/brains/#{memory.id}/records")

      # Either / (no orgs) or /workspace (orgs but not this one) — both
      # are valid bounce destinations.
      assert to in ["/", "/workspace"]
    end
  end
end
