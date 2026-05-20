defmodule GBrainWeb.Gates.WaitlistTest do
  @moduledoc """
  Unit coverage for `GBrainWeb.Gates.Waitlist.call/2`.

  The router-walk coverage test (waitlist_coverage_test) proves the
  gate is *wired into* every `:gated` route and halts denied
  requests. This file proves the four user-state outcomes the gate
  itself is responsible for, in isolation:

      * anonymous       → halt + 302 → /
      * unapproved user → halt + 302 → /waitlist/status
      * approved user   → pass through (no halt, no redirect)
      * admin user      → pass through (admin-bypass, so flipping the
                          gate on can't lock admins out of their own site)

  Without the approved/admin pass-through cases here, a regression
  that makes the gate halt unconditionally would still pass the
  router-walk test (which only asserts denials).
  """

  use GBrainWeb.ConnCase, async: false

  alias GBrain.{Accounts, Waitlist}
  alias GBrainWeb.Gates.Waitlist, as: Gate

  setup do
    prior = Application.get_env(:gbrain, :admin_emails)
    Application.put_env(:gbrain, :admin_emails, ["admin@example.test"])

    on_exit(fn ->
      if prior == nil,
        do: Application.delete_env(:gbrain, :admin_emails),
        else: Application.put_env(:gbrain, :admin_emails, prior)
    end)

    :ok
  end

  describe "call/2" do
    test "anonymous request on a non-`/` path: halts and redirects to /", %{conn: conn} do
      out = conn |> Map.put(:request_path, "/workspace") |> assign_user(nil) |> Gate.call([])

      assert out.halted
      assert redirected_to(out) == "/"
    end

    test "anonymous request on `/`: passes through (terminus — `/` IS the waitlist landing)",
         %{conn: conn} do
      # Without this carve-out the gate would redirect `/` → `/`,
      # an infinite loop now that the marketing scope is itself
      # gated. The chameleon homepage controller renders the
      # waitlist sign-in cta for anonymous visitors.
      out = conn |> Map.put(:request_path, "/") |> assign_user(nil) |> Gate.call([])

      refute out.halted
      assert get_resp_header(out, "location") == []
    end

    test "signed-in unapproved user: halts and redirects to /waitlist/status",
         %{conn: conn} do
      user = pending_user_fixture()
      out = conn |> assign_user(user) |> Gate.call([])

      assert out.halted
      assert redirected_to(out) == "/waitlist/status"
    end

    test "signed-in approved user: passes through", %{conn: conn} do
      user = approved_user_fixture()
      out = conn |> assign_user(user) |> Gate.call([])

      refute out.halted
      assert get_resp_header(out, "location") == []
    end

    test "admin user: passes through even without an approved waitlist entry",
         %{conn: conn} do
      # No Waitlist.create_entry — the admin bypass shouldn't depend
      # on any waitlist row existing.
      user = Accounts.find_or_create_user_by_email!("admin@example.test")
      out = conn |> assign_user(user) |> Gate.call([])

      refute out.halted
      assert get_resp_header(out, "location") == []
    end
  end

  defp assign_user(conn, user), do: Plug.Conn.assign(conn, :current_user, user)

  defp pending_user_fixture do
    email = "pending-#{System.unique_integer([:positive])}@example.com"
    user = Accounts.find_or_create_user_by_email!(email)
    {:ok, _} = Waitlist.create_entry(user, source: :post_signin)
    user
  end

  defp approved_user_fixture do
    email = "approved-#{System.unique_integer([:positive])}@example.com"
    user = Accounts.find_or_create_user_by_email!(email)
    {:ok, entry} = Waitlist.create_entry(user, source: :post_signin)
    {:ok, _} = Waitlist.approve(entry, by_id: user.id)
    user
  end
end
