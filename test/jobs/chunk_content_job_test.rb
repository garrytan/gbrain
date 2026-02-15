require "test_helper"

class ChunkContentJobTest < ActiveJob::TestCase
  # ─────────────────────────────────────────────────────────
  # Basic Behavior
  # ─────────────────────────────────────────────────────────

  test "skips deleted records" do
    assert_nothing_raised do
      ChunkContentJob.perform_now("ContentSource", 999999)
    end
  end

  test "skips sources without raw_content" do
    source = ContentSource.create!(
      source_url: "https://example.com/empty-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: true,
      raw_content: nil
    )

    ChunkContentJob.perform_now("ContentSource", source.id)

    source.reload
    assert source.content_chunks.empty?, "Should not create chunks for empty content"
  end

  test "skips blog_post sources" do
    source = ContentSource.create!(
      source_url: "https://garryslist.org/posts/blog-#{SecureRandom.hex(4)}",
      source_type: :blog_post,
      garrylist_worthy: true,
      raw_content: "Blog post content"
    )

    ChunkContentJob.perform_now("ContentSource", source.id)

    source.reload
    assert source.content_chunks.empty?, "Blog posts should not be chunked by this job"
  end

  # ─────────────────────────────────────────────────────────
  # Chunking (worthy sources)
  # ─────────────────────────────────────────────────────────

  test "creates chunks for worthy source with content" do
    source = ContentSource.create!(
      source_url: "https://example.com/chunk-me-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: true,
      crawl_status: :crawl_complete,
      raw_content: "This is long content that should be chunked for RAG search. " * 50
    )

    ChunkContentJob.perform_now("ContentSource", source.id)

    source.reload
    assert source.content_chunks.any?, "Should have chunks after job"
    assert source.last_embedded_at.present?, "Should set last_embedded_at"
  end

  test "calls ingest even when chunks exist (content_hash handles skip)" do
    source = ContentSource.create!(
      source_url: "https://example.com/has-chunks-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: true,
      crawl_status: :crawl_complete,
      raw_content: "Content with existing chunks " * 50,
      content_hash: Digest::SHA256.hexdigest("Content with existing chunks " * 50)
    )
    source.content_chunks.create!(
      chunk_text: "Existing chunk",
      chunk_position: 0,
      embedding: [0.1] * 1536,
      token_count: 10,
      embedded_at: Time.current
    )
    source.update!(last_embedded_at: Time.current)

    # ingest IS called, but content_hash match means it skips internally
    ContentIngestionService.any_instance.expects(:ingest).once.returns(true)

    ChunkContentJob.perform_now("ContentSource", source.id)
  end

  # ─────────────────────────────────────────────────────────
  # Unchunking (unworthy sources)
  # ─────────────────────────────────────────────────────────

  test "removes chunks when source becomes unworthy" do
    source = ContentSource.create!(
      source_url: "https://example.com/unchunk-me-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: false,
      raw_content: "Content that lost worthiness"
    )
    source.content_chunks.create!(
      chunk_text: "Chunk to be removed",
      chunk_position: 0,
      embedding: [0.1] * 1536,
      token_count: 10,
      embedded_at: Time.current
    )
    source.update_column(:last_embedded_at, Time.current)

    assert source.content_chunks.any?, "Should have chunks initially"

    ChunkContentJob.perform_now("ContentSource", source.id)

    source.reload
    assert source.content_chunks.empty?, "Should remove chunks when not worthy"
    assert_nil source.last_embedded_at, "Should clear last_embedded_at"
  end

  test "removes chunks when source has nil worthiness" do
    source = ContentSource.create!(
      source_url: "https://example.com/nil-worthy-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: nil,
      raw_content: "Content with nil worthiness"
    )
    source.content_chunks.create!(
      chunk_text: "Chunk to be removed",
      chunk_position: 0,
      embedding: [0.1] * 1536,
      token_count: 10,
      embedded_at: Time.current
    )
    source.update_column(:last_embedded_at, Time.current)

    ChunkContentJob.perform_now("ContentSource", source.id)

    source.reload
    assert source.content_chunks.empty?, "Should remove chunks when worthiness is nil"
  end

  test "does nothing when unworthy source has no chunks" do
    source = ContentSource.create!(
      source_url: "https://example.com/no-chunks-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: false,
      raw_content: "Content without chunks"
    )

    assert_nothing_raised do
      ChunkContentJob.perform_now("ContentSource", source.id)
    end
  end

  # ─────────────────────────────────────────────────────────
  # Edge Cases
  # ─────────────────────────────────────────────────────────

  test "handles source without raw_content gracefully" do
    source = ContentSource.create!(
      source_url: "https://example.com/no-content-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: true,
      raw_content: nil
    )

    ContentIngestionService.any_instance.expects(:ingest).never

    assert_nothing_raised do
      ChunkContentJob.perform_now("ContentSource", source.id)
    end
  end
end
