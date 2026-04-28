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
end
