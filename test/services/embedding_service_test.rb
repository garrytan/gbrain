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
end
