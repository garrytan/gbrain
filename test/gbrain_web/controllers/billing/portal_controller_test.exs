defmodule GBrainWeb.Billing.PortalControllerTest do
  use GBrainWeb.ConnCase, async: true

  import GBrain.TestHelpers

  alias GBrain.Customers

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  describe "GET /billing/portal" do
    test "anonymous visit bounces home with a flash", %{conn: conn} do
      conn = get(conn, ~p"/billing/portal")

      assert redirected_to(conn) == "/"
      assert Phoenix.Flash.get(conn.assigns.flash, :error) =~ "Sign in"
    end

    test "signed-in user with no Customer row bounces to /workspace/account with a flash",
         %{conn: conn} do
      user = user_fixture()

      conn = conn |> session_as(user) |> get(~p"/billing/portal")

      assert redirected_to(conn) == "/workspace/account"
      assert Phoenix.Flash.get(conn.assigns.flash, :info) =~ "haven't started"
    end

    test "signed-in user with a Customer row attempts the portal call (failure → flash + bounce)",
         %{conn: conn} do
      # No Stripe API key in test env, so Stripe.create_billing_portal_session
      # returns {:error, ...}. The controller's error branch should put the
      # generic "Couldn't open the billing portal" flash and bounce to the
      # account page — never crash, never leak the upstream error.
      user = user_fixture()
      {:ok, _customer} = Customers.ensure_for_user(user, "cus_test_smoke")

      conn = conn |> session_as(user) |> get(~p"/billing/portal")

      assert redirected_to(conn) == "/workspace/account"
      assert Phoenix.Flash.get(conn.assigns.flash, :error) =~ "Couldn't open"
    end
  end
end
