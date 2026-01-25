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

    chunks = service.send(:chunk_text, text)

    assert chunks.length > 1, "Should create multiple chunks for 500 words"
    chunks.each do |chunk|
      word_count = chunk.split.length
      assert word_count <= AppConstants.chunk_size + 10, "Chunk should not exceed chunk_size significantly"
    end
  end

  test "chunk_text handles short text" do
    service = ContentIngestionService.new(@source)
    text = "This is a short piece of text"

    chunks = service.send(:chunk_text, text)

    assert_equal 1, chunks.length
    assert_equal text, chunks.first
  end

  test "chunk_text creates overlapping chunks" do
    service = ContentIngestionService.new(@source)
    # Create text with known words to verify overlap
    words = (1..600).map { |i| "word#{i}" }
    text = words.join(" ")

    chunks = service.send(:chunk_text, text)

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
end
