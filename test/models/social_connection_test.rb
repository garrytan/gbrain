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

  # ─── Encrypted token storage ───────────────────────────

  test "stores and reads encrypted access_token round-trip" do
    sc = SocialConnection.create!(
      user: @user, provider: "x", uid: "tok_1", verified_at: Time.current,
      access_token: "my_secret_access_token",
      refresh_token: "my_secret_refresh_token",
      token_expires_at: 2.hours.from_now
    )

    sc.reload
    assert_equal "my_secret_access_token", sc.access_token
    assert_equal "my_secret_refresh_token", sc.refresh_token
    assert_in_delta 2.hours.from_now, sc.token_expires_at, 5.seconds
  end

  test "soft_disconnect! clears token columns" do
    sc = SocialConnection.create!(
      user: @user, provider: "x", uid: "tok_2", verified_at: Time.current,
      access_token: "token", refresh_token: "refresh", token_expires_at: 2.hours.from_now
    )

    sc.soft_disconnect!
    sc.reload

    assert_nil sc.access_token
    assert_nil sc.refresh_token
    assert_nil sc.token_expires_at
    assert sc.disconnected?
  end

  # ─── token_expired? ───────────────────────────────────

  test "token_expired? returns true when nil" do
    sc = SocialConnection.new(token_expires_at: nil)
    assert sc.token_expired?
  end

  test "token_expired? returns true when past" do
    sc = SocialConnection.new(token_expires_at: 1.minute.ago)
    assert sc.token_expired?
  end

  test "token_expired? returns false when well in future" do
    sc = SocialConnection.new(token_expires_at: 1.hour.from_now)
    refute sc.token_expired?
  end

  test "token_expired? returns true within 30s buffer" do
    sc = SocialConnection.new(token_expires_at: 20.seconds.from_now)
    assert sc.token_expired?
  end

  # ─── fresh_access_token! ──────────────────────────────

  test "fresh_access_token! returns token when not expired" do
    sc = SocialConnection.create!(
      user: @user, provider: "x", uid: "fresh_1", verified_at: Time.current,
      access_token: "valid_token", refresh_token: "refresh",
      token_expires_at: 1.hour.from_now
    )
    assert_equal "valid_token", sc.fresh_access_token!
  end

  test "fresh_access_token! returns nil for disconnected connection" do
    sc = SocialConnection.create!(
      user: @user, provider: "x", uid: "fresh_2", verified_at: Time.current,
      access_token: "token", refresh_token: "refresh",
      token_expires_at: 1.hour.from_now,
      disconnected_at: Time.current
    )
    assert_nil sc.fresh_access_token!
  end

  test "fresh_access_token! returns nil when no token stored" do
    sc = SocialConnection.create!(
      user: @user, provider: "x", uid: "fresh_3", verified_at: Time.current
    )
    assert_nil sc.fresh_access_token!
  end

  test "fresh_access_token! returns nil when no refresh_token" do
    sc = SocialConnection.create!(
      user: @user, provider: "x", uid: "fresh_4", verified_at: Time.current,
      access_token: "expired_token", token_expires_at: 1.minute.ago
    )
    assert_nil sc.fresh_access_token!
  end

  test "fresh_access_token! refreshes expired token via X API" do
    sc = SocialConnection.create!(
      user: @user, provider: "x", uid: "fresh_5", verified_at: Time.current,
      access_token: "old_token", refresh_token: "old_refresh",
      token_expires_at: 1.minute.ago
    )

    mock_response = mock("response")
    mock_response.stubs(:is_a?).with(Net::HTTPSuccess).returns(true)
    mock_response.stubs(:body).returns({
      "access_token" => "new_access_token",
      "refresh_token" => "new_refresh_token",
      "expires_in" => 7200
    }.to_json)

    Net::HTTP.any_instance.stubs(:request).returns(mock_response)

    result = sc.fresh_access_token!
    assert_equal "new_access_token", result

    sc.reload
    assert_equal "new_access_token", sc.access_token
    assert_equal "new_refresh_token", sc.refresh_token
    assert_in_delta 2.hours.from_now, sc.token_expires_at, 10.seconds
  end

  test "fresh_access_token! nils tokens on refresh failure" do
    sc = SocialConnection.create!(
      user: @user, provider: "x", uid: "fresh_6", verified_at: Time.current,
      access_token: "old_token", refresh_token: "bad_refresh",
      token_expires_at: 1.minute.ago
    )

    mock_response = mock("response")
    mock_response.stubs(:is_a?).with(Net::HTTPSuccess).returns(false)
    mock_response.stubs(:body).returns({ "error" => "invalid_grant" }.to_json)

    Net::HTTP.any_instance.stubs(:request).returns(mock_response)

    result = sc.fresh_access_token!
    assert_nil result

    sc.reload
    assert_nil sc.access_token
    assert_nil sc.refresh_token
    assert_nil sc.token_expires_at
  end

  test "fresh_access_token! handles network error during refresh gracefully and preserves refresh_token" do
    sc = SocialConnection.create!(
      user: @user, provider: "x", uid: "fresh_7", verified_at: Time.current,
      access_token: "old_token", refresh_token: "refresh",
      token_expires_at: 1.minute.ago
    )

    Net::HTTP.any_instance.stubs(:request).raises(Errno::ECONNREFUSED)

    result = sc.fresh_access_token!
    assert_nil result

    sc.reload
    assert_equal "refresh", sc.refresh_token, "refresh_token must survive network errors"
  end

  test "fresh_access_token! preserves refresh_token on transient API error" do
    sc = SocialConnection.create!(
      user: @user, provider: "x", uid: "fresh_8", verified_at: Time.current,
      access_token: "old_token", refresh_token: "good_refresh",
      token_expires_at: 1.minute.ago
    )

    mock_response = mock("response")
    mock_response.stubs(:is_a?).with(Net::HTTPSuccess).returns(false)
    mock_response.stubs(:body).returns({ "error" => "temporarily_unavailable" }.to_json)

    Net::HTTP.any_instance.stubs(:request).returns(mock_response)

    result = sc.fresh_access_token!
    assert_nil result

    sc.reload
    assert_nil sc.access_token, "access_token should be cleared on transient error"
    assert_nil sc.token_expires_at, "token_expires_at should be cleared on transient error"
    assert_equal "good_refresh", sc.refresh_token, "refresh_token must survive transient errors for retry"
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

  # ─── X Premium / Character Limits ───────────────────────

  test "x_char_limit returns 280 for standard accounts" do
    sc = SocialConnection.new(raw_data: { "user_info" => {} })
    assert_equal 280, sc.x_char_limit
  end

  test "x_char_limit returns 4000 for blue verified" do
    sc = SocialConnection.new(raw_data: { "user_info" => { "verified_type" => "blue" } })
    assert_equal 4_000, sc.x_char_limit
  end

  test "x_char_limit returns 25000 for business verified" do
    sc = SocialConnection.new(raw_data: { "user_info" => { "verified_type" => "business" } })
    assert_equal 25_000, sc.x_char_limit
  end

  test "x_char_limit returns 4000 for government verified" do
    sc = SocialConnection.new(raw_data: { "user_info" => { "verified_type" => "government" } })
    assert_equal 4_000, sc.x_char_limit
  end

  test "x_char_limit returns 280 when raw_data is nil" do
    sc = SocialConnection.new(raw_data: nil)
    assert_equal 280, sc.x_char_limit
  end

  test "x_premium? returns true for verified accounts" do
    sc = SocialConnection.new(raw_data: { "user_info" => { "verified_type" => "blue" } })
    assert sc.x_premium?
  end

  test "x_premium? returns false for standard accounts" do
    sc = SocialConnection.new(raw_data: { "user_info" => {} })
    refute sc.x_premium?
  end

  test "x_verified_type reads from raw_data" do
    sc = SocialConnection.new(raw_data: { "user_info" => { "verified_type" => "blue" } })
    assert_equal "blue", sc.x_verified_type
  end

  # ─── backfill_x_user_info! ──────────────────────────────

  test "backfill_x_user_info! updates raw_data with fetched user info" do
    sc = SocialConnection.create!(
      user: @user, provider: "x", uid: "backfill_1", verified_at: Time.current,
      raw_data: { "user_info" => { "id" => "123", "username" => "testuser" } }
    )

    XApiService.any_instance.stubs(:fetch_me).returns({
      "id" => "123", "username" => "testuser", "verified_type" => "blue"
    })

    sc.backfill_x_user_info!("fake_token")
    sc.reload

    assert_equal "blue", sc.x_verified_type
    assert_equal true, sc.raw_data.dig("user_info", "verified_type_fetched")
    assert_equal 4_000, sc.x_char_limit
  end

  test "backfill_x_user_info! skips when already fetched" do
    sc = SocialConnection.create!(
      user: @user, provider: "x", uid: "backfill_2", verified_at: Time.current,
      raw_data: { "user_info" => { "verified_type_fetched" => true } }
    )

    XApiService.any_instance.expects(:fetch_me).never

    sc.backfill_x_user_info!("fake_token")
  end

  test "backfill_x_user_info! no-ops when token is nil" do
    sc = SocialConnection.create!(
      user: @user, provider: "x", uid: "backfill_3", verified_at: Time.current,
      raw_data: { "user_info" => {} }
    )

    XApiService.any_instance.expects(:fetch_me).never

    sc.backfill_x_user_info!(nil)
  end

  test "backfill_x_user_info! handles API failure gracefully" do
    sc = SocialConnection.create!(
      user: @user, provider: "x", uid: "backfill_4", verified_at: Time.current,
      raw_data: { "user_info" => { "id" => "123" } }
    )

    XApiService.any_instance.stubs(:fetch_me).returns(nil)

    sc.backfill_x_user_info!("fake_token")
    sc.reload

    # raw_data should be unchanged
    assert_nil sc.raw_data.dig("user_info", "verified_type_fetched")
  end
end
