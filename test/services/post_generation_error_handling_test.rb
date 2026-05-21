# frozen_string_literal: true

require "test_helper"

class PostGenerationErrorHandlingTest < ActiveSupport::TestCase
  uses_factory_llm_stubs!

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

  test "PostResearchService raises error when LLM returns no tool calls" do
    # Simulate LLM returning plain text without calling any tools
    # This tests the error path - the service should fail after first empty response
    text_only_response = {
      content: "Here is my analysis of the content. It seems interesting.",
      tool_use: []  # Empty array - no tool calls
    }

    @mock_llm.stubs(:chat).returns(text_only_response)

    service = PostResearchService.new(@bundle, llm: @mock_llm)

    # Should raise ResearchFailedError when no tools are called
    error = assert_raises(PostResearchService::ResearchFailedError) do
      service.research!
    end

    assert_includes error.message, "incomplete"
  end

  test "PostGenerationService handles missing required fields gracefully" do
    # Simulate LLM returning incomplete tool response (missing title)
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

    # LLM returns create_post with nil title
    malformed_response = {
      content: "",
      tool_use: [{
        name: "create_post",
        input: {
          title: nil,  # Missing required field
          subtitle: "A subtitle",
          tldr: "The TL;DR",
          body: "The body content",
          featured_image_index: nil,
          call_to_action: { type: "share", text: "Share" },
          related_links: [],
          channels: []
        }
      }]
    }

    LlmClient.any_instance.stubs(:chat).returns(malformed_response)

    service = PostGenerationService.new(@bundle)

    # Should raise or handle gracefully (post validation will catch nil title)
    error = assert_raises(ActiveRecord::RecordInvalid) do
      service.generate!
    end

    assert_includes error.message.downcase, "title"
  end

  test "PostGenerationService raises error when LLM returns no tool calls" do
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

    # LLM returns empty tool_use array - should raise error
    empty_tool_response = {
      content: "I analyzed the content but didn't call any tools.",
      tool_use: []
    }

    LlmClient.any_instance.stubs(:chat).returns(empty_tool_response)

    service = PostGenerationService.new(@bundle)

    # Should raise RuntimeError when no tool response
    error = assert_raises(RuntimeError) do
      service.generate!
    end

    assert_includes error.message, "No tool response"
  end

  test "PostResearchService handles empty RAG search results gracefully" do
    # Mock RAG to return empty results
    ContentChunk.stubs(:search).returns([])

    # LLM should still be able to complete research without RAG results
    # Mock complete_research tool call
    complete_response = {
      content: "",
      tool_use: [{
        id: "tool_1",
        name: "complete_research",
        input: {
          "outline" => {
            "hook" => "Test hook",
            "sections" => [{ "header" => "Section", "theme" => "Theme", "key_points" => ["Point"] }],
            "closing" => "Test closing",
            "cta_recommendation" => "share"
          },
          "prior_takes" => [],
          "related_context" => [],
          "key_facts" => []
        }
      }]
    }

    @mock_llm.stubs(:chat).returns(complete_response)

    service = PostResearchService.new(@bundle, llm: @mock_llm)

    # Should complete without error even with empty RAG results
    result = service.research!
    assert_not_nil result[:outline]
    assert_equal [], result[:related_context]
  end

  test "PostGenerationService handles invalid featured_image_id gracefully" do
    research_result = {
      prior_takes: [],
      related_context: [],
      key_facts: [],
      outline: {
        hook: "Test hook",
        sections: [{ header: "Test", theme: "Test", key_points: ["Point 1"] }],
        closing: "Test closing",
        cta_recommendation: "share",
        featured_media_id: 999999  # Non-existent media ID
      },
      tool_log: [],
      research_prompt: "test",
      research_response: "{}"
    }

    PostResearchService.any_instance.stubs(:research!).returns(research_result)

    # LLM returns valid post but with invalid featured_image_index
    valid_response = {
      content: "",
      tool_use: [{
        name: "create_post",
        input: {
          title: "Test Title",
          subtitle: "A subtitle",
          tldr: "The TL;DR",
          body: "The body content with text.",
          featured_image_index: 999,  # Non-existent index
          call_to_action: { type: "share", text: "Share" },
          related_links: [],
          channels: []
        }
      }]
    }

    LlmClient.any_instance.stubs(:chat).returns(valid_response)

    service = PostGenerationService.new(@bundle)

    # Should create post but without featured image (graceful degradation)
    post = service.generate!
    assert_not_nil post
    assert_equal "Test Title", post.title
    # Featured image should not be set since ID was invalid
    assert_nil post.featured_content_media_id
  end
end
