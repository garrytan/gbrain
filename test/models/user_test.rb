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
