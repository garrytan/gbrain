defmodule GBrainWeb.Auth.EmailControllerTest do
  use GBrainWeb.ConnCase, async: false

  import Swoosh.TestAssertions

  alias GBrain.Accounts
  alias GBrain.Accounts.EmailSignIn

  # The GBrain.RateLimit ETS table persists across tests in the same
  # run. Without this reset, tests that share an email address would
  # eventually trip the per-email cap and silently skip the mint+send.
  setup do
    :ets.delete_all_objects(GBrain.RateLimit)
    :ok
  end

  # ── helpers ──────────────────────────────────────────────────────

  defp submit_email(conn, email, params \\ %{}) do
    params = Map.merge(%{"email" => email}, params)
    post(conn, ~p"/auth/email", params)
  end

  defp claim_url_from_inbox(email) do
    addr = EmailSignIn.normalize_email(email)
    me = self()

    assert_email_sent(fn delivered ->
      assert {_, ^addr} = hd(delivered.to)

      [_, url] =
        Regex.run(~r{(http://[^\s]+/auth/email/claim/[^\s"'<>]+)}, delivered.text_body)

      send(me, {:claim_url, url})
      true
    end)

    receive do
      {:claim_url, url} -> url
    after
      0 -> flunk("no claim URL captured")
    end
  end

  defp claim_path(url), do: URI.parse(url).path

  # ── POST /auth/email — happy path ────────────────────────────────

  describe "POST /auth/email — happy path" do
    test "mints a signed token, sends a magic-link email, redirects", %{conn: conn} do
      conn = submit_email(conn, "brad@example.com")

      # In test the `:dev_routes` flag is not set, so we redirect to
      # the customer-facing /sent page.
      assert redirected_to(conn) == ~p"/auth/email/sent"

      assert_email_sent(fn email ->
        assert email.subject == "Sign in to gbrain"
        assert {_, "brad@example.com"} = hd(email.to)
        assert email.text_body =~ "/auth/email/claim/"
        true
      end)
    end

    test "normalizes email casing and trims whitespace — token carries the normalized form", %{
      conn: conn
    } do
      submit_email(conn, "  BRAD@Example.COM ")
      url = claim_url_from_inbox("brad@example.com")
      token = url |> URI.parse() |> Map.fetch!(:path) |> String.split("/") |> List.last()

      # The token is signed by Phoenix.Token; peek and read the payload.
      assert {:ok, payload} = EmailSignIn.peek(token)
      assert payload.email == "brad@example.com"
    end

    test "stores :sid on the session and binds the token to it", %{conn: conn} do
      conn = submit_email(conn, "a@b.com")
      sid = get_session(conn, :sid)
      assert is_binary(sid) and sid != ""

      url = claim_url_from_inbox("a@b.com")
      token = url |> URI.parse() |> Map.fetch!(:path) |> String.split("/") |> List.last()

      assert {:ok, payload} = EmailSignIn.peek(token)
      assert payload.sid == sid
    end
  end

  # ── POST /auth/email — guard rails ───────────────────────────────

  describe "POST /auth/email — guard rails" do
    test "rejects garbage emails with a flash redirect to /sign-in", %{conn: conn} do
      conn = submit_email(conn, "not-an-email")

      assert redirected_to(conn) == ~p"/sign-in"
      assert Phoenix.Flash.get(conn.assigns.flash, :error) =~ "doesn't look like an email"
      refute_email_sent()
    end

    test "rejects oversized emails (>254 bytes)", %{conn: conn} do
      huge = String.duplicate("a", 250) <> "@example.com"
      conn = submit_email(conn, huge)

      assert redirected_to(conn) == ~p"/sign-in"
      refute_email_sent()
    end

    test "per-email cap silently suppresses sends past the limit", %{conn: conn} do
      # Within a single 5-min window only 3 sends may be made for the
      # same email. The 4th request returns the same /sent page (no
      # enumeration leak) but does NOT trigger a mail.
      for _ <- 1..3, do: submit_email(build_conn(), "flood@example.com")

      conn = submit_email(conn, "flood@example.com")

      assert redirected_to(conn) == ~p"/auth/email/sent"
      assert get_session(conn, :email_sent_to) == "flood@example.com"

      # The 4th post-cap submission should NOT have generated another email.
      assert {:messages, messages} = Process.info(self(), :messages)

      sent_count =
        Enum.count(messages, fn
          {:email, _} -> true
          _ -> false
        end)

      assert sent_count == 3
    end

    test "global cap silently suppresses sends past the system-wide limit", %{conn: conn} do
      for _ <- 1..60 do
        GBrain.RateLimit.check(:email_signin_global, :all, 60, 60)
      end

      conn = submit_email(conn, "any@example.com")

      assert redirected_to(conn) == ~p"/auth/email/sent"
      refute_email_sent()
    end

    test "diverts already-signed-in users to / without minting a token", %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(
          :google,
          %{sub: "g1", email: "x@y.com", email_verified: true, name: "X", picture: nil},
          %{access_token: "a", refresh_token: "r", expires_in: 60}
        )

      conn =
        conn
        |> Plug.Test.init_test_session(test_auth_session(user))
        |> submit_email("other@example.com")

      assert redirected_to(conn) == ~p"/"
      assert Phoenix.Flash.get(conn.assigns.flash, :info) =~ "already signed in"
      refute_email_sent()
    end
  end

  # ── GET /auth/email/claim/:token (interstitial) ──────────────────

  describe "GET /auth/email/claim/:token — interstitial" do
    test "renders Sign-me-in form for a valid token", %{conn: conn} do
      _conn = submit_email(conn, "brad@example.com")
      url = claim_url_from_inbox("brad@example.com")

      # Anonymous GET — simulates an email scanner. Idempotent.
      response = build_conn() |> get(claim_path(url)) |> html_response(200)
      assert response =~ "Sign me in"
    end

    test "missing/garbage token redirects to /auth/email/invalid", %{conn: conn} do
      conn = get(conn, ~p"/auth/email/claim/totally-bogus-token")
      assert redirected_to(conn) == ~p"/auth/email/invalid"
    end

    test "tampered token (last char swapped) redirects to /auth/email/invalid", %{conn: conn} do
      _conn = submit_email(conn, "brad@example.com")
      url = claim_url_from_inbox("brad@example.com")

      tampered = String.replace_trailing(url, String.last(url), "X")
      conn = get(build_conn(), claim_path(tampered))
      assert redirected_to(conn) == ~p"/auth/email/invalid"
    end
  end

  # ── POST /auth/email/claim/:token ────────────────────────────────

  describe "POST /auth/email/claim/:token — same browser (happy path)" do
    test "new user (no name): sign in, divert to /welcome", %{conn: conn} do
      conn = submit_email(conn, "newuser@example.com")
      url = claim_url_from_inbox("newuser@example.com")

      conn = recycle(conn) |> post(claim_path(url))

      assert redirected_to(conn) == ~p"/welcome"
      assert active_session_user_id(conn)
      assert get_session(conn, :post_onboarding_path) == "/"

      user = Accounts.get_user_by_email("newuser@example.com")
      assert user
      assert is_nil(user.name)
      assert user.id == active_session_user_id(conn)
    end

    test "existing named user: straight to /", %{conn: conn} do
      {:ok, %{id: existing_id}} =
        Accounts.sign_in_with_oauth(
          :google,
          %{
            sub: "g-existing",
            email: "named@example.com",
            email_verified: true,
            name: "Existing User",
            picture: nil
          },
          %{access_token: "a", refresh_token: "r", expires_in: 60}
        )

      conn = submit_email(conn, "named@example.com")
      url = claim_url_from_inbox("named@example.com")

      conn = recycle(conn) |> post(claim_path(url))

      assert redirected_to(conn) == ~p"/"
      assert active_session_user_id(conn) == existing_id
      refute get_session(conn, :post_onboarding_path)
    end

    test "existing unnamed user: /welcome", %{conn: conn} do
      {:ok, user} =
        %GBrain.Accounts.User{}
        |> GBrain.Accounts.User.changeset(%{email: "headless@example.com"})
        |> GBrain.Repo.insert()

      conn = submit_email(conn, "headless@example.com")
      url = claim_url_from_inbox("headless@example.com")

      conn = recycle(conn) |> post(claim_path(url))

      assert redirected_to(conn) == ~p"/welcome"
      assert active_session_user_id(conn) == user.id
    end

    test "replay from the same browser succeeds (single-use is not enforced — the cookie is the capability)",
         %{conn: conn} do
      conn = submit_email(conn, "twice@example.com")
      url = claim_url_from_inbox("twice@example.com")

      first = recycle(conn) |> post(claim_path(url))
      assert redirected_to(first) == ~p"/welcome"

      replay = recycle(first) |> post(claim_path(url))
      # Same user, same browser. Replay is benign: re-signs in.
      assert redirected_to(replay) in [~p"/welcome", ~p"/"]
      assert get_session(replay, :user_id) == get_session(first, :user_id)
    end
  end

  describe "POST /auth/email/claim/:token — wrong browser" do
    test "different session → /auth/email/wrong-browser, no user signed in", %{conn: conn} do
      _conn = submit_email(conn, "victim@example.com")
      url = claim_url_from_inbox("victim@example.com")

      attacker = build_conn() |> post(claim_path(url))

      assert redirected_to(attacker) == ~p"/auth/email/wrong-browser"
      refute get_session(attacker, :user_id)
    end

    test "rightful browser can still claim after a wrong-browser attempt (token is not burned)",
         %{conn: conn} do
      conn = submit_email(conn, "victim2@example.com")
      url = claim_url_from_inbox("victim2@example.com")

      # Wrong-browser attempt first.
      _ = build_conn() |> post(claim_path(url))

      # Now the legitimate browser completes the claim.
      conn = recycle(conn) |> post(claim_path(url))
      assert active_session_user_id(conn)
    end
  end

  # ── Static interstitials ─────────────────────────────────────────

  describe "GET /auth/email/sent" do
    test "renders the 'check your inbox' screen (200)", %{conn: conn} do
      conn = get(conn, ~p"/auth/email/sent")
      assert html_response(conn, 200)
    end
  end

  describe "GET /auth/email/invalid" do
    test "renders the invalid-link page (200)", %{conn: conn} do
      conn = get(conn, ~p"/auth/email/invalid")
      assert html_response(conn, 200)
    end
  end

  describe "GET /auth/email/wrong-browser" do
    test "renders the wrong-browser explanation (200)", %{conn: conn} do
      conn = get(conn, ~p"/auth/email/wrong-browser")
      assert html_response(conn, 200)
    end
  end

  # ── /sign-in routing ─────────────────────────────────────────────

  describe "GET /sign-in" do
    test "renders the form for anonymous visitors", %{conn: conn} do
      body = conn |> get(~p"/sign-in") |> html_response(200)
      assert body =~ "Sign in with Google"
      assert body =~ "Email me a sign-in link"
    end

    test "redirects already-signed-in users away from the form", %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(
          :google,
          %{sub: "g2", email: "x@y.com", email_verified: true, name: "X", picture: nil},
          %{access_token: "a", refresh_token: "r", expires_in: 60}
        )

      conn =
        conn
        |> Plug.Test.init_test_session(test_auth_session(user))
        |> get(~p"/sign-in")

      assert redirected_to(conn) == ~p"/"
    end
  end
end
