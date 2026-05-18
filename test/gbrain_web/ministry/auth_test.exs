defmodule GBrainWeb.Ministry.AuthTest do
  use GBrainWeb.ConnCase, async: false

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrainWeb.Ministry.Auth

  # The admin section is gated by an email allow-list. These tests
  # are a hard requirement — accidentally widening the gate would let
  # any signed-in user inspect everyone else's brains. The denial
  # paths must 404, not 403, so the section's existence isn't even
  # discoverable.

  setup do
    prior = Application.get_env(:gbrain, :admin_emails)

    Application.put_env(:gbrain, :admin_emails, [
      "brad@overton.xyz",
      "jamison@overton.xyz"
    ])

    on_exit(fn ->
      if prior do
        Application.put_env(:gbrain, :admin_emails, prior)
      else
        Application.delete_env(:gbrain, :admin_emails)
      end
    end)

    :ok
  end

  defp signed_in(conn, user_id) do
    Plug.Test.init_test_session(conn, %{"user_id" => user_id})
  end

  describe "admin?/1" do
    test "rejects nil (anonymous)" do
      refute Auth.admin?(nil)
    end

    test "rejects users not on the allow-list" do
      user = user_fixture(email: "stranger@example.com")
      refute Auth.admin?(user)
    end

    test "accepts users on the allow-list" do
      user = user_fixture(email: "brad@overton.xyz")
      assert Auth.admin?(user)
    end

    test "is case-insensitive on email" do
      user = user_fixture(email: "Brad@Overton.XYZ")
      assert Auth.admin?(user)
    end
  end

  # `assert_error_sent` expects the function to raise, but Phoenix's
  # test endpoint catches `Phoenix.Router.NoRouteError` and turns it
  # into a regular 404 response — the test sees "404 without error."
  # Asserting on response status directly is what we actually care
  # about: the visitor gets 404, not 200, not 403.
  defp expect_404(conn, path) do
    try do
      response = get(conn, path)
      assert response.status == 404
      response
    rescue
      e in Phoenix.Router.NoRouteError ->
        # In some test harness paths the error escapes; either way it's a 404.
        assert e.plug_status == 404
        :raised
    end
  end

  describe "HTTP gate (Plug)" do
    test "GET /ministry returns 404 for an anonymous visitor", %{conn: conn} do
      expect_404(conn, ~p"/ministry")
    end

    test "GET /ministry returns 404 for a signed-in non-admin", %{conn: conn} do
      stranger = user_fixture(email: "stranger@example.com")
      expect_404(signed_in(conn, stranger.id), ~p"/ministry")
    end

    test "GET /ministry/harnesses/123/activity returns 404 for an anonymous visitor", %{
      conn: conn
    } do
      expect_404(conn, ~p"/ministry/harnesses/123/activity")
    end

    test "GET /ministry/harnesses/:id/activity returns 404 for a signed-in non-admin", %{
      conn: conn
    } do
      stranger = user_fixture(email: "someoneelse@example.com")
      org = org_fixture()
      harness = harness_fixture(org)

      expect_404(signed_in(conn, stranger.id), ~p"/ministry/harnesses/#{harness.id}/activity")
    end

    test "an allow-listed admin sees the page", %{conn: conn} do
      admin = user_fixture(email: "brad@overton.xyz")

      conn = get(signed_in(conn, admin.id), ~p"/ministry/harnesses")
      body = html_response(conn, 200)
      # Sidebar wordmark + the per-page title from the chrome.
      assert body =~ "the ministry"
      assert body =~ "harnesses"
    end

    test "denial response body doesn't leak section existence", %{conn: conn} do
      # A legitimate 404 says "not found" — it must not name "admin" or
      # imply the user is being forbidden from a real thing. (The 404
      # body is rendered by GBrainWeb.ErrorHTML; its string is bounded.)
      stranger = user_fixture(email: "stranger@example.com")

      case expect_404(signed_in(conn, stranger.id), ~p"/ministry") do
        :raised ->
          :ok

        %Plug.Conn{} = response ->
          body = response.resp_body || ""
          refute body =~ ~r/forbidden/i
          refute body =~ ~r/unauthorized/i
      end
    end
  end

  describe "LiveView gate (on_mount)" do
    # The HTTP pipeline 404s denial paths before LV ever mounts, so the
    # on_mount hook only sees admins. We test the success path here;
    # the denial paths are covered above by `expect_404/2`. The
    # on_mount itself is defense-in-depth against a pipeline
    # misconfiguration — it still belongs in the code, just not in a
    # straightforward test surface.

    test "admin LV mount succeeds", %{conn: conn} do
      admin = user_fixture(email: "brad@overton.xyz")

      assert {:ok, _lv, html} = live(signed_in(conn, admin.id), ~p"/ministry/harnesses")
      assert html =~ "admin"
      assert html =~ "harnesses"
    end
  end

  describe "config override" do
    test "GBRAIN_ADMIN_EMAILS-style override (via Application env) is honored" do
      Application.put_env(:gbrain, :admin_emails, ["only-me@example.com"])
      brad = user_fixture(email: "brad@overton.xyz")
      only_me = user_fixture(email: "only-me@example.com")

      refute Auth.admin?(brad)
      assert Auth.admin?(only_me)
    end
  end
end
