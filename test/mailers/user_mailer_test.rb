require "test_helper"

class UserMailerTest < ActionMailer::TestCase
  setup do
    @user = users(:verified_user)

    # Create a welcome email as thread root
    @thread_root = UserEmail.create!(
      user: @user, email_type: "welcome", status: "sent",
      generated_subject: "Welcome!", generated_body: "Hi there",
      generated_at: 1.day.ago, sent_at: 1.day.ago,
      sent_message_id: "<root-123@garryslist.org>"
    )

    # Create inbound reply
    @reply = UserReply.create!(
      user_email: @thread_root, user: @user, inbox_status: "needs_review",
      raw_body: "Thanks Garry!", extracted_body: "Thanks Garry!",
      from_email: "verified@example.com", subject: "Re: Welcome!",
      to_addresses: ["email-#{@thread_root.id}@reply.garryslist.org"],
      cc_addresses: ["friend@example.com"],
      message_id: "<reply-456@mail.example.com>", processing_status: "processed",
      received_at: 1.hour.ago
    )
  end

  # ─── Welcome from-address ─────────────────────────────────────────

  test "welcome from-address uses approving admin with garryslist email" do
    admin = users(:admin_user)
    membership = @user.membership || @user.create_membership!(status: "active", activation_source: "test")
    membership.update_columns(approved_by_id: admin.id)

    welcome = UserEmail.create!(
      user: @user, email_type: "welcome", status: "approved",
      generated_subject: "Welcome!", generated_body: "Hi there"
    )

    mail = UserMailer.welcome(welcome)
    # admin@garryslist.org → admin@mail.localhost (subdomain rewrite, keeps local part)
    assert_equal "#{admin.name} <admin@mail.localhost>", mail[:from].to_s
  end

  test "welcome from-address falls back to Garry when no approved_by" do
    welcome = UserEmail.create!(
      user: @user, email_type: "welcome", status: "approved",
      generated_subject: "Welcome!", generated_body: "Hi there"
    )

    mail = UserMailer.welcome(welcome)
    assert_equal "Garry Tan <garry@mail.localhost>", mail[:from].to_s
  end

  test "welcome from-address falls back to Garry when approved_by has non-garryslist email" do
    non_garryslist_admin = User.create!(
      email_address: "shaudi@gmail.com",
      password: "password",
      name: "Shaudi Hosseini",
      admin: true,
      accepted_tos_at: Time.current
    )
    membership = @user.membership || @user.create_membership!(status: "active", activation_source: "test")
    membership.update_columns(approved_by_id: non_garryslist_admin.id)

    welcome = UserEmail.create!(
      user: @user, email_type: "welcome", status: "approved",
      generated_subject: "Welcome!", generated_body: "Hi there"
    )

    mail = UserMailer.welcome(welcome)
    assert_equal "Garry Tan <garry@mail.localhost>", mail[:from].to_s
  end

  # ─── Default recipient ──────────────────────────────────────────

  test "default recipient derived from user email" do
    response = UserEmail.create!(
      user: @user, email_type: "response", status: "approved",
      generated_body: "Great to have you.", in_response_to_reply: @reply,
      conversation_id: @thread_root.id
    )

    mail = UserMailer.response(response)
    assert_equal [@user.email_address], mail.to
    assert_nil mail.cc
    assert_nil mail.bcc
  end

  test "default recipient derived from inbound reply for cold inbound" do
    cold_reply = UserReply.create!(
      inbox_status: "needs_review",
      raw_body: "Hi there!", from_email: "stranger@example.com",
      subject: "Question about Garry's List",
      message_id: "<cold-789@mail.example.com>", processing_status: "processed",
      received_at: 1.hour.ago
    )

    response = UserEmail.create!(
      email_type: "response", status: "approved",
      generated_body: "Welcome!", in_response_to_reply: cold_reply
    )

    mail = UserMailer.response(response)
    assert_equal ["stranger@example.com"], mail.to
  end

  # ─── final_to overrides ─────────────────────────────────────────

  test "final_to overrides default recipient" do
    response = UserEmail.create!(
      user: @user, email_type: "response", status: "approved",
      generated_body: "Great to have you.", in_response_to_reply: @reply,
      conversation_id: @thread_root.id,
      final_to: ["other@example.com"]
    )

    mail = UserMailer.response(response)
    assert_equal ["other@example.com"], mail.to
  end

  # ─── final_cc and final_bcc ────────────────────────────────────

  test "final_cc and final_bcc included in mail" do
    response = UserEmail.create!(
      user: @user, email_type: "response", status: "approved",
      generated_body: "Great to have you.", in_response_to_reply: @reply,
      conversation_id: @thread_root.id,
      final_cc: ["cc1@example.com", "cc2@example.com"],
      final_bcc: ["secret@example.com"]
    )

    mail = UserMailer.response(response)
    assert_equal ["cc1@example.com", "cc2@example.com"], mail.cc
    assert_equal ["secret@example.com"], mail.bcc
  end

  # ─── final_subject ─────────────────────────────────────────────

  test "final_subject overrides default Re: subject" do
    response = UserEmail.create!(
      user: @user, email_type: "response", status: "approved",
      generated_body: "Great to have you.", in_response_to_reply: @reply,
      conversation_id: @thread_root.id,
      final_subject: "Custom subject line"
    )

    mail = UserMailer.response(response)
    assert_equal "Custom subject line", mail.subject
  end

  # ─── Empty final_to falls back ─────────────────────────────────

  test "empty final_to falls back to default recipient" do
    response = UserEmail.create!(
      user: @user, email_type: "response", status: "approved",
      generated_body: "Great to have you.", in_response_to_reply: @reply,
      conversation_id: @thread_root.id,
      final_to: []
    )

    mail = UserMailer.response(response)
    assert_equal [@user.email_address], mail.to
  end

  # ─── Dynamic from-address ─────────────────────────────────────────

  test "from-address uses edited_by admin with garryslist email" do
    admin = users(:admin_user)
    response = UserEmail.create!(
      user: @user, email_type: "response", status: "approved",
      generated_body: "Great to have you.", in_response_to_reply: @reply,
      conversation_id: @thread_root.id,
      edited_by: admin
    )

    mail = UserMailer.response(response)
    # admin@garryslist.org → admin@mail.localhost (subdomain rewrite, keeps local part)
    assert_equal "#{admin.name} <admin@mail.localhost>", mail[:from].to_s
  end

  test "from-address falls back to Garry when no edited_by" do
    response = UserEmail.create!(
      user: @user, email_type: "response", status: "approved",
      generated_body: "Great to have you.", in_response_to_reply: @reply,
      conversation_id: @thread_root.id
    )

    mail = UserMailer.response(response)
    assert_equal "Garry Tan <garry@mail.localhost>", mail[:from].to_s
  end

  test "from-address falls back to Garry when admin has non-garryslist email" do
    non_garryslist_admin = User.create!(
      email_address: "admin@gmail.com",
      password: "password",
      name: "Outside Admin",
      admin: true,
      accepted_tos_at: Time.current
    )
    response = UserEmail.create!(
      user: @user, email_type: "response", status: "approved",
      generated_body: "Great to have you.", in_response_to_reply: @reply,
      conversation_id: @thread_root.id,
      edited_by: non_garryslist_admin
    )

    mail = UserMailer.response(response)
    assert_equal "Garry Tan <garry@mail.localhost>", mail[:from].to_s
  end

  # ─── Signoff resolution safety net ────────────────────────────────

  test "mailer resolves remaining signoff placeholder in body" do
    admin = users(:admin_user)
    response = UserEmail.create!(
      user: @user, email_type: "response", status: "approved",
      generated_body: "Great question.\n\n{{signoff}}",
      in_response_to_reply: @reply,
      conversation_id: @thread_root.id,
      edited_by: admin
    )

    mail = UserMailer.response(response)
    body_text = mail.text_part.body.to_s
    refute_includes body_text, "{{signoff}}"
    assert_includes body_text, "-#{admin.name}"
  end

  test "mailer passes through already-resolved signoff unchanged" do
    admin = users(:admin_user)
    response = UserEmail.create!(
      user: @user, email_type: "response", status: "approved",
      generated_body: "Draft.\n\n{{signoff}}",
      final_body: "Final.\n\n-#{admin.name}",
      in_response_to_reply: @reply,
      conversation_id: @thread_root.id,
      edited_by: admin
    )

    mail = UserMailer.response(response)
    body_text = mail.text_part.body.to_s
    assert_includes body_text, "-#{admin.name}"
    refute_includes body_text, "{{signoff}}"
  end

  # ─── Reply quoting ──────────────────────────────────────────────

  test "response email includes quoted original in HTML part" do
    response = UserEmail.create!(
      user: @user, email_type: "response", status: "approved",
      generated_body: "Great to hear from you!", in_response_to_reply: @reply,
      conversation_id: @thread_root.id
    )

    mail = UserMailer.response(response)
    html = mail.html_part.body.to_s
    assert_includes html, "gmail_quote"
    assert_includes html, "<blockquote"
    assert_includes html, "Thanks Garry!"
    assert_includes html, "verified@example.com wrote:"
  end

  test "response email includes quoted original in text part" do
    response = UserEmail.create!(
      user: @user, email_type: "response", status: "approved",
      generated_body: "Great to hear from you!", in_response_to_reply: @reply,
      conversation_id: @thread_root.id
    )

    mail = UserMailer.response(response)
    text = mail.text_part.body.to_s
    assert_includes text, "> Thanks Garry!"
    assert_includes text, "verified@example.com wrote:"
  end

  test "response email without in_response_to_reply has no blockquote" do
    response = UserEmail.create!(
      user: @user, email_type: "response", status: "approved",
      generated_body: "Just checking in.",
      conversation_id: @thread_root.id
    )

    mail = UserMailer.response(response)
    html = mail.html_part.body.to_s
    refute_includes html, "gmail_quote"
    refute_includes html, "<blockquote"
  end

  test "response email strips style tags from quoted html_body" do
    @reply.update!(html_body: '<style>.foo { color: red; }</style><p>Thanks Garry!</p>')

    response = UserEmail.create!(
      user: @user, email_type: "response", status: "approved",
      generated_body: "You're welcome!", in_response_to_reply: @reply,
      conversation_id: @thread_root.id
    )

    mail = UserMailer.response(response)
    html = mail.html_part.body.to_s
    assert_includes html, "Thanks Garry!"
    refute_includes html, ".foo"
    refute_includes html, "color: red"
  end

  # ─── Outreach email ─────────────────────────────────────────

  test "outreach sends to user with correct from and reply-to" do
    outreach = UserEmail.create!(
      user: @user, email_type: "outreach", outreach_step: "step_1",
      status: "approved", generated_subject: "Hey - saw your profile",
      generated_body: "What issues matter to you?\n\n-Garry"
    )

    mail = UserMailer.outreach(outreach)
    assert_equal [@user.email_address], mail.to
    # No sent_by set → falls back to "Garry Tan" display name.
    assert_equal "Garry Tan <garry@mail.localhost>", mail[:from].to_s
    assert_equal "Hey - saw your profile", mail.subject
    assert_includes mail.text_part.body.to_s, "What issues matter to you?"
    assert_includes mail.html_part.body.to_s, "What issues matter to you?"
  end

  test "outreach From display name reflects sent_by admin, keeps warmed garry@ local-part" do
    admin_email = "jamison-test-#{SecureRandom.hex(4)}@garryslist.org"
    admin = User.create!(
      name: "Jamison Mercurio", email_address: admin_email, canonical_email: admin_email,
      password_digest: BCrypt::Password.create("password"), admin: true, accepted_tos_at: Time.current
    )
    outreach = UserEmail.create!(
      user: @user, email_type: "outreach", outreach_step: "step_1",
      status: "approved", generated_subject: "Hey", generated_body: "Body.",
      sent_by: admin
    )

    mail = UserMailer.outreach(outreach)
    # Display name = admin's name. local_part stays "garry" so deliverability
    # rides the warmed mailbox; Reply-To still routes to the reply-token address.
    assert_equal "Jamison Mercurio <garry@mail.localhost>", mail[:from].to_s
  end

  test "outreach In-Reply-To references most recent message, References includes root" do
    outreach = UserEmail.create!(
      user: @user, email_type: "outreach", outreach_step: "step_2",
      status: "approved", generated_subject: "Re: Hey",
      generated_body: "Tell me more about yourself.\n\n-Garry",
      conversation_id: @thread_root.id
    )

    mail = UserMailer.outreach(outreach)
    # In-Reply-To: most recent message in thread (the inbound reply)
    assert_equal "<reply-456@mail.example.com>", mail["In-Reply-To"].to_s
    # References: root + most recent parent
    assert_includes mail["References"].to_s, "<root-123@garryslist.org>"
    assert_includes mail["References"].to_s, "<reply-456@mail.example.com>"
  end

  test "outreach omits threading headers when no conversation" do
    outreach = UserEmail.create!(
      user: @user, email_type: "outreach", outreach_step: "step_1",
      status: "approved", generated_subject: "Hey",
      generated_body: "What issues do you care about?\n\n-Garry"
    )

    mail = UserMailer.outreach(outreach)
    assert_nil mail["In-Reply-To"]
    assert_nil mail["References"]
  end

  test "outreach does NOT include List-Unsubscribe header" do
    outreach = UserEmail.create!(
      user: @user, email_type: "outreach", outreach_step: "step_1",
      status: "approved", generated_subject: "Hey",
      generated_body: "What issues do you care about?\n\n-Garry"
    )

    mail = UserMailer.outreach(outreach)
    assert_nil mail["List-Unsubscribe"], "Outreach email should not have List-Unsubscribe"
  end

  # ─── List-Unsubscribe header absence ──────────────────

  test "welcome does NOT include List-Unsubscribe header" do
    welcome = UserEmail.create!(
      user: @user, email_type: "welcome", status: "approved",
      generated_subject: "Welcome!", generated_body: "Hi there"
    )
    email = UserMailer.welcome(welcome)
    assert_nil email["List-Unsubscribe"], "Transactional email should not have List-Unsubscribe"
  end

  test "response does NOT include List-Unsubscribe header" do
    response = UserEmail.create!(
      user: @user, email_type: "response", status: "approved",
      generated_body: "Great to hear from you!", in_response_to_reply: @reply,
      conversation_id: @thread_root.id
    )
    email = UserMailer.response(response)
    assert_nil email["List-Unsubscribe"], "Transactional email should not have List-Unsubscribe"
  end

  # ─── Blank body guards ────────────────────────────────────────

  test "welcome raises ArgumentError on blank body" do
    welcome = UserEmail.create!(
      user: @user, email_type: "welcome", status: "approved",
      generated_subject: "Welcome!", generated_body: nil
    )
    assert_raises(ArgumentError) { UserMailer.welcome(welcome).deliver_now }
  end

  test "outreach raises ArgumentError on blank body" do
    outreach = UserEmail.create!(
      user: @user, email_type: "outreach", status: "approved",
      generated_subject: "Check this out", generated_body: nil
    )
    assert_raises(ArgumentError) { UserMailer.outreach(outreach).deliver_now }
  end

  test "response raises ArgumentError on blank body" do
    response = UserEmail.create!(
      user: @user, email_type: "response", status: "approved",
      generated_subject: "Re: Your question", generated_body: nil,
      in_response_to_reply: @reply, conversation_id: @thread_root.id
    )
    assert_raises(ArgumentError) { UserMailer.response(response).deliver_now }
  end
end
