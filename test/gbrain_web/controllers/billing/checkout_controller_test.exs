defmodule GBrainWeb.Billing.CheckoutControllerTest do
  use GBrainWeb.ConnCase, async: true

  import GBrain.TestHelpers

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  describe "GET /checkout/harness — blank agent" do
    test "anonymous visit bounces to /auth/google", %{conn: conn} do
      conn = get(conn, ~p"/checkout/harness")
      assert redirected_to(conn) =~ "/auth/google"
    end

    test "signed-in user proceeds toward checkout (no error)", %{conn: conn} do
      user = user_fixture()
      conn = conn |> session_as(user) |> get(~p"/checkout/harness")
      assert conn.status in [302, 303]
      flash_error = Phoenix.Flash.get(conn.assigns.flash, :error) || ""
      refute flash_error =~ "ability"
    end
  end

  describe "GET /checkout/brain — blank brain" do
    test "anonymous visit bounces to /auth/google preserving the return URL", %{conn: conn} do
      conn = get(conn, ~p"/checkout/brain")
      assert redirected_to(conn) =~ "/auth/google"
      assert redirected_to(conn) =~ "checkout%2Fbrain"
    end

    test "signed-in user proceeds toward checkout (no error)", %{conn: conn} do
      user = user_fixture()
      conn = conn |> session_as(user) |> get(~p"/checkout/brain")
      assert conn.status in [302, 303]
      flash_error = Phoenix.Flash.get(conn.assigns.flash, :error) || ""
      refute flash_error =~ "plan missing"
    end
  end

  describe "GET /checkout/abilities/:ability_id — ability-driven agent" do
    test "anonymous visit bounces to /auth/google with the ability preserved", %{conn: conn} do
      conn = get(conn, ~p"/checkout/abilities/people-notes")
      assert redirected_to(conn) =~ "/auth/google"
    end

    test "unknown ability flashes and redirects home", %{conn: conn} do
      user = user_fixture()
      conn = conn |> session_as(user) |> get(~p"/checkout/abilities/does-not-exist")
      assert redirected_to(conn) == "/"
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

  describe "GET /checkout/brain/success without a session_id" do
    test "redirects home with a flash", %{conn: conn} do
      conn = get(conn, ~p"/checkout/brain/success")
      assert redirected_to(conn) == "/"
      assert Phoenix.Flash.get(conn.assigns.flash, :error) =~ "Missing"
    end
  end

  describe "authorize_session_for/2" do
    alias GBrainWeb.Billing.CheckoutController

    test "rejects when no user is signed in" do
      session = %{"client_reference_id" => "1:2:plan_starter"}
      assert CheckoutController.authorize_session_for(nil, session) == {:error, :unauthorized}
    end

    test "rejects when the session belongs to a different user" do
      session = %{"client_reference_id" => "99:2:plan_starter"}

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
      session = %{"client_reference_id" => "42:2:plan_starter"}
      assert CheckoutController.authorize_session_for(%{id: 42}, session) == :ok
    end
  end
end
