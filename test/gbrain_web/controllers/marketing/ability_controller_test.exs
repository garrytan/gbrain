defmodule GBrainWeb.Marketing.AbilityControllerTest do
  @moduledoc """
  GET /abilities/:id — marketing surface. Known ids render; unknown
  ids flash-redirect home (no 404 here — abilities is a landing
  surface, not a search index).
  """

  use GBrainWeb.ConnCase, async: true

  alias GBrain.Abilities

  describe "show/2" do
    test "renders the page for a known ability id", %{conn: conn} do
      # Pull a real ability id out of the compiled catalog so the test
      # doesn't drift when abilities are added/renamed.
      case Abilities.all() do
        [%{id: id, title: title} | _] ->
          conn = get(conn, ~p"/abilities/#{id}")
          assert html_response(conn, 200) =~ title

        [] ->
          # No abilities compiled in — skip; the abilities loader test
          # already covers the parser surface.
          :ok
      end
    end

    test "flash-redirects home for an unknown id", %{conn: conn} do
      conn = get(conn, ~p"/abilities/this-does-not-exist")

      assert redirected_to(conn) == "/"
      assert Phoenix.Flash.get(conn.assigns.flash, :error) =~ "Not found"
    end
  end
end
