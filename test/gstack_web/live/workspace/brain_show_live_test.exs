defmodule GStackWeb.Workspace.BrainShowLiveTest do
  use GStackWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GStack.TestHelpers

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  test "renders the brain name and org context for a member", %{conn: conn} do
    user = user_fixture()
    org = org_fixture(creator: user, name: "Acme Inc")
    brain = brain_fixture(org, name: "Brad's brain")

    {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}")
    assert html =~ "Brad&#39;s brain"
    assert html =~ "Acme Inc"
    assert html =~ "Talk to your brain"
  end

  test "shows 'Not yet provisioned' when no machine exists", %{conn: conn} do
    user = user_fixture()
    org = org_fixture(creator: user)
    brain = brain_fixture(org)

    {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}")
    assert html =~ "Not yet provisioned"
  end

  test "non-member is redirected", %{conn: conn} do
    other = user_fixture()
    org = org_fixture()
    brain = brain_fixture(org)

    assert {:error, {:redirect, %{to: "/workspace"}}} =
             live(session_as(conn, other), ~p"/workspace/brains/#{brain.id}")
  end

  test "missing brain redirects to workspace", %{conn: conn} do
    user = user_fixture()

    assert {:error, {:redirect, %{to: "/workspace"}}} =
             live(session_as(conn, user), ~p"/workspace/brains/9999999")
  end

  test "anonymous visit redirects home", %{conn: conn} do
    org = org_fixture()
    brain = brain_fixture(org)

    assert {:error, {:redirect, %{to: "/"}}} =
             live(conn, ~p"/workspace/brains/#{brain.id}")
  end
end
