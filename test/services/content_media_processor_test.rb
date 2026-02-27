require "test_helper"
require "ostruct"

class ContentMediaProcessorTest < ActiveSupport::TestCase
  setup do
    @source = content_sources(:growsf_article)
  end

  # ─────────────────────────────────────────────────────────
  # Checksum Deduplication
  # ─────────────────────────────────────────────────────────

  test "duplicate detection finds existing record by content_hash" do
    # Create an original with a known hash
    original = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/original.jpg",
      content_hash: "test_hash_123",
      extracted_text: "Original OCR text"
    )

    # Verify we can find it by hash
    found = ContentMedia.find_by(content_hash: "test_hash_123")
    assert_equal original.id, found.id
  end

  test "content_hash is computed correctly" do
    content = "test image bytes"
    expected = Digest::SHA256.hexdigest(content)

    assert_equal 64, expected.length  # SHA256 produces 64 hex chars
    assert_match(/\A[a-f0-9]+\z/, expected)
  end

  test "deduplication creates reference record with copied OCR text" do
    # Create an original with known hash and OCR text
    content_hash = Digest::SHA256.hexdigest("unique image bytes #{SecureRandom.hex}")
    original = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/original.jpg",
      content_hash: content_hash,
      extracted_text: "OCR text from the original image",
      visual_description: "A photo of something"
    )

    # Simulate what download_and_attach_media does when it finds a duplicate
    existing = ContentMedia.find_by(content_hash: content_hash)
    assert_not_nil existing, "Should find existing by content_hash"

    duplicate = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 1,
      original_url: "https://other-site.com/same-image.jpg",
      content_hash: content_hash,
      duplicate_of_id: existing.id,
      extracted_text: existing.extracted_text,
      visual_description: existing.visual_description,
      metadata: { "deduplicated" => true }
    )

    # Verify deduplication worked correctly
    assert duplicate.duplicate?, "Should be marked as duplicate"
    assert_equal original, duplicate.original
    assert_equal original.extracted_text, duplicate.extracted_text
    assert_equal original.visual_description, duplicate.visual_description
    assert duplicate.metadata["deduplicated"]
    assert_not duplicate.file.attached?, "Duplicate should not have file attached"
  end

  # ─────────────────────────────────────────────────────────
  # URL Normalization for LLM Selection
  # ─────────────────────────────────────────────────────────

  test "normalize_image_url strips query parameters" do
    source = ContentSource.create!(
      source_url: "https://test-#{SecureRandom.hex(4)}.com/article",
      source_type: :blog_post,
      raw_content: "test"
    )
    processor = ContentMediaProcessor.new(source, verbose: false)

    url = processor.send(:normalize_image_url, "https://example.com/image.jpg?w=800&h=600")
    assert_equal "https://example.com/image.jpg", url
  end

  test "normalize_image_url handles relative URLs" do
    source = ContentSource.create!(
      source_url: "https://example-#{SecureRandom.hex(4)}.com/articles/123",
      source_type: :blog_post,
      raw_content: "test"
    )
    processor = ContentMediaProcessor.new(source, verbose: false)

    url = processor.send(:normalize_image_url, "/images/photo.jpg")
    assert_includes url, "/images/photo.jpg"
  end

  test "normalize_image_url handles protocol-relative URLs" do
    source = ContentSource.create!(
      source_url: "https://test-#{SecureRandom.hex(4)}.com/article",
      source_type: :blog_post,
      raw_content: "test"
    )
    processor = ContentMediaProcessor.new(source, verbose: false)

    url = processor.send(:normalize_image_url, "//cdn.example.com/image.jpg")
    assert_equal "https://cdn.example.com/image.jpg", url
  end

  test "normalize_image_url extracts URL from Next.js image optimizer" do
    source = ContentSource.create!(
      source_url: "https://test-#{SecureRandom.hex(4)}.com/article",
      source_type: :blog_post,
      raw_content: "test"
    )
    processor = ContentMediaProcessor.new(source, verbose: false)

    nextjs_url = "https://example.com/_next/image?url=https%3A%2F%2Fcdn.example.com%2Fphoto.jpg&w=800&q=75"
    url = processor.send(:normalize_image_url, nextjs_url)
    assert_equal "https://cdn.example.com/photo.jpg", url
  end

  # ─────────────────────────────────────────────────────────
  # Body Image URL Extraction
  # ─────────────────────────────────────────────────────────

  test "extract_body_image_urls finds markdown images" do
    source = ContentSource.create!(
      source_url: "https://test-#{SecureRandom.hex(4)}.com/article",
      source_type: :blog_post,
      raw_content: "Text ![Alt text](https://example.com/img1.jpg) more text ![](https://example.com/img2.png)"
    )
    processor = ContentMediaProcessor.new(source, verbose: false)

    images = processor.send(:extract_body_image_urls, source.raw_content)

    assert_equal 2, images.length
    assert_equal "https://example.com/img1.jpg", images[0][:url]
    assert_equal "Alt text", images[0][:alt]
    assert_equal "https://example.com/img2.png", images[1][:url]
  end

  test "extract_body_image_urls finds HTML img tags" do
    source = ContentSource.create!(
      source_url: "https://test-#{SecureRandom.hex(4)}.com/article",
      source_type: :blog_post,
      raw_content: '<p>Text <img src="https://example.com/photo.jpg" alt="Photo"> more</p>'
    )
    processor = ContentMediaProcessor.new(source, verbose: false)

    images = processor.send(:extract_body_image_urls, source.raw_content)

    assert_equal 1, images.length
    assert_equal "https://example.com/photo.jpg", images[0][:url]
  end

  # ─────────────────────────────────────────────────────────
  # Skip Image URL Patterns
  # ─────────────────────────────────────────────────────────

  test "skip_image_url returns true for icon patterns" do
    processor = ContentMediaProcessor.new(@source, verbose: false)

    assert processor.send(:skip_image_url?, "https://example.com/icon.png")
    assert processor.send(:skip_image_url?, "https://example.com/favicon.ico")
    assert processor.send(:skip_image_url?, "https://example.com/badge.svg")
    assert processor.send(:skip_image_url?, "https://gravatar.com/avatar/123")
  end

  test "skip_image_url returns false for regular images" do
    processor = ContentMediaProcessor.new(@source, verbose: false)

    assert_not processor.send(:skip_image_url?, "https://example.com/photo.jpg")
    assert_not processor.send(:skip_image_url?, "https://example.com/chart.png")
    assert_not processor.send(:skip_image_url?, "https://example.com/infographic.webp")
  end

  test "skip_image_url allows GIF charts and infographics" do
    # GIFs should NOT be filtered - many data visualizations use GIF format
    # e.g., Heritage Foundation's billionaire wealth charts
    processor = ContentMediaProcessor.new(@source, verbose: false)

    assert_not processor.send(:skip_image_url?, "https://heritage.org/BG-billionaires-chart-1.gif")
    assert_not processor.send(:skip_image_url?, "https://example.com/data-table.gif")
    assert_not processor.send(:skip_image_url?, "https://example.com/infographic.gif")
  end

  # ─────────────────────────────────────────────────────────
  # Base64 and Data URI Filtering
  # ─────────────────────────────────────────────────────────

  test "skip_image_url filters data URIs" do
    processor = ContentMediaProcessor.new(@source, verbose: false)

    assert processor.send(:skip_image_url?, "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg...")
    assert processor.send(:skip_image_url?, "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQA...")
    assert processor.send(:skip_image_url?, "data:image/gif;base64,R0lGODlhAQABAIAAAP...")
  end

  test "skip_image_url filters Firecrawl base64 placeholder" do
    # Firecrawl replaces base64 images with this placeholder
    processor = ContentMediaProcessor.new(@source, verbose: false)

    assert processor.send(:skip_image_url?, "<Base64-Image-Removed>")
    assert processor.send(:skip_image_url?, "Base64-Image-Removed")
  end

  test "skip_image_url filters URLs containing base64" do
    processor = ContentMediaProcessor.new(@source, verbose: false)

    assert processor.send(:skip_image_url?, "https://example.com/image.php?base64=abc123")
    assert processor.send(:skip_image_url?, "/images/Base64EncodedImage.png")
  end

  test "skip_image_url requires valid URL protocol" do
    processor = ContentMediaProcessor.new(@source, verbose: false)

    # Only http://, https://, or relative URLs starting with / are allowed
    assert processor.send(:skip_image_url?, "javascript:alert(1)")
    assert processor.send(:skip_image_url?, "file:///etc/passwd")
    assert processor.send(:skip_image_url?, "ftp://example.com/image.jpg")

    # These should pass (valid protocols)
    assert_not processor.send(:skip_image_url?, "https://example.com/photo.jpg")
    assert_not processor.send(:skip_image_url?, "http://example.com/photo.jpg")
    assert_not processor.send(:skip_image_url?, "/images/photo.jpg")
  end

  # ─────────────────────────────────────────────────────────
  # YouTube Thumbnail Processing
  # ─────────────────────────────────────────────────────────

  test "processes youtube video thumbnail from metadata" do
    video_id = "dQw4w9WgXcQ"
    youtube_source = ContentSource.create!(
      source_url: "https://www.youtube.com/watch?v=#{video_id}",
      source_type: :youtube_video,
      title: "Test YouTube Video",
      raw_content: "Test transcript content",
      crawl_status: :crawl_complete,
      metadata: {
        "video_id" => video_id,
        "thumbnail_url" => "https://img.youtube.com/vi/#{video_id}/maxresdefault.jpg"
      }
    )

    # Stub the download to avoid actual HTTP call
    processor = ContentMediaProcessor.new(youtube_source, verbose: false)
    processor.stubs(:download_and_attach_media).returns(
      ContentMedia.create!(
        content_source: youtube_source,
        media_type: :photo,
        position: 0,
        original_url: "https://img.youtube.com/vi/#{video_id}/maxresdefault.jpg",
        metadata: { "youtube_thumbnail" => true, "video_id" => video_id }
      )
    )

    processor.send(:process_youtube_thumbnail)

    # Verify ContentMedia was created
    thumbnail = youtube_source.content_media.find_by("metadata @> ?", { "youtube_thumbnail" => true }.to_json)
    assert_not_nil thumbnail, "Should create thumbnail ContentMedia"
    assert_equal "photo", thumbnail.media_type
    assert thumbnail.metadata["youtube_thumbnail"]
  end

  test "skips youtube thumbnail if already exists" do
    video_id = "dQw4w9WgXcQ"
    youtube_source = ContentSource.create!(
      source_url: "https://www.youtube.com/watch?v=#{video_id}",
      source_type: :youtube_video,
      title: "Test YouTube Video",
      raw_content: "Test transcript content",
      crawl_status: :crawl_complete,
      metadata: {
        "video_id" => video_id,
        "thumbnail_url" => "https://img.youtube.com/vi/#{video_id}/maxresdefault.jpg"
      }
    )

    # Create existing thumbnail
    ContentMedia.create!(
      content_source: youtube_source,
      media_type: :photo,
      position: 0,
      original_url: "https://img.youtube.com/vi/#{video_id}/maxresdefault.jpg",
      metadata: { "youtube_thumbnail" => true, "video_id" => video_id }
    )

    processor = ContentMediaProcessor.new(youtube_source, verbose: false)
    processor.expects(:download_and_attach_media).never

    processor.send(:process_youtube_thumbnail)

    # Should still have exactly one thumbnail
    assert_equal 1, youtube_source.content_media.count
  end

  test "generates thumbnail url from video_id when thumbnail_url not in metadata" do
    video_id = "test12345ab"
    youtube_source = ContentSource.create!(
      source_url: "https://www.youtube.com/watch?v=#{video_id}",
      source_type: :youtube_video,
      title: "Test YouTube Video",
      raw_content: "Test transcript content",
      crawl_status: :crawl_complete,
      metadata: {
        "video_id" => video_id
        # No thumbnail_url - should be generated
      }
    )

    processor = ContentMediaProcessor.new(youtube_source, verbose: false)

    # Capture the URL passed to download_and_attach_media
    captured_url = nil
    processor.stubs(:download_and_attach_media).with { |**kwargs|
      captured_url = kwargs[:url]
      true
    }.returns(nil)

    processor.send(:process_youtube_thumbnail)

    # Verify the generated URL matches expected pattern
    expected_url = YoutubeUrlDetector.thumbnail_url(video_id, quality: :maxresdefault)
    assert_equal expected_url, captured_url
  end

  # ─────────────────────────────────────────────────────────
  # X Article media processing
  # ─────────────────────────────────────────────────────────

  test "process_tweet_media includes article media_entities and cover_media" do
    tweet_source = content_sources(:garry_tweet)
    tweet_data = {
      "id" => "article_media_test",
      "attachments" => { "media_keys" => [] },
      "article" => {
        "media_entities" => ["3_2021252195069595648"],
        "cover_media" => "3_2021251557115953155"
      }
    }

    media_includes = [
      {
        "media_key" => "3_2021252195069595648",
        "type" => "photo",
        "url" => "https://pbs.twimg.com/media/inline_chart.jpg",
        "width" => 1200,
        "height" => 675
      },
      {
        "media_key" => "3_2021251557115953155",
        "type" => "photo",
        "url" => "https://pbs.twimg.com/media/cover_image.jpg",
        "width" => 1600,
        "height" => 900
      }
    ]

    processor = ContentMediaProcessor.new(
      tweet_source,
      context: { tweet_data: tweet_data, x_api_media: media_includes }
    )

    # Track what media keys get processed via keyword-arg stub
    processed_keys = []
    processor.define_singleton_method(:download_and_attach_media) do |url:, position:, media_type:, metadata:|
      processed_keys << metadata["media_key"]
      nil
    end

    processor.process

    assert_includes processed_keys, "3_2021252195069595648", "Should process inline article image"
    assert_includes processed_keys, "3_2021251557115953155", "Should process cover image"
  end

  test "process_tweet_media combines regular and article media keys" do
    tweet_source = content_sources(:garry_tweet)
    tweet_data = {
      "id" => "combined_media_test",
      "attachments" => { "media_keys" => ["3_regular_key"] },
      "article" => {
        "media_entities" => ["3_article_inline"],
        "cover_media" => "3_article_cover"
      }
    }

    media_includes = [
      { "media_key" => "3_regular_key", "type" => "photo", "url" => "https://pbs.twimg.com/media/regular.jpg", "width" => 800, "height" => 600 },
      { "media_key" => "3_article_inline", "type" => "photo", "url" => "https://pbs.twimg.com/media/inline.jpg", "width" => 1200, "height" => 675 },
      { "media_key" => "3_article_cover", "type" => "photo", "url" => "https://pbs.twimg.com/media/cover.jpg", "width" => 1600, "height" => 900 }
    ]

    processor = ContentMediaProcessor.new(
      tweet_source,
      context: { tweet_data: tweet_data, x_api_media: media_includes }
    )

    processed_keys = []
    processor.define_singleton_method(:download_and_attach_media) do |url:, position:, media_type:, metadata:|
      processed_keys << metadata["media_key"]
      nil
    end

    processor.process

    assert_equal 3, processed_keys.count, "Should process all 3 media keys (regular + article inline + cover)"
    assert_includes processed_keys, "3_regular_key"
    assert_includes processed_keys, "3_article_inline"
    assert_includes processed_keys, "3_article_cover"
  end

  # ─────────────────────────────────────────────────────────
  # Auto-takedown on re-ingestion
  # ─────────────────────────────────────────────────────────

  test "auto-takedown marks media when content_hash matches TakedownHash" do
    # Create a takedown hash ban
    image_bytes = "banned image bytes #{SecureRandom.hex}"
    banned_hash = Digest::SHA256.hexdigest(image_bytes)
    TakedownHash.create!(content_hash: banned_hash)

    # Stub download to return the banned content
    processor = ContentMediaProcessor.new(@source)
    processor.stubs(:fetch_url).returns({
      success: true,
      body: image_bytes,
      content_type: "image/jpeg"
    })

    # Call download_and_attach_media which triggers auto-takedown
    url = "https://example.com/banned-#{SecureRandom.hex}.jpg"
    result = processor.send(:download_and_attach_media, url: url, position: 0, media_type: :photo, metadata: {})

    # Media should be auto-taken-down
    assert result.present?, "Should return the media record"
    media = ContentMedia.unscoped.find(result.id)
    assert media.taken_down?, "Media with banned hash should be auto-taken-down"
    assert_equal "complete", media.processing_status
    assert_equal banned_hash, media.content_hash
  end
end
