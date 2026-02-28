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

    # Stub moderation service with a safe score by default
    CommentModerationService.any_instance.stubs(:score).returns({ score: 80, reasoning: "Constructive comment" })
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
  # Moderation scoring
  # ─────────────────────────────────────────────────────────

  test "saves moderation score and reasoning to comment" do
    CommentModerationService.any_instance.stubs(:score).returns({ score: 85, reasoning: "Good comment" })

    ProcessCommentJob.perform_now(@comment.id)
    @comment.reload

    assert_equal 85, @comment.moderation_score
    assert_equal "Good comment", @comment.moderation_reasoning
  end

  test "auto-holds approved comment when score is below threshold" do
    CommentModerationService.any_instance.stubs(:score).returns({ score: 15, reasoning: "Appears to be spam" })

    assert @comment.visible?, "Comment should start approved"
    ProcessCommentJob.perform_now(@comment.id)
    @comment.reload

    assert @comment.pending_approval?, "Comment should be auto-held to pending"
    assert_equal 15, @comment.moderation_score
  end

  test "does not auto-hold when score is exactly at threshold (20)" do
    CommentModerationService.any_instance.stubs(:score).returns({ score: 20, reasoning: "Borderline" })

    ProcessCommentJob.perform_now(@comment.id)
    @comment.reload

    assert @comment.visible?, "Comment at threshold should stay approved"
  end

  test "does not auto-hold when score is 19 and comment is already pending" do
    @commenter.update!(comments_require_approval: true)
    pending_comment = Comment.create!(body: "Pending comment", user: @commenter, post: @post)
    assert pending_comment.pending_approval?, "Should start pending for flagged user"

    CommentModerationService.any_instance.stubs(:score).returns({ score: 19, reasoning: "Low quality" })

    ProcessCommentJob.perform_now(pending_comment.id)
    pending_comment.reload

    assert pending_comment.pending_approval?, "Should remain pending"
  end

  # ─────────────────────────────────────────────────────────
  # Subscriber notifications (conditional on approval)
  # ─────────────────────────────────────────────────────────

  test "sends subscriber notification for approved comment" do
    subscriber = @admin
    CommentSubscription.create!(user: subscriber, post: @post)
    CommentSubscription.create!(user: @commenter, post: @post)

    assert_enqueued_emails 2 do # 1 admin + 1 subscriber
      ProcessCommentJob.perform_now(@comment.id)
    end
  end

  test "does not send subscriber notification for pending comment" do
    @commenter.update!(comments_require_approval: true)
    pending_comment = Comment.create!(body: "Pending", user: @commenter, post: @post)

    subscriber = @admin
    CommentSubscription.create!(user: subscriber, post: @post)

    # Only admin notification should be sent (no subscriber notification)
    assert_enqueued_emails 1 do
      ProcessCommentJob.perform_now(pending_comment.id)
    end
  end

  test "does not send subscriber notification when auto-held" do
    subscriber = @admin
    CommentSubscription.create!(user: subscriber, post: @post)

    CommentModerationService.any_instance.stubs(:score).returns({ score: 5, reasoning: "Spam" })

    # Comment starts approved but gets auto-held — only admin email
    assert_enqueued_emails 1 do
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
