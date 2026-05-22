defmodule GBrainWeb.Workspace.SwitchControllerTest do
  use GBrainWeb.ConnCase, async: true

  import GBrain.TestHelpers

  alias GBrain.Accounts

  defp sign_in_two(conn, brad, jamie) do
    # Stamp both sessions onto the conn's cookie. Brad is active.
    {:ok, %{id: brad_id}} = Accounts.create_session(brad)
    {:ok, %{id: jamie_id}} = Accounts.create_session(jamie)

    conn =
      conn
      |> Plug.Test.init_test_session(%{
        sessions: [brad_id, jamie_id],
        session: brad_id
      })

    {conn, brad_id, jamie_id}
  end

  describe "POST /workspace/account/switch" do
    test "flips :session to the requested id and redirects home", %{conn: conn} do
      brad = user_fixture(email: "brad@example.com")
      jamie = user_fixture(email: "jamie@example.com")
      {conn, brad_id, jamie_id} = sign_in_two(conn, brad, jamie)

      conn = post(conn, ~p"/workspace/account/switch", %{"session_id" => jamie_id})

      assert redirected_to(conn) == "/"
      assert get_session(conn, :session) == jamie_id
      assert get_session(conn, :sessions) == [brad_id, jamie_id]
    end

    test "accepts session_id as a string (form-encoded body shape)", %{conn: conn} do
      brad = user_fixture(email: "brad@example.com")
      jamie = user_fixture(email: "jamie@example.com")
      {conn, _brad_id, jamie_id} = sign_in_two(conn, brad, jamie)

      conn =
        post(conn, ~p"/workspace/account/switch", %{
          "session_id" => Integer.to_string(jamie_id)
        })

      assert redirected_to(conn) == "/"
      assert get_session(conn, :session) == jamie_id
    end

    test "silently no-ops on an id that isn't in the cookie's :sessions list",
         %{conn: conn} do
      brad = user_fixture(email: "brad@example.com")
      stranger = user_fixture(email: "stranger@example.com")
      {conn, brad_id, _jamie_id} = sign_in_two(conn, brad, user_fixture())
      # A session owned by a user the cookie was never issued for.
      {:ok, %{id: stranger_id}} = Accounts.create_session(stranger)

      conn = post(conn, ~p"/workspace/account/switch", %{"session_id" => stranger_id})

      assert redirected_to(conn) == "/"
      # Active is unchanged
      assert get_session(conn, :session) == brad_id
      # Cookie's :sessions did NOT pick up the stranger id
      refute stranger_id in get_session(conn, :sessions)
    end

    test "prunes a revoked id from :sessions on a switch attempt", %{conn: conn} do
      brad = user_fixture()
      jamie = user_fixture()
      {conn, brad_id, jamie_id} = sign_in_two(conn, brad, jamie)
      :ok = Accounts.revoke_session(jamie_id)

      conn = post(conn, ~p"/workspace/account/switch", %{"session_id" => jamie_id})

      assert redirected_to(conn) == "/"
      # Active stays put; revoked id is pruned
      assert get_session(conn, :session) == brad_id
      assert get_session(conn, :sessions) == [brad_id]
    end

    test "falls through to /workspace/account when session_id param is missing",
         %{conn: conn} do
      brad = user_fixture()
      {conn, _brad_id, _jamie_id} = sign_in_two(conn, brad, user_fixture())

      conn = post(conn, ~p"/workspace/account/switch", %{})

      assert redirected_to(conn) == "/workspace/account"
    end

    test "redirects to the `next` param when it's a local path", %{conn: conn} do
      brad = user_fixture()
      jamie = user_fixture()
      {conn, _brad_id, jamie_id} = sign_in_two(conn, brad, jamie)

      conn =
        post(conn, ~p"/workspace/account/switch", %{
          "session_id" => jamie_id,
          "next" => "/ministry"
        })

      # The whole reason `next` exists: the 404-page switcher
      # collects the originating URL so the user lands back where
      # they were trying to go with the new active account.
      assert redirected_to(conn) == "/ministry"
      assert get_session(conn, :session) == jamie_id
    end

    test "ignores `next` when it's not a local path (open-redirect guard)",
         %{conn: conn} do
      brad = user_fixture()
      jamie = user_fixture()
      {conn, _brad_id, jamie_id} = sign_in_two(conn, brad, jamie)

      # Each of these would be an open-redirect oracle if honored —
      # an attacker could land a victim on an arbitrary site after a
      # session switch. We reject anything that isn't a plain
      # `/`-prefixed local path.
      for evil <- [
            "https://evil.example.com/phish",
            "//evil.example.com/phish",
            "javascript:alert(1)",
            "ministry"
          ] do
        conn =
          post(conn, ~p"/workspace/account/switch", %{
            "session_id" => jamie_id,
            "next" => evil
          })

        assert redirected_to(conn) == "/", "expected `/` when next=#{inspect(evil)}"
      end
    end
  end
end
