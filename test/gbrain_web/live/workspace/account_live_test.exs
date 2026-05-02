defmodule GBrainWeb.Workspace.AccountLiveTest do
  use GBrainWeb.ConnCase, async: true

  import Phoenix.LiveViewTest

  alias GBrain.Accounts

  @tokens %{access_token: "t", refresh_token: "r", expires_in: 3600}

  defp profile(sub, email),
    do: %{sub: sub, email: email, email_verified: true, name: "Test", picture: nil}

  describe "GET /account" do
    test "redirects signed-out users to /", %{conn: conn} do
      conn =
        conn
        |> Plug.Test.init_test_session(%{})
        |> get(~p"/workspace/account")

      assert redirected_to(conn) == "/"
    end

    test "lists linked Gmails and shows add-another link", %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("s1", "one@example.com"), @tokens)

      {:ok, _} =
        Accounts.link_oauth_identity(user, :google, profile("s2", "two@example.com"), @tokens)

      conn = Plug.Test.init_test_session(conn, %{"user_id" => user.id})
      {:ok, _view, html} = live(conn, ~p"/workspace/account")

      assert html =~ "one@example.com"
      assert html =~ "two@example.com"
      assert html =~ "Add Google account"
      assert html =~ "/auth/google?link=true"
    end

    test "Disconnect link points at the confirmation route for non-last identities", %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("s1", "one@example.com"), @tokens)

      {:ok, second} =
        Accounts.link_oauth_identity(user, :google, profile("s2", "two@example.com"), @tokens)

      conn = Plug.Test.init_test_session(conn, %{"user_id" => user.id})
      {:ok, _view, html} = live(conn, ~p"/workspace/account")

      assert html =~ "/workspace/account/identities/#{second.id}/confirmation"
    end

    test "refuses the Disconnect link when only one identity is left", %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("s1", "only@example.com"), @tokens)

      conn = Plug.Test.init_test_session(conn, %{"user_id" => user.id})
      {:ok, _view, html} = live(conn, ~p"/workspace/account")

      assert html =~ "Your last identity can"
      # No control rendered at all — the helper paragraph below the
      # list explains why. Faking a disabled span (role=button +
      # aria-disabled) was an accessibility anti-pattern.
      refute html =~ "/workspace/account/identities/"
      refute html =~ "Disconnect"
    end
  end
end
