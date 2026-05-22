defmodule GBrainWeb.Workspace.SessionsControllerTest do
  use GBrainWeb.ConnCase, async: true

  import GBrain.TestHelpers

  alias GBrain.Accounts

  describe "DELETE /workspace/account/sessions/:id" do
    test "revokes another of the user's own sessions and prunes its id from the cookie",
         %{conn: conn} do
      # "Sign me out of my phone, while I'm still signed in on my
      # laptop." Same user, two sessions in the cookie's :sessions
      # list — the user signs out of one row from the laptop's
      # browser.
      brad = user_fixture()
      {:ok, %{id: laptop_id}} = Accounts.create_session(brad)
      {:ok, %{id: phone_id}} = Accounts.create_session(brad)

      conn =
        conn
        |> Plug.Test.init_test_session(%{
          sessions: [laptop_id, phone_id],
          session: laptop_id
        })

      conn = delete(conn, ~p"/workspace/account/sessions/#{phone_id}")

      assert redirected_to(conn) == ~p"/workspace/account"
      # Laptop session unchanged
      assert get_session(conn, :session) == laptop_id
      assert get_session(conn, :sessions) == [laptop_id]
      # Phone row revoked
      assert Accounts.get_active_session(phone_id) == nil
      assert Accounts.get_active_session(laptop_id) != nil
    end

    test "signing out the active session promotes another id to active", %{conn: conn} do
      brad = user_fixture()
      {:ok, %{id: laptop_id}} = Accounts.create_session(brad)
      {:ok, %{id: phone_id}} = Accounts.create_session(brad)

      conn =
        conn
        |> Plug.Test.init_test_session(%{
          sessions: [laptop_id, phone_id],
          session: laptop_id
        })

      conn = delete(conn, ~p"/workspace/account/sessions/#{laptop_id}")

      assert redirected_to(conn) == ~p"/workspace/account"
      assert get_session(conn, :session) == phone_id
      assert get_session(conn, :sessions) == [phone_id]
    end

    test "refuses to revoke a session belonging to a different user", %{conn: conn} do
      brad = user_fixture()
      stranger = user_fixture()
      {:ok, %{id: brad_id}} = Accounts.create_session(brad)
      {:ok, %{id: stranger_id}} = Accounts.create_session(stranger)

      conn =
        conn
        |> Plug.Test.init_test_session(%{
          sessions: [brad_id],
          session: brad_id
        })

      conn = delete(conn, ~p"/workspace/account/sessions/#{stranger_id}")

      # Silent no-op redirect — does not disclose whose row it was.
      assert redirected_to(conn) == ~p"/workspace/account"
      assert Accounts.get_active_session(stranger_id) != nil
    end

    test "anonymous users are bounced to /sign-in", %{conn: conn} do
      brad = user_fixture()
      {:ok, %{id: id}} = Accounts.create_session(brad)

      conn = delete(conn, ~p"/workspace/account/sessions/#{id}")

      # Anonymous deletes never touch the row.
      assert redirected_to(conn) == ~p"/sign-in"
      assert Accounts.get_active_session(id) != nil
    end
  end

  describe "GET /workspace/account/sessions/sign-out-everywhere/confirmation" do
    test "renders the confirmation page with the active-session count", %{conn: conn} do
      brad = user_fixture()
      {:ok, _} = Accounts.create_session(brad)
      {:ok, _} = Accounts.create_session(brad)
      {:ok, %{id: id}} = Accounts.create_session(brad)

      conn =
        conn
        |> Plug.Test.init_test_session(%{sessions: [id], session: id})
        |> get(~p"/workspace/account/sessions/sign-out-everywhere/confirmation")

      body = html_response(conn, 200)
      assert body =~ "Sign out everywhere?"
      # 3 active sessions (the three we just created).
      assert body =~ "3 active sessions right now"
    end

    test "anonymous users are bounced to /sign-in", %{conn: conn} do
      conn = get(conn, ~p"/workspace/account/sessions/sign-out-everywhere/confirmation")

      assert redirected_to(conn) == ~p"/sign-in"
    end
  end

  describe "POST /workspace/account/sessions/sign-out-everywhere" do
    test "revokes every session for the user and drops this device's cookie",
         %{conn: conn} do
      brad = user_fixture()
      {:ok, %{id: phone_id}} = Accounts.create_session(brad)
      {:ok, %{id: laptop_id}} = Accounts.create_session(brad)

      conn =
        conn
        |> Plug.Test.init_test_session(%{sessions: [laptop_id], session: laptop_id})
        |> post(~p"/workspace/account/sessions/sign-out-everywhere")

      assert redirected_to(conn) == "/"
      assert conn.private[:plug_session_info] == :drop
      # Both rows revoked — including the one this device didn't carry.
      assert Accounts.get_active_session(phone_id) == nil
      assert Accounts.get_active_session(laptop_id) == nil
    end

    test "anonymous users are bounced to /sign-in", %{conn: conn} do
      conn = post(conn, ~p"/workspace/account/sessions/sign-out-everywhere")

      assert redirected_to(conn) == ~p"/sign-in"
    end
  end
end
