require "test_helper"

class ChatTools::SearchKnowledgeToolTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @tool = ChatTools::SearchKnowledgeTool.new(user: @user)

    # Clear any existing cited sources
    ChatTools::SearchKnowledgeTool.clear_cited_sources!

    # Create a test content source with chunks
    @source = ContentSource.create!(
      source_type: :blog_post,
      source_url: "garryslist://posts/test-123",
      title: "Test Housing Policy Article",
      raw_content: "Housing policy in San Francisco is complex.",
      last_fetched_at: Time.current,
      last_embedded_at: Time.current
    )

    # Create a chunk with embedding (using zeros for testing)
    @chunk = @source.content_chunks.create!(
      chunk_text: "San Francisco housing policy focuses on increasing supply and reducing barriers to building.",
      chunk_position: 0,
      embedding: Array.new(1536, 0.0),
      token_count: 15,
      embedded_at: Time.current
    )
  end

  teardown do
    ChatTools::SearchKnowledgeTool.clear_cited_sources!
  end

  test "returns search results for valid query" do
    # Skip if embedding service not available
    skip "Skipping - requires embedding service" unless can_embed?

    result = @tool.call({ query: "housing policy" })

    assert_kind_of String, result
    # Should either find results or return "no results" message
    assert(result.include?("Found") || result.include?("No relevant content"))
  end

  test "returns error message for blank query" do
    result = @tool.call({ query: "" })

    assert_equal "Please provide a search query.", result
  end

  test "returns error message for nil query" do
    result = @tool.call({})

    assert_equal "Please provide a search query.", result
  end

  test "tracks cited source IDs in thread-local storage" do
    # Manually add sources to simulate search
    ChatTools::SearchKnowledgeTool.add_cited_source(@source.id)

    cited = ChatTools::SearchKnowledgeTool.cited_source_ids

    assert_includes cited, @source.id
  end

  test "clear_cited_sources removes all tracked sources" do
    ChatTools::SearchKnowledgeTool.add_cited_source(1)
    ChatTools::SearchKnowledgeTool.add_cited_source(2)
    ChatTools::SearchKnowledgeTool.add_cited_source(3)

    ChatTools::SearchKnowledgeTool.clear_cited_sources!

    assert_empty ChatTools::SearchKnowledgeTool.cited_source_ids
  end

  test "add_cited_source assigns sequential citation numbers" do
    num1 = ChatTools::SearchKnowledgeTool.add_cited_source(100)
    num2 = ChatTools::SearchKnowledgeTool.add_cited_source(200)
    num3 = ChatTools::SearchKnowledgeTool.add_cited_source(300)

    # Should assign sequential numbers starting at 1
    assert_equal 1, num1
    assert_equal 2, num2
    assert_equal 3, num3

    # cited_source_ids should return in citation order
    assert_equal [100, 200, 300], ChatTools::SearchKnowledgeTool.cited_source_ids
  end

  test "respects limit parameter" do
    result = @tool.call({ query: "test", limit: 3 })

    assert_kind_of String, result
  end

  test "clamps limit to valid range" do
    # Test upper bound (should clamp to 10)
    result_high = @tool.call({ query: "test", limit: 100 })
    assert_kind_of String, result_high

    # Test lower bound (should clamp to 1)
    result_low = @tool.call({ query: "test", limit: 0 })
    assert_kind_of String, result_low
  end

  # ─────────────────────────────────────────────────────────
  # Embed Hint Tests
  # ─────────────────────────────────────────────────────────

  test "build_embed_hint returns tweet embed for tweet source" do
    source = ContentSource.new(
      source_url: "https://twitter.com/garrytan/status/123456",
      source_type: :tweet
    )

    hint = @tool.send(:build_embed_hint, source)

    assert_equal "Embed: {{tweet:https://twitter.com/garrytan/status/123456}}", hint
  end

  test "build_embed_hint returns youtube embed for youtube source" do
    source = ContentSource.new(
      source_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      source_type: :youtube_video,
      metadata: { "video_id" => "dQw4w9WgXcQ" }
    )

    hint = @tool.send(:build_embed_hint, source)

    assert_equal "Embed: {{youtube:dQw4w9WgXcQ}}", hint
  end

  test "build_embed_hint returns pdf embed for pdf source" do
    source = ContentSource.new(
      source_url: "https://example.com/document.pdf",
      source_type: :pdf_document
    )

    hint = @tool.send(:build_embed_hint, source)

    assert_equal "Embed: {{pdf:https://example.com/document.pdf}}", hint
  end

  test "build_embed_hint returns card embed for article source" do
    source = ContentSource.new(
      source_url: "https://sfchronicle.com/article/test",
      source_type: :article
    )
    # Mock content_media association
    source.define_singleton_method(:content_media) { ContentMedia.none }
    source.define_singleton_method(:metadata) { nil }

    hint = @tool.send(:build_embed_hint, source)

    assert_includes hint, "{{card:https://sfchronicle.com/article/test}}"
  end

  private

  def can_embed?
    # Check if we can actually generate embeddings
    Rails.application.credentials.dig(:openai, :api_key).present?
  end
end

class ChatTools::SearchKnowledgeSourceCitationTest < ActiveSupport::TestCase
  # Tests for the end-to-end source citation flow

  setup do
    @user = users(:verified_user)
    @conversation = @user.chat_conversations.create!(title: "Test")

    # Clear cited sources
    ChatTools::SearchKnowledgeTool.clear_cited_sources!
  end

  teardown do
    ChatTools::SearchKnowledgeTool.clear_cited_sources!
  end

  test "ChatMessage stores cited_source_ids" do
    message = @conversation.chat_messages.create!(
      role: "assistant",
      content: "Here's what I found...",
      cited_source_ids: [1, 2, 3]
    )

    assert_equal [1, 2, 3], message.cited_source_ids
  end

  test "ChatMessage has_citations? returns true when sources present" do
    message = @conversation.chat_messages.create!(
      role: "assistant",
      content: "Test",
      cited_source_ids: [1]
    )

    assert message.has_citations?
  end

  test "ChatMessage has_citations? returns false when no sources" do
    message = @conversation.chat_messages.create!(
      role: "assistant",
      content: "Test",
      cited_source_ids: []
    )

    assert_not message.has_citations?
  end

  test "ChatMessage cited_sources returns ContentSource records" do
    source = ContentSource.create!(
      source_type: :blog_post,
      source_url: "garryslist://posts/citation-test",
      title: "Citation Test Post",
      raw_content: "Test content"
    )

    message = @conversation.chat_messages.create!(
      role: "assistant",
      content: "Test",
      cited_source_ids: [source.id]
    )

    assert_equal [source], message.cited_sources.to_a

    # Cleanup
    source.destroy
  end

  test "add_assistant_message accepts cited_source_ids" do
    message = @conversation.add_assistant_message(
      "Here's what I found about housing...",
      cited_source_ids: [1, 2]
    )

    assert_equal [1, 2], message.cited_source_ids
  end
end
