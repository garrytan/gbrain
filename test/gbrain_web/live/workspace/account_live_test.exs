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
      assert html =~ "Add another"
      assert html =~ "/auth/google?link=true"
    end

    test "disconnect removes a non-last identity", %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("s1", "one@example.com"), @tokens)

      {:ok, second} =
        Accounts.link_oauth_identity(user, :google, profile("s2", "two@example.com"), @tokens)

      conn = Plug.Test.init_test_session(conn, %{"user_id" => user.id})
      {:ok, view, _html} = live(conn, ~p"/workspace/account")

      html = view |> element("button[phx-value-id='#{second.id}']") |> render_click()
      refute html =~ "two@example.com"
      assert html =~ "one@example.com"
    end

    test "refuses to disconnect the last identity", %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("s1", "only@example.com"), @tokens)

      [identity] = Accounts.list_oauth_identities(user.id, :google)

      conn = Plug.Test.init_test_session(conn, %{"user_id" => user.id})
      {:ok, view, html} = live(conn, ~p"/workspace/account")

      # Button is disabled when only one identity exists, but test the server
      # side anyway — UI state alone isn't a security boundary.
      assert html =~ "Your last account can"
      assert html =~ "disabled"

      # Server-side refusal: event handler returns :last_identity error,
      # identity remains in the DB.
      render_hook(view, "disconnect", %{"id" => to_string(identity.id)})
      assert length(Accounts.list_oauth_identities(user.id, :google)) == 1
    end
  end
end
