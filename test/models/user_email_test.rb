require "test_helper"

class UserEmailTest < ActiveSupport::TestCase
  test "edited_by association loads the admin user" do
    admin = users(:admin_user)
    email = UserEmail.create!(
      user: users(:verified_user),
      email_type: "response",
      status: "generated",
      generated_body: "Test body",
      edited_by: admin
    )

    email.reload
    assert_equal admin, email.edited_by
  end

  test "edited_by is optional" do
    email = UserEmail.create!(
      user: users(:verified_user),
      email_type: "response",
      status: "generated",
      generated_body: "Test body"
    )

    assert_nil email.edited_by
  end

  # ─── Signoff resolution ──────────────────────────────────────

  test "resolve_signoff replaces placeholder with admin first name" do
    admin = users(:admin_user)
    email = UserEmail.create!(
      user: users(:verified_user),
      email_type: "response",
      status: "generated",
      generated_body: "Great question about housing.\n\n{{signoff}}"
    )

    result = email.resolve_signoff(admin)
    assert_equal "Great question about housing.\n\n-#{admin.first_name}", result
  end

  test "resolve_signoff falls back to Garry when no admin" do
    email = UserEmail.create!(
      user: users(:verified_user),
      email_type: "response",
      status: "generated",
      generated_body: "Hello!\n\n{{signoff}}"
    )

    result = email.resolve_signoff
    assert_equal "Hello!\n\n-Garry", result
  end

  test "resolve_signoff is a no-op when no placeholder in body" do
    email = UserEmail.create!(
      user: users(:verified_user),
      email_type: "response",
      status: "generated",
      generated_body: "Hello!\n\n-Shaudi"
    )

    result = email.resolve_signoff(users(:admin_user))
    assert_equal "Hello!\n\n-Shaudi", result
  end

  test "resolve_signoff! persists to final_body" do
    admin = users(:admin_user)
    email = UserEmail.create!(
      user: users(:verified_user),
      email_type: "response",
      status: "generated",
      generated_body: "Great question.\n\n{{signoff}}"
    )

    email.resolve_signoff!(admin)
    email.reload

    assert_equal "Great question.\n\n-#{admin.first_name}", email.final_body
  end

  test "resolve_signoff! preserves generated_body unchanged" do
    admin = users(:admin_user)
    email = UserEmail.create!(
      user: users(:verified_user),
      email_type: "response",
      status: "generated",
      generated_body: "Great question.\n\n{{signoff}}"
    )

    email.resolve_signoff!(admin)
    email.reload

    assert_equal "Great question.\n\n{{signoff}}", email.generated_body
  end

  test "resolve_signoff_in class method works standalone" do
    result = UserEmail.resolve_signoff_in("Hello {{signoff}}", "Forrest")
    assert_equal "Hello -Forrest", result
  end

  # ─── derived_mailer_class ──────────────────────────────────

  test "derived_mailer_class maps digest to DigestMailer_digest" do
    email = user_emails(:sent_email)
    assert_equal "DigestMailer_digest", email.derived_mailer_class
  end

  test "derived_mailer_class maps welcome to UserMailer_welcome" do
    email = user_emails(:sending_welcome_email)
    assert_equal "UserMailer_welcome", email.derived_mailer_class
  end

  test "derived_mailer_class maps response to UserMailer_response" do
    email = user_emails(:response_edited_one)
    assert_equal "UserMailer_response", email.derived_mailer_class
  end

  test "derived_mailer_class maps all event email types" do
    {
      "event_invitation" => "EventMailer_drip",
      "event_initial_invite" => "EventMailer_ai_event_email",
      "event_follow_up" => "EventMailer_ai_event_email",
      "event_you_should_meet" => "EventMailer_ai_ysm_email"
    }.each do |email_type, expected|
      email = UserEmail.new(email_type: email_type)
      assert_equal expected, email.derived_mailer_class, "Expected #{expected} for email_type=#{email_type}"
    end
  end

  test "derived_mailer_class returns nil for unknown email_type" do
    email = UserEmail.new(email_type: "unknown")
    assert_nil email.derived_mailer_class
  end

  test "MAILER_CLASS_MAP covers all EMAIL_TYPES" do
    missing = UserEmail::EMAIL_TYPES - UserEmail::MAILER_CLASS_MAP.keys
    assert_empty missing, "EMAIL_TYPES missing from MAILER_CLASS_MAP: #{missing.join(', ')}"
  end

  # ─── Reply token ──────────────────────────────────────────────

  test "generate_reply_token sets 10-char alphanumeric token on create" do
    email = UserEmail.create!(
      user: users(:verified_user),
      email_type: "response",
      status: "generated",
      generated_body: "Test body"
    )

    assert email.reply_token.present?
    assert_equal 10, email.reply_token.length
    assert_match(/\A[a-z0-9]{10}\z/, email.reply_token)
  end

  test "reply_to_address uses token when present" do
    email = UserEmail.create!(
      user: users(:verified_user),
      email_type: "response",
      status: "generated",
      generated_body: "Test body"
    )

    assert_match(/\Aemail-[a-z0-9]{10}@/, email.reply_to_address)
    assert_includes email.reply_to_address, email.reply_token
  end

  test "reply_to_address falls back to ID when token is nil" do
    email = UserEmail.create!(
      user: users(:verified_user),
      email_type: "response",
      status: "generated",
      generated_body: "Test body"
    )
    # Simulate old email without token
    email.update_column(:reply_token, nil)
    email.reload

    assert_equal "email-#{email.id}@#{AppConstants.reply_domain}", email.reply_to_address
  end

  test "generate_reply_token retries on collision" do
    existing = UserEmail.create!(
      user: users(:verified_user),
      email_type: "response",
      status: "generated",
      generated_body: "First"
    )
    first_token = existing.reply_token

    # Stub SecureRandom to return the same token first, then a new one
    SecureRandom.stubs(:alphanumeric).with(10)
      .returns(first_token.upcase) # .downcase will match existing
      .then.returns("zzzzzzzzzz")

    new_email = UserEmail.create!(
      user: users(:verified_user),
      email_type: "response",
      status: "generated",
      generated_body: "Second"
    )

    assert_equal "zzzzzzzzzz", new_email.reply_token
    assert_not_equal first_token, new_email.reply_token
  end
end
