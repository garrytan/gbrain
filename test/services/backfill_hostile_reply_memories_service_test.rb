require "test_helper"

class BackfillHostileReplyMemoriesServiceTest < ActiveSupport::TestCase
  setup do
    FeatureFlag.find_or_create_by!(key: "conversational_onboarding") { |f| f.description = "Test" }.update!(enabled: true)

    # Clear other outreach conversations from fixtures so only test-created data is in scope
    Membership.where.not(outreach_conversation_id: nil).update_all(outreach_conversation_id: nil)

    @user = users(:regular_user)
    @user.membership&.destroy
    @user.reload
    @user.create_membership!(
      status: "applied",
      applied_at: Time.current,
      membership_version: Membership::VERSION_CONVERSATIONAL,
      extracted_profile_data: {}
    )

    @sent_email = UserEmail.create!(
      user: @user,
      email_type: "outreach",
      outreach_step: "step_1",
      status: "sent",
      generated_body: "What issues matter to you?"
    )
    @user.membership.update_columns(outreach_conversation_id: @sent_email.conversation_id)

    @reply = UserReply.create!(
      user: @user,
      user_email: @sent_email,
      raw_body: "Ok well fuck you very much too.",
      conversation_id: @sent_email.conversation_id,
      processing_status: "processed"
    )
  end

  test "re-extracts behavioral memories for replies without them" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: '[{"content":"Used profanity directed at Garry","category":"behavior","confidence":85}]'
    })

    stats = BackfillHostileReplyMemoriesService.run

    assert_equal 1, stats[:checked]
    assert_equal 1, stats[:re_extracted]
    assert_equal 1, stats[:memories_created]

    memory = @user.memories.find_by(category: "behavior")
    assert_not_nil memory
    assert_equal "Used profanity directed at Garry", memory.content
    assert_equal "user_reply:#{@reply.id}", memory.source_context
  end

  test "skips replies that already have behavioral memories" do
    @user.memories.create!(
      memory_type: "fact",
      category: "behavior",
      content: "Already extracted",
      confidence: 85,
      source_context: "user_reply:#{@reply.id}"
    )

    AnthropicAdapter.any_instance.stubs(:chat).never

    stats = BackfillHostileReplyMemoriesService.run

    assert_equal 0, stats[:checked]
  end

  test "skips replies when extraction returns no behavioral signals" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: "[]" })

    stats = BackfillHostileReplyMemoriesService.run

    assert_equal 1, stats[:checked]
    assert_equal 0, stats[:re_extracted]
    assert_equal 1, stats[:skipped]
  end

  test "dry run does not create memories" do
    AnthropicAdapter.any_instance.stubs(:chat).never

    stats = BackfillHostileReplyMemoriesService.run(dry_run: true)

    assert_equal 1, stats[:checked]
    assert_equal 0, stats[:memories_created]
    assert_equal 0, @user.memories.where(category: "behavior").count
  end
end
