# frozen_string_literal: true

require "test_helper"

# Locks down the Agents::Token credential — sign, verify, presence
# of user. The token is a gate-pass credential only; it doesn't
# authorize any user-level capability, so admin / blocked checks
# don't live on the model. Atomic single-use semantics live on
# Agents::Session, not here.
class Agents::TokenTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @member = users(:regular_user)
  end

  # ── mint ───────────────────────────────────────────────────────

  test "mint generates a raw token for any user" do
    token = Agents::Token.mint(@admin)
    assert token.raw.present?
    # Rails 7+ MessageVerifier output is `<base64-payload>--<hex-hmac>`
    # — payload may include `=` padding. We don't pin the exact shape
    # (Rails internals can change); just confirm the HMAC separator is
    # present and the result decodes back to the same user via
    # `User.find_by_token_for`.
    assert_includes token.raw, "--", "token should be in MessageVerifier format"
    assert_equal @admin, User.find_by_token_for(:agent_session, token.raw)
  end

  test "mint also works for non-admin users (the token only opens the gate)" do
    # The agent flow is gate-bypass only — non-admin tokens are valid
    # because the redeemed cookie doesn't grant any user capability.
    # Whoever redeems still has to sign in normally to do admin work.
    token = Agents::Token.mint(@member)
    assert token.raw.present?
  end

  test "mint refuses when user is nil" do
    error = assert_raises(ActiveModel::ValidationError) { Agents::Token.mint(nil) }
    assert_includes error.model.errors[:user], "can't be blank"
  end

  test "raw is memoized across calls" do
    token = Agents::Token.mint(@admin)
    assert_equal token.raw, token.raw
  end

  # ── find ───────────────────────────────────────────────────────

  test "find decodes a valid token to its user" do
    raw = @admin.generate_token_for(:agent_session)
    token = Agents::Token.find(raw)
    assert_equal @admin, token.user
    assert_equal raw, token.raw
    assert token.valid?
  end

  test "find returns an invalid token for an empty string" do
    token = Agents::Token.find("")
    assert_nil token.user
    refute token.valid?
  end

  test "find returns an invalid token for nil" do
    token = Agents::Token.find(nil)
    assert_nil token.user
    refute token.valid?
  end

  test "find returns an invalid token for garbage" do
    token = Agents::Token.find("not-a-real-token")
    assert_nil token.user
    refute token.valid?
  end

  test "find returns an invalid token for an expired token" do
    raw = @admin.generate_token_for(:agent_session)
    travel 31.minutes do
      token = Agents::Token.find(raw)
      assert_nil token.user
      refute token.valid?
    end
  end

  test "find returns an invalid token when the underlying user is gone" do
    # Simulate "user record deleted between mint and redeem." We don't
    # actually destroy the User row because admin fixtures have FK
    # references (bookmark_folders et al) that would block delete in
    # tests; stubbing `find_by_token_for` to return nil exercises the
    # same code path — `Agents::Token#user` is set from the lookup, and
    # presence validation fails when it's nil.
    raw = @admin.generate_token_for(:agent_session)
    User.stubs(:find_by_token_for).with(:agent_session, raw).returns(nil)

    token = Agents::Token.find(raw)
    assert_nil token.user
    refute token.valid?
  ensure
    User.unstub(:find_by_token_for)
  end

  # ── url ────────────────────────────────────────────────────────

  test "url builds host + path with token and return_to" do
    token = Agents::Token.mint(@admin)
    url = token.url(host: "garryslist.dev", return_to: "/admin/posts")
    assert_match %r{\Ahttps://garryslist\.dev/agents/login\?}, url
    assert_includes url, "token=#{CGI.escape(token.raw)}"
    assert_includes url, "return_to=%2Fadmin%2Fposts"
  end

  test "url omits return_to when not provided" do
    token = Agents::Token.mint(@admin)
    url = token.url(host: "garryslist.dev")
    refute_includes url, "return_to"
    assert_includes url, "token="
  end

  # ── fingerprint ────────────────────────────────────────────────

  test "fingerprint is sha256 of the raw token" do
    token = Agents::Token.mint(@admin)
    assert_equal Digest::SHA256.hexdigest(token.raw), token.fingerprint
  end

  test "fingerprint differs for different users" do
    # `User#generates_token_for(:agent_session, expires_in: …)` is
    # deterministic by design (HMAC of user_id + generation +
    # expires_at_seconds), so two mints in the same second for the
    # same user produce identical tokens — and identical fingerprints.
    # That's fine: the fingerprint exists to identify a token for
    # single-use replay protection, not to assert per-call uniqueness.
    # Different users, however, must produce distinguishable tokens.
    @member = users(:regular_user)
    refute_equal Agents::Token.mint(@admin).fingerprint,
      Agents::Token.mint(@member).fingerprint
  end
end
