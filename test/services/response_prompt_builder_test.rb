require "test_helper"

class ResponsePromptBuilderTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @screening = ApplicantScreening.create!(user: @user, screening_status: "completed", affinity_score: 50, admin_summary: "Pro-housing YIMBY")
    @reply = user_replies(:processed_reply)
    @thread = [@reply]
  end

  def build(reply: @reply, thread: @thread)
    ResponsePromptBuilder.new(
      reply: reply,
      conversation_thread: thread,
      user: @user,
      screening: @screening
    ).build
  end

  # ============================================
  # Rewrite examples included when edits exist
  # ============================================

  test "includes rewrite examples when edited responses exist" do
    result = build
    system_prompt = result[:system]
    assert_includes system_prompt, "How I've Corrected Previous Drafts"
    assert_includes system_prompt, "Member said:"
    assert_includes system_prompt, "AI drafted:"
    assert_includes system_prompt, "I changed it to:"
  end

  # ============================================
  # Omits section when no rewrites exist
  # ============================================

  test "omits rewrite section when no edited responses exist" do
    # Remove all response emails with final_body
    UserEmail.where(email_type: "response").where.not(final_body: nil).delete_all

    result = build
    system_prompt = result[:system]
    refute_includes system_prompt, "How I've Corrected Previous Drafts"
  end

  # ============================================
  # Limits to 5 most recent
  # ============================================

  test "limits to 5 most recent rewrites" do
    # Create 6 more response emails with edits
    6.times do |i|
      reply = UserReply.create!(
        user_email: user_emails(:sent_email),
        user: users(:admin_user),
        raw_body: "Reply #{i}",
        extracted_body: "Reply #{i}",
        from_email: "test@example.com",
        subject: "Re: test",
        message_id: "<extra-#{i}@test.com>",
        in_reply_to: "<test@test.com>",
        processing_status: "processed",
        received_at: Time.current
      )
      UserEmail.create!(
        user: users(:admin_user),
        email_type: "response",
        status: "sent",
        in_response_to_reply: reply,
        generated_body: "Draft #{i}",
        final_body: "Edited #{i}",
        user_context: "{}",
        post_data: "{}",
        updated_at: i.hours.ago
      )
    end

    result = build
    system_prompt = result[:system]

    # Should have at most 5 examples
    example_count = system_prompt.scan(/Example \d+:/).length
    assert_operator example_count, :<=, 5
    assert_operator example_count, :>, 0
  end

  # ============================================
  # Truncates long text
  # ============================================

  test "truncates long text in examples" do
    long_text = "a" * 300
    email = user_emails(:response_edited_one)
    email.update!(generated_body: long_text, final_body: long_text.reverse)

    result = build
    system_prompt = result[:system]

    # Should not contain the full 300 chars untruncated
    refute_includes system_prompt, "a" * 200
  end

  # ============================================
  # Excludes rewrites from current conversation
  # ============================================

  test "excludes rewrites from current conversation" do
    # Set the reply's conversation_id to match one of the fixture response emails
    response_email = user_emails(:response_edited_two)
    conversation_id = response_email.conversation_id

    # Create a reply that's in the same conversation
    reply_in_same_convo = UserReply.create!(
      user_email: user_emails(:sent_email),
      user: @user,
      raw_body: "Same convo reply",
      extracted_body: "Same convo reply",
      from_email: @user.email_address,
      subject: "Re: test",
      message_id: "<same-convo@test.com>",
      in_reply_to: "<test@test.com>",
      processing_status: "processed",
      inbox_status: "needs_review",
      received_at: Time.current,
      conversation_id: conversation_id
    )

    result = build(reply: reply_in_same_convo)
    system_prompt = result[:system]

    # The response from the same conversation should be excluded
    # But examples from other conversations should still appear
    if system_prompt.include?("How I've Corrected Previous Drafts")
      # If there are examples, none should reference "the Sunset situation"
      # which is the final_body from response_edited_two (same conversation)
      refute_includes system_prompt, "Yeah the Sunset situation is rough"
    end
  end

  # ============================================
  # Handles orphaned response (nil reply)
  # ============================================

  test "handles orphaned response gracefully" do
    # Create a response email without an in_response_to_reply
    UserEmail.create!(
      user: @user,
      email_type: "response",
      status: "sent",
      in_response_to_reply: nil,
      generated_body: "Orphan draft",
      final_body: "Orphan edited",
      user_context: "{}",
      post_data: "{}",
      updated_at: 1.minute.ago
    )

    # Should not raise, should still work
    result = build
    system_prompt = result[:system]
    # The orphaned example should be skipped
    refute_includes system_prompt, "Orphan draft"
  end

  # ============================================
  # Attachment descriptions in prompt
  # ============================================

  test "includes attachment descriptions in latest reply section" do
    att = EmailAttachment.create!(
      user_reply: @reply,
      resend_attachment_id: "att_prompt_test_1",
      filename: "zoning_map.png",
      content_type: "image/png",
      visual_description: "A zoning map of Oakland",
      extracted_text: "Max Height: 65 ft",
      processing_status: "complete"
    )

    result = build
    user_message = result[:user_message]

    assert_includes user_message, "[Attachments sent with this reply:]"
    assert_includes user_message, "zoning_map.png: A zoning map of Oakland"
    assert_includes user_message, "Text in image: Max Height: 65 ft"
  end

  test "includes attachment descriptions in conversation thread" do
    # Create a reply with an attachment and include it in the thread directly
    reply_with_att = UserReply.create!(
      user_email: user_emails(:approved_email),
      user: @user,
      raw_body: "Check this out",
      extracted_body: "Check this out",
      from_email: @user.email_address,
      subject: "Re: test",
      message_id: "<att-thread-test@test.com>",
      in_reply_to: "<test@test.com>",
      processing_status: "processed",
      received_at: 2.hours.ago
    )

    EmailAttachment.create!(
      user_reply: reply_with_att,
      resend_attachment_id: "att_thread_test_1",
      filename: "photo.jpg",
      content_type: "image/jpeg",
      visual_description: "A photo of city hall",
      processing_status: "complete"
    )

    # Force reload to pick up the attachment association
    reply_with_att.reload

    # Build thread with the attachment-bearing reply followed by the main reply
    thread = [reply_with_att, @reply]
    result = ResponsePromptBuilder.new(
      reply: @reply,
      conversation_thread: thread,
      user: @user,
      screening: @screening
    ).build

    user_message = result[:user_message]
    assert_includes user_message, "[Attachments:]"
    assert_includes user_message, "photo.jpg: A photo of city hall"
  end

  test "prompt unchanged when no attachments" do
    result = build
    user_message = result[:user_message]

    refute_includes user_message, "[Attachments"
  end

  # ============================================
  # Participant context section
  # ============================================

  test "includes participant section when CC'd people are in thread" do
    # Set CC addresses on the reply
    @reply.update!(cc_addresses: ["alice@example.com", "bob@example.com"])

    # Create a discovered user with a memory for Alice
    alice = ContactDiscoveryService.find_or_discover("alice@example.com", source: "inbox_cc", name: "Alice Jones")
    alice.memories.create!(
      memory_type: "fact",
      category: "personal",
      content: "Lives in Oakland",
      confidence: 80
    )

    result = build
    user_message = result[:user_message]

    assert_includes user_message, "## Other Conversation Participants"
    assert_includes user_message, "alice@example.com (Alice Jones)"
    assert_includes user_message, "Lives in Oakland"
    assert_includes user_message, "bob@example.com"
  end

  test "omits participant section when no CC'd people" do
    @reply.update!(cc_addresses: nil, to_addresses: ["email-1@reply.garryslist.org"])

    result = build
    user_message = result[:user_message]

    refute_includes user_message, "## Other Conversation Participants"
  end

  test "excludes garryslist addresses from participant section" do
    @reply.update!(
      cc_addresses: ["support@garryslist.org", "external@example.com"],
      to_addresses: ["email-1@reply.garryslist.org"]
    )

    result = build
    user_message = result[:user_message]

    assert_includes user_message, "external@example.com"
    refute_includes user_message, "support@garryslist.org"
  end

  # ============================================
  # Member memories section
  # ============================================

  test "includes member memories in user message" do
    @user.memories.create!(
      memory_type: "fact", category: "personal",
      content: "Lives in the Sunset district",
      confidence: 80
    )

    result = build
    user_message = result[:user_message]

    assert_includes user_message, "## What We Know About This Member"
    assert_includes user_message, "Lives in the Sunset district"
  end

  test "separates asked-about memories into do-not-repeat section" do
    @user.memories.create!(
      memory_type: "fact", category: "behavior",
      content: "Asked about what neighborhood they live in",
      confidence: 80
    )
    @user.memories.create!(
      memory_type: "fact", category: "personal",
      content: "Cares about housing policy",
      confidence: 70
    )

    result = build
    user_message = result[:user_message]

    assert_includes user_message, "Questions we already asked (DO NOT repeat)"
    assert_includes user_message, "Asked about what neighborhood they live in"
    assert_includes user_message, "Cares about housing policy"
  end

  test "omits memories section when no memories" do
    @user.memories.destroy_all

    result = build
    user_message = result[:user_message]

    refute_includes user_message, "## What We Know About This Member"
  end

  test "memories appear before conversation thread in user message" do
    @user.memories.create!(
      memory_type: "fact", category: "personal",
      content: "Lives in Oakland",
      confidence: 80
    )

    result = build
    user_message = result[:user_message]

    memories_pos = user_message.index("## What We Know About This Member")
    thread_pos = user_message.index("## Conversation Thread")

    assert memories_pos.present?, "Memories section should be in user message"
    assert thread_pos.present?, "Conversation Thread section should be in user message"
    assert_operator memories_pos, :<, thread_pos, "Memories should appear before Conversation Thread"
  end

  # ============================================
  # Guidelines section
  # ============================================

  test "system prompt has anti-fabrication rule" do
    result = build
    system_prompt = result[:system]

    assert_includes system_prompt, "NEVER FABRICATE"
    assert_includes system_prompt, "NEVER claim to know someone unless the memories section confirms it"
  end

  test "system prompt has length guidance with hard word limit" do
    result = build
    system_prompt = result[:system]

    assert_includes system_prompt, "75 words or less"
    assert_includes system_prompt, "HARD LIMIT: 75 words max"
    assert_includes system_prompt, "25-50 words"
  end

  test "system prompt has first-contact question guidance" do
    result = build
    system_prompt = result[:system]

    assert_includes system_prompt, "FIRST reply in a conversation: You MUST end with a genuine question"
    assert_includes system_prompt, "SUBSEQUENT replies: Questions optional"
  end

  test "system prompt has stay-in-your-lane guidance" do
    result = build
    system_prompt = result[:system]

    assert_includes system_prompt, "STAY IN YOUR LANE"
    assert_includes system_prompt, "NOT a lawyer"
    assert_includes system_prompt, "NEVER give specific legal"
  end

  test "old always-end-with-a-question guideline is gone" do
    result = build
    system_prompt = result[:system]

    refute_includes system_prompt, "CRITICAL: Always end with a question"
  end

  # ============================================
  # Tool instructions section
  # ============================================

  test "tool instructions mention memories are already loaded" do
    result = build
    system_prompt = result[:system]

    assert_includes system_prompt, "Memories are already loaded above"
  end

  # ============================================
  # Signoff placeholder
  # ============================================

  test "system prompt uses signoff placeholder not hardcoded Garry" do
    result = build
    system_prompt = result[:system]

    assert_includes system_prompt, '{{signoff}}'
    refute_includes system_prompt, 'Just "-Garry"'
  end

  test "tool definition body description mentions signoff placeholder" do
    result = build
    body_desc = result[:tool][:input_schema][:properties][:body][:description]

    assert_includes body_desc, "{{signoff}}"
    refute_includes body_desc, "-Garry"
  end

  # ============================================
  # Handles nil bodies gracefully
  # ============================================

  # ============================================
  # Admin rewrite instructions
  # ============================================

  test "includes admin instructions in user message when provided" do
    result = ResponsePromptBuilder.new(
      reply: @reply,
      conversation_thread: @thread,
      user: @user,
      screening: @screening,
      instructions: "Make it shorter and mention the housing bill"
    ).build

    user_message = result[:user_message]
    assert_includes user_message, "## Admin Rewrite Instructions"
    assert_includes user_message, "Make it shorter and mention the housing bill"
  end

  test "omits admin instructions section when not provided" do
    result = build
    user_message = result[:user_message]

    refute_includes user_message, "## Admin Rewrite Instructions"
  end

  # ============================================
  # Handles nil bodies gracefully
  # ============================================

  test "handles nil reply bodies gracefully" do
    # Create a reply with nil extracted_body — raw_body present but extracted blank
    reply = UserReply.create!(
      user_email: user_emails(:sent_email),
      user: users(:admin_user),
      raw_body: "Some raw text",
      extracted_body: nil,
      from_email: "test@example.com",
      subject: "Re: test",
      message_id: "<nil-body@test.com>",
      in_reply_to: "<test@test.com>",
      processing_status: "processed",
      received_at: Time.current
    )
    UserEmail.create!(
      user: users(:admin_user),
      email_type: "response",
      status: "sent",
      in_response_to_reply: reply,
      generated_body: "Draft for blank",
      final_body: "Edited for blank",
      user_context: "{}",
      post_data: "{}",
      updated_at: 1.minute.ago
    )

    # Should not raise
    result = build
    assert result[:system].is_a?(String)
  end
end
