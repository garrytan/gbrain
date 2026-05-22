defmodule GBrainWeb.Workspace.AccountIdentityConfirmationLiveTest do
  use GBrainWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  alias GBrain.Accounts

  @tokens %{access_token: "t", refresh_token: "r", expires_in: 3600}

  defp profile(sub, email),
    do: %{sub: sub, email: email, email_verified: true, name: "Test", picture: nil}

  defp signed_in(conn, user_id) do
    sign_in(conn, GBrain.Accounts.get_user(user_id))
  end

  describe "auth + access" do
    test "anonymous visit redirects home", %{conn: conn} do
      assert {:error, {:redirect, %{to: "/"}}} =
               live(conn, ~p"/workspace/account/identities/1/confirmation")
    end

    test "redirects when the identity belongs to another user", %{conn: conn} do
      {:ok, owner} = Accounts.sign_in_with_oauth(:google, profile("a", "a@example.com"), @tokens)
      [owner_identity] = Accounts.list_oauth_identities(owner.id, :google)

      {:ok, intruder} =
        Accounts.sign_in_with_oauth(:google, profile("c", "c@example.com"), @tokens)

      assert {:error, {:redirect, %{to: path}}} =
               live(
                 signed_in(conn, intruder.id),
                 ~p"/workspace/account/identities/#{owner_identity.id}/confirmation"
               )

      assert path == ~p"/workspace/account"
    end

    test "refuses when this is the user's only identity", %{conn: conn} do
      # Per docs/identity-model.md a user has at most one identity per
      # provider, so every reachable Disconnect URL is targeting the
      # last identity. The page refuses to render so the user can't
      # lock themselves out.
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
end
