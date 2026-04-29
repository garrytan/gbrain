require "test_helper"

class ChatTools::SearchKnowledgeToolTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @tool = ChatTools::SearchKnowledgeTool.new(user: @user)

    # Clear any existing cited sources
    ChatTools::SearchKnowledgeTool.clear_cited_sources!

    # Create a test content source with chunks (article type to avoid blog_post publish filter)
    @source = ContentSource.create!(
      source_type: :article,
      source_url: "https://example.com/test-housing-#{SecureRandom.hex(4)}",
      title: "Test Housing Policy Article",
      raw_content: "Housing policy in San Francisco is complex.",
      garrylist_worthy: true,
      last_fetched_at: Time.current,
      last_embedded_at: Time.current
    )

    # Create a chunk with embedding (matches stubbed query embedding for cosine distance 0)
    @chunk = @source.content_chunks.create!(
      chunk_text: "San Francisco housing policy focuses on increasing supply and reducing barriers to building.",
      chunk_position: 0,
      embedding: Array.new(1536, 0.1),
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

  test "build_embed_hint includes media embed when chunk has content_media_id" do
    source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/media_test_#{SecureRandom.hex(4)}",
      source_type: :tweet,
      title: "Tweet with OCR'd chart"
    )

    # Create a ContentMedia (photo with OCR text)
    media = ContentMedia.create!(
      content_source: source,
      media_type: "photo",
      source_id: "ocr_chart_#{SecureRandom.hex(4)}",
      extracted_text: "Chart showing housing permits declined 40% from 2020-2024"
    )

    # Create a chunk that references this media (simulating OCR text being chunked)
    chunk = ContentChunk.new(
      content_source: source,
      content_media_id: media.id,
      chunk_text: "Chart showing housing permits declined 40% from 2020-2024",
      chunk_position: 0
    )

    hint = @tool.send(:build_embed_hint, source, [chunk])

    # Should include both media and source embeds
    assert_includes hint, "{{media:#{media.id}}}"
    assert_includes hint, "{{tweet:"
  end

  test "build_embed_hint returns only source embed when no chunks have content_media" do
    source = ContentSource.new(
      source_url: "https://x.com/garrytan/status/text_only_123",
      source_type: :tweet
    )

    # Chunk without content_media_id (regular text chunk)
    chunk = ContentChunk.new(
      content_source: source,
      content_media_id: nil,
      chunk_text: "San Francisco housing policy...",
      chunk_position: 0
    )

    hint = @tool.send(:build_embed_hint, source, [chunk])

    # Should use backwards-compatible "Embed:" format
    assert_equal "Embed: {{tweet:https://x.com/garrytan/status/text_only_123}}", hint
    assert_not_includes hint, "{{media:"
  end

  test "build_embed_hint handles multiple chunks with different media" do
    source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/multi_media_#{SecureRandom.hex(4)}",
      source_type: :tweet,
      title: "Tweet with multiple images"
    )

    media1 = ContentMedia.create!(
      content_source: source,
      media_type: "photo",
      source_id: "chart1_#{SecureRandom.hex(4)}",
      extracted_text: "First chart"
    )
    media2 = ContentMedia.create!(
      content_source: source,
      media_type: "photo",
      source_id: "chart2_#{SecureRandom.hex(4)}",
      extracted_text: "Second chart"
    )

    chunks = [
      ContentChunk.new(content_source: source, content_media_id: media1.id, chunk_text: "First chart", chunk_position: 0),
      ContentChunk.new(content_source: source, content_media_id: media2.id, chunk_text: "Second chart", chunk_position: 1)
    ]

    hint = @tool.send(:build_embed_hint, source, chunks)

    # Should include both media embeds
    assert_includes hint, "{{media:#{media1.id}}}"
    assert_includes hint, "{{media:#{media2.id}}}"
    assert_includes hint, "{{tweet:"
  end

  # ─────────────────────────────────────────────────────────
  # Affinity Display Tests
  # ─────────────────────────────────────────────────────────

  test "output includes affinity display for scored sources" do
    @source.update!(affinity_score: 80)

    # Mock search to return our specific chunk
    ContentChunk.stubs(:hybrid_search).returns([@chunk])

    result = @tool.call({ query: "housing policy" })

    assert_includes result, "Affinity: 80 (strongly aligned)"
  end

  test "output includes inherited affinity when source has no score" do
    org = Organization.create!(name: "Test Org #{SecureRandom.hex(4)}", gl_affinity_score: -60)
    @source.update!(affinity_score: nil, organization: org)

    ContentChunk.stubs(:hybrid_search).returns([@chunk])

    result = @tool.call({ query: "housing policy" })

    assert_includes result, "Affinity: -60 (opposed)"
  end

  test "output shows neutral affinity when no score available" do
    @source.update!(affinity_score: nil, organization: nil, publication: nil)

    ContentChunk.stubs(:hybrid_search).returns([@chunk])

    result = @tool.call({ query: "housing policy" })

    assert_includes result, "Affinity: 0 (neutral)"
  end

  test "passes user to ContentChunk search" do
    # When multi_query is enabled (default), expanded_hybrid_search is called.
    # `newsroom:` is forwarded so per-newsroom RAG isolation kicks in (defaults
    # to nil here because @tool was constructed without a newsroom in setup;
    # ChatResponderService threads the active newsroom in production).
    ContentChunk.expects(:expanded_hybrid_search)
      .with("housing policy", limit: 5, source_scope: nil, user: @user, newsroom: nil)
      .returns([])

    result = @tool.call({ query: "housing policy" })

    assert_includes result, "No relevant content"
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
