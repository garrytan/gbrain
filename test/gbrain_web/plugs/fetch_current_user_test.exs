defmodule GBrainWeb.Plugs.FetchCurrentUserTest do
  use GBrainWeb.ConnCase, async: true

  import Ecto.Query, only: [from: 2]
  import GBrain.TestHelpers

  alias GBrain.Accounts
  alias GBrainWeb.Plugs.FetchCurrentUser

  defp conn_with_session(opts) do
    Phoenix.ConnTest.build_conn() |> Plug.Test.init_test_session(Map.new(opts))
  end

  describe "call/2" do
    test "assigns :current_user and :current_session for a live active session" do
      user = user_fixture()
      {:ok, session} = Accounts.create_session(user)

      conn =
        conn_with_session(sessions: [session.id], session: session.id)
        |> FetchCurrentUser.call(nil)

      assert conn.assigns.current_user.id == user.id
      assert conn.assigns.current_session.id == session.id
    end

    test "assigns nil :current_user when no active session is set" do
      conn = conn_with_session(%{}) |> FetchCurrentUser.call(nil)

      assert conn.assigns.current_user == nil
      assert conn.assigns.current_session == nil
    end

    test "prunes a stale active id (revoked row) from :sessions and clears :session" do
      user = user_fixture()
      {:ok, %{id: id}} = Accounts.create_session(user)
      :ok = Accounts.revoke_session(id)

      conn =
        conn_with_session(sessions: [id], session: id)
        |> FetchCurrentUser.call(nil)

      assert conn.assigns.current_user == nil
      # Active id is cleared and the revoked id is pruned from :sessions.
      assert get_session(conn, :session) == nil
      assert get_session(conn, :sessions) == []
    end

    test "stale active leaves a sibling alive id intact" do
      # Two-user device: active is revoked, the other is still alive.
      # The plug must clear active and prune the dead id but leave the
      # alive sibling so a switch can promote it.
      a = user_fixture()
      b = user_fixture()
      {:ok, %{id: a_id}} = Accounts.create_session(a)
      {:ok, %{id: b_id}} = Accounts.create_session(b)
      :ok = Accounts.revoke_session(a_id)

      conn =
        conn_with_session(sessions: [a_id, b_id], session: a_id)
        |> FetchCurrentUser.call(nil)

      assert conn.assigns.current_user == nil
      assert get_session(conn, :session) == nil
      assert get_session(conn, :sessions) == [b_id]
    end

    test "bumps last_seen_at on a fresh request" do
      user = user_fixture()
      {:ok, session} = Accounts.create_session(user)
      # Knock last_seen_at back further than the throttle window
      # (10 min) so touch_session decides to write.
      back = DateTime.add(DateTime.utc_now(), -15 * 60, :second)

      from(s in GBrain.Accounts.Session, where: s.id == ^session.id)
      |> GBrain.Repo.update_all(set: [last_seen_at: back])

      conn_with_session(sessions: [session.id], session: session.id)
      |> FetchCurrentUser.call(nil)

      bumped = Accounts.get_active_session(session.id)
      assert DateTime.compare(bumped.last_seen_at, back) == :gt
    end

    test "throttled bump skips the DB write for a request within the throttle window" do
      user = user_fixture()
      {:ok, session} = Accounts.create_session(user)
      # last_seen_at is already "now" from create_session.
      pre = Accounts.get_active_session(session.id).last_seen_at

      conn_with_session(sessions: [session.id], session: session.id)
      |> FetchCurrentUser.call(nil)

      post = Accounts.get_active_session(session.id).last_seen_at
      # Within the throttle window (10 min) — no write.
      assert post == pre
    end

    test "an idle session (last_seen_at > 30 days ago) resolves as anonymous" do
      user = user_fixture()
      {:ok, session} = Accounts.create_session(user)
      # Push last_seen_at back 31 days.
      idle = DateTime.add(DateTime.utc_now(), -31 * 24 * 60 * 60, :second)

      from(s in GBrain.Accounts.Session, where: s.id == ^session.id)
      |> GBrain.Repo.update_all(set: [last_seen_at: idle])

      conn =
        conn_with_session(sessions: [session.id], session: session.id)
        |> FetchCurrentUser.call(nil)

      # Treated like a revoked session: no current_user, cookie pruned.
      assert conn.assigns.current_user == nil
      assert get_session(conn, :session) == nil
      assert get_session(conn, :sessions) == []
    end
  end
end
