require "test_helper"

class ProcessCommentJobTest < ActiveJob::TestCase
  include ActionMailer::TestHelper
  setup do
    @admin = users(:admin_user)
    @commenter = users(:verified_user)
    @post = posts(:published_post)
    @comment = Comment.create!(body: "Housing policy needs reform in SF", user: @commenter, post: @post)

    # Stub memory extraction to return a memory hash
    MemoryExtractionService.stubs(:extract).returns([
      { "content" => "Supports housing policy reform", "category" => "issue", "confidence" => 75 }
    ])
  end

  # ─────────────────────────────────────────────────────────
  # Admin notification
  # ─────────────────────────────────────────────────────────

  test "sends admin notification email" do
    assert_enqueued_emails 1 do
      ProcessCommentJob.perform_now(@comment.id)
    end
  end

  # ─────────────────────────────────────────────────────────
  # Subscriber notifications
  # ─────────────────────────────────────────────────────────

  test "sends subscriber notification excluding commenter" do
    subscriber = @admin
    CommentSubscription.create!(user: subscriber, post: @post)
    # Commenter also subscribed — should NOT get notified
    CommentSubscription.create!(user: @commenter, post: @post)

    assert_enqueued_emails 2 do # 1 admin + 1 subscriber
      ProcessCommentJob.perform_now(@comment.id)
    end
  end

  test "skips bounced subscriber emails" do
    subscriber = @admin
    CommentSubscription.create!(user: subscriber, post: @post)

    bounced_email = subscriber.email_address
    EmailEvent.stubs(:bounced?).with { |email| email == bounced_email }.returns(true)
    EmailEvent.stubs(:bounced?).with { |email| email != bounced_email }.returns(false)

    assert_enqueued_emails 1 do # admin notification only
      ProcessCommentJob.perform_now(@comment.id)
    end
  end

  # ─────────────────────────────────────────────────────────
  # Memory extraction
  # ─────────────────────────────────────────────────────────

  test "calls MemoryExtractionService with comment body and context" do
    captured_kwargs = nil
    MemoryExtractionService.stubs(:extract).with { |kwargs|
      captured_kwargs = kwargs
      true
    }.returns([])

    ProcessCommentJob.perform_now(@comment.id)

    assert_equal "Housing policy needs reform in SF", captured_kwargs[:text]
    assert_includes captured_kwargs[:context], @post.title
    assert_equal @commenter.display_name, captured_kwargs[:sender_name]
  end

  test "creates UserMemory records from extracted memories" do
    assert_difference -> { UserMemory.count }, 1 do
      ProcessCommentJob.perform_now(@comment.id)
    end

    memory = @commenter.memories.last
    assert_equal "Supports housing policy reform", memory.content
    assert_equal "issue", memory.category
    assert_equal 75, memory.confidence
    assert_equal "comment:#{@comment.id}", memory.source_context
  end

  # ─────────────────────────────────────────────────────────
  # Edge cases
  # ─────────────────────────────────────────────────────────

  test "handles missing comment gracefully" do
    assert_nothing_raised do
      ProcessCommentJob.perform_now(-1)
    end
  end

  test "handles extraction returning empty array" do
    MemoryExtractionService.stubs(:extract).returns([])

    assert_no_difference -> { UserMemory.count } do
      ProcessCommentJob.perform_now(@comment.id)
    end
  end
end
