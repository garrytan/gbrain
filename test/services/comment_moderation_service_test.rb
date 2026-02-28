require "test_helper"

class CommentModerationServiceTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @user = users(:verified_user)
    @post = Post.create!(title: "Moderation Test Post", author: @admin, status: "published", visibility: "public")
    @comment = Comment.create!(body: "A thoughtful comment about policy", user: @user, post: @post)
  end

  # ─────────────────────────────────────────────────────────
  # Successful scoring
  # ─────────────────────────────────────────────────────────

  test "returns score and reasoning from LLM" do
    stub_moderation_response(score: 85, reasoning: "Constructive comment about policy")

    result = CommentModerationService.new(@comment).score

    assert_equal 85, result[:score]
    assert_equal "Constructive comment about policy", result[:reasoning]
  end

  test "clamps score to 0-100 range" do
    stub_moderation_response(score: 150, reasoning: "Over the max")

    result = CommentModerationService.new(@comment).score
    assert_equal 100, result[:score]
  end

  test "clamps negative score to 0" do
    stub_moderation_response(score: -10, reasoning: "Negative score")

    result = CommentModerationService.new(@comment).score
    assert_equal 0, result[:score]
  end

  # ─────────────────────────────────────────────────────────
  # Boundary cases for auto-hold threshold
  # ─────────────────────────────────────────────────────────

  test "score at threshold boundary 20 is returned correctly" do
    stub_moderation_response(score: 20, reasoning: "Borderline")

    result = CommentModerationService.new(@comment).score
    assert_equal 20, result[:score]
  end

  test "score at 19 (below threshold) is returned correctly" do
    stub_moderation_response(score: 19, reasoning: "Just under threshold")

    result = CommentModerationService.new(@comment).score
    assert_equal 19, result[:score]
  end

  test "score at 0 (extreme low) is returned correctly" do
    stub_moderation_response(score: 0, reasoning: "Spam/abuse")

    result = CommentModerationService.new(@comment).score
    assert_equal 0, result[:score]
  end

  # ─────────────────────────────────────────────────────────
  # Error handling
  # ─────────────────────────────────────────────────────────

  test "returns default score 50 on LLM error" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError.new("API down"))

    result = CommentModerationService.new(@comment).score

    assert_equal CommentModerationService::DEFAULT_SCORE, result[:score]
    assert_match(/Scoring failed/, result[:reasoning])
    assert_match(/StandardError/, result[:reasoning])
  end

  test "returns default score 50 when tool_use is nil" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({ tool_use: nil })

    result = CommentModerationService.new(@comment).score

    assert_equal 50, result[:score]
    assert_match(/Scoring failed/, result[:reasoning])
  end

  # ─────────────────────────────────────────────────────────
  # Prompt construction
  # ─────────────────────────────────────────────────────────

  test "includes post title and commenter name in prompt" do
    prompt_content = nil
    AnthropicAdapter.any_instance.stubs(:chat).with { |kwargs|
      prompt_content = kwargs[:messages].first[:content]
      true
    }.returns(mock_tool_response(score: 80, reasoning: "Good"))

    CommentModerationService.new(@comment).score

    assert_includes prompt_content, @post.title
    assert_includes prompt_content, @user.display_name
    assert_includes prompt_content, @comment.body
  end

  private

  def stub_moderation_response(score:, reasoning:)
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_tool_response(score: score, reasoning: reasoning))
  end

  def mock_tool_response(score:, reasoning:)
    {
      tool_use: [{
        id: "tool_1",
        name: "moderate_comment",
        input: { score: score, reasoning: reasoning }
      }]
    }
  end
end
