require "test_helper"

class ProcessUserReplyJobTest < ActiveSupport::TestCase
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

  # ─── Multi-target memory attribution ───────────────────────

  test "for_email attributes memory to CC'd participant" do
    cc_email = "alice-cc-#{SecureRandom.hex(4)}@example.com"
    @reply.update!(
      cc_addresses: [cc_email],
      to_addresses: ["email-123@reply.garryslist.org"]
    )

    mock_response = {
      content: "[{\"content\":\"Alice works at City Hall\",\"category\":\"civic\",\"confidence\":70,\"for_email\":\"#{cc_email}\"}," \
               "{\"content\":\"Supports housing reform\",\"category\":\"issue\",\"confidence\":65}]"
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    assert_difference "UserMemory.count", 2 do
      ProcessUserReplyJob.perform_now(@reply.id)
    end

    # Memory about Alice should be on Alice's discovered user
    alice = User.find_by(email_address: cc_email)
    assert alice.present?
    assert_equal "inbox_cc", alice.discovered_via
    alice_memory = alice.memories.last
    assert_equal "Alice works at City Hall", alice_memory.content

    # Memory without for_email goes to sender
    sender_memory = @user.memories.order(:created_at).last
    assert_equal "Supports housing reform", sender_memory.content
  end

  test "for_email not in TO/CC is ignored as hallucination" do
    @reply.update!(
      cc_addresses: ["real-cc@example.com"],
      to_addresses: ["email-123@reply.garryslist.org"]
    )

    mock_response = {
      content: '[{"content":"Bob likes pizza","category":"personal","confidence":60,"for_email":"hallucinated@notreal.com"}]'
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    assert_difference "UserMemory.count", 1 do
      ProcessUserReplyJob.perform_now(@reply.id)
    end

    # Should fall back to sender since hallucinated email not in TO/CC
    memory = UserMemory.order(:created_at).last
    assert_equal @user.id, memory.user_id
    assert_equal "Bob likes pizza", memory.content
  end

  test "for_email matching sender falls back to sender user" do
    @reply.update!(
      cc_addresses: ["someone@example.com"],
      to_addresses: ["email-123@reply.garryslist.org"]
    )

    mock_response = {
      content: "[{\"content\":\"Enjoys hiking\",\"category\":\"personal\",\"confidence\":55,\"for_email\":\"#{@reply.from_email}\"}]"
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    assert_difference "UserMemory.count", 1 do
      ProcessUserReplyJob.perform_now(@reply.id)
    end

    memory = UserMemory.order(:created_at).last
    assert_equal @user.id, memory.user_id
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
end
