require "test_helper"

class ProcessUserReplyJobTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @reply = user_replies(:pending_reply)
    @user = @reply.user
  end

  test "extracts memories from reply and creates UserMemory records" do
    mock_response = {
      content: '[{"content":"Agrees with housing bill","category":"issue","confidence":75},{"content":"Has followed Wiener for years","category":"politician","confidence":60}]'
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    assert_difference "UserMemory.count", 2 do
      ProcessUserReplyJob.perform_now(@reply.id)
    end

    @reply.reload
    assert_equal "processed", @reply.processing_status
    assert_equal 2, @reply.extracted_memories.size

    memory = UserMemory.where(user: @user).order(:created_at).last
    assert_equal "fact", memory.memory_type
    assert_includes memory.source_context, "user_reply"
  end

  test "sets processing_status to processed even with empty extraction" do
    mock_response = { content: "[]" }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    assert_no_difference "UserMemory.count" do
      ProcessUserReplyJob.perform_now(@reply.id)
    end

    @reply.reload
    assert_equal "processed", @reply.processing_status
    assert_equal [], @reply.extracted_memories
  end

  test "skips if reply not found" do
    AnthropicAdapter.any_instance.expects(:chat).never

    ProcessUserReplyJob.perform_now(999999)
  end

  test "skips if reply is already processed" do
    processed = user_replies(:processed_reply)
    AnthropicAdapter.any_instance.expects(:chat).never

    ProcessUserReplyJob.perform_now(processed.id)
  end

  test "defaults invalid category to personal instead of failing" do
    mock_response = {
      content: '[{"content":"Test memory","category":"invalid_category","confidence":50}]'
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    assert_difference "UserMemory.count", 1 do
      ProcessUserReplyJob.perform_now(@reply.id)
    end

    @reply.reload
    assert_equal "processed", @reply.processing_status

    memory = UserMemory.order(:created_at).last
    assert_equal "personal", memory.category
    assert_equal "Test memory", memory.content
  end

  test "handles malformed JSON response gracefully" do
    mock_response = { content: "This is not JSON at all" }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    assert_no_difference "UserMemory.count" do
      ProcessUserReplyJob.perform_now(@reply.id)
    end

    @reply.reload
    assert_equal "processed", @reply.processing_status
    assert_equal [], @reply.extracted_memories
  end

  test "handles JSON array embedded in text" do
    mock_response = {
      content: 'Here are the extracted memories: [{"content":"Lives in Sunset district","category":"personal","confidence":80}] Hope that helps!'
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    assert_difference "UserMemory.count", 1 do
      ProcessUserReplyJob.perform_now(@reply.id)
    end

    memory = UserMemory.where(user: @user).order(:created_at).last
    assert_equal "Lives in Sunset district", memory.content
    assert_equal "personal", memory.category
    assert_equal 80, memory.confidence
  end

  test "uses default confidence when not provided" do
    mock_response = {
      content: '[{"content":"Likes coffee","category":"personal"}]'
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    assert_difference "UserMemory.count", 1 do
      ProcessUserReplyJob.perform_now(@reply.id)
    end

    memory = UserMemory.where(user: @user).order(:created_at).last
    assert_equal 60, memory.confidence
  end

  # ─── Cold inbound discovery ────────────────────────────────

  test "cold inbound discovers sender and extracts memories" do
    # Create a reply with no user linked
    cold_reply = UserReply.create!(
      raw_body: "I'm a housing advocate in Oakland",
      extracted_body: "I'm a housing advocate in Oakland",
      from_email: "coldperson@example.com",
      subject: "Hey Garry",
      message_id: "<cold-discovery-test@mail.example.com>",
      processing_status: "pending",
      inbox_status: "needs_review",
      received_at: Time.current,
      to_addresses: ["post@reply.garryslist.org"]
    )
    assert_nil cold_reply.user

    mock_response = {
      content: '[{"content":"Is a housing advocate in Oakland","category":"civic","confidence":75}]'
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    assert_difference "UserMemory.count", 1 do
      ProcessUserReplyJob.perform_now(cold_reply.id)
    end

    cold_reply.reload
    assert_equal "processed", cold_reply.processing_status
    assert cold_reply.user.present?
    assert_equal "coldperson@example.com", cold_reply.user.email_address
    assert_equal "inbox_sender", cold_reply.user.discovered_via

    memory = cold_reply.user.memories.last
    assert_equal "Is a housing advocate in Oakland", memory.content
  end

  # ─── Outreach reply branching ────────────────────────────────

  test "outreach reply skips GenerateResponseJob and queues OutreachRescorerJob" do
    FeatureFlag.find_or_create_by!(key: "conversational_onboarding") { |f| f.description = "Test" }.update!(enabled: true)

    # Set up outreach parent email
    outreach_email = UserEmail.create!(
      user: @user, email_type: "outreach", outreach_step: "step_1",
      status: "sent", generated_subject: "Hey", generated_body: "What issues?",
      sent_at: 1.day.ago
    )
    @user.membership&.destroy
    @user.reload
    @user.create_membership!(status: "applied", applied_at: Time.current, membership_version: Membership::VERSION_CONVERSATIONAL, outreach_conversation_id: outreach_email.conversation_id)

    outreach_reply = UserReply.create!(
      user: @user, user_email: outreach_email,
      raw_body: "I care about housing policy",
      from_email: @user.email_address, subject: "Re: Hey",
      message_id: "<outreach-reply@mail.example.com>",
      processing_status: "pending", inbox_status: "needs_review",
      received_at: Time.current, conversation_id: outreach_email.conversation_id
    )

    mock_response = { content: '[{"content":"Cares about housing policy","category":"issue","confidence":75}]' }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)
    GenerateResponseJob.expects(:perform_later).never

    assert_enqueued_with(job: OutreachRescorerJob) do
      ProcessUserReplyJob.perform_now(outreach_reply.id)
    end

    outreach_reply.reload
    assert_equal "processed", outreach_reply.processing_status
  end

  test "cold inbound matching outreach conversation routes to outreach path" do
    FeatureFlag.find_or_create_by!(key: "conversational_onboarding") { |f| f.description = "Test" }.update!(enabled: true)

    # Set up an outreach conversation on the membership
    outreach_email = UserEmail.create!(
      user: @user, email_type: "outreach", outreach_step: "step_1",
      status: "sent", generated_subject: "Hey", generated_body: "What issues?",
      sent_at: 1.day.ago
    )
    @user.membership&.destroy
    @user.reload
    @user.create_membership!(status: "applied", applied_at: Time.current, membership_version: Membership::VERSION_CONVERSATIONAL, outreach_conversation_id: outreach_email.conversation_id)

    # Cold inbound — no parent user_email, but same conversation_id
    cold_reply = UserReply.create!(
      user: @user,
      raw_body: "I want to add more context about my background",
      from_email: @user.email_address, subject: "More info",
      message_id: "<cold-outreach@mail.example.com>",
      processing_status: "pending", inbox_status: "needs_review",
      received_at: Time.current, conversation_id: outreach_email.conversation_id
    )

    mock_response = { content: '[]' }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)
    GenerateResponseJob.expects(:perform_later).never

    assert_enqueued_with(job: OutreachRescorerJob) do
      ProcessUserReplyJob.perform_now(cold_reply.id)
    end
  end

  test "non-outreach reply still goes through GenerateResponseJob" do
    mock_response = { content: '[{"content":"Test","category":"personal","confidence":60}]' }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    assert_enqueued_with(job: GenerateResponseJob) do
      ProcessUserReplyJob.perform_now(@reply.id)
    end
  end

  test "skips GenerateResponseJob when draft already exists" do
    mock_response = { content: '[{"content":"Test memory","category":"personal","confidence":60}]' }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    # Create an existing response email (draft) for the reply
    parent_email = @reply.user_email
    UserEmail.create!(
      user: @reply.user,
      email_type: "response",
      status: "generated",
      generated_body: "Existing draft",
      in_response_to_reply: @reply,
      conversation_id: parent_email.id
    )

    GenerateResponseJob.expects(:perform_later).never

    ProcessUserReplyJob.perform_now(@reply.id)

    @reply.reload
    assert_equal "processed", @reply.processing_status
  end

  test "LLM extraction error is caught and returns empty array" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError.new("API down"))

    assert_no_difference "UserMemory.count" do
      ProcessUserReplyJob.perform_now(@reply.id)
    end

    @reply.reload
    assert_equal "processed", @reply.processing_status
    assert_equal [], @reply.extracted_memories
  end

  # ─── handle_outreach_reply uses original recipient (applicant) ────

  test "outreach reply queues rescoring for applicant (user_email.user), not reply sender" do
    FeatureFlag.find_or_create_by!(key: "conversational_onboarding") { |f| f.description = "Test" }.update!(enabled: true)

    # Applicant with outreach email
    applicant = users(:verified_user)
    outreach_email = UserEmail.create!(
      user: applicant, email_type: "outreach", outreach_step: "step_1",
      status: "sent", generated_subject: "Hey", generated_body: "What issues?",
      sent_at: 1.day.ago
    )
    applicant.membership&.destroy
    applicant.reload
    applicant.create_membership!(status: "applied", applied_at: Time.current, membership_version: Membership::VERSION_CONVERSATIONAL, outreach_conversation_id: outreach_email.conversation_id)

    # Reply comes from a DIFFERENT user (sender mismatch scenario)
    # but user_email points to the applicant's outreach email
    sender = users(:regular_user)
    outreach_reply = UserReply.create!(
      user: sender, # wrong user — the sender, not the applicant
      user_email: outreach_email, # points to applicant's outreach
      raw_body: "I care about housing policy",
      from_email: sender.email_address, subject: "Re: Hey",
      message_id: "<applicant-attribution-test@mail.example.com>",
      processing_status: "pending", inbox_status: "needs_review",
      received_at: Time.current, conversation_id: outreach_email.conversation_id
    )

    mock_response = { content: '[{"content":"Test","category":"personal","confidence":60}]' }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)
    GenerateResponseJob.expects(:perform_later).never

    # Should queue rescoring for the APPLICANT, not the sender
    assert_enqueued_with(job: OutreachRescorerJob, args: [applicant.id]) do
      ProcessUserReplyJob.perform_now(outreach_reply.id)
    end
  end
end
