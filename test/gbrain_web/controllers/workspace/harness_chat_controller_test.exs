defmodule GBrainWeb.Workspace.HarnessChatControllerTest do
  @moduledoc """
  Non-LiveView chat actions on a harness — create, delete, legacy
  /chat redirect. The pin is the access-gate behavior + happy paths.
  """

  use GBrainWeb.ConnCase, async: false

  import GBrain.TestHelpers

  alias GBrain.Harnesses.Chats

  defp sign_in(conn, %{id: user_id}) do
    conn
    |> Plug.Test.init_test_session(%{})
    |> Plug.Conn.put_session("user_id", user_id)
  end

  describe "POST /workspace/harnesses/:id/chats (create)" do
    test "anonymous → flash + redirect to /", %{conn: conn} do
      harness = harness_fixture(org_fixture())
      conn = post(conn, ~p"/workspace/harnesses/#{harness.id}/chats")

      assert redirected_to(conn) == "/"
      assert Phoenix.Flash.get(conn.assigns.flash, :error) =~ "Sign in"
    end

    test "non-member of the org → access redirect", %{conn: conn} do
      harness = harness_fixture(org_fixture())
      stranger = user_fixture()

      conn = conn |> sign_in(stranger) |> post(~p"/workspace/harnesses/#{harness.id}/chats")
      assert redirected_to(conn) =~ "/"
    end

    test "authorized user → creates a chat + redirects to it", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)

      conn = conn |> sign_in(user) |> post(~p"/workspace/harnesses/#{harness.id}/chats")

      loc = redirected_to(conn)
      assert loc =~ "/workspace/harnesses/#{harness.id}/chats/"

      # A new chat row exists for the harness (in addition to the
      # auto-created Main one from the fixture).
      [_main, _new] = Chats.list(harness)
    end
  end

  describe "DELETE /workspace/harnesses/:id/chats/:chat_id (delete)" do
    test "authorized user → deletes the chat + redirects to chat list", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      [chat] = Chats.list(harness)

      conn =
        conn
        |> sign_in(user)
        |> delete(~p"/workspace/harnesses/#{harness.id}/chats/#{chat.id}")

      assert redirected_to(conn) == ~p"/workspace/harnesses/#{harness.id}/chats"
      assert Phoenix.Flash.get(conn.assigns.flash, :info) =~ "Chat deleted"
      assert Chats.list(harness) == []
    end

    test "missing chat id → flash 'already gone' + redirect", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)

      conn =
        conn
        |> sign_in(user)
        |> delete(~p"/workspace/harnesses/#{harness.id}/chats/999999")

      assert redirected_to(conn) == ~p"/workspace/harnesses/#{harness.id}/chats"
      assert Phoenix.Flash.get(conn.assigns.flash, :error) =~ "already gone"
    end

    test "anonymous → /", %{conn: conn} do
      harness = harness_fixture(org_fixture())
      conn = delete(conn, ~p"/workspace/harnesses/#{harness.id}/chats/1")
      assert redirected_to(conn) == "/"
    end
  end

  describe "GET /workspace/harnesses/:id/chat (legacy 301)" do
    test "authorized user → 301 to the default chat's URL", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      [chat] = Chats.list(harness)

      conn = conn |> sign_in(user) |> get(~p"/workspace/harnesses/#{harness.id}/chat")

      assert conn.status == 301

      assert redirected_to(conn, 301) ==
               ~p"/workspace/harnesses/#{harness.id}/chats/#{chat.id}"
    end
  end
end
