require "test_helper"

class UserAuditedDeletionTest < ActiveSupport::TestCase
  include ActionMailer::TestHelper

  setup do
    # Clear any recent deletions to avoid rate limiting
    UserDeletion.delete_all
  end

  test "deletes user and creates audit record" do
    user = User.create!(email_address: "delete-test-#{SecureRandom.hex(4)}@example.com")
    email = user.email_address
    admin = users(:admin_user)

    assert_difference "User.count", -1 do
      assert_difference "UserDeletion.count", 1 do
        UserAuditedDeletion.new(user, deleted_by: admin, reason: "user_request").destroy
      end
    end

    deletion = UserDeletion.last
    assert_equal UserDeletion.hash_email(email), deletion.email_hash
    assert_equal admin, deletion.deleted_by
    assert_equal "user_request", deletion.reason
  end

  test "nullifies x_accounts writer_id" do
    user = User.create!(email_address: "writer-test-#{SecureRandom.hex(4)}@example.com")
    x_account = XAccount.first
    x_account.update!(writer_id: user.id)

    UserAuditedDeletion.new(user, deleted_by: users(:admin_user), reason: "admin_cleanup").destroy

    assert_nil x_account.reload.writer_id
  end

  test "preview returns counts of associated records" do
    user = users(:verified_user)

    preview = UserAuditedDeletion.new(user, deleted_by: users(:admin_user), reason: "user_request").preview

    assert preview.key?(:sessions)
    assert preview.key?(:comments)
    assert preview.key?(:chat_conversations)
  end

  test "rate limits deletions to one per hour" do
    user1 = User.create!(email_address: "rate-test-1-#{SecureRandom.hex(4)}@example.com")
    user2 = User.create!(email_address: "rate-test-2-#{SecureRandom.hex(4)}@example.com")
    admin = users(:admin_user)

    # First deletion should succeed
    UserAuditedDeletion.new(user1, deleted_by: admin, reason: "user_request").destroy

    # Second deletion should fail
    error = assert_raises UserAuditedDeletion::RateLimitError do
      UserAuditedDeletion.new(user2, deleted_by: admin, reason: "user_request").destroy
    end
    assert_match /rate limit/i, error.message
  end

  test "sends email notification to admins" do
    user = User.create!(email_address: "notify-test-#{SecureRandom.hex(4)}@example.com", name: "Test User")
    admin = users(:admin_user)

    assert_enqueued_emails 1 do
      UserAuditedDeletion.new(user, deleted_by: admin, reason: "ccpa_request").destroy
    end
  end
end
