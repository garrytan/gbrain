defmodule GBrainWeb.Auth.WelcomeControllerTest do
  use GBrainWeb.ConnCase, async: false

  alias GBrain.Accounts
  alias GBrain.Accounts.User
  alias GBrain.Repo

  defp insert_user!(attrs) do
    %User{}
    |> User.changeset(Enum.into(attrs, %{}))
    |> Repo.insert!()
  end

  defp signed_in(conn, user, extra \\ %{}) do
    Plug.Test.init_test_session(conn, Map.merge(test_auth_session(user), extra))
  end

  describe "GET /welcome" do
    test "anonymous → /sign-in", %{conn: conn} do
      conn = get(conn, ~p"/welcome")
      assert redirected_to(conn) == ~p"/sign-in"
    end

    test "stale session id with no matching row bounces to /sign-in", %{conn: conn} do
      conn =
        conn
        |> Plug.Test.init_test_session(%{
          "sessions" => [99_999_999],
          "session" => 99_999_999
        })
        |> get(~p"/welcome")

      assert redirected_to(conn) == ~p"/sign-in"
    end

    test "user without a name → renders the form", %{conn: conn} do
      user = insert_user!(email: "no-name@example.com")

      body = conn |> signed_in(user) |> get(~p"/welcome") |> html_response(200)
      assert body =~ "What should we call you?"
      assert body =~ "no-name@example.com"
    end

    test "user with a name → straight to stashed destination", %{conn: conn} do
      user = insert_user!(email: "namedalready@example.com", name: "Brad")

      conn =
        conn
        |> signed_in(user, %{"post_onboarding_path" => "/checkout/harness"})
        |> get(~p"/welcome")

      assert redirected_to(conn) == "/checkout/harness"
    end

    test "user with a name and no stash → /", %{conn: conn} do
      user = insert_user!(email: "named@example.com", name: "Brad")

      conn = conn |> signed_in(user) |> get(~p"/welcome")

      assert redirected_to(conn) == ~p"/"
    end
  end

  describe "POST /welcome" do
    test "valid name persists + clears stash + follows the stashed redirect", %{conn: conn} do
      user = insert_user!(email: "no-name@example.com")

      conn =
        conn
        |> signed_in(user, %{"post_onboarding_path" => "/checkout/abilities/people-notes"})
        |> post(~p"/welcome", %{"user" => %{"name" => "Brad Gessler"}})

      assert redirected_to(conn) == "/checkout/abilities/people-notes"
      assert Phoenix.Flash.get(conn.assigns.flash, :info) =~ "Welcome"

      assert refreshed_session = get_session(conn)
      refute refreshed_session["post_onboarding_path"]

      assert Accounts.get_user(user.id).name == "Brad Gessler"
    end

    test "blank name re-renders with a validation error", %{conn: conn} do
      user = insert_user!(email: "no-name@example.com")

      conn =
        conn
        |> signed_in(user)
        |> post(~p"/welcome", %{"user" => %{"name" => "   "}})

      body = html_response(conn, 200)
      assert body =~ "What should we call you?"
      assert body =~ "can&#39;t be blank"

      assert is_nil(Accounts.get_user(user.id).name)
    end

    test "name over 80 chars re-renders with error", %{conn: conn} do
      user = insert_user!(email: "no-name@example.com")
      too_long = String.duplicate("a", 81)

      conn =
        conn
        |> signed_in(user)
        |> post(~p"/welcome", %{"user" => %{"name" => too_long}})

      body = html_response(conn, 200)
      assert body =~ "should be at most"
      assert is_nil(Accounts.get_user(user.id).name)
    end

    test "anonymous POST → /sign-in", %{conn: conn} do
      conn = post(conn, ~p"/welcome", %{"user" => %{"name" => "x"}})
      assert redirected_to(conn) == ~p"/sign-in"
    end
  end
end
