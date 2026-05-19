defmodule GBrainWeb.Workspace.AccountLiveTest do
  use GBrainWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrain.Accounts
  alias GBrain.Customers
  alias GBrain.Inference.Anthropic.Key, as: AKey
  alias GBrain.Inference.Anthropic.Keys, as: AnthropicKeys
  alias GBrain.Repo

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

  describe "BYOK upstream-error banner" do
    setup %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("byok-user", "byok@example.com"), @tokens)

      # The API key section is gated on `has_billing?`, which requires a
      # Customer row.
      {:ok, _customer} = Customers.ensure_for_user(user, "cus_test_byok")

      org = org_fixture(creator: user)

      {:ok, key} =
        AnthropicKeys.set_customer_key(user, "sk-ant-fixture-test-AAAA",
          validator: fn _ -> :ok end
        )

      conn = Plug.Test.init_test_session(conn, %{"user_id" => user.id})
      %{conn: conn, user: user, org: org, key: key}
    end

    test "no banner when the key has never errored", %{conn: conn} do
      {:ok, _view, html} = live(conn, ~p"/workspace/account")

      refute html =~ "returned an error"
      refute html =~ "Open Anthropic console"
    end

    test "banner shows when last_upstream_error_at is stamped", %{conn: conn, key: key} do
      key
      |> Ecto.Changeset.change(
        last_upstream_error_at: DateTime.utc_now() |> DateTime.add(-3 * 60, :second),
        last_upstream_error_msg: "Your credit balance is too low to access the Anthropic API."
      )
      |> Repo.update!()

      {:ok, _view, html} = live(conn, ~p"/workspace/account")

      assert html =~ "Anthropic returned an error"
      assert html =~ "Your credit balance is too low"
      assert html =~ "Open Anthropic console"
      assert html =~ "console.anthropic.com"
      # relative-time formatter — 3 minutes back ⇒ "3m ago"
      assert html =~ "3m ago"
    end

    test "banner stays hidden once the stamp is cleared", %{conn: conn, key: key} do
      key
      |> Ecto.Changeset.change(
        last_upstream_error_at: DateTime.utc_now(),
        last_upstream_error_msg: "transient"
      )
      |> Repo.update!()

      Repo.update_all(AKey, set: [last_upstream_error_at: nil, last_upstream_error_msg: nil])

      {:ok, _view, html} = live(conn, ~p"/workspace/account")

      refute html =~ "returned an error"
    end
  end
end
