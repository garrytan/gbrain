defmodule GStackWeb.Billing.CheckoutControllerTest do
  use GStackWeb.ConnCase, async: true

  import GStack.TestHelpers

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  describe "GET /checkout/start" do
    test "anonymous visit bounces to /auth/google with the ability preserved", %{conn: conn} do
      conn = get(conn, ~p"/checkout/start?ability=people-notes")
      assert redirected_to(conn) == "/auth/google?ability=people-notes"
    end

    test "missing ability flashes and redirects home", %{conn: conn} do
      user = user_fixture()
      conn = conn |> session_as(user) |> get(~p"/checkout/start")
      assert redirected_to(conn) == "/"
      assert Phoenix.Flash.get(conn.assigns.flash, :error) =~ "ability"
    end

    test "unknown ability flashes and redirects home", %{conn: conn} do
      user = user_fixture()
      conn = conn |> session_as(user) |> get(~p"/checkout/start?ability=does-not-exist")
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
end
