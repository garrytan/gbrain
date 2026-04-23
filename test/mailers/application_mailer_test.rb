require "test_helper"

class ApplicationMailerTest < ActiveSupport::TestCase
  # Minimal harness so we can call private mailer helpers directly.
  class TestMailer < ApplicationMailer
    def build_new_token_for(user_email) = generate_unsubscribe_token_for(user_email)
    def build_legacy_token_for(user, type) = generate_unsubscribe_token(user, type)
  end

  test "generate_unsubscribe_token_for encodes {user_email_id, user_id}" do
    user_email = UserEmail.create!(
      user: users(:regular_user),
      email_type: "digest",
      status: "sent",
      generated_body: "x",
      digest_run: DigestRun.create!(status: "pending", frequency: "weekly", audience: "all")
    )

    token = TestMailer.new.build_new_token_for(user_email)
    payload = Rails.application.message_verifier("email_unsubscribe").verify(token).with_indifferent_access

    assert_equal user_email.id, payload["user_email_id"]
    assert_equal user_email.user_id, payload["user_id"]
    assert_nil payload["email_type"], "new payload should not encode email_type — category is resolved from UserEmail at click time"
  end

  test "generate_unsubscribe_token (legacy) still encodes {user_id, email_type}" do
    u = users(:regular_user)
    token = TestMailer.new.build_legacy_token_for(u, "digest")
    payload = Rails.application.message_verifier("email_unsubscribe").verify(token).with_indifferent_access

    assert_equal u.id, payload["user_id"]
    assert_equal "digest", payload["email_type"]
    assert_nil payload["user_email_id"]
  end

  test "generate_unsubscribe_token_for tokens expire in 90 days" do
    user_email = UserEmail.create!(
      user: users(:regular_user),
      email_type: "digest",
      status: "sent",
      generated_body: "x",
      digest_run: DigestRun.create!(status: "pending", frequency: "weekly", audience: "all")
    )

    token = TestMailer.new.build_new_token_for(user_email)

    # Simulate 91 days passing: the verifier should refuse the token.
    travel 91.days do
      assert_raises(ActiveSupport::MessageVerifier::InvalidSignature) do
        Rails.application.message_verifier("email_unsubscribe").verify(token)
      end
    end
  end
end
