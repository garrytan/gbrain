defmodule GBrainWeb.Workspace.AccountIdentityConfirmationLiveTest do
  use GBrainWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  alias GBrain.Accounts

  @tokens %{access_token: "t", refresh_token: "r", expires_in: 3600}

  defp profile(sub, email),
    do: %{sub: sub, email: email, email_verified: true, name: "Test", picture: nil}

  defp signed_in(conn, user_id) do
    Plug.Test.init_test_session(conn, %{"user_id" => user_id})
  end

  describe "auth + access" do
    test "anonymous visit redirects home", %{conn: conn} do
      assert {:error, {:redirect, %{to: "/"}}} =
               live(conn, ~p"/workspace/account/identities/1/confirmation")
    end

    test "redirects when the identity isn't yours", %{conn: conn} do
      {:ok, owner} = Accounts.sign_in_with_oauth(:google, profile("a", "a@example.com"), @tokens)

      {:ok, _} =
        Accounts.link_oauth_identity(owner, :google, profile("b", "b@example.com"), @tokens)

      {:ok, intruder} =
        Accounts.sign_in_with_oauth(:google, profile("c", "c@example.com"), @tokens)

      [stranger_identity | _] = Accounts.list_oauth_identities(owner.id, :google)

      assert {:error, {:redirect, %{to: path}}} =
               live(
                 signed_in(conn, intruder.id),
                 ~p"/workspace/account/identities/#{stranger_identity.id}/confirmation"
               )

      assert path == ~p"/workspace/account"
    end

    test "refuses when this is the user's only identity", %{conn: conn} do
      {:ok, user} = Accounts.sign_in_with_oauth(:google, profile("a", "a@example.com"), @tokens)
      [identity] = Accounts.list_oauth_identities(user.id, :google)

      assert {:error, {:redirect, %{to: path}}} =
               live(
                 signed_in(conn, user.id),
                 ~p"/workspace/account/identities/#{identity.id}/confirmation"
               )

      assert path == ~p"/workspace/account"
    end
  end

  describe "render + submit" do
    setup %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("s1", "one@example.com"), @tokens)

      {:ok, second} =
        Accounts.link_oauth_identity(user, :google, profile("s2", "two@example.com"), @tokens)

      conn = signed_in(conn, user.id)
      {:ok, conn: conn, user: user, identity: second}
    end

    test "shows the consequences for the targeted identity", %{
      conn: conn,
      identity: identity
    } do
      {:ok, _lv, html} =
        live(conn, ~p"/workspace/account/identities/#{identity.id}/confirmation")

      assert html =~ "Disconnect two@example.com?"
      assert html =~ "no longer sign in with two@example.com"
      # HEEx escapes apostrophes — match the encoded form.
      assert html =~ "Other Google accounts you&#39;ve linked stay connected"
    end

    test "answer=yes removes the identity and redirects", %{
      conn: conn,
      user: user,
      identity: identity
    } do
      {:ok, lv, _} = live(conn, ~p"/workspace/account/identities/#{identity.id}/confirmation")

      assert {:error, {:redirect, %{to: path}}} =
               lv
               |> form("form", confirmation: %{answer: "yes"})
               |> render_submit()

      assert path == ~p"/workspace/account"
      emails = Accounts.list_oauth_identities(user.id, :google) |> Enum.map(& &1.email)
      refute "two@example.com" in emails
      assert "one@example.com" in emails
    end

    test "the Cancel link points back to the account page (no submit needed)", %{
      conn: conn,
      identity: identity
    } do
      # The component renders the No path as a Link, not a form submit.
      # Users never POST `answer=no` from the rendered page — they click
      # Cancel and navigate. Asserting the link target is enough.
      {:ok, _lv, html} =
        live(conn, ~p"/workspace/account/identities/#{identity.id}/confirmation")

      assert html =~ ~s|href="/workspace/account"|
    end
  end
end
