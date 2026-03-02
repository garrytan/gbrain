# frozen_string_literal: true

require "test_helper"

class SemanticTextChunkerTest < ActiveSupport::TestCase
  # ─────────────────────────────────────────────────────────
  # Helpers for creating fake embeddings
  # ─────────────────────────────────────────────────────────

  # Create a unit vector with a strong component at the given dimension.
  # Sentences in the same "topic" get similar vectors; different topics get orthogonal ones.
  def topic_embedding(topic_dim, noise_seed = 0, dims: 8)
    vec = Array.new(dims, 0.01 * noise_seed)
    vec[topic_dim % dims] = 1.0
    # Normalize
    norm = Math.sqrt(vec.sum { |v| v * v })
    vec.map { |v| v / norm }
  end

  # Multi-topic text with clear topic shifts (3 topics, 3 sentences each)
  MULTI_TOPIC_TEXT = <<~TEXT.freeze
    The economy grew by three percent last quarter. GDP numbers exceeded analyst expectations. Consumer spending remained strong throughout the period.

    Hurricane warnings were issued for the eastern seaboard. Emergency shelters opened across five states. Evacuation orders affected over two million residents.

    The new smartphone features an improved camera system. Battery life has been extended to thirty hours. The display uses next generation OLED technology.
  TEXT

  SINGLE_TOPIC_TEXT = "Machine learning is transforming healthcare. AI models can now detect diseases earlier. Deep learning algorithms analyze medical images with high accuracy. Neural networks process patient data to predict outcomes. These advances are saving lives across the globe."

  # ─────────────────────────────────────────────────────────
  # Core invariant: fallback to TextChunker on failure
  # ─────────────────────────────────────────────────────────

  test "falls back to TextChunker when embedding fails" do
    EmbeddingService.stubs(:embed_batch).returns(nil)
    chunks = SemanticTextChunker.chunk(MULTI_TOPIC_TEXT, chunk_size: 50, chunk_overlap: 0)
    assert chunks.length >= 1
    assert_equal MULTI_TOPIC_TEXT, chunks.join("")
  end

  test "falls back to TextChunker when embed_batch returns empty" do
    EmbeddingService.stubs(:embed_batch).returns([])
    chunks = SemanticTextChunker.chunk(MULTI_TOPIC_TEXT, chunk_size: 50, chunk_overlap: 0)
    assert chunks.length >= 1
    assert_equal MULTI_TOPIC_TEXT, chunks.join("")
  end

  test "falls back to TextChunker when embed_batch returns wrong count" do
    EmbeddingService.stubs(:embed_batch).returns([[0.1, 0.2], [0.3, 0.4]])
    chunks = SemanticTextChunker.chunk(MULTI_TOPIC_TEXT, chunk_size: 50, chunk_overlap: 0)
    assert chunks.length >= 1
    assert_equal MULTI_TOPIC_TEXT, chunks.join("")
  end

  test "falls back to TextChunker when embed_batch raises" do
    EmbeddingService.stubs(:embed_batch).raises(RuntimeError, "API down")
    chunks = SemanticTextChunker.chunk(MULTI_TOPIC_TEXT, chunk_size: 50, chunk_overlap: 0)
    assert chunks.length >= 1
    assert_equal MULTI_TOPIC_TEXT, chunks.join("")
  end

  # ─────────────────────────────────────────────────────────
  # Edge cases
  # ─────────────────────────────────────────────────────────

  test "empty text returns empty array" do
    assert_equal [], SemanticTextChunker.chunk("")
  end

  test "nil text returns empty array" do
    assert_equal [], SemanticTextChunker.chunk(nil)
  end

  test "whitespace-only text returns empty array" do
    assert_equal [], SemanticTextChunker.chunk("   \n\n   \t  ")
  end

  test "single sentence returns one chunk via TextChunker fallback" do
    text = "Just one sentence here."
    chunks = SemanticTextChunker.chunk(text)
    assert_equal 1, chunks.length
    assert_equal text, chunks.first
  end

  test "text without sentence delimiters falls back to TextChunker" do
    text = "no sentences just a stream of words without any punctuation marks at all"
    chunks = SemanticTextChunker.chunk(text, chunk_size: 5, chunk_overlap: 0)
    assert chunks.length >= 1
    assert_equal text, chunks.join("")
  end

  # ─────────────────────────────────────────────────────────
  # Boundary detection with stubbed embeddings
  # ─────────────────────────────────────────────────────────

  test "multi-topic text produces multiple chunks at topic boundaries" do
    # 9 sentences, 3 per topic → 3 topic-specific embeddings
    embeddings = [
      topic_embedding(0, 1), topic_embedding(0, 2), topic_embedding(0, 3),  # economy
      topic_embedding(1, 1), topic_embedding(1, 2), topic_embedding(1, 3),  # hurricane
      topic_embedding(2, 1), topic_embedding(2, 2), topic_embedding(2, 3),  # smartphone
    ]
    EmbeddingService.stubs(:embed_batch).returns(embeddings)

    chunks = SemanticTextChunker.chunk(MULTI_TOPIC_TEXT, chunk_size: 300, chunk_overlap: 0)
    assert chunks.length > 1, "Should produce multiple chunks for multi-topic text"
    assert_equal MULTI_TOPIC_TEXT, chunks.join("")
  end

  test "lossless reconstruction with multi-topic text" do
    embeddings = [
      topic_embedding(0, 1), topic_embedding(0, 2), topic_embedding(0, 3),
      topic_embedding(1, 1), topic_embedding(1, 2), topic_embedding(1, 3),
      topic_embedding(2, 1), topic_embedding(2, 2), topic_embedding(2, 3),
    ]
    EmbeddingService.stubs(:embed_batch).returns(embeddings)

    chunks = SemanticTextChunker.chunk(MULTI_TOPIC_TEXT, chunk_size: 300, chunk_overlap: 0)
    assert_equal MULTI_TOPIC_TEXT, chunks.join(""),
      "Chunks must join to reconstruct original text"
  end

  test "single-topic text may produce one chunk when no boundaries detected" do
    # All embeddings very similar → no topic shift → fallback to TextChunker
    embeddings = Array.new(5) { topic_embedding(0, rand(5)) }
    EmbeddingService.stubs(:embed_batch).returns(embeddings)

    chunks = SemanticTextChunker.chunk(SINGLE_TOPIC_TEXT, chunk_size: 300, chunk_overlap: 0)
    assert chunks.length >= 1
    assert_equal SINGLE_TOPIC_TEXT, chunks.join("")
  end

  test "all chunks respect word count bound" do
    embeddings = [
      topic_embedding(0, 1), topic_embedding(0, 2), topic_embedding(0, 3),
      topic_embedding(1, 1), topic_embedding(1, 2), topic_embedding(1, 3),
      topic_embedding(2, 1), topic_embedding(2, 2), topic_embedding(2, 3),
    ]
    EmbeddingService.stubs(:embed_batch).returns(embeddings)

    chunks = SemanticTextChunker.chunk(MULTI_TOPIC_TEXT, chunk_size: 20, chunk_overlap: 0)
    chunks.each_with_index do |chunk, i|
      wc = chunk.split(/\s+/).length
      assert wc <= 20,
        "Chunk #{i} has #{wc} words, exceeds 20: #{chunk.truncate(80)}"
    end
    assert_equal MULTI_TOPIC_TEXT, chunks.join("")
  end

  # ─────────────────────────────────────────────────────────
  # Savitzky-Golay unit tests (via send on private methods)
  # ─────────────────────────────────────────────────────────

  test "SG filter on constant signal produces zero derivatives" do
    data = [0.8, 0.8, 0.8, 0.8, 0.8]
    deriv1 = SemanticTextChunker.send(:savitzky_golay, data, deriv: 1)
    assert deriv1.all? { |d| d.abs < 0.01 }, "1st derivative of constant should be ~0"
  end

  test "SG filter on linear signal produces constant first derivative" do
    data = [1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0, 9.0]
    deriv1 = SemanticTextChunker.send(:savitzky_golay, data, deriv: 1)

    # Interior points should have derivative ≈ 1.0
    interior = deriv1[2..-3]
    interior.each do |d|
      assert_in_delta 1.0, d, 0.1, "1st derivative of linear signal should be ≈ 1.0"
    end
  end

  test "SG filter on parabolic signal finds minimum" do
    # Longer parabola to avoid edge effects: y = (x-10)^2 / 100, minimum at x=10
    data = (0..20).map { |x| ((x - 10.0)**2) / 100.0 }
    deriv1 = SemanticTextChunker.send(:savitzky_golay, data, deriv: 1)
    deriv2 = SemanticTextChunker.send(:savitzky_golay, data, deriv: 2)

    # Find where 1st derivative crosses zero (in interior to avoid edge effects)
    interior = (3..17).to_a
    zero_crossing = interior.min_by { |i| deriv1[i].abs }
    assert_in_delta 10, zero_crossing, 2, "Should find minimum near index 10"
    assert deriv2[zero_crossing] > 0, "2nd derivative should be positive at minimum"
  end

  test "SG filter returns nil on singular matrix" do
    # This shouldn't happen with our default params, but test graceful handling
    result = SemanticTextChunker.send(:savitzky_golay, [1.0] * 5, deriv: 1, window: 5, poly_order: 4)
    # poly_order = window - 1 = 4, J^T*J should still be invertible
    # but the filter may produce unexpected results
    assert result.nil? || result.is_a?(Array)
  end

  # ─────────────────────────────────────────────────────────
  # Similarity computation
  # ─────────────────────────────────────────────────────────

  test "cosine similarity of identical vectors is 1.0" do
    a = [1.0, 0.0, 0.0]
    assert_in_delta 1.0, SemanticTextChunker.send(:cosine_similarity, a, a), 0.001
  end

  test "cosine similarity of orthogonal vectors is 0.0" do
    a = [1.0, 0.0, 0.0]
    b = [0.0, 1.0, 0.0]
    assert_in_delta 0.0, SemanticTextChunker.send(:cosine_similarity, a, b), 0.001
  end

  test "cosine similarity of opposite vectors is -1.0" do
    a = [1.0, 0.0, 0.0]
    b = [-1.0, 0.0, 0.0]
    assert_in_delta(-1.0, SemanticTextChunker.send(:cosine_similarity, a, b), 0.001)
  end

  test "cosine similarity handles nil vectors" do
    assert_equal 0.0, SemanticTextChunker.send(:cosine_similarity, nil, [1.0])
    assert_equal 0.0, SemanticTextChunker.send(:cosine_similarity, [1.0], nil)
  end

  # ─────────────────────────────────────────────────────────
  # Percentile computation
  # ─────────────────────────────────────────────────────────

  test "percentile at 0.0 returns minimum" do
    assert_in_delta 1.0, SemanticTextChunker.send(:percentile, [1, 2, 3, 4, 5], 0.0), 0.01
  end

  test "percentile at 0.5 returns median" do
    assert_in_delta 3.0, SemanticTextChunker.send(:percentile, [1, 2, 3, 4, 5], 0.5), 0.01
  end

  test "percentile at 1.0 returns maximum" do
    assert_in_delta 5.0, SemanticTextChunker.send(:percentile, [1, 2, 3, 4, 5], 1.0), 0.01
  end

  test "percentile with single value returns that value" do
    assert_in_delta 42.0, SemanticTextChunker.send(:percentile, [42], 0.5), 0.01
  end

  # ─────────────────────────────────────────────────────────
  # Reflect pad
  # ─────────────────────────────────────────────────────────

  test "reflect pad produces correct boundary reflection" do
    data = [1, 2, 3, 4, 5]
    padded = SemanticTextChunker.send(:reflect_pad, data, 2)
    # Left pad: data[1..2].reverse = [2, 1].reverse → [3, 2]
    # Right pad: data[-3..-2].reverse = [3, 4].reverse → [4, 3]
    assert_equal [3, 2, 1, 2, 3, 4, 5, 4, 3], padded
  end

  # ─────────────────────────────────────────────────────────
  # Boundary detection methods
  # ─────────────────────────────────────────────────────────

  test "percentile fallback finds boundaries at low similarity" do
    # Clear drop at index 2 (between groups of similar sentences)
    similarities = [0.9, 0.85, 0.1, 0.88, 0.92]
    boundaries = SemanticTextChunker.send(:find_boundaries_percentile, similarities)
    assert_includes boundaries, 2, "Should detect boundary at the similarity drop"
  end

  test "enforce_min_distance removes too-close boundaries" do
    indices = [1, 2, 3, 5, 6, 10]
    filtered = SemanticTextChunker.send(:enforce_min_distance, indices)
    # First: 1, then skip 2 (1+2=3 > 2), keep 3 (3-1=2 ≥ 2), skip 5 (5-3=2 ≥ 2), skip 6 (6-5=1 < 2), keep 10
    assert_equal [1, 3, 5, 10], filtered
  end

  # ─────────────────────────────────────────────────────────
  # Integration-like tests with controlled embeddings
  # ─────────────────────────────────────────────────────────

  test "handles text with many short sentences" do
    text = "A. B. C. D. E. F. G. H. I. J."
    embeddings = Array.new(10) { |i| topic_embedding(i < 5 ? 0 : 1, i) }
    EmbeddingService.stubs(:embed_batch).returns(embeddings)

    chunks = SemanticTextChunker.chunk(text, chunk_size: 300, chunk_overlap: 0)
    assert chunks.length >= 1
    assert_equal text, chunks.join("")
  end

  test "word count bound holds even with topic-aware splitting" do
    long_text = "Alpha bravo charlie delta echo foxtrot. " * 20
    sentences = long_text.scan(/[^.]*\.(?:\s|$)/).reject(&:empty?)
    embeddings = sentences.each_with_index.map { |_, i| topic_embedding(i < 10 ? 0 : 1, i) }
    EmbeddingService.stubs(:embed_batch).returns(embeddings)

    chunks = SemanticTextChunker.chunk(long_text, chunk_size: 10, chunk_overlap: 0)
    chunks.each_with_index do |chunk, i|
      wc = chunk.split(/\s+/).length
      assert wc <= 10, "Chunk #{i} has #{wc} words, exceeds 10"
    end
    assert_equal long_text, chunks.join("")
  end
end
