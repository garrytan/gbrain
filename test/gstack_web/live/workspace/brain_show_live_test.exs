defmodule GStackWeb.Workspace.BrainShowLiveTest do
  use GStackWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GStack.TestHelpers

  alias GStack.Brains.Machine
  alias GStack.OpenClaw.Message
  alias GStack.Repo

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  # Insert a running machine for the brain. status :running + external_id set
  # mirrors what `Brains.provision/1` produces after a successful adapter call.
  defp running_machine!(brain, attrs \\ []) do
    attrs =
      Keyword.merge(
        [adapter: :docker, status: :running, external_id: "gbrain-b#{brain.id}"],
        attrs
      )

    %Machine{
      brain_id: brain.id,
      adapter: attrs[:adapter],
      status: attrs[:status],
      external_id: attrs[:external_id]
    }
    |> Repo.insert!()
  end

  test "renders the brain name and org context for a member", %{conn: conn} do
    user = user_fixture()
    org = org_fixture(creator: user, name: "Acme Inc")
    brain = brain_fixture(org, name: "Brad's brain")

    {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}")
    assert html =~ "Brad&#39;s brain"
    assert html =~ "Acme Inc"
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

  describe "chat (running brain)" do
    test "shows the chat form when the brain is running", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      brain = brain_fixture(org)
      _machine = running_machine!(brain)

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}")

      assert html =~ "No messages yet"
      assert html =~ ~s(name="chat[content]")
      assert html =~ "Send"
    end

    test "submitting the form persists the user message and shows it inline", %{conn: conn} do
      user = user_fixture(name: "Brad")
      org = org_fixture(creator: user)
      brain = brain_fixture(org)
      _machine = running_machine!(brain)

      {:ok, view, _html} = live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}")

      html =
        view
        |> form("form[phx-submit=send]", chat: %{content: "Hello brain"})
        |> render_submit()

      assert html =~ "Hello brain"
      assert html =~ "Brad"

      # Animated thinking bubble appears while we wait for the reply.
      assert html =~ "thinking…"
      assert html =~ "animate-bounce"

      assert %Message{user_id: uid} =
               Repo.get_by(Message, brain_id: brain.id, role: :user, content: "Hello brain")

      assert uid == user.id
    end

    test "renders existing messages on mount", %{conn: conn} do
      user = user_fixture(name: "Brad")
      org = org_fixture(creator: user)
      brain = brain_fixture(org)
      _machine = running_machine!(brain)

      {:ok, _} =
        %{brain_id: brain.id, user_id: user.id, content: "earlier note"}
        |> Message.user_changeset()
        |> Repo.insert()

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}")

      assert html =~ "earlier note"
      assert html =~ "Brad"
    end
  end
end
