require "test_helper"

class ChunkRerankingServiceTest < ActiveSupport::TestCase
  setup do
    @source = ContentSource.create!(
      source_url: "https://example.com/rerank-test-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Housing Policy",
      garrylist_worthy: true,
      raw_content: "Test content"
    )

    @chunk_a = @source.content_chunks.create!(
      chunk_text: "Chunk A about housing",
      chunk_position: 0,
      embedding: [0.1] * 1536,
      token_count: 10,
      embedded_at: Time.current
    )

    @chunk_b = @source.content_chunks.create!(
      chunk_text: "Chunk B about crime",
      chunk_position: 1,
      embedding: [0.2] * 1536,
      token_count: 10,
      embedded_at: Time.current
    )

    @chunk_c = @source.content_chunks.create!(
      chunk_text: "Chunk C about transit",
      chunk_position: 2,
      embedding: [0.3] * 1536,
      token_count: 10,
      embedded_at: Time.current
    )
  end

  test "reorders chunks by relevance score" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: nil,
      tool_use: [{
        name: "rank_chunks",
        input: {
          "rankings" => [
            { "index" => 0, "score" => 3.0 },
            { "index" => 1, "score" => 9.0 },
            { "index" => 2, "score" => 6.0 }
          ]
        }
      }]
    })

    result = ChunkRerankingService.rerank("housing policy", [@chunk_a, @chunk_b, @chunk_c])

    assert_equal @chunk_b, result.first, "Highest scored chunk should be first"
    assert_equal @chunk_c, result.second, "Second highest should be second"
    assert_equal @chunk_a, result.last, "Lowest scored should be last"
  end

  test "returns original order on LLM failure" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError.new("API error"))

    chunks = [@chunk_a, @chunk_b, @chunk_c]
    result = ChunkRerankingService.rerank("housing", chunks)

    assert_equal chunks, result
  end

  test "returns single chunk unchanged" do
    # Should not even call LLM for 1 chunk
    AnthropicAdapter.any_instance.expects(:chat).never

    result = ChunkRerankingService.rerank("housing", [@chunk_a])
    assert_equal [@chunk_a], result
  end

  test "returns original order when tool_use is nil" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "Some text",
      tool_use: nil
    })

    chunks = [@chunk_a, @chunk_b]
    result = ChunkRerankingService.rerank("housing", chunks)

    assert_equal chunks, result
  end

  test "handles missing indices gracefully" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: nil,
      tool_use: [{
        name: "rank_chunks",
        input: {
          "rankings" => [
            { "index" => 0, "score" => 5.0 },
            { "index" => 99, "score" => 10.0 }  # Invalid index
          ]
        }
      }]
    })

    chunks = [@chunk_a, @chunk_b]
    result = ChunkRerankingService.rerank("housing", chunks)

    # Should not crash, chunk_a is scored, chunk_b is unscored (goes to end)
    assert_equal 2, result.length
    assert_equal @chunk_a, result.first
  end

  test "handles partial rankings (not all chunks scored)" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: nil,
      tool_use: [{
        name: "rank_chunks",
        input: {
          "rankings" => [
            { "index" => 2, "score" => 10.0 }
            # Chunks 0 and 1 not scored
          ]
        }
      }]
    })

    result = ChunkRerankingService.rerank("transit", [@chunk_a, @chunk_b, @chunk_c])

    assert_equal @chunk_c, result.first, "Scored chunk should be first"
    assert_equal 3, result.length, "All chunks should be present"
  end
end
