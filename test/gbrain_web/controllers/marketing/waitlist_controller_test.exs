defmodule GBrainWeb.Marketing.WaitlistControllerTest do
  @moduledoc """
  Regression coverage for `/waitlist/status`. The gate-coverage test
  proves users *get redirected* to this URL; this one proves the URL
  itself actually renders. Both are needed — without this, an empty
  `WaitlistHTML` module (the bug this test was added for) ships
  green CI and 500s in production.
  """

  use GBrainWeb.ConnCase, async: true

  alias GBrain.{Accounts, Waitlist}

  describe "GET /waitlist/status" do
    test "renders the status page for a signed-in unapproved user", %{conn: conn} do
      user = unapproved_user_fixture()
      conn = log_in(conn, user)

      html = conn |> get(~p"/waitlist/status") |> html_response(200)

      assert html =~ "waitlist" or html =~ "Waitlist"
      assert html =~ "Sign out"
    end

    test "redirects an anonymous request to /", %{conn: conn} do
      response = get(conn, ~p"/waitlist/status")
      assert redirected_to(response) == "/"
    end

    test "redirects an approved user to /workspace", %{conn: conn} do
      {user, entry} = unapproved_user_with_entry()
      {:ok, _} = Waitlist.approve(entry, by_id: user.id)
      conn = log_in(conn, user)

      response = get(conn, ~p"/waitlist/status")
      assert redirected_to(response) == "/workspace"
    end
  end

  defp unapproved_user_fixture do
    {user, _} = unapproved_user_with_entry()
    user
  end

  defp unapproved_user_with_entry do
    email = "unapproved-#{System.unique_integer([:positive])}@example.com"
    user = Accounts.find_or_create_user_by_email!(email)
    {:ok, entry} = Waitlist.create_entry(user, source: :post_signin)
    {user, entry}
  end

  defp log_in(conn, user) do
    conn
    |> Phoenix.ConnTest.init_test_session(%{})
    |> Plug.Conn.put_session(:user_id, user.id)
  end
end
