require "test_helper"

class SocialConnectionTest < ActiveSupport::TestCase
  setup do
    @user = users(:regular_user)
  end

  test "valid social connection" do
    sc = SocialConnection.new(
      user: @user,
      provider: "x",
      uid: "999999",
      verified_at: Time.current
    )
    assert sc.valid?, sc.errors.full_messages.join(", ")
  end

  test "requires provider" do
    sc = SocialConnection.new(user: @user, uid: "123", verified_at: Time.current)
    assert_not sc.valid?
    assert sc.errors[:provider].any?
  end

  test "requires uid" do
    sc = SocialConnection.new(user: @user, provider: "x", verified_at: Time.current)
    assert_not sc.valid?
    assert sc.errors[:uid].any?
  end

  test "requires verified_at" do
    sc = SocialConnection.new(user: @user, provider: "x", uid: "123")
    assert_not sc.valid?
    assert sc.errors[:verified_at].any?
  end

  test "validates provider inclusion" do
    sc = SocialConnection.new(user: @user, provider: "facebook", uid: "123", verified_at: Time.current)
    assert_not sc.valid?
    assert sc.errors[:provider].any?
  end

  test "enforces unique provider per user for active connections" do
    SocialConnection.create!(user: @user, provider: "x", uid: "111", verified_at: Time.current)
    sc = SocialConnection.new(user: @user, provider: "x", uid: "222", verified_at: Time.current)
    assert_not sc.valid?
    assert sc.errors[:provider].any?
  end

  test "enforces unique uid per provider for active connections" do
    SocialConnection.create!(user: @user, provider: "x", uid: "111", verified_at: Time.current)
    other_user = users(:admin_user)
    sc = SocialConnection.new(user: other_user, provider: "x", uid: "111", verified_at: Time.current)
    assert_not sc.valid?
    assert sc.errors[:uid].any?
  end

  test "x scope" do
    SocialConnection.create!(user: @user, provider: "x", uid: "111", verified_at: Time.current)
    assert_equal 1, @user.social_connections.x.count
  end

  # ─── Soft-delete scopes ──────────────────────────────────

  test "active scope excludes disconnected records" do
    SocialConnection.create!(user: @user, provider: "x", uid: "111", verified_at: Time.current)
    SocialConnection.create!(user: @user, provider: "linkedin", uid: "222", verified_at: Time.current, disconnected_at: 1.day.ago)

    assert_equal 1, @user.social_connections.active.count
    assert_equal "x", @user.social_connections.active.first.provider
  end

  test "disconnected scope returns only disconnected records" do
    SocialConnection.create!(user: @user, provider: "x", uid: "111", verified_at: Time.current)
    SocialConnection.create!(user: @user, provider: "linkedin", uid: "222", verified_at: Time.current, disconnected_at: 1.day.ago)

    assert_equal 1, @user.social_connections.disconnected.count
    assert_equal "linkedin", @user.social_connections.disconnected.first.provider
  end

  test "chained x.active scope excludes disconnected X connections" do
    SocialConnection.create!(user: @user, provider: "x", uid: "active_x", verified_at: Time.current)
    SocialConnection.create!(user: @user, provider: "x", uid: "old_x", verified_at: Time.current, disconnected_at: 1.day.ago)

    other_user = users(:admin_user)
    SocialConnection.create!(user: other_user, provider: "linkedin", uid: "li_1", verified_at: Time.current)

    assert_equal 1, @user.social_connections.active.x.count
    assert_equal "active_x", @user.social_connections.active.x.first.uid
  end

  test "chained linkedin.active scope excludes disconnected LinkedIn connections" do
    SocialConnection.create!(user: @user, provider: "linkedin", uid: "active_li", verified_at: Time.current)
    SocialConnection.create!(user: @user, provider: "linkedin", uid: "old_li", verified_at: Time.current, disconnected_at: 1.day.ago)

    assert_equal 1, @user.social_connections.active.linkedin.count
    assert_equal "active_li", @user.social_connections.active.linkedin.first.uid
  end

  # ─── Instance methods ────────────────────────────────────

  test "soft_disconnect! sets disconnected_at" do
    sc = SocialConnection.create!(user: @user, provider: "x", uid: "111", verified_at: Time.current)
    assert_nil sc.disconnected_at

    sc.soft_disconnect!
    sc.reload

    assert_not_nil sc.disconnected_at
    assert_in_delta Time.current, sc.disconnected_at, 2.seconds
  end

  test "active? and disconnected? reflect state correctly" do
    sc = SocialConnection.create!(user: @user, provider: "x", uid: "111", verified_at: Time.current)
    assert sc.active?
    refute sc.disconnected?

    sc.soft_disconnect!
    sc.reload
    refute sc.active?
    assert sc.disconnected?
  end

  # ─── Uniqueness with partial indexes ─────────────────────

  test "same provider allowed after soft-delete" do
    old = SocialConnection.create!(user: @user, provider: "x", uid: "111", verified_at: Time.current)
    old.soft_disconnect!

    new_sc = SocialConnection.new(user: @user, provider: "x", uid: "222", verified_at: Time.current)
    assert new_sc.valid?, "Should allow new active X after soft-deleting old: #{new_sc.errors.full_messages.join(', ')}"
  end

  test "same uid allowed after soft-delete" do
    old = SocialConnection.create!(user: @user, provider: "x", uid: "111", verified_at: Time.current)
    old.soft_disconnect!

    other_user = users(:admin_user)
    new_sc = SocialConnection.new(user: other_user, provider: "x", uid: "111", verified_at: Time.current)
    assert new_sc.valid?, "Should allow same uid after soft-delete: #{new_sc.errors.full_messages.join(', ')}"
  end

  test "multiple disconnected records for same user and provider" do
    # Simulate connect → disconnect → connect → disconnect → connect
    sc1 = SocialConnection.create!(user: @user, provider: "x", uid: "uid_1", verified_at: Time.current)
    sc1.soft_disconnect!

    sc2 = SocialConnection.create!(user: @user, provider: "x", uid: "uid_2", verified_at: Time.current)
    sc2.soft_disconnect!

    sc3 = SocialConnection.create!(user: @user, provider: "x", uid: "uid_3", verified_at: Time.current)

    assert_equal 3, @user.social_connections.x.count
    assert_equal 2, @user.social_connections.x.disconnected.count
    assert_equal 1, @user.social_connections.x.active.count
    assert_equal "uid_3", @user.social_connections.x.active.first.uid
  end
end
