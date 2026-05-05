# frozen_string_literal: true

require "test_helper"

# Locks down Agents::Session#redeem! — the atomic single-use claim that
# turns a Token into a permission to set a gate-pass cookie. Crypto /
# presence validation lives on Agents::Token; this suite focuses on the
# cache contract and the order of operations that prevent the TOCTOU
# race.
class Agents::SessionTest < ActiveSupport::TestCase
  setup do
    @cache = ActiveSupport::Cache::MemoryStore.new
    @admin = users(:admin_user)
    @member = users(:regular_user)
  end

  test "redeem succeeds for any user on first attempt" do
    raw = @admin.generate_token_for(:agent_session)
    session = Agents::Session.redeem(raw, cache: @cache)
    assert_equal @admin, session.user
  end

  test "redeem succeeds for non-admin tokens (gate-pass only — no auth granted)" do
    raw = @member.generate_token_for(:agent_session)
    session = Agents::Session.redeem(raw, cache: @cache)
    assert_equal @member, session.user
  end

  test "redeem refuses a replay (single-use)" do
    raw = @admin.generate_token_for(:agent_session)
    Agents::Session.redeem(raw, cache: @cache)

    second = Agents::Session.redeem(raw, cache: @cache)
    assert_nil second.user, "second redeem of the same token must fail"
  end

  test "redeem returns nil user for a blank token" do
    session = Agents::Session.redeem("", cache: @cache)
    assert_nil session.user
  end

  test "redeem returns nil user for nil" do
    session = Agents::Session.redeem(nil, cache: @cache)
    assert_nil session.user
  end

  test "redeem returns nil user for garbage" do
    session = Agents::Session.redeem("not-a-real-token", cache: @cache)
    assert_nil session.user
  end

  test "redeem releases the cache slot when token can't resolve to a user" do
    # Path: garbage / bad-sig token claims the cache slot (raw is non-blank),
    # then `token.valid?` fails because `User.find_by_token_for` returned nil
    # (presence validation). The slot must be released so a future legitimate
    # token whose fingerprint coincidentally collides isn't locked out.
    Agents::Session.redeem("not-a-real-token", cache: @cache)

    fingerprint = Digest::SHA256.hexdigest("not-a-real-token")
    refute @cache.exist?("agent_session:redeemed:#{fingerprint}"),
      "cache slot must be released after a token-with-no-user redeem"
  end

  test "concurrent redeem: only the first claim wins (atomic SETNX)" do
    # Adversary: two requests race the same valid token URL. The
    # pre-fix read-then-write pattern was non-atomic — both passed
    # `already_redeemed?` before either wrote, and both succeeded.
    # `cache.write(unless_exist: true)` makes the contract real
    # under contention. Simulate by manually claiming the slot first.
    raw = @admin.generate_token_for(:agent_session)
    fingerprint = Digest::SHA256.hexdigest(raw)
    @cache.write(
      "agent_session:redeemed:#{fingerprint}", true,
      expires_in: User::AGENT_SESSION_TOKEN_EXPIRES_IN
    )

    session = Agents::Session.redeem(raw, cache: @cache)
    assert_nil session.user
  end

  test "redeem defaults to Rails.cache when no cache injected" do
    # Test env defaults to :null_store; swap in MemoryStore so the
    # consume-on-first-redeem bookkeeping actually persists.
    original_cache = Rails.cache
    Rails.cache = ActiveSupport::Cache::MemoryStore.new
    begin
      raw = @admin.generate_token_for(:agent_session)

      first = Agents::Session.redeem(raw)
      assert_equal @admin, first.user

      second = Agents::Session.redeem(raw)
      assert_nil second.user
    ensure
      Rails.cache = original_cache
    end
  end
end
