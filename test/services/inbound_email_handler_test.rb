require "test_helper"

class InboundEmailHandlerTest < ActiveSupport::TestCase
  # ============================================
  # Blocked / rejected users → dropped
  # ============================================

  test "drops inbound from blocked user" do
    reply = create_reply(user: users(:blocked_user))
    result = InboundEmailHandler.new(reply).handle!

    assert_equal :dropped, result
  end

  test "drops inbound from rejected membership" do
    user = users(:regular_user)
    user.create_membership!(status: "rejected", activation_source: "admin")

    reply = create_reply(user: user)
    result = InboundEmailHandler.new(reply).handle!

    assert_equal :dropped, result
  end

  # ============================================
  # Active members → AI response
  # ============================================

  test "routes active member to AI response" do
    user = users(:verified_user) # has active membership
    reply = create_reply(user: user)

    ProcessUserReplyJob.expects(:perform_later).with(reply.id).once
    result = InboundEmailHandler.new(reply).handle!

    assert_equal :ai_response, result
  end

  test "routes applied member to AI response" do
    user = users(:regular_user)
    user.create_membership!(status: "applied", activation_source: "admin")

    reply = create_reply(user: user)
    ProcessUserReplyJob.expects(:perform_later).with(reply.id).once
    result = InboundEmailHandler.new(reply).handle!

    assert_equal :ai_response, result
  end

  # ============================================
  # Known user replying to our email → AI (regardless of membership)
  # ============================================

  test "routes expired member replying to our email to AI response" do
    user = users(:regular_user)
    user.create_membership!(status: "expired", activation_source: "admin")

    # Create an email we sent them
    our_email = UserEmail.create!(
      user: user, email_type: "welcome", status: "sent",
      generated_subject: "Weekly update", generated_body: "Hi!"
    )

    reply = create_reply(user: user, user_email: our_email)

    ProcessUserReplyJob.expects(:perform_later).with(reply.id).once
    result = InboundEmailHandler.new(reply).handle!

    assert_equal :ai_response, result
  end

  test "routes draft member replying to our email to AI response" do
    user = users(:regular_user)
    user.create_membership!(status: "draft")

    our_email = UserEmail.create!(
      user: user, email_type: "welcome", status: "sent",
      generated_subject: "Welcome!", generated_body: "Hi!"
    )

    reply = create_reply(user: user, user_email: our_email)

    ProcessUserReplyJob.expects(:perform_later).with(reply.id).once
    result = InboundEmailHandler.new(reply).handle!

    assert_equal :ai_response, result
  end

  # ============================================
  # Cold inbound from known non-member → cold template
  # ============================================

  test "creates cold reply draft for known user with draft membership" do
    user = users(:regular_user)
    user.create_membership!(status: "draft")

    reply = create_reply(user: user) # no user_email — cold inbound

    assert_difference "UserEmail.count", 1 do
      result = InboundEmailHandler.new(reply).handle!
      assert_equal :cold_reply, result
    end

    draft = UserEmail.last
    assert_equal "response", draft.email_type
    assert_equal "generated", draft.status
    assert_equal user.id, draft.user_id
    assert_equal reply.id, draft.in_response_to_reply_id
    assert_includes draft.generated_body, "Continue your application"
    assert_includes draft.generated_body, reply.from_email

    assert_equal "needs_review", reply.reload.inbox_status
  end

  test "creates cold reply draft for known user with expired membership" do
    user = users(:regular_user)
    user.create_membership!(status: "expired", activation_source: "admin")

    reply = create_reply(user: user)

    result = InboundEmailHandler.new(reply).handle!
    assert_equal :cold_reply, result

    draft = UserEmail.last
    assert_includes draft.generated_body, "expired"
    assert_includes draft.generated_body, "Renew"
  end

  test "creates cold reply draft for known user with no membership" do
    user = users(:passwordless_user) # no membership

    reply = create_reply(user: user)

    result = InboundEmailHandler.new(reply).handle!
    assert_equal :cold_reply, result

    draft = UserEmail.last
    assert_includes draft.generated_body, "Continue your application"
  end

  # ============================================
  # Cold inbound from unknown sender → cold template
  # ============================================

  test "creates cold reply draft for unknown sender" do
    reply = create_reply(user: nil, from_email: "stranger@example.com")

    assert_difference "UserEmail.count", 1 do
      result = InboundEmailHandler.new(reply).handle!
      assert_equal :cold_reply, result
    end

    draft = UserEmail.last
    assert_nil draft.user_id
    assert_equal "response", draft.email_type
    assert_equal "generated", draft.status
    assert_includes draft.generated_body, "members-only community"
    assert_includes draft.generated_body, "apply"
    assert_includes draft.generated_body, "stranger@example.com"
  end

  test "cold reply draft includes quoted original message" do
    reply = create_reply(user: nil, from_email: "someone@example.com")
    InboundEmailHandler.new(reply).handle!

    draft = UserEmail.last
    assert_includes draft.generated_body, "> Test reply body"
    assert_includes draft.generated_body, "someone@example.com wrote:"
  end

  test "cold reply draft has correct conversation_id" do
    reply = create_reply(user: nil, from_email: "cold@example.com")
    InboundEmailHandler.new(reply).handle!

    draft = UserEmail.last
    assert_equal reply.conversation_id, draft.conversation_id
  end

  private

  def create_reply(user:, user_email: nil, from_email: nil)
    from = from_email || user&.email_address || "unknown@example.com"
    reply = UserReply.create!(
      user_email: user_email,
      user: user,
      raw_body: "Test reply body",
      extracted_body: "Test reply body",
      from_email: from,
      subject: "Test subject",
      message_id: "<test-#{SecureRandom.hex(4)}@mail.example.com>",
      processing_status: "pending",
      inbox_status: "needs_review",
      received_at: Time.current
    )
    reply
  end
end
