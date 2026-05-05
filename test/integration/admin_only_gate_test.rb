# frozen_string_literal: true

require "test_helper"

# Locks down the AdminOnly gate's contract end-to-end. The gate is
# the perimeter for staging — bugs here have actually leaked content
# to the public internet, so the surface area covered by these tests
# is intentionally wide:
#
#   - Anonymous access:    bounced through `request_authentication`
#                          to /sessions/new with return_to preserved
#   - Authenticated non-admin: 403 (no content leak)
#   - Admin:               admitted
#   - Auth-flow controllers: still reachable while locked out so users
#                          can actually sign in
#   - Skip-listed surfaces: webhooks, csp violations, device fingerprint,
#                          agent login, /up — all still reachable
#   - The agent token redeem: works behind the gate (so headless agents
#                             can actually authenticate)
#
# If any of these regress, staging either becomes a doormat (asshole
# scenario) or unreachable to the team (deploy outage).
class AdminOnlyGateTest < ActionDispatch::IntegrationTest
  # ── Predicate dispatch ─────────────────────────────────────────

  test "anonymous visitor is bounced through request_authentication" do
    with_admin_gate do
      get root_path
      assert_redirected_to new_session_path
    end
  end

  test "anonymous visitor's return_to is preserved across login" do
    with_admin_gate do
      get "/admin/posts"
      assert_redirected_to new_session_path
      assert_equal "http://www.example.com/admin/posts",
        request.session["return_to_after_authenticating"]
    end
  end

  test "authenticated non-admin sees 403, not a redirect" do
    with_admin_gate do
      sign_in_as(users(:regular_user))
      get root_path
      assert_response :forbidden
    end
  end

  test "authenticated admin is admitted" do
    with_admin_gate do
      sign_in_as(users(:admin_user))
      get root_path
      assert_response :success
    end
  end

  # ── Auth controllers must remain reachable ─────────────────────

  test "/sessions/new is reachable while locked out (no infinite loop)" do
    with_admin_gate do
      get new_session_path
      assert_response :success
    end
  end

  test "POST /session is reachable while locked out" do
    with_admin_gate do
      post session_path, params: { email_address: "nope@example.com", password: "wrong" }
      # Should NOT 403 or redirect to itself — credential check rejects, but
      # the controller is reachable.
      assert_response :redirect
    end
  end

  test "Google OAuth start is reachable while locked out" do
    with_admin_gate do
      get oauth_google_path
      assert_response :redirect  # to Google
    end
  end

  test "magic-link request endpoint is reachable while locked out" do
    with_admin_gate do
      post magic_link_path, params: { email_address: "nope@example.com" }
      assert_response :redirect
    end
  end

  test "password reset page is reachable while locked out" do
    with_admin_gate do
      get new_password_path
      assert_response :success
    end
  end

  # ── Skip-listed public surfaces stay reachable ─────────────────
  # These exist on the open internet by design (webhooks from external
  # services; CSP report endpoint; client beacon endpoints). Verify the
  # gate doesn't accidentally take them down.

  test "CSP violation report endpoint is reachable while locked out" do
    with_admin_gate do
      post "/csp-violations",
        params: { "csp-report" => { violated: true } }.to_json,
        headers: { "Content-Type" => "application/csp-report" }
      assert_response :success
    end
  end

  test "device fingerprint endpoint is reachable while locked out" do
    with_admin_gate do
      post "/device_fingerprints", params: { device_id: "test-fp" }
      assert_includes [200, 204, 302, 422], response.status
    end
  end

  test "agent login redeem is reachable while locked out" do
    # Headless agents must be able to redeem their token on a gated
    # outlet — otherwise we'd lock out the very tooling that needs
    # access. The redeem itself fails with 401 here (no valid token),
    # but reachability is what matters.
    with_admin_gate do
      get agents_login_path
      assert_response :unauthorized
    end
  end

  # ── Agent pass cookie bypasses the gate ────────────────────────

  test "agent_pass cookie bypasses the AdminOnly gate (anonymous browser)" do
    # The whole point of the agent flow: a cookie issued by
    # `/agents/login` lets headless tooling reach gated pages without
    # signing in as anyone. Browser stays anonymous (no Current.user),
    # but `Gated#enforce_gate` admits.
    with_admin_gate do
      set_agent_pass_cookie
      get root_path
      assert_response :success
    end
  end

  test "expired agent_pass cookie does NOT bypass the gate" do
    # Cookie's signed value is the unix-timestamp of its expiry —
    # we check it server-side so a stolen cookie value replayed past
    # the 30-minute window is rejected, even if the browser would
    # have honored the cookie's own `expires` attribute longer.
    with_admin_gate do
      set_agent_pass_cookie(expires_at: 1.minute.ago)
      get root_path
      assert_redirected_to new_session_path
    end
  end

  test "agent_pass cookie at the exact expiry second does NOT bypass" do
    # Pin the strict `>` comparison in `Gated#agent_passing?`. A
    # future drift to `>=` would silently extend the window by a
    # second; this boundary test catches the change.
    with_admin_gate do
      freeze_time do
        set_agent_pass_cookie(expires_at: Time.current)
        get root_path
        assert_redirected_to new_session_path
      end
    end
  end

  test "forged unsigned agent_pass cookie does NOT bypass the gate" do
    # An attacker who knows the cookie name + format can write a raw
    # plaintext future-timestamp cookie via DevTools. The signed-cookie
    # wrapper rejects values without a valid HMAC suffix. This test
    # mirrors the analogous protection on the SharedPassword gate
    # cookie (test/controllers/prelaunch_access_test.rb:193).
    with_admin_gate do
      cookies[CookieNames.agent_pass.to_s] = 1.hour.from_now.to_i.to_s
      get root_path
      assert_redirected_to new_session_path
    end
  end

  test "agent_pass cookie does NOT grant admin access (gate-bypass only)" do
    # The cutback's central invariant: the cookie opens the gate but
    # does NOT log anyone in. With only the agent_pass cookie set,
    # Current.user is nil, so `Authentication#require_authentication`
    # fires and bounces the request to /session/new — exactly the
    # same behavior as a totally anonymous browser. The cookie did
    # NOT authenticate anyone.
    #
    # Wrapped in `with_admin_gate` so the test exercises the actual
    # bypass-but-still-anon path: gate is bypassed via the cookie,
    # then the auth-required check fires. Without `with_admin_gate`,
    # the test reduces to "anon hitting /admin gets bounced to login"
    # — true even without the cookie, and not what we're pinning.
    with_admin_gate do
      set_agent_pass_cookie
      get "/admin"
      assert_redirected_to new_session_path
    end
  end

  # ── End-to-end: a user can actually sign in and pass the gate ──

  test "anonymous → password sign-in → admin → admitted" do
    with_admin_gate do
      # 1. Anon visitor tries gated content
      get "/admin/posts"
      assert_redirected_to new_session_path

      # 2. Sign in via password
      post session_path, params: {
        email_address: users(:admin_user).email_address, password: "password"
      }

      # 3. Lands somewhere admin-readable
      follow_redirect!
      assert_response :success
    end
  end

  private

  def sign_in_as(user)
    user.update!(password: "password") if user.password_digest.blank?
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
