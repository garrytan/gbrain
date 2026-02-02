require "test_helper"

# Integration tests for RAG chunking and search across all ContentSource types
#
# These tests verify that:
# 1. Each ContentSource type can be chunked when marked worthy
# 2. Chunks are searchable via RAG
# 3. The full pipeline works end-to-end
#
class RagContentTypesTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  # ─────────────────────────────────────────────────────────
  # Chunking Tests - Each ContentSource Type
  # ─────────────────────────────────────────────────────────

  test "tweet source can be chunked" do
    source = ContentSource.create!(
      source_url: "https://x.com/test/status/#{SecureRandom.hex(8)}",
      source_type: :tweet,
      title: "Test Tweet",
      raw_content: "This is a test tweet about San Francisco housing policy " * 20,
      crawl_status: :crawl_complete,
      garrylist_worthy: true
    )

    ChunkContentJob.perform_now("ContentSource", source.id)

    source.reload
    assert source.content_chunks.any?, "Tweet should have chunks"
    assert source.last_embedded_at.present?, "Tweet should have embedded timestamp"
  end

  test "article source can be chunked" do
    source = ContentSource.create!(
      source_url: "https://example.com/article-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Test Article",
      raw_content: "This is a test article about San Francisco housing policy " * 50,
      crawl_status: :crawl_complete,
      garrylist_worthy: true
    )

    ChunkContentJob.perform_now("ContentSource", source.id)

    source.reload
    assert source.content_chunks.any?, "Article should have chunks"
    assert source.last_embedded_at.present?, "Article should have embedded timestamp"
  end

  test "pdf_document source can be chunked" do
    source = ContentSource.create!(
      source_url: "https://example.com/report-#{SecureRandom.hex(4)}.pdf",
      source_type: :pdf_document,
      title: "Test PDF Report",
      raw_content: "This is extracted PDF content about housing policy in San Francisco " * 50,
      crawl_status: :crawl_complete,
      garrylist_worthy: true,
      metadata: { page_count: 10 }
    )

    ChunkContentJob.perform_now("ContentSource", source.id)

    source.reload
    assert source.content_chunks.any?, "PDF should have chunks"
    assert source.last_embedded_at.present?, "PDF should have embedded timestamp"
  end

  test "youtube_video source can be chunked" do
    source = ContentSource.create!(
      source_url: "https://www.youtube.com/watch?v=test_#{SecureRandom.hex(4)}",
      source_type: :youtube_video,
      title: "Test YouTube Video",
      raw_content: "This is a transcript of a video about San Francisco housing policy " * 50,
      crawl_status: :crawl_complete,
      garrylist_worthy: true,
      metadata: { video_id: "test_#{SecureRandom.hex(4)}", duration: "10:00" }
    )

    ChunkContentJob.perform_now("ContentSource", source.id)

    source.reload
    assert source.content_chunks.any?, "YouTube video should have chunks"
    assert source.last_embedded_at.present?, "YouTube video should have embedded timestamp"
  end

  test "blog_post source is NOT chunked by ChunkContentJob" do
    source = ContentSource.create!(
      source_url: "https://garryslist.org/posts/test-#{SecureRandom.hex(4)}",
      source_type: :blog_post,
      title: "Test Blog Post",
      raw_content: "This is a test blog post about housing policy " * 50,
      crawl_status: :crawl_complete,
      garrylist_worthy: true
    )

    ChunkContentJob.perform_now("ContentSource", source.id)

    source.reload
    assert source.content_chunks.empty?, "Blog posts should NOT be chunked by ChunkContentJob"
    assert_nil source.last_embedded_at, "Blog posts should not have embedded timestamp from job"
  end

  # ─────────────────────────────────────────────────────────
  # RAG Search Tests - Verify Search Returns Results
  # ─────────────────────────────────────────────────────────

  test "search finds chunked tweet content" do
    skip "Skipping - requires embedding service" unless embedding_available?

    source = create_chunked_source(:tweet, "San Francisco rent control policy debate continues")

    results = ContentChunk.search("rent control San Francisco", limit: 5)

    assert results.any?, "Should find results for tweet content"
    assert results.map(&:content_source_id).include?(source.id), "Should include our tweet source"
  end

  test "search finds chunked article content" do
    skip "Skipping - requires embedding service" unless embedding_available?

    source = create_chunked_source(:article, "California passes new YIMBY zoning legislation")

    results = ContentChunk.search("YIMBY zoning California", limit: 5)

    assert results.any?, "Should find results for article content"
    assert results.map(&:content_source_id).include?(source.id), "Should include our article source"
  end

  test "search finds chunked PDF content" do
    skip "Skipping - requires embedding service" unless embedding_available?

    source = create_chunked_source(:pdf_document, "Housing element update requires 82000 new units by 2031")

    results = ContentChunk.search("housing element 82000 units", limit: 5)

    assert results.any?, "Should find results for PDF content"
    assert results.map(&:content_source_id).include?(source.id), "Should include our PDF source"
  end

  test "search finds chunked YouTube content" do
    skip "Skipping - requires embedding service" unless embedding_available?

    source = create_chunked_source(:youtube_video, "Board of Supervisors debates affordable housing bond measure")

    results = ContentChunk.search("affordable housing bond supervisors", limit: 5)

    assert results.any?, "Should find results for YouTube content"
    assert results.map(&:content_source_id).include?(source.id), "Should include our YouTube source"
  end

  # ─────────────────────────────────────────────────────────
  # Full Pipeline Tests - Worthiness → Chunking Flow
  # ─────────────────────────────────────────────────────────

  test "worthiness change triggers chunking for all eligible types" do
    sources = {
      tweet: ContentSource.create!(
        source_url: "https://x.com/test/status/pipeline_#{SecureRandom.hex(4)}",
        source_type: :tweet,
        raw_content: "Tweet content for pipeline test " * 20,
        crawl_status: :crawl_complete,
        garrylist_worthy: false
      ),
      article: ContentSource.create!(
        source_url: "https://example.com/pipeline_#{SecureRandom.hex(4)}",
        source_type: :article,
        raw_content: "Article content for pipeline test " * 20,
        crawl_status: :crawl_complete,
        garrylist_worthy: false
      ),
      pdf_document: ContentSource.create!(
        source_url: "https://example.com/pipeline_#{SecureRandom.hex(4)}.pdf",
        source_type: :pdf_document,
        raw_content: "PDF content for pipeline test " * 20,
        crawl_status: :crawl_complete,
        garrylist_worthy: false
      ),
      youtube_video: ContentSource.create!(
        source_url: "https://youtube.com/watch?v=pipeline_#{SecureRandom.hex(4)}",
        source_type: :youtube_video,
        raw_content: "YouTube transcript for pipeline test " * 20,
        crawl_status: :crawl_complete,
        garrylist_worthy: false,
        metadata: { video_id: "pipeline_#{SecureRandom.hex(4)}" }
      )
    }

    # Mark all as worthy
    sources.each_value { |s| s.update!(garrylist_worthy: true) }

    # Run enqueued jobs
    perform_enqueued_jobs

    # Verify all got chunked
    sources.each do |type, source|
      source.reload
      assert source.content_chunks.any?, "#{type} should have chunks after becoming worthy"
      assert source.last_embedded_at.present?, "#{type} should have embedded timestamp"
    end
  end

  test "blog_post excluded from automatic chunking pipeline" do
    source = ContentSource.create!(
      source_url: "https://garryslist.org/posts/pipeline_#{SecureRandom.hex(4)}",
      source_type: :blog_post,
      raw_content: "Blog content for pipeline test " * 20,
      crawl_status: :crawl_complete,
      garrylist_worthy: false
    )

    # This should NOT queue a job for blog posts
    assert_no_enqueued_jobs(only: ChunkContentJob) do
      source.update!(garrylist_worthy: true)
    end
  end

  # ─────────────────────────────────────────────────────────
  # BlogPostRagService Tests - The correct path for blog posts
  # ─────────────────────────────────────────────────────────

  test "blog_post synced via BlogPostRagService creates chunks" do
    author = User.create!(
      email_address: "test-author-#{SecureRandom.hex(4)}@example.com",
      password: "password123"
    )
    post = Post.create!(
      title: "Test Post for RAG #{SecureRandom.hex(4)}",
      author: author,
      status: :published,
      visibility: :public,
      published_at: Time.current,
      content: "San Francisco housing policy requires building more units " * 10
    )

    # Sync via the correct path
    BlogPostRagService.sync_post(post)

    source = ContentSource.find_by("metadata->>'post_id' = ?", post.id.to_s)
    assert source.present?, "BlogPostRagService should create ContentSource"
    assert_equal "blog_post", source.source_type
    assert source.content_chunks.any?, "Blog post should have chunks after sync"
    assert source.last_embedded_at.present?, "Blog post should have embedded timestamp"
  end

  test "blog_post ContentSource stores post_id pointer in metadata" do
    author = User.create!(
      email_address: "test-author-#{SecureRandom.hex(4)}@example.com",
      password: "password123"
    )
    post = Post.create!(
      title: "Metadata Test Post #{SecureRandom.hex(4)}",
      author: author,
      status: :published,
      visibility: :public,
      published_at: Time.current,
      content: "Testing metadata storage for RAG pointer pattern"
    )

    BlogPostRagService.sync_post(post)

    source = ContentSource.find_by("metadata->>'post_id' = ?", post.id.to_s)
    assert_equal post.id, source.metadata["post_id"]
  end

  # ─────────────────────────────────────────────────────────
  # ContentMedia OCR/Transcript Text Tests
  # ─────────────────────────────────────────────────────────

  test "content_media with extracted_text can be indexed" do
    source = ContentSource.create!(
      source_url: "https://x.com/test/status/media_#{SecureRandom.hex(8)}",
      source_type: :tweet,
      title: "Tweet with Image",
      raw_content: "Check out this chart",
      crawl_status: :crawl_complete,
      garrylist_worthy: true
    )

    media = source.content_media.create!(
      media_type: :photo,
      extracted_text: "OCR text from image showing housing data statistics " * 10,
      processing_status: :complete
    )

    indexer = ContentMediaIndexer.new
    indexer.index_one(media)

    assert media.content_chunks.any?, "Media should have chunks after indexing"
    assert media.content_chunks.first.content_media_id == media.id
  end

  test "content_media without extracted_text is not indexed" do
    source = ContentSource.create!(
      source_url: "https://x.com/test/status/nomedia_#{SecureRandom.hex(8)}",
      source_type: :tweet,
      title: "Tweet with Image No OCR",
      raw_content: "Image without text",
      crawl_status: :crawl_complete,
      garrylist_worthy: true
    )

    media = source.content_media.create!(
      media_type: :photo,
      extracted_text: nil,
      processing_status: :complete
    )

    indexer = ContentMediaIndexer.new
    indexer.index_one(media)

    assert media.content_chunks.empty?, "Media without text should not have chunks"
  end

  private

  def embedding_available?
    Rails.application.credentials.dig(:openai, :api_key).present?
  end

  def create_chunked_source(type, distinctive_content)
    url = case type
          when :tweet then "https://x.com/test/status/search_#{SecureRandom.hex(8)}"
          when :article then "https://example.com/search_#{SecureRandom.hex(4)}"
          when :pdf_document then "https://example.com/search_#{SecureRandom.hex(4)}.pdf"
          when :youtube_video then "https://youtube.com/watch?v=search_#{SecureRandom.hex(4)}"
          end

    source = ContentSource.create!(
      source_url: url,
      source_type: type,
      title: "Test #{type}",
      raw_content: "#{distinctive_content}. " * 30,
      crawl_status: :crawl_complete,
      garrylist_worthy: true,
      metadata: type == :youtube_video ? { video_id: SecureRandom.hex(8) } : {}
    )

    # Chunk it
    ContentIngestionService.new(source).ingest

    source
  end
end
