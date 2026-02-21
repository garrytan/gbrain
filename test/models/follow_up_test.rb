require "test_helper"

class FollowUpTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @follow_up = follow_ups(:pending_follow_up)
  end

  test "belongs to user" do
    assert_equal @user, @follow_up.user
  end

  test "belongs to chat_conversation optionally" do
    assert_respond_to @follow_up, :chat_conversation
    assert_not_nil @follow_up.chat_conversation

    expired = follow_ups(:expired_follow_up)
    assert_nil expired.chat_conversation
  end

  test "belongs to user_reply optionally" do
    assert_nil @follow_up.user_reply
  end

  test "validates status inclusion" do
    @follow_up.status = "invalid"
    assert_not @follow_up.valid?
    assert_includes @follow_up.errors[:status], "is not included in the list"
  end

  test "validates prompt presence" do
    @follow_up.prompt = nil
    assert_not @follow_up.valid?
    assert_includes @follow_up.errors[:prompt], "can't be blank"
  end

  test "validates topic_category inclusion" do
    FollowUp::TOPIC_CATEGORIES.each do |cat|
      @follow_up.topic_category = cat
      assert @follow_up.valid?, "topic_category '#{cat}' should be valid"
    end

    @follow_up.topic_category = "bogus"
    assert_not @follow_up.valid?
  end

  test "topic_category allows nil" do
    @follow_up.topic_category = nil
    assert @follow_up.valid?
  end

  test "pending scope returns only pending" do
    pending = FollowUp.pending
    assert pending.include?(@follow_up)
    assert_not pending.include?(follow_ups(:surfaced_follow_up))
    assert_not pending.include?(follow_ups(:expired_follow_up))
  end

  test "active scope includes pending and surfaced" do
    active = FollowUp.active
    assert active.include?(@follow_up)
    assert active.include?(follow_ups(:surfaced_follow_up))
    assert_not active.include?(follow_ups(:expired_follow_up))
  end

  test "not_expired scope excludes past expires_at" do
    not_expired = FollowUp.not_expired
    assert not_expired.include?(@follow_up)
    assert_not not_expired.include?(follow_ups(:expired_follow_up))
  end

  test "for_chat scope returns pending + not_expired ordered by priority" do
    results = @user.follow_ups.for_chat
    assert results.include?(@follow_up)
    assert_not results.include?(follow_ups(:surfaced_follow_up))
    assert_not results.include?(follow_ups(:expired_follow_up))
  end

  test "surface_in_chat! updates status and surfaced_at" do
    @follow_up.surface_in_chat!
    @follow_up.reload

    assert_equal "surfaced_in_chat", @follow_up.status
    assert_not_nil @follow_up.surfaced_at
  end

  test "surface_in_digest! updates status and surfaced_at" do
    @follow_up.surface_in_digest!
    @follow_up.reload

    assert_equal "surfaced_in_digest", @follow_up.status
    assert_not_nil @follow_up.surfaced_at
  end

  test "resolve! updates status and resolved_at" do
    @follow_up.resolve!
    @follow_up.reload

    assert_equal "resolved", @follow_up.status
    assert_not_nil @follow_up.resolved_at
  end

  test "resolve! with memory sets resolved_by_memory" do
    memory = user_memories(:lurie_opinion)
    @follow_up.resolve!(memory: memory)
    @follow_up.reload

    assert_equal "resolved", @follow_up.status
    assert_equal memory, @follow_up.resolved_by_memory
  end

  test "expired? returns true when expires_at is in the past" do
    assert follow_ups(:expired_follow_up).expired?
    assert_not @follow_up.expired?
  end

  test "expired? returns false when expires_at is nil" do
    @follow_up.expires_at = nil
    assert_not @follow_up.expired?
  end

  test "to_context_string includes topic_category prefix" do
    assert_equal "[civic] #{@follow_up.prompt}", @follow_up.to_context_string
  end

  test "to_context_string without topic_category omits prefix" do
    @follow_up.topic_category = nil
    assert_equal @follow_up.prompt, @follow_up.to_context_string
  end

  test "user has_many follow_ups" do
    assert_respond_to @user, :follow_ups
    assert @user.follow_ups.count >= 1
  end
end
