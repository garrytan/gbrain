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

  # ─── digest associations ────────────────────────────────────

  test "has_many digest_emails" do
    user = users(:verified_user)
    assert_respond_to user, :digest_emails
  end

  test "has_many digest_replies" do
    user = users(:verified_user)
    assert_respond_to user, :digest_replies
  end
end
