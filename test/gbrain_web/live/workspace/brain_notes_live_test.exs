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
end
