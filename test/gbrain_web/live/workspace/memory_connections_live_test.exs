defmodule GBrainWeb.Workspace.MemoryConnectionsLiveTest do
  use GBrainWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrain.Memories.ExternalClient
  alias GBrain.Repo

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  defp setup_memory(_ctx) do
    user = user_fixture()
    org = org_fixture(creator: user)
    memory = memory_fixture(org, %{name: "Company Brain"})
    {memory, _machine} = with_machine(memory, %{status: :running})
    %{user: user, org: org, memory: memory}
  end

  defp insert_external_client!(memory, name) do
    {:ok, ec} =
      %{
        memory_id: memory.id,
        name: name,
        our_token_hash:
          :crypto.hash(:sha256, "fake-#{name}-#{System.unique_integer([:positive])}"),
        upstream_client_id: "upstream-#{name}",
        upstream_client_secret_enc: "secret-#{name}"
      }
      |> ExternalClient.create_changeset()
      |> Repo.insert()

    ec
  end

  describe "list view" do
    setup [:setup_memory]

    test "renders the create-connection form by default", %{
      conn: conn,
      user: user,
      memory: memory
    } do
      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/brains/#{memory.id}/connections")

      assert html =~ "Connections"
      assert html =~ "New connection"
      assert html =~ "Create connection"
      assert html =~ "Active connections"
      refute html =~ "Mint token"
    end

    test "shows existing active clients with revoke buttons", %{
      conn: conn,
      user: user,
      memory: memory
    } do
      _ec = insert_external_client!(memory, "My Claude Desktop")

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/brains/#{memory.id}/connections")

      assert html =~ "My Claude Desktop"
      assert html =~ "Revoke"
    end

    test "revoking an active client moves it into the revoked section", %{
      conn: conn,
      user: user,
      memory: memory
    } do
      _ec = insert_external_client!(memory, "Bot A")

      {:ok, view, _html} =
        live(session_as(conn, user), ~p"/workspace/brains/#{memory.id}/connections")

      html =
        view
        |> element("button[phx-click=revoke]")
        |> render_click()

      assert html =~ "Revoked connections"
      # The active list now reports zero active connections.
      assert html =~ "No active connections"
    end
  end

  # The full-page credentials view is exercised by the LiveView's render
  # function when @minted is set. End-to-end coverage of the create event
  # would require stubbing the upstream gbrain token-exchange — out of
  # scope here. The list-view tests cover the wiring; the credentials
  # view is small and visually verified.

  describe "enable / disable toggle" do
    setup [:setup_memory]

    test "disabling shows the Disabled badge and switches the toggle to Enable",
         %{conn: conn, user: user, memory: memory} do
      _ec = insert_external_client!(memory, "Toggle bot")

      {:ok, view, _html} =
        live(session_as(conn, user), ~p"/workspace/brains/#{memory.id}/connections")

      html =
        view
        |> element("button[phx-click=disable]")
        |> render_click()

      assert html =~ "Disabled"
      assert html =~ "phx-click=\"enable\""
      refute html =~ "phx-click=\"disable\""
    end

    test "re-enabling clears the Disabled badge", %{
      conn: conn,
      user: user,
      memory: memory
    } do
      _ec = insert_external_client!(memory, "Toggle bot")

      {:ok, view, _html} =
        live(session_as(conn, user), ~p"/workspace/brains/#{memory.id}/connections")

      _ = view |> element("button[phx-click=disable]") |> render_click()

      html = view |> element("button[phx-click=enable]") |> render_click()

      refute html =~ "Disabled"
      assert html =~ "phx-click=\"disable\""
    end
  end

  describe "live session count" do
    setup [:setup_memory]

    test "Connected badge appears when a session opens, disappears when it closes",
         %{conn: conn, user: user, memory: memory} do
      ec = insert_external_client!(memory, "Live bot")

      {:ok, view, html} =
        live(session_as(conn, user), ~p"/workspace/brains/#{memory.id}/connections")

      refute html =~ "Connected"

      session_id = "session-#{System.unique_integer([:positive])}"
      :ok = GBrain.Memories.MCPSessions.register(session_id, memory.id, ec.id)

      # render_async/1 waits for any pending handle_info from the
      # PubSub broadcast to settle before pulling the new HTML.
      Process.sleep(50)
      assert render(view) =~ "Connected"

      :ok = GBrain.Memories.MCPSessions.unregister(session_id)

      Process.sleep(50)
      refute render(view) =~ "Connected"
    end
  end
end
