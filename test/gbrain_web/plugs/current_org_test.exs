defmodule GBrainWeb.Plugs.CurrentOrgTest do
  use GBrainWeb.ConnCase, async: true

  alias GBrain.Orgs.Membership
  alias GBrain.Repo
  alias GBrainWeb.Plugs.CurrentOrg

  import GBrain.TestHelpers

  defp join!(user, org, role) do
    {:ok, m} =
      %{org_id: org.id, user_id: user.id, role: role}
      |> Membership.changeset()
      |> Repo.insert()

    m
  end

  defp run(conn, user, session \\ %{}) do
    conn
    |> Plug.Test.init_test_session(session)
    |> Plug.Conn.assign(:current_user, user)
    |> CurrentOrg.call(CurrentOrg.init([]))
  end

  describe "no user" do
    test "assigns nil current_org" do
      conn = run(build_conn(), nil)
      assert conn.assigns.current_org == nil
    end
  end

  describe "no session :active_org_id (fallback to first alphabetical)" do
    test "user with one org → that org" do
      user = user_fixture()
      org = org_fixture(creator: user, name: "Solo")

      conn = run(build_conn(), user)
      assert conn.assigns.current_org.id == org.id
    end

    test "user with three orgs → alphabetical first" do
      user = user_fixture()
      _a = org_fixture(creator: user, name: "Apex")
      _b = org_fixture(creator: user, name: "Beta")
      _c = org_fixture(creator: user, name: "Charlie")

      conn = run(build_conn(), user)
      assert conn.assigns.current_org.name == "Apex"
    end

    test "user with no orgs → nil" do
      user = user_fixture()
      conn = run(build_conn(), user)
      assert conn.assigns.current_org == nil
    end
  end

  describe "session :active_org_id present" do
    test "valid membership → that org" do
      user = user_fixture()
      _apex = org_fixture(creator: user, name: "Apex")
      zebra = org_fixture(creator: user, name: "Zebra")

      conn = run(build_conn(), user, %{active_org_id: zebra.id})
      assert conn.assigns.current_org.id == zebra.id
    end

    test "string org_id (from cookie) is coerced and matches" do
      user = user_fixture()
      _apex = org_fixture(creator: user, name: "Apex")
      zebra = org_fixture(creator: user, name: "Zebra")

      conn = run(build_conn(), user, %{active_org_id: Integer.to_string(zebra.id)})
      assert conn.assigns.current_org.id == zebra.id
    end

    test "stale (user not in org) → falls back to first and clears session" do
      user = user_fixture()
      apex = org_fixture(creator: user, name: "Apex")

      # An org the user has never been a member of.
      stranger_org = org_fixture(name: "Stranger")

      conn = run(build_conn(), user, %{active_org_id: stranger_org.id})

      assert conn.assigns.current_org.id == apex.id
      assert Plug.Conn.get_session(conn, :active_org_id) == nil
    end

    test "stale (org id that doesn't exist at all) → falls back" do
      user = user_fixture()
      apex = org_fixture(creator: user, name: "Apex")

      conn = run(build_conn(), user, %{active_org_id: 999_999_999})

      assert conn.assigns.current_org.id == apex.id
      assert Plug.Conn.get_session(conn, :active_org_id) == nil
    end

    test "valid membership doesn't clear the session value" do
      user = user_fixture()
      zebra = org_fixture(creator: user, name: "Zebra")

      conn = run(build_conn(), user, %{active_org_id: zebra.id})
      assert Plug.Conn.get_session(conn, :active_org_id) == zebra.id
    end

    test "user can be a non-admin member and the org still resolves" do
      user = user_fixture()
      _apex = org_fixture(creator: user, name: "Apex")
      other = org_fixture(name: "Other")
      join!(user, other, :member)

      conn = run(build_conn(), user, %{active_org_id: other.id})
      assert conn.assigns.current_org.id == other.id
    end
  end
end
