defmodule GBrainWeb.Auth.OAuthControllerTest do
  use GBrainWeb.ConnCase, async: true

  alias GBrain.Accounts
  alias GBrainTest.OAuth.GoogleStub

  @tokens %{access_token: "t", refresh_token: "r", expires_in: 3600}

  defp sign_in!(conn, profile) do
    {:ok, user} = Accounts.sign_in_with_oauth(:google, profile, @tokens)
    {user, Plug.Test.init_test_session(conn, %{"user_id" => user.id})}
  end

  defp stub_google(profile, tokens \\ @tokens) do
    GoogleStub.stub_exchange_code({:ok, tokens})
    GoogleStub.stub_fetch_profile({:ok, profile})
  end

  describe "GET /auth/google — intent" do
    test "sets intent=sign_in when not signed in", %{conn: conn} do
      conn =
        conn
        |> Plug.Test.init_test_session(%{})
        |> get(~p"/auth/google")

      assert get_session(conn, :oauth_intent) == "sign_in"
    end

    test "sets intent=link when already signed in (D1=B)", %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(
          :google,
          %{sub: "s1", email: "a@example.com", name: nil, picture: nil},
          %{access_token: "t", refresh_token: "r", expires_in: 60}
        )

      conn =
        conn
        |> Plug.Test.init_test_session(%{"user_id" => user.id})
        |> get(~p"/auth/google")

      assert get_session(conn, :oauth_intent) == "link"
    end

    test "sets intent=link when signed in with ?link=true", %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(
          :google,
          %{sub: "s2", email: "b@example.com", name: nil, picture: nil},
          %{access_token: "t", refresh_token: "r", expires_in: 60}
        )

      conn =
        conn
        |> Plug.Test.init_test_session(%{"user_id" => user.id})
        |> get(~p"/auth/google?link=true")

      assert get_session(conn, :oauth_intent) == "link"
    end

    test "?link=true while signed out still falls back to sign_in (safe)", %{conn: conn} do
      conn =
        conn
        |> Plug.Test.init_test_session(%{})
        |> get(~p"/auth/google?link=true")

      assert get_session(conn, :oauth_intent) == "sign_in"
    end
  end

  describe "GET /auth/google" do
    test "redirects to Google's authorization endpoint", %{conn: conn} do
      conn = get(conn, ~p"/auth/google?ability=people-notes")

      location = redirected_to(conn, 302)
      assert location =~ "accounts.google.com"
      assert location =~ "response_type=code"

      # Sign-in is identity-only. Gmail/Calendar/etc. scopes are requested
      # incrementally via a separate consent screen when an ability needs
      # them — not blanket-asked at sign-up.
      assert location =~ "openid"
      assert location =~ "email"
      assert location =~ "profile"
      refute location =~ "gmail.readonly"
      refute location =~ "calendar.readonly"
    end

    test "stores the ability slug in session for the callback", %{conn: conn} do
      conn =
        conn
        |> Plug.Test.init_test_session(%{})
        |> get(~p"/auth/google?ability=people-notes")

      assert get_session(conn, :oauth_ability) == "people-notes"
    end

    test "stores a random state for CSRF protection", %{conn: conn} do
      conn =
        conn
        |> Plug.Test.init_test_session(%{})
        |> get(~p"/auth/google?ability=people-notes")

      state = get_session(conn, :oauth_state)
      assert is_binary(state)
      assert byte_size(state) > 10
    end
  end

  describe "GET /auth/google/callback — dispatch" do
    @profile_one %{sub: "sub-one", email: "one@example.com", name: "One", picture: nil}
    @profile_two %{sub: "sub-two", email: "two@example.com", name: "Two", picture: nil}

    test "sign_in path creates a user and sets :user_id in session", %{conn: conn} do
      stub_google(@profile_one)

      conn =
        conn
        |> Plug.Test.init_test_session(%{
          oauth_state: "s1",
          oauth_ability: "",
          oauth_intent: "sign_in"
        })
        |> get(~p"/auth/google/callback?code=ok&state=s1")

      assert redirected_to(conn) == "/"
      assert get_session(conn, :user_id) != nil
      user = Accounts.get_user_by_email("one@example.com")
      assert user != nil
      assert [identity] = Accounts.list_oauth_identities(user.id, :google)
      assert identity.sub == "sub-one"
      # Intent cleared on exit.
      assert get_session(conn, :oauth_intent) == nil

      # ensure_default_for/1 is called from handle_callback after sign-in,
      # so the user lands on a workspace (their personal org for example.com)
      # without any further action. Regression guard for the auto-join wiring.
      assert [%{org: %GBrain.Orgs.Org{} = org} | _] = GBrain.Orgs.list_for_user(user)
      assert org.auto_join_domain == "example.com"
    end

    test "link path attaches a second Gmail to the current user", %{conn: conn} do
      {user, conn} = sign_in!(conn, @profile_one)
      stub_google(@profile_two)

      conn =
        conn
        |> Plug.Conn.put_session(:oauth_state, "s1")
        |> Plug.Conn.put_session(:oauth_ability, "")
        |> Plug.Conn.put_session(:oauth_intent, "link")
        |> get(~p"/auth/google/callback?code=ok&state=s1")

      assert redirected_to(conn) == "/workspace/account"
      assert Phoenix.Flash.get(conn.assigns.flash, :info) =~ "two@example.com"

      emails = user.id |> Accounts.list_oauth_identities(:google) |> Enum.map(& &1.email)
      assert "one@example.com" in emails
      assert "two@example.com" in emails
    end

    test "link path refuses when the Google account is on another user", %{conn: conn} do
      # Profile two is already linked to a different user.
      {_other, _} = sign_in!(conn, @profile_two)
      {_self, conn} = sign_in!(build_conn(), @profile_one)

      stub_google(@profile_two)

      conn =
        conn
        |> Plug.Conn.put_session(:oauth_state, "s1")
        |> Plug.Conn.put_session(:oauth_ability, "")
        |> Plug.Conn.put_session(:oauth_intent, "link")
        |> get(~p"/auth/google/callback?code=ok&state=s1")

      assert redirected_to(conn) == "/workspace/account"
      assert Phoenix.Flash.get(conn.assigns.flash, :error) =~ "already connected to another"
    end

    test "link path refuses when session user is gone (no silent signup)", %{conn: conn} do
      stub_google(@profile_two)

      conn =
        conn
        |> Plug.Test.init_test_session(%{
          # user_id points at a nonexistent user
          user_id: 999_999,
          oauth_state: "s1",
          oauth_ability: "",
          oauth_intent: "link"
        })
        |> get(~p"/auth/google/callback?code=ok&state=s1")

      assert redirected_to(conn) == "/"
      assert Phoenix.Flash.get(conn.assigns.flash, :error) =~ "session expired"
      # Did NOT create a new user for the second profile.
      assert Accounts.get_user_by_email("two@example.com") == nil
      assert get_session(conn, :user_id) == nil
    end

    test "intent session flag is cleared on every exit path", %{conn: conn} do
      stub_google(@profile_one)

      conn =
        conn
        |> Plug.Test.init_test_session(%{
          oauth_state: "s1",
          oauth_ability: "",
          oauth_intent: "sign_in"
        })
        |> get(~p"/auth/google/callback?code=ok&state=s1")

      assert get_session(conn, :oauth_intent) == nil
      assert get_session(conn, :oauth_state) == nil
    end
  end

  describe "GET /auth/google/callback" do
    test "rejects a callback with mismatched state", %{conn: conn} do
      conn =
        conn
        |> Plug.Test.init_test_session(%{oauth_state: "expected", oauth_ability: "people-notes"})
        |> get(~p"/auth/google/callback?code=fake&state=wrong")

      assert redirected_to(conn) == "/checkout/abilities/people-notes"
      assert Phoenix.Flash.get(conn.assigns.flash, :error) =~ "state mismatch"
    end

    test "handles user-cancelled OAuth", %{conn: conn} do
      conn =
        conn
        |> Plug.Test.init_test_session(%{oauth_state: "s", oauth_ability: "people-notes"})
        |> get(~p"/auth/google/callback?error=access_denied")

      assert redirected_to(conn) == "/checkout/abilities/people-notes"
      assert Phoenix.Flash.get(conn.assigns.flash, :error) =~ "cancelled"
    end

    test "redirects to / when no ability was stored", %{conn: conn} do
      conn =
        conn
        |> Plug.Test.init_test_session(%{oauth_state: "s", oauth_ability: ""})
        |> get(~p"/auth/google/callback?error=access_denied")

      assert redirected_to(conn) == "/"
    end
  end
end
