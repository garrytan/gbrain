defmodule GStackWeb.SetupLiveTest do
  use GStackWeb.ConnCase, async: true

  import Phoenix.LiveViewTest

  alias GStack.Accounts

  describe "GET /abilities/:slug/setup — anonymous" do
    test "renders the setup steps for an ability with required channels", %{conn: conn} do
      {:ok, _view, html} = live(conn, ~p"/abilities/people_notes/setup")

      assert html =~ "Setting up"
      assert html =~ "Keep notes on everyone you talk to"
      assert html =~ "Sign in to Google"
      assert html =~ "Connects Gmail, Google Calendar"
      assert html =~ "Pick a brain"
      assert html =~ "Check out"
    end

    test "renders steps for a multi-provider ability", %{conn: conn} do
      {:ok, _view, html} = live(conn, ~p"/abilities/signal_detection/setup")

      assert html =~ "Sign in to Google"
      assert html =~ "Sign in to Slack"
    end

    test "zero-channel ability skips connect steps", %{conn: conn} do
      {:ok, _view, html} = live(conn, ~p"/abilities/ask_anything/setup")

      refute html =~ "Sign in to"
      assert html =~ "Pick a brain"
      assert html =~ "Check out"
    end

    test "redirects to / on unknown ability", %{conn: conn} do
      assert {:error, {:redirect, %{to: "/", flash: %{"error" => "Not found."}}}} =
               live(conn, ~p"/abilities/not-a-thing/setup")
    end

    test "back link points to the ability page", %{conn: conn} do
      {:ok, _view, html} = live(conn, ~p"/abilities/people_notes/setup")

      assert html =~ ~s(href="/abilities/people_notes")
      assert html =~ "← Back"
    end

    test "Google sign-in button links to /auth/google with ability param", %{conn: conn} do
      {:ok, _view, html} = live(conn, ~p"/abilities/people_notes/setup")

      assert html =~ ~s(href="/auth/google?)
      assert html =~ "ability=people_notes"
    end

    test "does not show brain picker when connections are pending", %{conn: conn} do
      {:ok, _view, html} = live(conn, ~p"/abilities/people_notes/setup")

      refute html =~ "Starter"
      refute html =~ "$169"
    end

    test "zero-channel ability shows brain picker immediately", %{conn: conn} do
      {:ok, _view, html} = live(conn, ~p"/abilities/ask_anything/setup")

      assert html =~ "Pick a brain"
      assert html =~ "Starter"
      assert html =~ "$169"
    end
  end

  describe "GET /abilities/:slug/setup — with a logged-in user" do
    setup do
      {:ok, user} =
        Accounts.sign_in_with_oauth(
          :google,
          %{sub: "sub-brad-1", email: "brad@example.com", name: "Brad", picture: nil},
          %{access_token: "tok", refresh_token: "ref", expires_in: 3600}
        )

      %{user: user}
    end

    test "shows Google as connected and reveals brain picker", %{conn: conn, user: user} do
      conn = Plug.Test.init_test_session(conn, %{"user_id" => user.id})
      {:ok, _view, html} = live(conn, ~p"/abilities/people_notes/setup")

      assert html =~ "Connected"
      assert html =~ "✓"
      assert html =~ "brad@example.com"
      # Brain picker should be visible since Google covers all people_notes channels
      assert html =~ "Starter"
      assert html =~ "Pro"
    end

    test "selecting a brain shows the checkout button", %{conn: conn, user: user} do
      conn = Plug.Test.init_test_session(conn, %{"user_id" => user.id})
      {:ok, view, _html} = live(conn, ~p"/abilities/people_notes/setup")

      html = view |> element("button", "Starter") |> render_click()

      assert html =~ "Check out"
      assert html =~ ~s(name="brain" value="starter")
      assert html =~ "$169/mo"
    end
  end
end
