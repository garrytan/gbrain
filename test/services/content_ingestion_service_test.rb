require "test_helper"

class ContentIngestionServiceTest < ActiveSupport::TestCase
  setup do
    @source = content_sources(:garry_housing_thread)
  end

  test "initializes with content source" do
    service = ContentIngestionService.new(@source)
    assert_kind_of ContentIngestionService, service
  end

  test "chunk_text splits text into chunks" do
    service = ContentIngestionService.new(@source)
    text = (1..500).map { |i| "word#{i}" }.join(" ")

    chunks = ContentChunk.chunk_text(text)

    assert chunks.length > 1, "Should create multiple chunks for 500 words"
    chunks.each do |chunk|
      word_count = chunk.split.length
      assert word_count <= AppConstants.chunk_size + 10, "Chunk should not exceed chunk_size significantly"
    end
  end

  test "chunk_text handles short text" do
    service = ContentIngestionService.new(@source)
    text = "This is a short piece of text"

    chunks = ContentChunk.chunk_text(text)

    assert_equal 1, chunks.length
    assert_equal text, chunks.first
  end

  test "chunk_text creates overlapping chunks" do
    service = ContentIngestionService.new(@source)
    # Create text with known words to verify overlap
    words = (1..600).map { |i| "word#{i}" }
    text = words.join(" ")

    chunks = ContentChunk.chunk_text(text)

    # With overlap, consecutive chunks should share some words
    assert chunks.length >= 2, "Need at least 2 chunks to test overlap"

    first_chunk_words = chunks[0].split
    second_chunk_words = chunks[1].split

    # The overlap means some words from end of first chunk should appear at start of second
    overlap = AppConstants.chunk_overlap
    last_words_of_first = first_chunk_words.last(overlap)
    first_words_of_second = second_chunk_words.first(overlap)

    assert_equal last_words_of_first, first_words_of_second, "Chunks should overlap"
  end

  test "estimate_tokens calculates token count" do
    service = ContentIngestionService.new(@source)

    # ~4 characters per token is a rough estimate
    tokens = service.send(:estimate_tokens, "Hello world!")

    assert_kind_of Integer, tokens
    assert tokens > 0
  end

  test "estimate_tokens handles empty text" do
    service = ContentIngestionService.new(@source)

    tokens = service.send(:estimate_tokens, "")

    assert_equal 0, tokens
  end

  test "uses chunk_size from AppConstants" do
    assert_equal 300, AppConstants.chunk_size
  end

  test "uses chunk_overlap from AppConstants" do
    assert_equal 50, AppConstants.chunk_overlap
  end

  test "screenshot_api_configured? checks for credentials" do
    service = ContentIngestionService.new(@source)

    # Should return a boolean
    configured = service.send(:screenshot_api_configured?)
    assert [true, false].include?(configured)
  end

  test "ingest_all class method exists" do
    assert_respond_to ContentIngestionService, :ingest_all
  end

  test "ingest_url class method exists" do
    assert_respond_to ContentIngestionService, :ingest_url
  end

  # ─────────────────────────────────────────────────────────
  # Ingest behavior tests
  # ─────────────────────────────────────────────────────────

  test "ingest creates chunks with embeddings for worthy source" do
    source = ContentSource.create!(
      source_url: "https://x.com/test/ingest-#{SecureRandom.hex(4)}",
      source_type: :tweet,
      raw_content: "Political content about housing policy in SF " * 50,
      garrylist_worthy: true
    )

    result = ContentIngestionService.new(source).ingest

    assert result, "ingest should return true"
    assert source.content_chunks.any?, "Should have chunks"
    assert source.reload.last_embedded_at.present?, "Should have embedded timestamp"
    assert source.content_hash.present?, "Should have content_hash set"
  end

  test "ingest skips unchanged content by hash" do
    source = ContentSource.create!(
      source_url: "https://x.com/test/hash-skip-#{SecureRandom.hex(4)}",
      source_type: :tweet,
      raw_content: "Content that stays the same " * 50,
      garrylist_worthy: true
    )

    # First ingest — creates chunks
    ContentIngestionService.new(source).ingest
    first_chunk_ids = source.content_chunks.pluck(:id)
    assert first_chunk_ids.any?, "Should have chunks after first ingest"

    # Second ingest — same content, should skip (chunks unchanged)
    result = ContentIngestionService.new(source.reload).ingest
    assert result, "Should return true (skip is success)"
    assert_equal first_chunk_ids, source.content_chunks.pluck(:id), "Chunk IDs should be unchanged"
  end

  test "ingest rechunks when content changes" do
    source = ContentSource.create!(
      source_url: "https://x.com/test/hash-change-#{SecureRandom.hex(4)}",
      source_type: :tweet,
      raw_content: "Original content " * 50,
      garrylist_worthy: true
    )

    # First ingest
    ContentIngestionService.new(source).ingest
    first_chunk_ids = source.content_chunks.pluck(:id)
    first_hash = source.reload.content_hash

    # Change content
    source.update!(raw_content: "Updated content about a new topic " * 50)

    # Second ingest — should re-chunk
    ContentIngestionService.new(source.reload).ingest
    second_chunk_ids = source.content_chunks.pluck(:id)
    second_hash = source.reload.content_hash

    assert_not_equal first_hash, second_hash, "Hash should change"
    assert_empty first_chunk_ids & second_chunk_ids, "Should have new chunk records"
  end

  test "ingest rejects non-worthy source" do
    source = ContentSource.create!(
      source_url: "https://x.com/test/unworthy-#{SecureRandom.hex(4)}",
      source_type: :tweet,
      raw_content: "Not politically relevant content " * 50,
      garrylist_worthy: false
    )

    result = ContentIngestionService.new(source).ingest

    assert_not result, "Should return false for non-worthy source"
    assert source.content_chunks.empty?, "Should have no chunks"
  end

  test "ingest returns false when no content" do
    source = ContentSource.create!(
      source_url: "https://x.com/test/no-content-#{SecureRandom.hex(4)}",
      source_type: :tweet,
      raw_content: nil,
      garrylist_worthy: true
    )

    # Stub fetch_content to not actually make HTTP calls
    ContentIngestionService.any_instance.stubs(:fetch_content)

    result = ContentIngestionService.new(source).ingest
    assert_not result, "Should return false with no content"
  end

  test "ingest filters out tiny chunks below MIN_CHUNK_TOKENS" do
    # Create content that will produce both normal and tiny chunks
    # A short fragment followed by substantial content
    tiny_text = "PLATFORM 2"
    normal_text = "This is a substantial paragraph about housing policy reform in San Francisco. " * 20
    content = "#{tiny_text}\n\n#{normal_text}"

    source = ContentSource.create!(
      source_url: "https://x.com/test/tiny-filter-#{SecureRandom.hex(4)}",
      source_type: :tweet,
      raw_content: content,
      garrylist_worthy: true
    )

    ContentIngestionService.new(source).ingest

    # No chunk should contain only the tiny text
    source.content_chunks.each do |chunk|
      token_estimate = (chunk.chunk_text.length / 4.0).ceil
      assert token_estimate >= ContentChunk::MIN_CHUNK_TOKENS,
        "Chunk '#{chunk.chunk_text.truncate(50)}' has #{token_estimate} tokens, below MIN_CHUNK_TOKENS (#{ContentChunk::MIN_CHUNK_TOKENS})"
    end
  end
end
