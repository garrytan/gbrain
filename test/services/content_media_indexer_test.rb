require "test_helper"

class ContentMediaIndexerTest < ActiveSupport::TestCase
  setup do
    @indexer = ContentMediaIndexer.new
  end

  teardown do
    # Clean up test data - order matters due to foreign keys
    ContentChunk.where.not(content_media_id: nil).delete_all
    # Use delete_all to bypass soft delete and FK constraints
    ContentMedia.unscoped.where("original_url LIKE ?", "https://example.com/indexer-test%").delete_all
    ContentSource.where("source_url LIKE ?", "https://x.com/indexer-test%").delete_all
  end

  test "index_one creates chunks for media with extracted_text" do
    source = ContentSource.create!(
      source_url: "https://x.com/indexer-test/#{SecureRandom.hex(8)}",
      source_type: :tweet,
      raw_content: "Tweet content",
      garrylist_worthy: true
    )

    media = ContentMedia.create!(
      content_source: source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/indexer-test-#{SecureRandom.hex(8)}.jpg",
      extracted_text: "OCR text from image " * 50,
      processing_status: :complete
    )

    @indexer.index_one(media)

    assert media.content_chunks.any?, "Should have chunks"
    assert_equal source.id, media.content_chunks.first.content_source_id
    assert_equal media.id, media.content_chunks.first.content_media_id
  end

  test "index_one skips media without extracted_text" do
    source = ContentSource.create!(
      source_url: "https://x.com/indexer-test/#{SecureRandom.hex(8)}",
      source_type: :tweet,
      raw_content: "Tweet content",
      garrylist_worthy: true
    )

    media = ContentMedia.create!(
      content_source: source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/indexer-test-#{SecureRandom.hex(8)}.jpg",
      extracted_text: nil,
      processing_status: :complete
    )

    @indexer.index_one(media)
    assert media.content_chunks.empty?
  end

  test "index_one skips already indexed media" do
    source = ContentSource.create!(
      source_url: "https://x.com/indexer-test/#{SecureRandom.hex(8)}",
      source_type: :tweet,
      raw_content: "Tweet content",
      garrylist_worthy: true
    )

    media = ContentMedia.create!(
      content_source: source,
      media_type: :video,
      position: 0,
      original_url: "https://example.com/indexer-test-#{SecureRandom.hex(8)}.mp4",
      extracted_text: "Transcript text " * 50,
      processing_status: :complete
    )

    @indexer.index_one(media)
    first_ids = media.content_chunks.pluck(:id)
    assert first_ids.any?, "Should have chunks after first index"

    # Second call should skip — chunks already exist
    @indexer.index_one(media)
    second_ids = media.content_chunks.pluck(:id)

    assert_equal first_ids, second_ids, "Should keep same chunks (skipped)"
  end

  test "index_all processes all worthy media with text" do
    source = ContentSource.create!(
      source_url: "https://x.com/indexer-test/#{SecureRandom.hex(8)}",
      source_type: :tweet,
      raw_content: "Tweet content",
      garrylist_worthy: true
    )

    media1 = ContentMedia.create!(
      content_source: source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/indexer-test-1-#{SecureRandom.hex(8)}.jpg",
      extracted_text: "Text one " * 50,
      processing_status: :complete
    )

    media2 = ContentMedia.create!(
      content_source: source,
      media_type: :pdf_chart,
      position: 1,
      original_url: "https://example.com/indexer-test-2-#{SecureRandom.hex(8)}.png",
      extracted_text: "Text two " * 50,
      processing_status: :complete
    )

    results = @indexer.index_all

    assert results[:processed] >= 2, "Should process at least 2 media"
    assert results[:by_type]["photo"] >= 1
    assert results[:by_type]["pdf_chart"] >= 1
  end

  test "index_one filters out tiny chunks below MIN_CHUNK_TOKENS" do
    source = ContentSource.create!(
      source_url: "https://x.com/indexer-test/#{SecureRandom.hex(8)}",
      source_type: :tweet,
      raw_content: "Tweet content",
      garrylist_worthy: true
    )

    # OCR text that's too short to be useful
    media = ContentMedia.create!(
      content_source: source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/indexer-test-tiny-#{SecureRandom.hex(8)}.jpg",
      extracted_text: "PLATFORM 2",
      processing_status: :complete
    )

    @indexer.index_one(media)
    assert media.content_chunks.empty?, "Tiny OCR text should be filtered out"
  end

  test "index_all skips media from non-worthy sources" do
    source = ContentSource.create!(
      source_url: "https://x.com/indexer-test/#{SecureRandom.hex(8)}",
      source_type: :tweet,
      raw_content: "Tweet content",
      garrylist_worthy: false  # Not worthy
    )

    media = ContentMedia.create!(
      content_source: source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/indexer-test-unworthy-#{SecureRandom.hex(8)}.jpg",
      extracted_text: "Should not be indexed " * 50,
      processing_status: :complete
    )

    results = @indexer.index_all

    # This specific media should not be processed
    assert media.content_chunks.empty?, "Media from non-worthy source should not have chunks"
  end
end
