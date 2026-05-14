defmodule GBrainWeb.Workspace.MemorySearchLiveTest do
  use GBrainWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrainWeb.Workspace.MemorySearchLive

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  describe "normalize_result/1" do
    test "extracts slug + title + snippet + score from upstream response" do
      assert %{slug: "people/jane", title: "Jane", snippet: "she does X", score: 0.91} =
               MemorySearchLive.normalize_result(%{
                 "slug" => "people/jane",
                 "title" => "Jane",
                 "snippet" => "she does X",
                 "score" => 0.91
               })
    end

    test "falls back across alternate field names (path, name, excerpt)" do
      result =
        MemorySearchLive.normalize_result(%{
          "path" => "companies/acme",
          "name" => "Acme",
          "excerpt" => "founded 2020"
        })

      assert result.slug == "companies/acme"
      assert result.title == "Acme"
      assert result.snippet == "founded 2020"
    end

    test "fills empty strings when fields are missing" do
      result = MemorySearchLive.normalize_result(%{})
      assert result == %{slug: "", title: "", snippet: "", score: nil}
    end

    test "non-map input returns the empty shape" do
      assert MemorySearchLive.normalize_result(nil) == %{
               slug: "",
               title: "",
               snippet: "",
               score: nil
             }
    end

    test "title falls back to slug when missing" do
      result = MemorySearchLive.normalize_result(%{"slug" => "concepts/founder-mode"})
      assert result.title == "concepts/founder-mode"
    end
  end

  describe "render" do
    setup do
      user = user_fixture()
      org = org_fixture(creator: user)
      memory = memory_fixture(org, %{name: "Demo Brain"})
      %{user: user, org: org, memory: memory}
    end

    test "renders the search form on mount", %{conn: conn, user: user, memory: memory} do
      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/brains/#{memory.id}/search")

      assert html =~ "Search"
      assert html =~ ~s|name="q"|
      assert html =~ ~s|placeholder="Try:|
      # Intro copy when no query is set yet
      assert html =~ "search across this brain"
    end

    test "renders the brain name in the sidebar", %{conn: conn, user: user, memory: memory} do
      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/brains/#{memory.id}/search")

      assert html =~ "Demo Brain"
    end

    test "redirects when the user isn't a member of the brain's org", %{conn: conn} do
      stranger_org = org_fixture(creator: user_fixture())
      memory = memory_fixture(stranger_org)
      user = user_fixture()

      assert {:error, {:redirect, %{to: to}}} =
               live(session_as(conn, user), ~p"/workspace/brains/#{memory.id}/search")

      assert to in ["/", "/workspace"]
    end

    test "search route still loads (no longer reachable from sidebar nav)", %{
      conn: conn,
      user: user,
      memory: memory
    } do
      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/brains/#{memory.id}/search")

      # The sidebar no longer carries a Search nav item — search lives as
      # a form on the Pages view that GETs into this LiveView.
      refute html =~ ~r|<a [^>]*navigate[^>]*"/workspace/brains/#{memory.id}/search"|
    end
  end
end
