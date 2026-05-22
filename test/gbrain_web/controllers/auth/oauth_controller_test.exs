defmodule GBrainWeb.Auth.OAuthControllerTest do
  use GBrainWeb.ConnCase, async: true

  alias GBrain.Accounts
  alias GBrainTest.OAuth.GoogleStub

  @tokens %{access_token: "t", refresh_token: "r", expires_in: 3600}

  defp stub_google(profile, tokens \\ @tokens) do
    GoogleStub.stub_exchange_code({:ok, tokens})
    GoogleStub.stub_fetch_profile({:ok, profile})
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

  describe "GET /auth/google/callback — sign-in" do
    @profile_one %{
      sub: "sub-one",
      email: "one@example.com",
      email_verified: true,
      name: "One",
      picture: nil
    }
    @profile_two %{
      sub: "sub-two",
      email: "two@example.com",
      email_verified: true,
      name: "Two",
      picture: nil
    }

    test "creates a user and opens a session", %{conn: conn} do
      stub_google(@profile_one)

      conn =
        conn
        |> Plug.Test.init_test_session(%{oauth_state: "s1", oauth_ability: ""})
        |> get(~p"/auth/google/callback?code=ok&state=s1")

      assert redirected_to(conn) == "/"
      assert get_session(conn, :session) != nil
      assert get_session(conn, :sessions) |> length() == 1

      user = Accounts.get_user_by_email("one@example.com")
      assert user != nil
      assert [identity] = Accounts.list_oauth_identities(user.id, :google)
      assert identity.sub == "sub-one"

      # ensure_default_for/1 is called from PostSignIn so the user
      # lands on a workspace (their personal org for example.com)
      # without any further action. Regression guard for the auto-
      # join wiring.
      assert [%{org: %GBrain.Orgs.Org{} = org} | _] = GBrain.Orgs.list_for_user(user)
      assert org.auto_join_domain == "example.com"
    end

    test "a nameless profile diverts through /welcome", %{conn: conn} do
      nameless = %{@profile_one | name: nil, sub: "sub-nameless", email: "noname@example.com"}
      stub_google(nameless)

      conn =
        conn
        |> Plug.Test.init_test_session(%{oauth_state: "s1", oauth_ability: ""})
        |> get(~p"/auth/google/callback?code=ok&state=s1")

      assert redirected_to(conn) == "/welcome"
      assert get_session(conn, :session) != nil
      assert get_session(conn, :post_onboarding_path) == "/"

      user = Accounts.get_user_by_email("noname@example.com")
      assert is_nil(user.name)
    end

    test "signing in a second account adds to the cookie's :sessions list", %{conn: conn} do
      # First sign-in: account One.
      stub_google(@profile_one)

      conn =
        conn
        |> Plug.Test.init_test_session(%{oauth_state: "s1", oauth_ability: ""})
        |> get(~p"/auth/google/callback?code=ok&state=s1")

      first_session_id = get_session(conn, :session)
      assert first_session_id != nil

      # Second sign-in on the same browser: account Two. The new
      # session id appends to :sessions and becomes active. No
      # "already linked" error — that path is gone.
      stub_google(@profile_two)

      conn =
        conn
        |> recycle()
        |> Plug.Test.init_test_session(%{
          oauth_state: "s2",
          oauth_ability: "",
          sessions: [first_session_id],
          session: first_session_id
        })
        |> get(~p"/auth/google/callback?code=ok&state=s2")

      second_session_id = get_session(conn, :session)
      assert second_session_id != nil
      assert second_session_id != first_session_id

      assert get_session(conn, :sessions) == [first_session_id, second_session_id]

      # Both users exist; neither was merged into the other.
      assert Accounts.get_user_by_email("one@example.com") != nil
      assert Accounts.get_user_by_email("two@example.com") != nil
    end

    test "session keys are cleared on every exit path", %{conn: conn} do
      stub_google(@profile_one)

      conn =
        conn
        |> Plug.Test.init_test_session(%{oauth_state: "s1", oauth_ability: ""})
        |> get(~p"/auth/google/callback?code=ok&state=s1")

      assert get_session(conn, :oauth_state) == nil
      assert get_session(conn, :oauth_ability) == nil
    end

    test "rejects sign-in when Google says the email is not verified", %{conn: conn} do
      unverified = %{@profile_one | email_verified: false}
      stub_google(unverified)

      conn =
        conn
        |> Plug.Test.init_test_session(%{oauth_state: "s1", oauth_ability: ""})
        |> get(~p"/auth/google/callback?code=ok&state=s1")

      assert redirected_to(conn) == "/"
      assert Phoenix.Flash.get(conn.assigns.flash, :error) =~ "verified email"
      assert Accounts.get_user_by_email("one@example.com") == nil
      assert get_session(conn, :session) == nil
    end

    test "redirects to return_to after successful sign-in", %{conn: conn} do
      stub_google(@profile_one)

      conn =
        conn
        |> Plug.Test.init_test_session(%{
          oauth_state: "s1",
          oauth_ability: "",
          oauth_return_to: "/workspace/join/abc123"
        })
        |> get(~p"/auth/google/callback?code=ok&state=s1")

      assert redirected_to(conn) == "/workspace/join/abc123"
      assert get_session(conn, :oauth_return_to) == nil
    end
  end

  describe "GET /auth/google — return_to" do
    test "stores a safe internal return_to in session", %{conn: conn} do
      conn =
        conn
        |> Plug.Test.init_test_session(%{})
        |> get(~p"/auth/google?return_to=/workspace/join/abc")

      assert get_session(conn, :oauth_return_to) == "/workspace/join/abc"
    end

    test "rejects an external return_to as nil", %{conn: conn} do
      conn =
        conn
        |> Plug.Test.init_test_session(%{})
        |> get(~p"/auth/google?return_to=https://evil.com")

      assert get_session(conn, :oauth_return_to) == nil
    end

    test "rejects a protocol-relative return_to as nil", %{conn: conn} do
      conn =
        conn
        |> Plug.Test.init_test_session(%{})
        |> get(~p"/auth/google?return_to=//evil.com/whatever")

      assert get_session(conn, :oauth_return_to) == nil
    end
  end

  describe "GET /auth/google/callback" do
    test "rejects a callback with mismatched state", %{conn: conn} do
      conn =
        conn
        |> Plug.Test.init_test_session(%{oauth_state: "expected", oauth_ability: "people-notes"})
        |> get(~p"/auth/google/callback?code=fake&state=wrong")

      assert redirected_to(conn) == "/"
      assert Phoenix.Flash.get(conn.assigns.flash, :error) =~ "state mismatch"
    end

    test "handles user-cancelled OAuth", %{conn: conn} do
      conn =
        conn
        |> Plug.Test.init_test_session(%{oauth_state: "s", oauth_ability: "people-notes"})
        |> get(~p"/auth/google/callback?error=access_denied")

      assert redirected_to(conn) == "/"
      assert Phoenix.Flash.get(conn.assigns.flash, :error) =~ "cancelled"
    end

    test "redirects to / when no ability was stored", %{conn: conn} do
      conn =
        conn
        |> Plug.Test.init_test_session(%{oauth_state: "s", oauth_ability: ""})
        |> get(~p"/auth/google/callback?error=access_denied")

      assert redirected_to(conn) == "/"
    end

    # Regression: prior to this clause, GET /auth/google/callback with
    # neither `code` nor `error` raised FunctionClauseError → 500.
    # Browsers reloading the callback URL after the code was consumed,
    # users hitting it from history, or Google sending a non-standard
    # param shape all hit this path.
    test "doesn't 500 when params have neither code nor error", %{conn: conn} do
      conn =
        conn
        |> Plug.Test.init_test_session(%{oauth_state: "s", oauth_ability: "people-notes"})
        |> get(~p"/auth/google/callback")

      assert redirected_to(conn) == "/"
      assert Phoenix.Flash.get(conn.assigns.flash, :error) =~ "didn't complete"
    end
  end
end
