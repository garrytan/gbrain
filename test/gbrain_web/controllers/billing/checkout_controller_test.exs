defmodule GBrainWeb.Billing.CheckoutControllerTest do
  use GBrainWeb.ConnCase, async: true

  import GBrain.TestHelpers

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  describe "GET /checkout/harness — tier picker" do
    test "anonymous visit bounces to /sign-in", %{conn: conn} do
      conn = get(conn, ~p"/checkout/harness")
      assert redirected_to(conn) =~ "/sign-in"
    end

    test "signed-in user sees a picker with every sellable tier", %{conn: conn} do
      user = user_fixture()
      conn = conn |> session_as(user) |> get(~p"/checkout/harness")
      body = html_response(conn, 200)

      for plan <- GBrain.Plans.sellable() do
        assert body =~ plan.name,
               "expected the picker to list the #{plan.name} tier"
      end

      # Comp / internal tiers (price 0) like bring-your-own-key are
      # not on the picker — they're only reachable via promo links.
      refute body =~ "Bring your own key",
             "comp tiers must not leak into the public picker"
    end
  end

  describe "POST /checkout/credit-pack — buy a credit pack" do
    test "anonymous POST bounces to /sign-in with the credit-pack URL preserved",
         %{conn: conn} do
      conn = post(conn, ~p"/checkout/credit-pack")
      assert redirected_to(conn) =~ "/sign-in"
      assert redirected_to(conn) =~ "credit-pack"
    end
  end

  describe "GET /checkout/harness/:plan_id — start checkout" do
    test "anonymous visit bounces to /sign-in with the plan preserved", %{conn: conn} do
      conn = get(conn, ~p"/checkout/harness/explorer")
      assert redirected_to(conn) =~ "/sign-in"
      assert redirected_to(conn) =~ "explorer"
    end

    test "unknown plan flashes and returns to the picker", %{conn: conn} do
      user = user_fixture()
      conn = conn |> session_as(user) |> get(~p"/checkout/harness/does-not-exist")
      assert redirected_to(conn) == "/checkout/harness"
      assert Phoenix.Flash.get(conn.assigns.flash, :error) =~ "doesn't exist"
    end
  end

  describe "GET /checkout/success without a session_id" do
    test "redirects home with a flash", %{conn: conn} do
      conn = get(conn, ~p"/checkout/success")
      assert redirected_to(conn) == "/"
      assert Phoenix.Flash.get(conn.assigns.flash, :error) =~ "Missing"
    end
  end

  describe "authorize_session_for/2" do
    alias GBrainWeb.Billing.CheckoutController

    test "rejects when no user is signed in" do
      session = %{"client_reference_id" => "1:2:plan_explorer"}
      assert CheckoutController.authorize_session_for(nil, session) == {:error, :unauthorized}
    end

    test "rejects when the session belongs to a different user" do
      session = %{"client_reference_id" => "99:2:plan_explorer"}

      assert CheckoutController.authorize_session_for(%{id: 1}, session) ==
               {:error, :unauthorized}
    end

    test "rejects on a malformed client_reference_id" do
      assert CheckoutController.authorize_session_for(%{id: 1}, %{}) ==
               {:error, :unauthorized}

      assert CheckoutController.authorize_session_for(%{id: 1}, %{
               "client_reference_id" => "garbage"
             }) == {:error, :unauthorized}
    end

    test "accepts when the user_id matches" do
      session = %{"client_reference_id" => "42:2:plan_explorer"}
      assert CheckoutController.authorize_session_for(%{id: 42}, session) == :ok
    end
  end
end
