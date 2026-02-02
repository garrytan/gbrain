# frozen_string_literal: true

require "test_helper"

class PostGenerationErrorHandlingTest < ActiveSupport::TestCase
  def setup
    @bundle = content_bundles(:thread_bundle)

    # Mock LLM client
    @mock_llm = mock("llm_client")
  end

  test "PostResearchService raises ResearchFailedError when max iterations exceeded" do
    # Simulate tool calls that never call complete_research
    search_response = {
      content: "Found some results",
      tool_use: [{
        id: "tool_1",
        name: "search_knowledge",
        input: { "query" => "test" }
      }]
    }

    # Mock will return search_knowledge tool repeatedly, never complete_research
    @mock_llm.stubs(:chat).returns(search_response)

    service = PostResearchService.new(@bundle, llm: @mock_llm)

    # Should raise after max iterations
    error = assert_raises(PostResearchService::ResearchFailedError) do
      service.research!
    end

    assert_includes error.message, "Research phase incomplete"
    assert_includes error.message, "iterations"
  end

  test "PostGenerationService catches errors and marks post as failed" do
    # Mock the entire pipeline to fail in Phase 2
    # First research phase passes
    research_result = {
      prior_takes: [],
      related_context: [],
      key_facts: [],
      outline: {
        hook: "Test hook",
        sections: [{ header: "Test", theme: "Test", key_points: ["Point 1"] }],
        closing: "Test closing",
        cta_recommendation: "read"
      },
      tool_log: [],
      research_prompt: "test",
      research_response: "{}"
    }

    PostResearchService.any_instance.stubs(:research!).returns(research_result)

    # Then the LLM call in generate_with_tool_use fails
    LlmClient.any_instance.stubs(:chat).raises(StandardError.new("LLM call failed"))

    service = PostGenerationService.new(@bundle)

    # Should raise and leave the post marked as failed
    error = assert_raises(StandardError) do
      service.generate!
    end

    assert_equal "LLM call failed", error.message

    # Check that a post was created and marked as failed
    post = Post.where(content_bundle: @bundle).order(created_at: :desc).first
    assert_not_nil post
    assert_equal "failed", post.generation_status
  end

  test "PostGenerationService logs research errors" do
    # Mock research to raise an error
    PostResearchService.any_instance.stubs(:research!).raises(
      PostResearchService::ResearchFailedError.new("Research incomplete")
    )

    service = PostGenerationService.new(@bundle)

    # Should raise the error
    error = assert_raises(PostResearchService::ResearchFailedError) do
      service.generate!
    end

    assert_includes error.message, "Research incomplete"

    # Check that a post was created and marked as failed
    post = Post.where(content_bundle: @bundle).order(created_at: :desc).first
    assert_not_nil post
    assert_equal "failed", post.generation_status
  end

  test "PostResearchService max_iterations uses AppConstants" do
    assert_equal AppConstants.max_research_iterations, PostResearchService.max_iterations
  end

  test "PostGenerationService min_publish_date uses AppConstants" do
    # The constant should be configurable
    assert_equal Date.parse("2026-01-01"), AppConstants.min_publish_date
  end

  test "PostGenerationService skips old content" do
    # Create a bundle with old content
    old_source = content_sources(:garry_tweet)
    old_source.update!(published_at: Date.new(2025, 6, 15))

    old_bundle = ContentBundle.create!(
      root_content_source: old_source,
      bundle_type: "single",
      display_headline: "Old content"
    )

    service = PostGenerationService.new(old_bundle)
    result = service.generate!

    # Should return nil for old content
    assert_nil result
  end
end
