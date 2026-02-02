require "test_helper"

# RAG smoke tests - run with API_SMOKE=1
# Tests real OpenAI embeddings + pgvector search for each content type
#
# Usage: API_SMOKE=1 bin/rails test test/smoke/rag_test.rb
class RagTest < ActiveSupport::TestCase
  setup do
    skip "Skipping smoke test (set API_SMOKE=1 to run)" unless ENV["API_SMOKE"]
    EmbeddingService.unstub(:embed)
    EmbeddingService.unstub(:embed_batch)
  end

  # ─────────────────────────────────────────────────────────
  # End-to-end tests: Create → Embed → Search → Verify
  # Each test creates its own data, embeds with real OpenAI, searches
  # ─────────────────────────────────────────────────────────

  test "tweet: create, embed, search, retrieve" do
    source = ContentSource.create!(
      source_url: "https://x.com/test/status/smoke_#{SecureRandom.hex(8)}",
      source_type: :tweet,
      title: "Smoke Test Tweet",
      raw_content: "San Francisco YIMBY housing policy debate on Proposition K zoning reform",
      crawl_status: :crawl_complete,
      garrylist_worthy: true
    )

    # Real embedding via OpenAI
    ContentIngestionService.new(source).ingest

    assert source.content_chunks.any?, "Tweet should have chunks"
    puts "  [tweet] Embedded #{source.content_chunks.count} chunks"

    # Real vector search
    results = ContentChunk.search("YIMBY Proposition K zoning", limit: 10)
    matching = results.select { |c| c.content_source_id == source.id }

    assert matching.any?, "Should find tweet via search"
    puts "  [tweet] PASS - found via search (rank: #{results.index(matching.first)&.+ 1})"
  end

  test "article: create, embed, search, retrieve" do
    source = ContentSource.create!(
      source_url: "https://example.com/smoke_#{SecureRandom.hex(8)}",
      source_type: :article,
      title: "Smoke Test Article",
      raw_content: "California state legislature passes Assembly Bill 1234 requiring cities to " \
                   "streamline accessory dwelling unit permits for affordable housing development",
      crawl_status: :crawl_complete,
      garrylist_worthy: true
    )

    ContentIngestionService.new(source).ingest

    assert source.content_chunks.any?, "Article should have chunks"
    puts "  [article] Embedded #{source.content_chunks.count} chunks"

    results = ContentChunk.search("Assembly Bill 1234 ADU permits", limit: 10)
    matching = results.select { |c| c.content_source_id == source.id }

    assert matching.any?, "Should find article via search"
    puts "  [article] PASS - found via search (rank: #{results.index(matching.first)&.+ 1})"
  end

  test "pdf_document: create, embed, search, retrieve" do
    source = ContentSource.create!(
      source_url: "https://example.com/smoke_#{SecureRandom.hex(8)}.pdf",
      source_type: :pdf_document,
      title: "Smoke Test PDF Report",
      raw_content: "San Francisco Housing Element 2023-2031 requires building 82000 new housing " \
                   "units including 46000 affordable units for low income residents",
      crawl_status: :crawl_complete,
      garrylist_worthy: true,
      metadata: { page_count: 5 }
    )

    ContentIngestionService.new(source).ingest

    assert source.content_chunks.any?, "PDF should have chunks"
    puts "  [pdf] Embedded #{source.content_chunks.count} chunks"

    results = ContentChunk.search("Housing Element 82000 units affordable", limit: 10)
    matching = results.select { |c| c.content_source_id == source.id }

    assert matching.any?, "Should find PDF via search"
    puts "  [pdf] PASS - found via search (rank: #{results.index(matching.first)&.+ 1})"
  end

  test "youtube_video: create, embed, search, retrieve" do
    source = ContentSource.create!(
      source_url: "https://youtube.com/watch?v=smoke_#{SecureRandom.hex(8)}",
      source_type: :youtube_video,
      title: "Smoke Test YouTube Video",
      raw_content: "Board of Supervisors meeting discussing Tenderloin drug crisis response " \
                   "and safe injection site proposal from Department of Public Health",
      crawl_status: :crawl_complete,
      garrylist_worthy: true,
      metadata: { video_id: "smoke_#{SecureRandom.hex(8)}", duration: "15:00" }
    )

    ContentIngestionService.new(source).ingest

    assert source.content_chunks.any?, "YouTube should have chunks"
    puts "  [youtube] Embedded #{source.content_chunks.count} chunks"

    results = ContentChunk.search("Tenderloin safe injection site Supervisors", limit: 10)
    matching = results.select { |c| c.content_source_id == source.id }

    assert matching.any?, "Should find YouTube via search"
    puts "  [youtube] PASS - found via search (rank: #{results.index(matching.first)&.+ 1})"
  end

  test "blog_post: create via BlogPostRagService, search, retrieve" do
    # Create a Post (the real domain object)
    # Note: slug is auto-generated from title via Permaslug, content is ActionText
    author = User.create!(
      email_address: "smoke-test-#{SecureRandom.hex(4)}@example.com",
      password: "password123"
    )
    post = Post.create!(
      title: "Smoke Test: Why District Elections Matter #{SecureRandom.hex(4)}",
      author: author,
      status: :published,
      visibility: :public,
      published_at: Time.current,
      content: "District elections in San Francisco have fundamentally changed how supervisors " \
               "represent their constituents. The switch from at-large elections in 2000 created " \
               "more neighborhood-focused representation but also increased political polarization."
    )

    # Sync to RAG via the correct path (not ChunkContentJob)
    BlogPostRagService.sync_post(post)

    source = ContentSource.find_by("metadata->>'post_id' = ?", post.id.to_s)
    assert source.present?, "Blog post should create ContentSource"
    assert source.content_chunks.any?, "Blog post should have chunks"
    puts "  [blog_post] Embedded #{source.content_chunks.count} chunks"

    results = ContentChunk.search("district elections supervisors at-large", limit: 10)
    matching = results.select { |c| c.content_source_id == source.id }

    assert matching.any?, "Should find blog post via search"
    puts "  [blog_post] PASS - found via search (rank: #{results.index(matching.first)&.+ 1})"
  end

  test "content_media: create with OCR text, embed, search, retrieve" do
    # Create a ContentSource to attach media to
    source = ContentSource.create!(
      source_url: "https://x.com/test/status/media_#{SecureRandom.hex(8)}",
      source_type: :tweet,
      title: "Tweet with Image",
      raw_content: "Check out this chart",
      crawl_status: :crawl_complete,
      garrylist_worthy: true
    )

    # Create ContentMedia with extracted OCR text
    media = source.content_media.create!(
      media_type: :photo,
      extracted_text: "Chart showing Proposition 13 property tax revenue declining from " \
                      "1978 to 2023 adjusted for inflation while home values increased 400%",
      processing_status: :complete
    )

    # Index the media
    indexer = ContentMediaIndexer.new
    indexer.index_one(media)

    assert media.content_chunks.any?, "Media should have chunks"
    puts "  [media_ocr] Embedded #{media.content_chunks.count} chunks"

    results = ContentChunk.search("Proposition 13 property tax inflation", limit: 10)
    matching = results.select { |c| c.content_media_id == media.id }

    assert matching.any?, "Should find media OCR text via search"
    puts "  [media_ocr] PASS - found via search (rank: #{results.index(matching.first)&.+ 1})"
  end
end
