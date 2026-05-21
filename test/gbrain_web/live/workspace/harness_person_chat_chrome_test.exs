defmodule GBrainWeb.Workspace.HarnessPersonChatChromeTest do
  @moduledoc """
  Chrome smoke for the last two 0%-coverage workspace LVs:

    - HarnessPersonLive   — /harnesses/:id/people/:slug
    - HarnessChatConfirmationLive
                          — /harnesses/:id/chats/:chat_id/confirmation

  Both have well-defined "not found / wrong shape" branches that
  can be exercised without going through gbrain MCP:

    - PersonLive with a non-`people-` slug → push_navigate to
      /timeline?entity=<slug>
    - ChatConfirmationLive with no matching chat → redirect to
      /chats with flash 'That chat is already gone.'

  The authorized + happy-path branches need real fact / chat data
  via the gbrain MCP stub (chat data tests are out of scope here
  because the stub doesn't propagate cross-process by default).
  """
  use GBrainWeb.ConnCase, async: false

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  defp signed_in(conn, user) do
    conn
    |> Phoenix.ConnTest.init_test_session(%{})
    |> Plug.Conn.put_session(:user_id, user.id)
  end

  describe "HarnessPersonLive" do
    test "redirects anonymous", %{conn: conn} do
      org = org_fixture()
      harness = harness_fixture(org)

      assert {:error, {:redirect, _}} =
               live(conn, "/workspace/harnesses/#{harness.id}/people/people-jane-doe")
    end

    test "non-people slug → push_navigate to timeline scoped by entity", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)

      conn = signed_in(conn, user)

      # The non-people slug branch fires push_navigate at mount; the
      # LiveViewTest live/2 helper returns {:error, {:live_redirect, ...}}.
      assert {:error, {:live_redirect, %{to: to}}} =
               live(conn, "/workspace/harnesses/#{harness.id}/people/some-tag")

      assert to =~ "/timeline?entity=some-tag"
    end
  end

  describe "HarnessChatConfirmationLive" do
    test "redirects anonymous", %{conn: conn} do
      org = org_fixture()
      harness = harness_fixture(org)

      assert {:error, {:redirect, _}} =
               live(conn, "/workspace/harnesses/#{harness.id}/chats/abc/confirmation")
    end

    test "non-existent chat → redirect to /chats with flash", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)

      conn = signed_in(conn, user)

      assert {:error, {:redirect, %{to: to, flash: flash}}} =
               live(conn, "/workspace/harnesses/#{harness.id}/chats/no-such-chat/confirmation")

      assert to =~ "/workspace/harnesses/#{harness.id}/chats"
      assert flash["error"] =~ "already gone"
    end
  end
end
