defmodule GBrainWeb.Workspace.AccountProfileLiveTest do
  use GBrainWeb.ConnCase, async: true

  import Phoenix.LiveViewTest

  alias GBrain.Accounts
  alias GBrain.Repo

  @tokens %{access_token: "t", refresh_token: "r", expires_in: 3600}

  defp profile(sub, email),
    do: %{sub: sub, email: email, email_verified: true, name: "Test", picture: nil}

  describe "GET /workspace/account/profile" do
    test "redirects signed-out users to /", %{conn: conn} do
      conn =
        conn
        |> Plug.Test.init_test_session(%{})
        |> get(~p"/workspace/account/profile")

      assert redirected_to(conn) == "/"
    end

    test "renders the name input + breadcrumb back to /account", %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("p1", "p1@example.com"), @tokens)

      conn = sign_in(conn, user)
      {:ok, _view, html} = live(conn, ~p"/workspace/account/profile")

      assert html =~ ~s|id="profile_name"|
      assert html =~ "← Back to account"
      assert html =~ "/workspace/account"
    end
  end

  describe "profile form" do
    setup %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("prof-user", "prof@example.com"), @tokens)

      conn = sign_in(conn, user)
      %{conn: conn, user: user}
    end

    test "validate-profile mirrors the typed name back into the input", %{conn: conn} do
      {:ok, lv, _} = live(conn, ~p"/workspace/account/profile")

      html =
        lv
        |> form("form[phx-change=validate-profile]", profile: %{name: "Different Name"})
        |> render_change()

      assert html =~ "Different Name"
    end

    test "save-profile persists the trimmed name and shows a flash", %{conn: conn, user: user} do
      {:ok, lv, _} = live(conn, ~p"/workspace/account/profile")

      html =
        lv
        |> form("form[phx-submit=save-profile]", profile: %{name: "  New Display Name  "})
        |> render_submit()

      assert html =~ "Saved."
      assert html =~ "New Display Name"
      assert Repo.get!(GBrain.Accounts.User, user.id).name == "New Display Name"
    end

    test "save-profile with a blank name renders the changeset error", %{conn: conn, user: user} do
      original = user.name

      {:ok, lv, _} = live(conn, ~p"/workspace/account/profile")

      html =
        lv
        |> form("form[phx-submit=save-profile]", profile: %{name: ""})
        |> render_submit()

      refute html =~ "Saved."
      assert html =~ "can&#39;t be blank"
      assert Repo.get!(GBrain.Accounts.User, user.id).name == original
    end
  end
end
