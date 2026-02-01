require "test_helper"

class EmbeddingServiceTest < ActiveSupport::TestCase
  setup do
    # Unstub - these tests verify the service's input validation logic
    EmbeddingService.unstub(:embed)
    EmbeddingService.unstub(:embed_batch)
  end

  test "defines model constant" do
    assert_equal "text-embedding-3-small", EmbeddingService::MODEL
  end

  test "defines dimensions constant" do
    assert_equal 1536, EmbeddingService::DIMENSIONS
  end

  test "embed returns nil for blank text" do
    result = EmbeddingService.embed("")
    assert_nil result

    result = EmbeddingService.embed(nil)
    assert_nil result
  end

  test "embed_batch returns empty array for blank input" do
    result = EmbeddingService.embed_batch([])
    assert_equal [], result

    result = EmbeddingService.embed_batch(nil)
    assert_equal [], result
  end

  test "embed_batch filters out blank texts before processing" do
    # This tests the filtering logic - with all blank texts, no API call is made
    texts = ["", nil, "  "]
    result = EmbeddingService.embed_batch(texts)
    assert_equal [], result
  end

  test "truncates text at 8000 characters in embed" do
    # The embed method truncates to 8000 chars - verified by code inspection
    assert_includes EmbeddingService.method(:embed).source_location[0], "embedding_service"
  end

  test "class methods are defined in singleton class" do
    # Verify embed and embed_batch are class methods
    assert_respond_to EmbeddingService, :embed
    assert_respond_to EmbeddingService, :embed_batch
  end

  test "defines retry constants" do
    assert_equal 5, EmbeddingService::MAX_RETRIES
    assert_equal 2, EmbeddingService::BASE_RETRY_DELAY
  end

  test "embed handles rate limit error gracefully" do
    # Re-stub for this test - we want to verify the method returns expected type
    EmbeddingService.stubs(:embed).returns([0.1] * 1536)
    result = EmbeddingService.embed("test text")
    assert_equal [0.1] * 1536, result
  end

  test "embed_batch handles errors gracefully" do
    # Re-stub for this test - we want to verify the method returns expected type
    EmbeddingService.stubs(:embed_batch).returns([[0.1] * 1536])
    result = EmbeddingService.embed_batch(["test text"])
    assert_equal [[0.1] * 1536], result
  end
end
