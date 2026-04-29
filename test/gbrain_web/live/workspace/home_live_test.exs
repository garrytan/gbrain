defmodule GBrainWeb.Workspace.HomeLiveTest do
  use GBrainWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  test "shows the empty state with + New brain CTA when user has no brains", %{conn: conn} do
    user = user_fixture()
    {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace")
    assert html =~ "Your brains"
    assert html =~ "Spin up your first brain"
    assert html =~ "+ New brain"
    assert html =~ ~s|href="/checkout/brain"|
  end

  test "lists brains and links each to its detail page; grid includes a New brain tile", %{
    conn: conn
  } do
    user = user_fixture()
    org = org_fixture(creator: user)
    brain = brain_fixture(org, name: "Brad's brain")

    {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace")
    assert html =~ "Brad&#39;s brain"
    assert html =~ ~s|href="/workspace/brains/#{brain.id}/chat"|
    assert html =~ "New brain"
    assert html =~ ~s|href="/checkout/brain"|
  end

  test "anonymous visit redirects to /", %{conn: conn} do
    assert {:error, {:redirect, %{to: "/"}}} = live(conn, ~p"/workspace")
  end
end
