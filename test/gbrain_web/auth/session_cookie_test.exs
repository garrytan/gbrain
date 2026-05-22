defmodule GBrainWeb.Auth.SessionCookieTest do
  use GBrainWeb.ConnCase, async: true

  import GBrain.TestHelpers

  alias GBrain.Accounts
  alias GBrain.Accounts.Session
  alias GBrainWeb.Auth.SessionCookie

  defp blank_conn, do: Phoenix.ConnTest.build_conn() |> Plug.Test.init_test_session(%{})

  defp conn_with_session(opts) do
    Phoenix.ConnTest.build_conn() |> Plug.Test.init_test_session(Map.new(opts))
  end

  describe "sign_in/2" do
    test "creates a session row and stamps the cookie" do
      user = user_fixture()

      conn = SessionCookie.sign_in(blank_conn(), user)

      assert [id] = get_session(conn, :sessions)
      assert get_session(conn, :session) == id
      assert %Session{user_id: user_id, revoked_at: nil} = Accounts.get_active_session(id)
      assert user_id == user.id
    end

    test "appends to an existing :sessions list when a second user signs in" do
      brad = user_fixture(email: "brad@example.com")
      jamie = user_fixture(email: "jamie@example.com")

      conn = SessionCookie.sign_in(blank_conn(), brad)
      [brad_id] = get_session(conn, :sessions)

      conn = SessionCookie.sign_in(conn, jamie)

      assert [^brad_id, jamie_id] = get_session(conn, :sessions)
      assert get_session(conn, :session) == jamie_id
      # Both rows are alive
      assert Accounts.get_active_session(brad_id) != nil
      assert Accounts.get_active_session(jamie_id) != nil
    end

    test "captures user_agent and ip on the new row" do
      user = user_fixture()

      conn =
        blank_conn()
        |> Plug.Conn.put_req_header("user-agent", "TestAgent/1.0")

      conn = SessionCookie.sign_in(conn, user)

      [id] = get_session(conn, :sessions)
      session = Accounts.get_active_session(id)
      assert session.user_agent == "TestAgent/1.0"
      # The conn's remote_ip is the loopback tuple in tests
      assert session.signed_in_from_ip == "127.0.0.1"
    end
  end

  describe "set_active/2" do
    test "switches :session to a different id in the :sessions list" do
      a = user_fixture()
      b = user_fixture()
      {:ok, %{id: a_id}} = Accounts.create_session(a)
      {:ok, %{id: b_id}} = Accounts.create_session(b)

      conn = conn_with_session(sessions: [a_id, b_id], session: a_id)
      conn = SessionCookie.set_active(conn, b_id)

      assert get_session(conn, :session) == b_id
      assert get_session(conn, :sessions) == [a_id, b_id]
    end

    test "accepts a string id (form param shape)" do
      user = user_fixture()
      other = user_fixture()
      {:ok, %{id: a_id}} = Accounts.create_session(user)
      {:ok, %{id: b_id}} = Accounts.create_session(other)

      conn = conn_with_session(sessions: [a_id, b_id], session: a_id)
      conn = SessionCookie.set_active(conn, Integer.to_string(b_id))

      assert get_session(conn, :session) == b_id
    end

    test "silently no-ops when id is not in :sessions list" do
      user = user_fixture()
      {:ok, %{id: a_id}} = Accounts.create_session(user)

      conn = conn_with_session(sessions: [a_id], session: a_id)
      conn = SessionCookie.set_active(conn, 999_999_999)

      assert get_session(conn, :session) == a_id
      assert get_session(conn, :sessions) == [a_id]
    end

    test "prunes id from :sessions when the row is revoked" do
      user = user_fixture()
      other = user_fixture()
      {:ok, %{id: a_id}} = Accounts.create_session(user)
      {:ok, %{id: b_id}} = Accounts.create_session(other)
      :ok = Accounts.revoke_session(b_id)

      conn = conn_with_session(sessions: [a_id, b_id], session: a_id)
      conn = SessionCookie.set_active(conn, b_id)

      # Active stays put; revoked id is gone from the list
      assert get_session(conn, :session) == a_id
      assert get_session(conn, :sessions) == [a_id]
    end

    test "rejects non-integer, non-numeric strings" do
      user = user_fixture()
      {:ok, %{id: a_id}} = Accounts.create_session(user)

      conn = conn_with_session(sessions: [a_id], session: a_id)
      conn = SessionCookie.set_active(conn, "not-a-number")

      assert get_session(conn, :session) == a_id
    end

    test "rejects nil" do
      user = user_fixture()
      {:ok, %{id: a_id}} = Accounts.create_session(user)

      conn = conn_with_session(sessions: [a_id], session: a_id)
      conn = SessionCookie.set_active(conn, nil)

      assert get_session(conn, :session) == a_id
    end
  end

  describe "sign_out_active/1" do
    test "drops the cookie entirely when the active was the only id" do
      user = user_fixture()
      conn = SessionCookie.sign_in(blank_conn(), user)
      [id] = get_session(conn, :sessions)

      conn = SessionCookie.sign_out_active(conn)

      # Plug marks the session to be dropped on response send. In a
      # test conn the in-memory map survives, but the marker is what
      # the cookie writer keys off.
      assert conn.private[:plug_session_info] == :drop
      # Row is revoked.
      assert Accounts.get_active_session(id) == nil
    end

    test "promotes the next id to active when multiple sessions exist" do
      brad = user_fixture()
      jamie = user_fixture()
      {:ok, %{id: brad_id}} = Accounts.create_session(brad)
      {:ok, %{id: jamie_id}} = Accounts.create_session(jamie)

      conn = conn_with_session(sessions: [brad_id, jamie_id], session: jamie_id)
      conn = SessionCookie.sign_out_active(conn)

      assert get_session(conn, :session) == brad_id
      assert get_session(conn, :sessions) == [brad_id]
      # Only the active row got revoked; the promoted one is still alive
      assert Accounts.get_active_session(brad_id) != nil
      assert Accounts.get_active_session(jamie_id) == nil
    end

    test "drops the cookie when no active session is set" do
      conn = blank_conn() |> SessionCookie.sign_out_active()

      assert get_session(conn, :session) == nil
    end
  end

  describe "sign_out/2" do
    test "removes a non-active id without disturbing the active session" do
      brad = user_fixture()
      jamie = user_fixture()
      {:ok, %{id: brad_id}} = Accounts.create_session(brad)
      {:ok, %{id: jamie_id}} = Accounts.create_session(jamie)

      conn = conn_with_session(sessions: [brad_id, jamie_id], session: brad_id)
      conn = SessionCookie.sign_out(conn, jamie_id)

      assert get_session(conn, :session) == brad_id
      assert get_session(conn, :sessions) == [brad_id]
      # Jamie's row is revoked; Brad's stays
      assert Accounts.get_active_session(jamie_id) == nil
      assert Accounts.get_active_session(brad_id) != nil
    end

    test "promotes another id when removing the active session" do
      brad = user_fixture()
      jamie = user_fixture()
      {:ok, %{id: brad_id}} = Accounts.create_session(brad)
      {:ok, %{id: jamie_id}} = Accounts.create_session(jamie)

      conn = conn_with_session(sessions: [brad_id, jamie_id], session: brad_id)
      conn = SessionCookie.sign_out(conn, brad_id)

      assert get_session(conn, :session) == jamie_id
      assert get_session(conn, :sessions) == [jamie_id]
    end

    test "no-ops when id is not in :sessions" do
      user = user_fixture()
      {:ok, %{id: a_id}} = Accounts.create_session(user)

      conn = conn_with_session(sessions: [a_id], session: a_id)
      conn = SessionCookie.sign_out(conn, 999_999_999)

      assert get_session(conn, :session) == a_id
      assert get_session(conn, :sessions) == [a_id]
    end
  end

  describe "sign_out_all/1" do
    test "revokes every row in :sessions and drops the cookie" do
      brad = user_fixture()
      jamie = user_fixture()
      {:ok, %{id: brad_id}} = Accounts.create_session(brad)
      {:ok, %{id: jamie_id}} = Accounts.create_session(jamie)

      conn = conn_with_session(sessions: [brad_id, jamie_id], session: brad_id)
      conn = SessionCookie.sign_out_all(conn)

      assert conn.private[:plug_session_info] == :drop
      assert Accounts.get_active_session(brad_id) == nil
      assert Accounts.get_active_session(jamie_id) == nil
    end
  end

  describe "current_user/1" do
    test "returns the user when active id points at an alive row" do
      user = user_fixture()
      conn = SessionCookie.sign_in(blank_conn(), user)

      assert %{id: user_id} = SessionCookie.current_user(conn)
      assert user_id == user.id
    end

    test "returns nil when active id points at a revoked row" do
      user = user_fixture()
      conn = SessionCookie.sign_in(blank_conn(), user)
      [id] = get_session(conn, :sessions)
      :ok = Accounts.revoke_session(id)

      assert SessionCookie.current_user(conn) == nil
    end

    test "returns nil when there is no active session" do
      assert SessionCookie.current_user(blank_conn()) == nil
    end
  end

  describe "user_from_socket_session/1" do
    test "resolves a user from a string-keyed session map (LV path)" do
      user = user_fixture()
      {:ok, %{id: id}} = Accounts.create_session(user)

      assert %{id: user_id} = SessionCookie.user_from_socket_session(%{"session" => id})
      assert user_id == user.id
    end

    test "resolves a user from an atom-keyed session map" do
      user = user_fixture()
      {:ok, %{id: id}} = Accounts.create_session(user)

      assert %{id: user_id} = SessionCookie.user_from_socket_session(%{session: id})
      assert user_id == user.id
    end

    test "returns nil for a revoked session id" do
      user = user_fixture()
      {:ok, %{id: id}} = Accounts.create_session(user)
      :ok = Accounts.revoke_session(id)

      assert SessionCookie.user_from_socket_session(%{"session" => id}) == nil
    end

    test "returns nil for an empty / unrecognized map" do
      assert SessionCookie.user_from_socket_session(%{}) == nil
      assert SessionCookie.user_from_socket_session(nil) == nil
    end
  end

  describe "list/1 and active_id/1" do
    test "list/1 returns the cookie's :sessions list, or [] when missing" do
      user = user_fixture()
      {:ok, %{id: id}} = Accounts.create_session(user)

      assert SessionCookie.list(conn_with_session(sessions: [id], session: id)) == [id]
      assert SessionCookie.list(blank_conn()) == []
    end

    test "active_id/1 returns the cookie's :session, or nil" do
      user = user_fixture()
      {:ok, %{id: id}} = Accounts.create_session(user)

      assert SessionCookie.active_id(conn_with_session(sessions: [id], session: id)) == id
      assert SessionCookie.active_id(blank_conn()) == nil
    end
  end
end
