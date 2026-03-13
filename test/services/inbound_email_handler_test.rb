require "test_helper"

class InboundEmailHandlerTest < ActiveSupport::TestCase
  # ============================================
  # Blocked / rejected users
  # ============================================

  test "auto-skips inbound from blocked user" do
    reply = create_reply(user: users(:blocked_user))
    result = InboundEmailHandler.new(reply).handle!

    assert_equal :skipped, result
    assert_equal "skipped", reply.reload.inbox_status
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
  # Cold inbound from known non-member → AI response
  # ============================================

  test "routes draft member cold inbound to AI response" do
    user = users(:regular_user)
    user.create_membership!(status: "draft")

    reply = create_reply(user: user) # no user_email — cold inbound

    ProcessUserReplyJob.expects(:perform_later).with(reply.id).once
    result = InboundEmailHandler.new(reply).handle!

    assert_equal :ai_response, result
  end

  test "routes expired member cold inbound to AI response" do
    user = users(:regular_user)
    user.create_membership!(status: "expired", activation_source: "admin")

    reply = create_reply(user: user)

    ProcessUserReplyJob.expects(:perform_later).with(reply.id).once
    result = InboundEmailHandler.new(reply).handle!

    assert_equal :ai_response, result
  end

  test "routes known user with no membership cold inbound to AI response" do
    user = users(:passwordless_user) # no membership

    reply = create_reply(user: user)

    ProcessUserReplyJob.expects(:perform_later).with(reply.id).once
    result = InboundEmailHandler.new(reply).handle!

    assert_equal :ai_response, result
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

  # ============================================
  # apply@ inbound routing
  # ============================================

  test "apply@ inbound links to existing outreach conversation and auto-unskips" do
    FeatureFlag.find_or_create_by!(key: "conversational_onboarding") { |f| f.description = "Test" }.update!(enabled: true)
    user = users(:regular_user)
    user.membership&.destroy
    user.reload
    membership = user.create_membership!(status: "applied", applied_at: Time.current, membership_version: Membership::VERSION_CONVERSATIONAL, outreach_conversation_id: 42, skipped_at: 1.day.ago)

    reply = create_reply(user: user, to_addresses: ["apply@reply.garryslist.org"])

    ProcessUserReplyJob.expects(:perform_later).with(reply.id).once
    result = InboundEmailHandler.new(reply).handle!

    assert_equal :apply_inbound, result
    reply.reload
    assert_equal 42, reply.conversation_id
    membership.reload
    assert_nil membership.skipped_at
  end

  test "apply@ inbound creates conversation for user with no outreach yet" do
    FeatureFlag.find_or_create_by!(key: "conversational_onboarding") { |f| f.description = "Test" }.update!(enabled: true)
    user = users(:regular_user)
    user.membership&.destroy
    user.reload
    membership = user.create_membership!(status: "applied", applied_at: Time.current, membership_version: Membership::VERSION_CONVERSATIONAL)

    reply = create_reply(user: user, to_addresses: ["apply@reply.garryslist.org"])

    ProcessUserReplyJob.expects(:perform_later).with(reply.id).once
    result = InboundEmailHandler.new(reply).handle!

    assert_equal :apply_inbound, result
    membership.reload
    assert_not_nil membership.outreach_conversation_id
  end

  test "apply@ from rejected user drops reply and does not trigger pipeline" do
    user = users(:regular_user)
    user.membership&.destroy
    user.reload
    membership = user.create_membership!(status: "rejected", activation_source: "admin", outreach_conversation_id: 42)

    reply = create_reply(user: user, to_addresses: ["apply@reply.garryslist.org"])

    ProcessUserReplyJob.expects(:perform_later).never
    result = InboundEmailHandler.new(reply).handle!

    assert_equal :apply_inbound, result
    assert_equal "skipped", reply.reload.inbox_status
    membership.reload
    assert membership.rejected? # NOT auto-unrejected
  end

  test "apply@ from unknown sender creates cold reply" do
    reply = create_reply(user: nil, from_email: "stranger@example.com", to_addresses: ["apply@reply.garryslist.org"])

    assert_difference "UserEmail.count", 1 do
      result = InboundEmailHandler.new(reply).handle!
      assert_equal :apply_inbound, result
    end
  end

  private

  def create_reply(user:, user_email: nil, from_email: nil, to_addresses: nil)
    from = from_email || user&.email_address || "unknown@example.com"
    reply = UserReply.create!(
      user_email: user_email,
      user: user,
      raw_body: "Test reply body",
      extracted_body: "Test reply body",
      from_email: from,
      subject: "Test subject",
      message_id: "<test-#{SecureRandom.hex(4)}@mail.example.com>",
      to_addresses: to_addresses,
      processing_status: "pending",
      inbox_status: "needs_review",
      received_at: Time.current
    )
    reply
  end
end
