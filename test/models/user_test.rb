require "test_helper"

class UserTest < ActiveSupport::TestCase
  test "downcases and strips email_address" do
    user = User.new(email_address: " DOWNCASED@EXAMPLE.COM ")
    assert_equal("downcased@example.com", user.email_address)
  end

  # ─── first_name ─────────────────────────────────────────────

  test "first_name returns first_name_extracted when present" do
    user = users(:verified_user)
    user.update_column(:first_name_extracted, "Jane")
    assert_equal "Jane", user.first_name
  end

  test "first_name falls back to name.split.first" do
    user = users(:verified_user)
    assert_nil user.first_name_extracted
    assert_equal "Verified", user.first_name  # "Verified User" → "Verified"
  end

  test "first_name handles nil name" do
    user = users(:one)
    assert_nil user.name
    assert_nil user.first_name
  end

  test "first_name handles empty name" do
    user = users(:verified_user)
    user.name = ""
    assert_nil user.first_name
  end

  test "after_update queues ExtractFirstNameJob when name changes" do
    user = users(:verified_user)
    ExtractFirstNameJob.expects(:perform_later).with(user.id).once
    user.update!(name: "New Name")
  end

  test "after_update does not queue job when name unchanged" do
    user = users(:verified_user)
    ExtractFirstNameJob.expects(:perform_later).never
    user.update!(city: "Oakland")
  end

  # ─── discovered users ──────────────────────────────────────

  test "discovered? returns true when discovered_via is present" do
    user = ContactDiscoveryService.find_or_discover("disc-test@example.com", source: "inbox_cc")
    assert user.discovered?
  end

  test "discovered? returns false for regular users" do
    refute users(:verified_user).discovered?
  end

  test "scope real excludes discovered users" do
    ContactDiscoveryService.find_or_discover("scope-test@example.com", source: "inbox_cc")
    real_emails = User.real.pluck(:email_address)
    refute_includes real_emails, "scope-test@example.com"
    assert_includes real_emails, "verified@example.com"
  end

  test "scope discovered includes only discovered users" do
    ContactDiscoveryService.find_or_discover("disc-scope@example.com", source: "inbox_cc")
    discovered_emails = User.discovered.pluck(:email_address)
    assert_includes discovered_emails, "disc-scope@example.com"
    refute_includes discovered_emails, "verified@example.com"
  end

  # ─── registration_ip callback ──────────────────────────────

  test "before_create sets registration_ip from Current.registration_ip" do
    Current.registration_ip = "203.0.113.42"
    user = User.create!(email_address: "ip-test-#{SecureRandom.hex(4)}@example.com")
    assert_equal "203.0.113.42", user.registration_ip
  ensure
    Current.reset
  end

  test "before_create does not overwrite explicit registration_ip" do
    Current.registration_ip = "203.0.113.42"
    user = User.new(email_address: "ip-test-#{SecureRandom.hex(4)}@example.com", registration_ip: "10.0.0.1")
    user.save!
    assert_equal "10.0.0.1", user.registration_ip
  ensure
    Current.reset
  end

  test "before_create leaves registration_ip nil when Current.registration_ip is nil" do
    Current.registration_ip = nil
    user = User.create!(email_address: "ip-test-#{SecureRandom.hex(4)}@example.com")
    assert_nil user.registration_ip
  ensure
    Current.reset
  end

  # ─── avatar validation ──────────────────────────────────────

  test "accepts valid image content types for avatar" do
    user = users(:verified_user)
    %w[image/png image/jpeg image/gif image/webp].each do |content_type|
      user.avatar.attach(
        io: StringIO.new("fake image data"),
        filename: "test.#{content_type.split('/').last}",
        content_type: content_type
      )
      assert user.valid?, "Expected #{content_type} to be valid"
    end
  end

  test "rejects invalid content types for avatar" do
    user = users(:verified_user)
    user.avatar.attach(
      io: StringIO.new("not an image"),
      filename: "malicious.exe",
      content_type: "application/x-msdownload"
    )
    assert_not user.valid?
    assert user.errors[:avatar].any?
  end

  # ─── email associations ─────────────────────────────────────

  test "has_many user_emails" do
    user = users(:verified_user)
    assert_respond_to user, :user_emails
  end

  test "has_many user_replies" do
    user = users(:verified_user)
    assert_respond_to user, :user_replies
  end

  test "has scoped digest_emails association" do
    user = users(:verified_user)
    assert_respond_to user, :digest_emails
  end

  # ─── digest_auth token ──────────────────────────────────────

  test "generates digest_auth token" do
    user = users(:verified_user)
    token = user.generate_token_for(:digest_auth)
    assert token.present?
    assert token.is_a?(String)
  end

  test "digest_auth token resolves back to user" do
    user = users(:verified_user)
    token = user.generate_token_for(:digest_auth)
    resolved = User.find_by_token_for(:digest_auth, token)
    assert_equal user.id, resolved.id
  end

  test "digest_auth token is separate from magic_link token" do
    user = users(:verified_user)
    digest_token = user.generate_token_for(:digest_auth)
    magic_token = user.generate_token_for(:magic_link)

    # digest_auth token should NOT resolve via :magic_link
    assert_nil User.find_by_token_for(:magic_link, digest_token)
    # magic_link token should NOT resolve via :digest_auth
    assert_nil User.find_by_token_for(:digest_auth, magic_token)
  end
end
