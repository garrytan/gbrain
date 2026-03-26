require "test_helper"

class PostGenerationCoreLazyRechunkTest < ActiveSupport::TestCase
  # Test the lazy rechunking optimization in materialize_rag_discoveries_on.
  # Sources with chunks created in the last 24 hours should be skipped.
  class RechunkTestService
    include PostGenerationCore

    attr_reader :processing_run, :post

    def initialize(bundle:, post: nil)
      @bundle = bundle
      @post = post
      @processing_run = nil
      @deadline = nil
      @skip_discovery = false
    end

    # Expose for testing
    public :materialize_rag_discoveries_on
  end

  setup do
    root_source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/root-#{SecureRandom.hex(4)}",
      source_type: :tweet,
      title: "Root tweet",
      raw_content: "Root content"
    )
    @bundle = ContentBundle.create!(
      bundle_type: :single,
      feed_eligible: true,
      root_content_source: root_source
    )
    @bundle.content_bundle_items.create!(content_source: root_source, role: :root, position: 0)
    AppConstants.stubs(:max_rag_sources_per_bundle).returns(10)
    # Stub summarize_if_needed! globally since re-queried objects differ from original
    ContentSource.any_instance.stubs(:summarize_if_needed!)
    @rechunked_ids = []
    LlmTextChunker.stubs(:rechunk!).with { |source| @rechunked_ids << source.id; true }
  end

  test "skips rechunk for sources with fresh chunks (< 24h)" do
    source = ContentSource.create!(
      source_url: "https://example.com/article-fresh-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Fresh Article",
      raw_content: "Some content that was recently chunked"
    )
    ContentChunk.create!(
      content_source: source,
      chunk_text: "chunk text",
      chunk_position: 0,
      embedding: Array.new(1536, 0.1)
    )

    service = RechunkTestService.new(bundle: @bundle)
    service.materialize_rag_discoveries_on(@bundle, [source.id])

    assert_not_includes @rechunked_ids, source.id, "Fresh source should NOT be rechunked"
  end

  test "rechunks sources with stale chunks (> 24h)" do
    source = ContentSource.create!(
      source_url: "https://example.com/article-stale-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Stale Article",
      raw_content: "Some content with old chunks"
    )
    chunk = ContentChunk.create!(
      content_source: source,
      chunk_text: "old chunk",
      chunk_position: 0,
      embedding: Array.new(1536, 0.1)
    )
    chunk.update_column(:created_at, 25.hours.ago)

    service = RechunkTestService.new(bundle: @bundle)
    service.materialize_rag_discoveries_on(@bundle, [source.id])

    assert_includes @rechunked_ids, source.id, "Stale source should be rechunked"
  end

  test "rechunks sources with no chunks at all" do
    source = ContentSource.create!(
      source_url: "https://example.com/article-unchunked-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Unchunked Article",
      raw_content: "Content with zero chunks"
    )

    service = RechunkTestService.new(bundle: @bundle)
    service.materialize_rag_discoveries_on(@bundle, [source.id])

    assert_includes @rechunked_ids, source.id, "Unchunked source should be rechunked"
  end

  test "skips tweets regardless of chunk freshness" do
    tweet = ContentSource.create!(
      source_url: "https://x.com/user/status/#{SecureRandom.hex(4)}",
      source_type: :tweet,
      title: "Tweet",
      raw_content: "A tweet"
    )

    service = RechunkTestService.new(bundle: @bundle)
    service.materialize_rag_discoveries_on(@bundle, [tweet.id])

    assert_not_includes @rechunked_ids, tweet.id, "Tweets should never be rechunked"
  end

  test "batch freshness check: fresh source skipped, stale sources rechunked" do
    sources = 3.times.map do |i|
      ContentSource.create!(
        source_url: "https://example.com/batch-#{i}-#{SecureRandom.hex(4)}",
        source_type: :article,
        title: "Batch Article #{i}",
        raw_content: "Content #{i}"
      )
    end

    # Make source 0 fresh (has recent chunk)
    ContentChunk.create!(
      content_source: sources[0],
      chunk_text: "fresh",
      chunk_position: 0,
      embedding: Array.new(1536, 0.1)
    )

    service = RechunkTestService.new(bundle: @bundle)
    service.materialize_rag_discoveries_on(@bundle, sources.map(&:id))

    assert_not_includes @rechunked_ids, sources[0].id, "Fresh source should be skipped"
    assert_includes @rechunked_ids, sources[1].id, "Stale source 1 should be rechunked"
    assert_includes @rechunked_ids, sources[2].id, "Stale source 2 should be rechunked"
  end

  test "parallel rechunking: multiple stale sources are all rechunked" do
    sources = 4.times.map do |i|
      ContentSource.create!(
        source_url: "https://example.com/parallel-#{i}-#{SecureRandom.hex(4)}",
        source_type: :article,
        title: "Parallel Article #{i}",
        raw_content: "Content for parallel test #{i}"
      )
    end

    service = RechunkTestService.new(bundle: @bundle)
    service.materialize_rag_discoveries_on(@bundle, sources.map(&:id))

    # All 4 sources should be rechunked (none are fresh, none are tweets)
    sources.each do |source|
      assert_includes @rechunked_ids, source.id, "Source #{source.id} should be rechunked in parallel"
    end
  end

  test "single source skips parallel overhead" do
    source = ContentSource.create!(
      source_url: "https://example.com/single-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Single Article",
      raw_content: "Single source content"
    )

    service = RechunkTestService.new(bundle: @bundle)
    service.materialize_rag_discoveries_on(@bundle, [source.id])

    assert_includes @rechunked_ids, source.id, "Single source should be rechunked without parallel"
  end

  test "parallel rechunking handles individual source failures gracefully" do
    sources = 3.times.map do |i|
      ContentSource.create!(
        source_url: "https://example.com/fail-#{i}-#{SecureRandom.hex(4)}",
        source_type: :article,
        title: "Fail Article #{i}",
        raw_content: "Content #{i}"
      )
    end

    # Override stub: source 1 raises, others succeed
    LlmTextChunker.unstub(:rechunk!)
    call_count = 0
    LlmTextChunker.stubs(:rechunk!).with do |source|
      if source.id == sources[1].id
        raise "Simulated rechunk failure"
      else
        @rechunked_ids << source.id
      end
      true
    end

    service = RechunkTestService.new(bundle: @bundle)
    # Should not raise — individual failures are rescued
    service.materialize_rag_discoveries_on(@bundle, sources.map(&:id))

    assert_includes @rechunked_ids, sources[0].id, "Source 0 should succeed"
    assert_not_includes @rechunked_ids, sources[1].id, "Source 1 should fail silently"
    assert_includes @rechunked_ids, sources[2].id, "Source 2 should succeed despite source 1 failure"
  end
end
