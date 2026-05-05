# frozen_string_literal: true

require "test_helper"

# Locks down the agent token redeem endpoint:
# - valid token                   → 303 to safe return_to + agent_pass cookie
# - missing/invalid/expired token → 401, no cookie
# - return_to escape attempts     → forced to "/" (open-redirect guard)
#
# What this endpoint does NOT do (and tests must not assume otherwise):
#   - It does NOT create a Session record.
#   - It does NOT set the Rails session cookie.
#   - It does NOT make the browser "logged in as" anyone.
# It only sets a signed `agent_pass` cookie that satisfies
# `Gated#enforce_gate`. Admin and member pages still require their
# normal sign-in.
class Agents::SessionsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin   = users(:admin_user)
    @member  = users(:regular_user)
  end

  test "valid token sets agent_pass cookie and redirects to default landing" do
    token = @admin.generate_token_for(:agent_session)
    get agents_login_path(token: token)

    assert_response :see_other
    assert_redirected_to "/"
    assert cookies[CookieNames.agent_pass].present?, "agent_pass cookie should be set"
    assert_nil cookies[CookieNames.session].presence,
      "redeem must NOT set a Rails session cookie — gate-pass only"
  end

  test "agent_pass cookie is set with HttpOnly and SameSite=Lax flags" do
    # Pin the security attributes the controller sets directly. Dropping
    # `httponly` would expose the cookie to document.cookie / XSS;
    # weakening `same_site` would let a cross-site form POST carry it.
    # The Secure flag is added by ActionDispatch::SSL middleware (force_ssl
    # in staging/production), so we don't assert it here — Rails handles it.
    #
    # `response.headers["Set-Cookie"]` returns either a String or Array
    # depending on the Rack version. Normalize to per-cookie lines and
    # isolate the agent_pass line so the assertions can't be satisfied
    # by flags on a different cookie.
    token = @admin.generate_token_for(:agent_session)
    get agents_login_path(token: token)

    cookie_lines = Array(response.headers["Set-Cookie"]).flat_map { |s| s.to_s.lines.map(&:chomp) }
    agent_line = cookie_lines.find { |l| l.start_with?("#{CookieNames.agent_pass}=") }
    assert agent_line, "agent_pass cookie should appear in Set-Cookie header. Got: #{cookie_lines.inspect}"
    assert_match(/HttpOnly/i, agent_line, "agent_pass must be HttpOnly")
    assert_match(/SameSite=Lax/i, agent_line, "agent_pass must be SameSite=Lax")
  end

  test "successful redeem sets Cache-Control: no-store to defeat edge caching" do
    # A cached 303+Set-Cookie response served by an upstream proxy/CDN
    # would hand the same cookie to a different visitor — bypassing
    # the single-use cache claim, which only protects requests that
    # actually reach Rails. Make the redeem un-cacheable.
    token = @admin.generate_token_for(:agent_session)
    get agents_login_path(token: token)
    assert_match(/no-store/i, response.headers["Cache-Control"].to_s)
  end

  test "oversized token gets 401 without invoking the verifier" do
    # Cap raw token length up front. Rails' `generates_token_for`
    # emits ~150-byte tokens; anything significantly larger is junk
    # meant to amplify CPU on the MessageVerifier path.
    huge = "x" * (Agents::SessionsController::MAX_TOKEN_LENGTH + 1)
    get agents_login_path(token: huge)
    assert_response :unauthorized
    assert_nil cookies[CookieNames.agent_pass].presence
  end

  test "valid token honors a same-origin return_to" do
    token = @admin.generate_token_for(:agent_session)
    get agents_login_path(token: token, return_to: "/admin/posts")

    assert_response :see_other
    assert_redirected_to "/admin/posts"
  end

  test "return_to that targets a foreign origin is forced to /" do
    token = @admin.generate_token_for(:agent_session)
    get agents_login_path(token: token, return_to: "https://evil.example.com/x")

    assert_redirected_to "/"
  end

  test "return_to that uses scheme-relative // is forced to /" do
    token = @admin.generate_token_for(:agent_session)
    get agents_login_path(token: token, return_to: "//evil.example.com/x")

    assert_redirected_to "/"
  end

  test "return_to without a leading slash is forced to /" do
    token = @admin.generate_token_for(:agent_session)
    get agents_login_path(token: token, return_to: "javascript:alert(1)")

    assert_redirected_to "/"
  end

  test "return_to containing a backslash is forced to / (WHATWG URL-spec bypass)" do
    # Browsers normalize `\` to `/` in http/https URLs, so a Location
    # header of `/\evil.example.com` resolves to `//evil.example.com`
    # and lands on a foreign origin. Reject any backslash up front.
    token = @admin.generate_token_for(:agent_session)
    get agents_login_path(token: token, return_to: "/\\evil.example.com/x")

    assert_redirected_to "/"
  end

  test "return_to with control characters is forced to / (header-splitting guard)" do
    token = @admin.generate_token_for(:agent_session)
    get agents_login_path(token: token, return_to: "/admin\r\nX-Injected: 1")

    assert_redirected_to "/"
  end

  test "non-admin tokens succeed too — endpoint is gate-pass only" do
    # Pre-refactor this case 401'd because the redeem granted an admin
    # session and we refused to mint one for non-admins. Now the redeem
    # only sets a gate-pass cookie, so a non-admin token is a valid
    # credential to bypass the gate. Whoever uses it still has to sign
    # in normally to do anything beyond reaching the page.
    token = @member.generate_token_for(:agent_session)
    get agents_login_path(token: token)

    assert_response :see_other
    assert cookies[CookieNames.agent_pass].present?
    assert_nil cookies[CookieNames.session].presence
  end

  test "missing token gets 401 and sets no cookie" do
    get agents_login_path
    assert_response :unauthorized
    assert_nil cookies[CookieNames.agent_pass].presence
    assert_nil cookies[CookieNames.session].presence
  end

  test "garbage token gets 401 and sets no cookie" do
    get agents_login_path(token: "not-a-real-token")
    assert_response :unauthorized
    assert_nil cookies[CookieNames.agent_pass].presence
    assert_nil cookies[CookieNames.session].presence
  end

  test "expired token gets 401 and sets no cookie" do
    token = @admin.generate_token_for(:agent_session)
    travel 31.minutes do
      get agents_login_path(token: token)
      assert_response :unauthorized
      assert_nil cookies[CookieNames.agent_pass].presence
    end
  end

  test "redeem works under an outlet that has the staging admin gate" do
    # Confirm the redeem path is reachable when the outlet wall is up —
    # otherwise headless agents could never get past the gate to use it.
    # Follow the redirect to confirm the cookie actually admits.
    with_admin_gate do
      token = @admin.generate_token_for(:agent_session)
      get agents_login_path(token: token)
      assert_response :see_other
      follow_redirect!
      assert_response :success
    end
  end

  test "redeem does not touch the existing user session" do
    # Pre-refactor the controller called `Current.session&.destroy` to
    # swap to an admin session. The new flow doesn't issue any Rails
    # session, so it must leave the prior signed-in browser's session
    # row intact — the agent_pass cookie is purely additive.
    sign_in_as(@member)
    member_session_id = @member.sessions.order(:created_at).last.id
    member_session_cookie = cookies[CookieNames.session]
    assert member_session_cookie.present?

    token = @admin.generate_token_for(:agent_session)
    get agents_login_path(token: token)

    assert_response :see_other
    assert Session.exists?(member_session_id),
      "the prior browser's session row must be left alone"
    assert_equal member_session_cookie, cookies[CookieNames.session],
      "the prior browser's session cookie must be left alone"
    assert cookies[CookieNames.agent_pass].present?,
      "the agent_pass cookie should be set additively"
  end

  test "successful redeem sets Referrer-Policy: no-referrer to scrub the token URL" do
    token = @admin.generate_token_for(:agent_session)
    get agents_login_path(token: token)
    assert_equal "no-referrer", response.headers["Referrer-Policy"]
  end

  test "token is single-use — second redeem of the same token is rejected" do
    # Closes the `<img src=/agents/login?token=…>` accidental-share
    # vector: an attacker who got the URL can't replay it on a victim's
    # browser after the original recipient has redeemed it. The blast
    # radius even on replay is small (gate pass only, no auth), but
    # single-use is cheap defense in depth.
    # Test env defaults to :null_store; swap in MemoryStore so the
    # consume-on-first-redeem bookkeeping actually persists.
    original_cache = Rails.cache
    Rails.cache = ActiveSupport::Cache::MemoryStore.new
    begin
      token = @admin.generate_token_for(:agent_session)

      get agents_login_path(token: token)
      assert_response :see_other

      # Reset session/cookies on a fresh request and try again.
      reset!
      get agents_login_path(token: token)
      assert_response :unauthorized
      assert_nil cookies[CookieNames.agent_pass].presence
    ensure
      Rails.cache = original_cache
    end
  end

  test "concurrent redeem of the same token: only the first claim wins (TOCTOU guard)" do
    # Adversary scenario: two requests race the same valid token URL.
    # The pre-fix read-then-write pattern was non-atomic — both passed
    # `already_redeemed?` before either wrote, and both succeeded.
    # Atomic `cache.write(unless_exist: true)` makes the contract real.
    # Simulate the race by manually claiming the cache slot first,
    # then asserting a real GET hits the replay branch.
    original_cache = Rails.cache
    Rails.cache = ActiveSupport::Cache::MemoryStore.new
    begin
      token = @admin.generate_token_for(:agent_session)
      digest = Digest::SHA256.hexdigest(token)
      Rails.cache.write(
        "agent_session:redeemed:#{digest}", true,
        expires_in: User::AGENT_SESSION_TOKEN_EXPIRES_IN
      )

      get agents_login_path(token: token)
      assert_response :unauthorized
      assert_nil cookies[CookieNames.agent_pass].presence
    ensure
      Rails.cache = original_cache
    end
  end

  test "percent-encoded backslash in return_to is forced to / (defense in depth)" do
    # Rails decodes %5C → \ before the param reaches safe_return_to,
    # so the existing backslash check rejects it. Pin the behavior
    # against future param-parsing changes.
    token = @admin.generate_token_for(:agent_session)
    get "/agents/login?token=#{token}&return_to=/%5Cevil.example.com/x"

    assert_redirected_to "/"
  end

  test "valid token presented WITHOUT a token param value is rejected (empty-token guard)" do
    get agents_login_path(token: "")
    assert_response :unauthorized
    assert_nil cookies[CookieNames.agent_pass].presence
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
