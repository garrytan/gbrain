defmodule GBrainWeb.Workspace.AccountLiveTest do
  use GBrainWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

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

    test "renders the read-only hero with email line", %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("s1", "one@example.com"), @tokens)

      conn = sign_in(conn, user)
      {:ok, _view, html} = live(conn, ~p"/workspace/account")

      # Headline reads "Hello, <name>." with the name as a link
      # to the profile editor. The "Signed in as" line below
      # always shows the email explicitly so the user can tell
      # which account they're on.
      assert html =~ "Hello,"
      assert html =~ ~s|href="/workspace/account/profile"|
      assert html =~ "Test"
      assert html =~ "Signed in as"
      assert html =~ "one@example.com"
    end

    test "no inline name editor — that lives on /workspace/account/profile", %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("s2", "two@example.com"), @tokens)

      conn = sign_in(conn, user)
      {:ok, _view, html} = live(conn, ~p"/workspace/account")

      # Account page is read-only; the profile form lives elsewhere.
      refute html =~ ~s|phx-submit="save-profile"|
      refute html =~ ~s|phx-change="validate-profile"|
      assert html =~ "/workspace/account/profile"
    end

    test "no Workspaces section — that lives in the global switcher", %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("s3", "three@example.com"), @tokens)

      _org = org_fixture(creator: user, name: "Alpha Org")

      conn = sign_in(conn, user)
      {:ok, _view, html} = live(conn, ~p"/workspace/account")

      # The user is a member of Alpha Org but we don't list that here.
      refute html =~ "Alpha Org"
    end

    test "hero name links to the profile editor", %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("s4", "four@example.com"), @tokens)

      conn = sign_in(conn, user)
      {:ok, _view, html} = live(conn, ~p"/workspace/account")

      # Profile editing has its own URL; the hero name is the
      # affordance to reach it. No Settings section on this page —
      # the cleanup pass dropped it so /account stays read at a
      # glance.
      assert html =~ "/workspace/account/profile"
      refute html =~ "Settings"
      refute html =~ "/workspace/account/identities\""
    end

    test "renders sign-out links", %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("s5", "five@example.com"), @tokens)

      conn = sign_in(conn, user)
      {:ok, _view, html} = live(conn, ~p"/workspace/account")

      assert html =~ "Sign out of this browser"
      assert html =~ "Sign out everywhere"
      assert html =~ "/workspace/account/sessions/sign-out-everywhere/confirmation"
    end
  end

  describe "other accounts (device sessions)" do
    test "doesn't render the section when only one account is signed in", %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("solo", "solo@example.com"), @tokens)

      conn = sign_in(conn, user)
      {:ok, _view, html} = live(conn, ~p"/workspace/account")

      refute html =~ "Other accounts"
    end
  end
end
