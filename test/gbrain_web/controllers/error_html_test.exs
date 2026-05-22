defmodule GBrainWeb.ErrorHTMLTest do
  use GBrainWeb.ConnCase, async: true

  import Phoenix.Template, only: [render_to_string: 4]
  import GBrain.TestHelpers

  alias GBrain.Accounts
  alias GBrainWeb.Auth.SessionCookie

  test "404 renders a branded page with a sign-in hint" do
    html = render_to_string(GBrainWeb.ErrorHTML, "404", "html", [])

    assert html =~ "We couldn't find that page."
    # The user's first-line recovery option is to sign in — the link
    # has to land in the rendered page or the suggestion is hollow.
    assert html =~ ~s|href="/sign-in"|
    assert html =~ "404"
  end

  describe "404 → other-accounts switcher" do
    test "renders nothing extra when the conn has no session cookie", %{conn: conn} do
      html = render_to_string(GBrainWeb.ErrorHTML, "404", "html", conn: conn)

      refute html =~ "Try one of your other accounts"
      assert html =~ ~s|href="/sign-in"|
      # The CTA stays "Sign in" (singular) when there are no other
      # accounts on the device — the "to another account" suffix is
      # the multi-account-aware form, only meaningful when accounts > 0.
      refute html =~ "Sign in to another account"
    end

    test "lists every non-active account on the device with a switch form", %{conn: conn} do
      active_user = user_fixture(name: "Active User", email: "active@example.com")
      other_user = user_fixture(name: "Other User", email: "other@example.com")

      {:ok, active_session} = Accounts.create_session(active_user, user_agent: "test")
      {:ok, other_session} = Accounts.create_session(other_user, user_agent: "test")

      conn =
        conn
        |> Phoenix.ConnTest.init_test_session(%{})
        |> SessionCookie.sign_in(active_user)

      # `sign_in/2` made the just-created session active. Append the
      # other one to the cookie's :sessions list without flipping
      # active — same shape as having signed into two accounts on one
      # device.
      conn =
        conn
        |> Plug.Conn.put_session(:sessions, [active_session.id, other_session.id])
        |> Plug.Conn.put_session(:session, active_session.id)

      html = render_to_string(GBrainWeb.ErrorHTML, "404", "html", conn: conn)

      assert html =~ "Try one of your other accounts"
      # The non-active user is offered.
      assert html =~ "Other User"
      assert html =~ "other@example.com"
      # The active user is NOT offered — switching to "yourself"
      # wouldn't help; they already got the 404 as that account.
      refute html =~ "Active User"
      refute html =~ "active@example.com"
      # The form posts to the real switcher endpoint with the right
      # session id so a click actually flips the active session.
      assert html =~ ~s|action="/workspace/account/switch"|
      assert html =~ ~s|value="#{other_session.id}"|
      # And the primary CTA acknowledges that more accounts exist.
      assert html =~ "Sign in to another account"
    end
  end

  test "500 renders a branded page" do
    html = render_to_string(GBrainWeb.ErrorHTML, "500", "html", [])

    assert html =~ "Something on our end gave out."
    assert html =~ "500"
  end

  test "unknown status codes fall through to the Phoenix status line" do
    # No 418.html template — should still render readable text.
    # Phoenix.Template HTML-escapes the apostrophe ("I'm" → "I&#39;m").
    assert render_to_string(GBrainWeb.ErrorHTML, "418", "html", []) == "I&#39;m a teapot"
  end
end
