defmodule GStackWeb.OrgNewLiveTest do
  use GStackWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GStack.TestHelpers

  alias GStack.Orgs

  defp session_as(conn, user) do
    conn
    |> Phoenix.ConnTest.init_test_session(%{user_id: user.id})
  end

  test "anonymous visitor is redirected away", %{conn: conn} do
    assert {:error, {:redirect, %{to: "/"}}} = live(conn, ~p"/orgs/new")
  end

  test "shows the create-org form for a signed-in user", %{conn: conn} do
    user = user_fixture()
    {:ok, _view, html} = live(session_as(conn, user), ~p"/orgs/new")

    assert html =~ "Create your org"
    assert html =~ "URL slug"
  end

  test "creates an org and redirects to its dashboard", %{conn: conn} do
    user = user_fixture()
    {:ok, view, _} = live(session_as(conn, user), ~p"/orgs/new")

    {:error, {:redirect, %{to: to}}} =
      view
      |> form("form", org: %{name: "Acme", slug: "acme-#{System.unique_integer([:positive])}"})
      |> render_submit()

    assert to =~ ~r{^/orgs/acme-}
    assert [%{org: org}] = Orgs.list_for_user(user)
    assert org.name == "Acme"
    assert Orgs.admin?(org, user)
  end

  test "shows validation errors for an invalid slug", %{conn: conn} do
    user = user_fixture()
    {:ok, view, _} = live(session_as(conn, user), ~p"/orgs/new")

    html =
      view
      |> form("form", org: %{name: "Acme", slug: "INVALID"})
      |> render_submit()

    assert html =~ "must be lowercase"
  end
end
