require "test_helper"

class ContentMediaProcessingTest < ActiveSupport::TestCase
  setup do
    @source = content_sources(:garry_tweet)
  end

  # ─────────────────────────────────────────────────────────
  # Error Metadata
  # ─────────────────────────────────────────────────────────

  test "mark_error! stores error message and metadata" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/img.jpg",
      processing_status: :downloading
    )

    metadata = {
      http_status: 403,
      error_type: "cloudflare_block",
      request_url: "https://example.com/img.jpg"
    }

    media.mark_error!("HTTP 403", metadata: metadata)

    assert media.status_error?
    assert_equal "HTTP 403", media.last_error
    assert_equal 403, media.error_metadata["http_status"]
    assert_equal "cloudflare_block", media.error_metadata["error_type"]
    # HTTP 4xx errors are immediately permanent (no point retrying)
    assert_equal AppConstants.max_retry_count, media.error_count
    assert media.failed_permanently?
    assert_not_nil media.last_attempted_at
  end

  test "mark_error! increments error_count on each call" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/img.jpg",
      processing_status: :downloading
    )

    media.mark_error!("First error")
    assert_equal 1, media.error_count

    media.mark_error!("Second error")
    assert_equal 2, media.error_count

    media.mark_error!("Third error")
    assert_equal 3, media.error_count
  end

  test "reset_for_retry! clears error state including metadata" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/img.jpg",
      processing_status: :error,
      last_error: "Previous error",
      error_metadata: { http_status: 500, error_type: "server_error" },
      error_count: 2
    )

    media.reset_for_retry!

    assert media.status_pending?
    assert_nil media.last_error
    assert_equal({}, media.error_metadata)
    assert_equal 2, media.error_count  # error_count is NOT reset
  end

  test "retriable? returns true when error_count below max" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/img.jpg",
      processing_status: :error,
      error_count: 1
    )

    assert media.retriable?
  end

  test "retriable? returns false when error_count at max" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/img.jpg",
      processing_status: :error,
      error_count: AppConstants.max_retry_count
    )

    assert_not media.retriable?
    assert media.failed_permanently?
  end

  # ─────────────────────────────────────────────────────────
  # Token Budget Accessors
  # ─────────────────────────────────────────────────────────

  test "displayable_transcript returns generated_summary when present and valid" do
    valid_summary = "## Key Quotes\n\n{{verbatim: \"Important quote here\", source: \"Speaker, Title\"}}\n\nThis is a valid summary with enough content to pass the 100-char minimum."
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :video,
      position: 0,
      original_url: "https://example.com/video.mp4",
      extracted_text: "Original long transcript " * 500
    )
    # Set summary separately to avoid before_save callback clearing it
    media.update_column(:generated_summary, valid_summary)

    assert_equal valid_summary, media.displayable_transcript
  end

  test "displayable_transcript falls back to extracted_text when no summary" do
    transcript = "Video transcript content here"
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :video,
      position: 0,
      original_url: "https://example.com/video.mp4",
      extracted_text: transcript
    )

    assert_equal transcript, media.displayable_transcript
  end

  test "displayable_transcript truncates to token limit" do
    # Create very long transcript (more than 2000 tokens)
    long_transcript = "word " * 3000  # ~3000 tokens
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :video,
      position: 0,
      original_url: "https://example.com/video.mp4",
      extracted_text: long_transcript
    )

    result = media.displayable_transcript
    # Should be truncated (2000 tokens * 4 chars = 8000 chars max)
    assert result.length < long_transcript.length
    assert result.end_with?("... [truncated]")
  end

  test "displayable_visual_description returns visual_description" do
    description = "A photo of a sunset over the Golden Gate Bridge"
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/img.jpg",
      visual_description: description
    )

    assert_equal description, media.displayable_visual_description
  end

  test "displayable_ocr_text truncates extracted_text with TokenCounter" do
    # Create long OCR text (more than 500 tokens)
    long_ocr = "text " * 800  # ~800 tokens
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/img.jpg",
      extracted_text: long_ocr
    )

    result = media.displayable_ocr_text
    # Should be truncated (500 tokens * 4 chars = 2000 chars max)
    assert result.length < long_ocr.length
    assert result.end_with?("... [truncated]")
  end

  # ─────────────────────────────────────────────────────────
  # Summary Staleness Callback
  # ─────────────────────────────────────────────────────────

  test "clear_summary_if_transcript_changed clears summary when extracted_text changes" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :video,
      position: 0,
      original_url: "https://example.com/video.mp4",
      extracted_text: "Original transcript",
      generated_summary: "Original summary"
    )

    media.update!(extracted_text: "New transcript content")

    assert_nil media.reload.generated_summary
  end

  test "clear_summary_if_transcript_changed preserves summary when extracted_text unchanged" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :video,
      position: 0,
      original_url: "https://example.com/video.mp4",
      extracted_text: "Original transcript"
    )
    # Set summary separately to simulate it being generated after transcript is set
    media.update_column(:generated_summary, "Original summary")

    media.update!(position: 1)  # Change something else (not extracted_text)

    assert_equal "Original summary", media.reload.generated_summary
  end

  # ─────────────────────────────────────────────────────────
  # summarize_transcript_if_needed!
  # ─────────────────────────────────────────────────────────

  test "summarize_transcript_if_needed! skips non-videos" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/img.jpg",
      extracted_text: "word " * 3000  # Long text but not a video
    )

    # Should not raise or call summarizer
    media.summarize_transcript_if_needed!

    assert_nil media.generated_summary
  end

  test "summarize_transcript_if_needed! skips videos without transcript" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :video,
      position: 0,
      original_url: "https://example.com/video.mp4",
      extracted_text: nil
    )

    media.summarize_transcript_if_needed!

    assert_nil media.generated_summary
  end

  test "summarize_transcript_if_needed! skips short transcripts" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :video,
      position: 0,
      original_url: "https://example.com/video.mp4",
      extracted_text: "Short transcript"  # Under threshold
    )

    media.summarize_transcript_if_needed!

    assert_nil media.generated_summary
  end

  test "summarize_transcript_if_needed! skips when summary already exists" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :video,
      position: 0,
      original_url: "https://example.com/video.mp4",
      extracted_text: "word " * 3000
    )
    # Set summary separately to avoid before_save callback clearing it
    media.update_column(:generated_summary, "Existing summary")

    media.summarize_transcript_if_needed!

    assert_equal "Existing summary", media.generated_summary
  end

  test "summarize_transcript_if_needed! passes ai_readable_content to summarizer" do
    transcript = "word " * 3000
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :video,
      position: 0,
      original_url: "https://example.com/video.mp4",
      extracted_text: transcript
    )

    # Capture the OpenStruct passed to ContentSummarizer
    captured_source = nil
    mock_summarizer = mock("summarizer")
    mock_summarizer.stubs(:generate_summary).returns("A valid summary " * 10)
    ContentSummarizer.stubs(:new).with { |source, **_opts|
      captured_source = source
      true
    }.returns(mock_summarizer)

    media.summarize_transcript_if_needed!

    assert_not_nil captured_source
    assert_equal transcript, captured_source.ai_readable_content,
      "OpenStruct must include ai_readable_content for ContentSummarizer"
  end

  test "displayable_transcript falls back to extracted_text when summary is garbled" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :video,
      position: 0,
      original_url: "https://example.com/video.mp4",
      extracted_text: "This is the real transcript content."
    )
    media.update_column(:generated_summary,
      "It appears the section summaries were not included in your message — the area between the dashes is empty.")

    assert_equal "This is the real transcript content.", media.displayable_transcript
  end

  test "displayable_transcript uses valid generated_summary when present" do
    valid_summary = "## Key Quotes\n\n{{verbatim: \"Important quote here\", source: \"Speaker, Title\"}}\n\nThis is a valid summary with enough content."
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :video,
      position: 0,
      original_url: "https://example.com/video.mp4",
      extracted_text: "Original transcript text."
    )
    media.update_column(:generated_summary, valid_summary)

    assert_equal valid_summary, media.displayable_transcript
  end

  # ─────────────────────────────────────────────────────────
  # Processing Summary Status
  # ─────────────────────────────────────────────────────────

  test "mark_processing_summary! sets processing_summary status" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :video,
      position: 0,
      original_url: "https://example.com/video.mp4",
      processing_status: :complete
    )

    media.mark_processing_summary!

    assert media.status_processing_summary?
    assert_not_nil media.last_attempted_at
  end

  # ─────────────────────────────────────────────────────────
  # HTTP 4xx errors are immediately permanent
  # ─────────────────────────────────────────────────────────

  test "mark_error! makes HTTP 404 immediately permanent" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://pbs.twimg.com/media/expired_image",
      processing_status: :downloading
    )

    media.mark_error!("HTTP 404")

    assert media.failed_permanently?
    refute media.retriable?
    assert_equal AppConstants.max_retry_count, media.error_count
  end

  test "mark_error! makes HTTP 410 immediately permanent" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/gone.jpg",
      processing_status: :downloading
    )

    media.mark_error!("HTTP 410")

    assert media.failed_permanently?
  end

  test "mark_error! keeps HTTP 500 retriable" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/img.jpg",
      processing_status: :downloading
    )

    media.mark_error!("HTTP 500")

    assert_equal 1, media.error_count
    assert media.retriable?
    refute media.failed_permanently?
  end

  test "mark_error! keeps non-HTTP errors retriable" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/img.jpg",
      processing_status: :downloading
    )

    media.mark_error!("Connection timeout")

    assert_equal 1, media.error_count
    assert media.retriable?
  end

  # ─────────────────────────────────────────────────────────
  # Web-Optimized Variants
  # ─────────────────────────────────────────────────────────

  test "web_variant_transforms converts JPEG to JPEG at quality 80" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/img.jpg"
    )

    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    transforms = media.send(:web_variant_transforms)
    assert_equal({ resize_to_limit: [1200, 1200], format: :jpeg, quality: 80 }, transforms)
  end

  test "web_variant_transforms converts PNG to JPEG at quality 80" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/img.png"
    )

    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.png")),
      filename: "test.png",
      content_type: "image/png"
    )

    transforms = media.send(:web_variant_transforms)
    assert_equal({ resize_to_limit: [1200, 1200], format: :jpeg, quality: 80 }, transforms)
  end

  test "web_variant_transforms converts WebP to JPEG at quality 80" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/img.webp"
    )

    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test.webp",
      content_type: "image/webp"
    )

    transforms = media.send(:web_variant_transforms)
    assert_equal({ resize_to_limit: [1200, 1200], format: :jpeg, quality: 80 }, transforms)
  end

  # ─────────────────────────────────────────────────────────
  # Card-Optimized Variants (400px, JPEG)
  # ─────────────────────────────────────────────────────────

  test "card_variant_transforms returns 400px JPEG regardless of source format" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/img.jpg"
    )

    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    transforms = media.send(:card_variant_transforms)
    assert_equal({ resize_to_limit: [400, 400], format: :jpeg, quality: 80 }, transforms)
  end

  test "card_variant_transforms returns JPEG even for PNG source" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/img.png"
    )

    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.png")),
      filename: "test.png",
      content_type: "image/png"
    )

    transforms = media.send(:card_variant_transforms)
    assert_equal({ resize_to_limit: [400, 400], format: :jpeg, quality: 80 }, transforms)
  end

  test "card_url returns nil for non-photos" do
    media = ContentMedia.new(media_type: :video)
    assert_nil media.card_url
  end

  test "card_url returns nil without attached file" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/img.jpg"
    )
    assert_nil media.card_url
  end

  test "card_url returns cloudfront URL when enabled" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/img.jpg"
    )

    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    if CdnUrlService.enabled?
      url = media.card_url
      assert url.present?, "card_url should return a URL when cloudfront is enabled"
      assert url.include?("cloudfront"), "card_url should include cloudfront domain"
    else
      skip "CloudFront not configured in test environment"
    end
  end

  test "card_url delegates to thumbnail for videos" do
    video = ContentMedia.create!(
      content_source: @source,
      media_type: :video,
      position: 0,
      original_url: "https://example.com/video.mp4"
    )

    thumbnail = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 1,
      original_url: "https://example.com/thumb.jpg"
    )

    thumbnail.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "thumb.jpg",
      content_type: "image/jpeg"
    )

    video.update!(thumbnail: thumbnail)

    if CdnUrlService.enabled?
      assert_equal thumbnail.card_url, video.card_url
    else
      skip "CloudFront not configured in test environment"
    end
  end

  test "email_url is an alias for card_url" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/img.jpg"
    )

    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    if CdnUrlService.enabled?
      assert_equal media.card_url, media.email_url
    else
      # Both should be nil when cloudfront is off
      assert_nil media.card_url
      assert_nil media.email_url
    end
  end

  test "variant_url accepts :card as valid size" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/img.jpg"
    )

    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    # :card should pass the size check (may raise host error after, that's OK)
    begin
      media.variant_url(:card)
    rescue ArgumentError => e
      assert_includes e.message, "Missing host", "Should fail due to host, not size validation"
    end
  end

  test "web_url returns nil for non-photos" do
    media = ContentMedia.new(media_type: :video)
    assert_nil media.web_url
  end

  test "web_url returns nil without attached file" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/img.jpg"
    )

    assert_nil media.web_url
  end

  test "web_url returns nil when cloudfront not enabled" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/img.jpg"
    )

    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    CdnUrlService.stubs(:enabled?).returns(false)
    assert_nil media.web_url
  ensure
    CdnUrlService.unstub(:enabled?)
  end

  test "web_url returns cloudfront URL for JPEG photo" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/img.jpg"
    )

    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    if CdnUrlService.enabled?
      url = media.web_url
      assert url.present?, "web_url should return a URL when cloudfront is enabled"
      assert url.include?("cloudfront"), "web_url should include cloudfront domain"
    else
      skip "CloudFront not configured in test environment"
    end
  end

  test "web_url returns cloudfront URL for PNG photo" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/img.png"
    )

    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.png")),
      filename: "test.png",
      content_type: "image/png"
    )

    if CdnUrlService.enabled?
      url = media.web_url
      assert url.present?, "web_url should return a URL for PNG when cloudfront is enabled"
      assert url.include?("cloudfront"), "web_url should include cloudfront domain"
    else
      skip "CloudFront not configured in test environment"
    end
  end

  test "web_url delegates to thumbnail for videos" do
    video = ContentMedia.create!(
      content_source: @source,
      media_type: :video,
      position: 0,
      original_url: "https://example.com/video.mp4"
    )

    thumbnail = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 1,
      original_url: "https://example.com/thumb.jpg"
    )

    thumbnail.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "thumb.jpg",
      content_type: "image/jpeg"
    )

    video.update!(thumbnail: thumbnail)

    if CdnUrlService.enabled?
      video_web_url = video.web_url
      thumbnail_web_url = thumbnail.web_url

      assert video_web_url.present?, "video.web_url should return a URL via thumbnail"
      assert_equal thumbnail_web_url, video_web_url, "video.web_url should equal thumbnail.web_url"
    else
      skip "CloudFront not configured in test environment"
    end
  end

  test "web_url returns nil for videos without thumbnail" do
    video = ContentMedia.create!(
      content_source: @source,
      media_type: :video,
      position: 0,
      original_url: "https://example.com/video.mp4"
    )

    assert_nil video.web_url, "video without thumbnail should return nil for web_url"
  end

  test "web_url falls back to cdn_url on InvariableError" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/img.svg"
    )

    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    if CdnUrlService.enabled?
      # Stub variant to raise InvariableError
      media.file.stubs(:variant).raises(ActiveStorage::InvariableError)
      result = media.web_url
      assert_equal media.cdn_url, result, "Should fall back to cdn_url on InvariableError"
    else
      skip "CloudFront not configured in test environment"
    end
  end

  test "web_url falls back to cdn_url on FileNotFoundError" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/img.jpg"
    )

    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    if CdnUrlService.enabled?
      # Stub variant to raise FileNotFoundError
      media.file.stubs(:variant).raises(ActiveStorage::FileNotFoundError)
      result = media.web_url
      assert_equal media.cdn_url, result, "Should fall back to cdn_url on FileNotFoundError"
    else
      skip "CloudFront not configured in test environment"
    end
  end

  # ─────────────────────────────────────────────────────────
  # display_image_url (updated to prefer web_url)
  # ─────────────────────────────────────────────────────────

  test "display_image_url returns web_url for photos with attached file" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/img.jpg"
    )

    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    if CdnUrlService.enabled?
      url = media.display_image_url
      assert url.present?
      # display_image_url should return the web_url (optimized variant)
      assert_equal media.web_url, url
    else
      skip "CloudFront not configured in test environment"
    end
  end

  test "display_image_url falls back to public_url when web_url nil" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/img.jpg"
    )

    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    # Disable CloudFront so web_url returns nil
    CdnUrlService.stubs(:enabled?).returns(false)
    url = media.display_image_url
    assert url.present?
    assert_equal media.public_url, url
  ensure
    CdnUrlService.unstub(:enabled?)
  end

  test "display_image_url returns thumbnail display_image_url for videos" do
    video = ContentMedia.create!(
      content_source: @source,
      media_type: :video,
      position: 0,
      original_url: "https://example.com/video.mp4"
    )

    thumbnail = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 1,
      original_url: "https://example.com/thumb.jpg"
    )

    thumbnail.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "thumb.jpg",
      content_type: "image/jpeg"
    )

    video.update!(thumbnail: thumbnail)

    assert_equal thumbnail.display_image_url, video.display_image_url
  end

  test "display_image_url returns preview_image_url for videos without thumbnail" do
    video = ContentMedia.create!(
      content_source: @source,
      media_type: :video,
      position: 0,
      original_url: "https://example.com/video.mp4",
      metadata: { "preview_image_url" => "https://pbs.twimg.com/preview.jpg" }
    )

    assert_equal "https://pbs.twimg.com/preview.jpg", video.display_image_url
  end

  test "display_image_url returns original_url when no file attached" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/img.jpg"
    )

    assert_equal "https://example.com/img.jpg", media.display_image_url
  end

  # ─────────────────────────────────────────────────────────
  # display_image_url with HighlightSet composited file
  # (highlight_set is now handled in cdn_variant_url, used by web_url)
  # ─────────────────────────────────────────────────────────

  test "display_image_url uses composited file via web_url when highlight_set has composited_file" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/img.jpg"
    )

    # Also attach the original file so web_url path works
    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "original.jpg",
      content_type: "image/jpeg"
    )

    hs = HighlightSet.create!(
      content_media: media,
      user: users(:admin_user),
      active_regions: [{ laneIndex: 0, xStart: 0.1, xEnd: 0.5, yTop: 0.08, yBottom: 0.17 }]
    )

    # Attach a composited file
    hs.composited_file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "composited.png",
      content_type: "image/png"
    )

    if CdnUrlService.enabled?
      url = media.display_image_url
      assert url.present?
      # display_image_url → web_url → cdn_variant_url, which uses composited file
      assert url.include?("cloudfront"), "Should go through CloudFront"
      # The URL should be a variant of the composited file, not the original
      assert_not_equal media.public_url, url, "Should not be the original file URL"
    else
      skip "CloudFront not configured in test environment"
    end
  end

  test "card_url uses composited file when highlight_set has composited_file" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/img.jpg"
    )

    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "original.jpg",
      content_type: "image/jpeg"
    )

    hs = HighlightSet.create!(
      content_media: media,
      user: users(:admin_user),
      active_regions: [{ laneIndex: 0, xStart: 0.1, xEnd: 0.5, yTop: 0.08, yBottom: 0.17 }]
    )

    hs.composited_file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "composited.jpg",
      content_type: "image/jpeg"
    )

    if CdnUrlService.enabled?
      url = media.card_url
      assert url.present?, "card_url should return a URL for highlighted photo"
      assert url.include?("cloudfront"), "card_url should use CloudFront"
    else
      skip "CloudFront not configured in test environment"
    end
  end

  test "display_image_url returns original when highlight_set has no composited_file" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/img.jpg"
    )

    HighlightSet.create!(
      content_media: media,
      user: users(:admin_user),
      active_regions: []
    )

    # No composited_file attached — should fall through to original_url
    assert_equal "https://example.com/img.jpg", media.display_image_url
  end

  test "display_image_url ignores highlight_set on video media" do
    video = ContentMedia.create!(
      content_source: @source,
      media_type: :video,
      position: 0,
      original_url: "https://example.com/video.mp4",
      metadata: { "preview_image_url" => "https://pbs.twimg.com/preview.jpg" }
    )

    hs = HighlightSet.create!(
      content_media: video,
      user: users(:admin_user),
      active_regions: []
    )
    hs.composited_file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "composited.png",
      content_type: "image/png"
    )

    # Video should use preview_image_url, not composited file (photo? guard)
    assert_equal "https://pbs.twimg.com/preview.jpg", video.display_image_url
  end

  test "unique index prevents second HighlightSet for same ContentMedia" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/img.jpg"
    )

    HighlightSet.create!(
      content_media: media,
      user: users(:admin_user)
    )

    assert_raises(ActiveRecord::RecordNotUnique) do
      HighlightSet.create!(
        content_media: media,
        user: users(:admin_user)
      )
    end
  end

  # ─────────────────────────────────────────────────────────
  # create_from_upload! magic byte validation
  # ─────────────────────────────────────────────────────────

  test "create_from_upload! rejects file with invalid magic bytes" do
    # Random bytes that don't match any supported image format
    bad_bytes = StringIO.new("\x00\x01\x02\x03\x04\x05\x06\x07\x08\x09\x0A\x0B")
    file = ActionDispatch::Http::UploadedFile.new(
      tempfile: bad_bytes,
      filename: "fake.jpg",
      type: "image/jpeg"
    )

    assert_raises(ArgumentError, "Unsupported image format") do
      ContentMedia.create_from_upload!(file: file, uploaded_by: "test@example.com", newsroom: Newsroom.default)
    end
  end

  test "create_from_upload! accepts file with valid JPEG magic bytes" do
    # JPEG magic bytes: FF D8 FF + enough padding
    jpeg_bytes = StringIO.new("\xFF\xD8\xFF\xE0" + "\x00" * 8)
    file = ActionDispatch::Http::UploadedFile.new(
      tempfile: jpeg_bytes,
      filename: "photo.jpg",
      type: "image/jpeg"
    )

    media = ContentMedia.create_from_upload!(file: file, uploaded_by: "test@example.com", newsroom: Newsroom.default)
    assert_equal "photo", media.media_type
    assert media.persisted?
  end

  test "create_from_upload! accepts valid PNG regardless of declared content type" do
    # PNG magic bytes: 89 50 4E 47 0D 0A 1A 0A + padding
    png_bytes = StringIO.new("\x89PNG\r\n\x1A\n" + "\x00" * 4)
    file = ActionDispatch::Http::UploadedFile.new(
      tempfile: png_bytes,
      filename: "image.bmp",
      type: "image/bmp"  # wrong content type — magic bytes should override
    )

    media = ContentMedia.create_from_upload!(file: file, uploaded_by: "test@example.com", newsroom: Newsroom.default)
    assert_equal "photo", media.media_type
  end

  test "create_from_upload! skips magic byte check for video files" do
    # Random bytes — should not matter for video
    random_bytes = StringIO.new(SecureRandom.random_bytes(12))
    file = ActionDispatch::Http::UploadedFile.new(
      tempfile: random_bytes,
      filename: "clip.mp4",
      type: "video/mp4"
    )

    media = ContentMedia.create_from_upload!(file: file, uploaded_by: "test@example.com", newsroom: Newsroom.default)
    assert_equal "video", media.media_type
  end

  # ─────────────────────────────────────────────────────────
  # content_type delegation
  # ─────────────────────────────────────────────────────────

  test "content_type delegates to attached file blob" do
    # Use create_from_upload! which attaches a real blob
    jpeg_header = "\xFF\xD8\xFF\xE0".b + "\x00" * 8
    file = ActionDispatch::Http::UploadedFile.new(
      tempfile: StringIO.new(jpeg_header),
      filename: "photo.jpg",
      type: "image/jpeg"
    )
    media = ContentMedia.create_from_upload!(file: file, uploaded_by: "test@example.com", newsroom: Newsroom.default)

    assert_equal "image/jpeg", media.content_type
  end

  test "content_type returns nil when no file attached" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/no-file.jpg"
    )

    assert_nil media.content_type
  end

  # ─────────────────────────────────────────────────────────
  # Takedown
  #
  #   takedown! flow:
  #     SET taken_down_at → CREATE TakedownHash → CLEAR featured posts
  #
  #   undo_takedown! flow:
  #     CLEAR taken_down_at → DELETE TakedownHash
  #
  #   Default scope: excludes taken_down_at IS NOT NULL
  # ─────────────────────────────────────────────────────────

  test "takedown! sets taken_down_at" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/takedown.jpg",
      content_hash: "takedown_hash_001"
    )

    assert_nil media.taken_down_at
    media.takedown!
    media.reload

    assert media.taken_down?
    assert_not_nil media.taken_down_at
  end

  test "takedown! creates TakedownHash record" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/takedown.jpg",
      content_hash: "takedown_hash_002"
    )

    assert_difference "TakedownHash.count", 1 do
      media.takedown!
    end

    th = TakedownHash.find_by(content_hash: "takedown_hash_002")
    assert_not_nil th
    assert_equal media.id, th.content_media_id
  end

  test "takedown! skips TakedownHash when content_hash is nil" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :youtube,
      position: 0,
      original_url: "https://youtube.com/watch?v=test"
    )

    assert_no_difference "TakedownHash.count" do
      media.takedown!
    end

    assert media.reload.taken_down?
  end

  test "takedown! clears featured_content_media_id on posts" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/featured.jpg",
      content_hash: "takedown_hash_003"
    )

    post = posts(:published_post)
    post.update!(featured_content_media_id: media.id)
    original_updated_at = post.updated_at

    media.takedown!
    post.reload

    assert_nil post.featured_content_media_id
    assert post.updated_at >= original_updated_at
  end

  test "undo_takedown! clears taken_down_at" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/undo.jpg",
      content_hash: "takedown_hash_004"
    )

    media.takedown!
    assert media.reload.taken_down?

    # Need unscoped to find it since default scope excludes taken-down
    media = ContentMedia.unscoped.find(media.id)
    media.undo_takedown!
    media.reload

    assert_not media.taken_down?
    assert_nil media.taken_down_at
  end

  test "undo_takedown! removes TakedownHash" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/undo2.jpg",
      content_hash: "takedown_hash_005"
    )

    media.takedown!
    assert TakedownHash.exists?(content_hash: "takedown_hash_005")

    media = ContentMedia.unscoped.find(media.id)
    media.undo_takedown!

    assert_not TakedownHash.exists?(content_hash: "takedown_hash_005")
  end

  test "default scope excludes taken-down records" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/hidden.jpg",
      content_hash: "takedown_hash_006"
    )

    assert ContentMedia.where(id: media.id).exists?

    media.takedown!

    assert_not ContentMedia.where(id: media.id).exists?
    assert ContentMedia.unscoped.where(id: media.id).exists?
  end

  test "taken_down scope returns only taken-down records" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/scoped.jpg",
      content_hash: "takedown_hash_007"
    )

    media.takedown!

    taken_down = ContentMedia.taken_down.where(id: media.id)
    assert taken_down.exists?
  end

  test "include_taken_down scope shows both normal and taken-down records" do
    normal = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/normal.jpg",
      content_hash: "takedown_hash_008"
    )

    taken_down = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 1,
      original_url: "https://example.com/taken-down.jpg",
      content_hash: "takedown_hash_009"
    )
    taken_down.takedown!

    results = ContentMedia.include_taken_down.where(id: [normal.id, taken_down.id])
    assert_equal 2, results.count
  end

  test "takedown then undo then re-ingest same hash is NOT auto-blocked" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/roundtrip.jpg",
      content_hash: "takedown_hash_010"
    )

    media.takedown!
    assert TakedownHash.exists?(content_hash: "takedown_hash_010")

    media = ContentMedia.unscoped.find(media.id)
    media.undo_takedown!

    # After undo, the hash ban should be gone
    assert_not TakedownHash.exists?(content_hash: "takedown_hash_010")
  end

  test "takedown! is idempotent for TakedownHash" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/idempotent.jpg",
      content_hash: "takedown_hash_011"
    )

    media.takedown!

    # Calling takedown! again on same hash should not raise
    media = ContentMedia.unscoped.find(media.id)
    assert_nothing_raised do
      media.takedown!
    end

    assert_equal 1, TakedownHash.where(content_hash: "takedown_hash_011").count
  end

  test "takedown! propagates to siblings with same content_hash" do
    media_a = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/sibling_a.jpg",
      content_hash: "sibling_hash_001"
    )
    media_b = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 1,
      original_url: "https://example.com/sibling_b.jpg",
      content_hash: "sibling_hash_001",
      duplicate_of: media_a
    )

    # Make media_b featured on a post
    post = Post.create!(
      title: "Sibling takedown test",
      author: users(:admin_user),
      status: :published,
      featured_content_media: media_b
    )

    media_a.takedown!

    # Both should be taken down
    assert ContentMedia.unscoped.find(media_a.id).taken_down?
    assert ContentMedia.unscoped.find(media_b.id).taken_down?

    # Hash ban exists
    assert TakedownHash.exists?(content_hash: "sibling_hash_001")

    # Featured cleared on sibling's post
    assert_nil post.reload.featured_content_media_id
  end

  test "undo_takedown! propagates to siblings with same content_hash" do
    media_a = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/undo_sib_a.jpg",
      content_hash: "sibling_hash_002"
    )
    media_b = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 1,
      original_url: "https://example.com/undo_sib_b.jpg",
      content_hash: "sibling_hash_002",
      duplicate_of: media_a
    )

    # Take down both via media_a (which propagates to media_b)
    media_a.takedown!
    assert ContentMedia.unscoped.find(media_b.id).taken_down?

    # Now undo via media_a
    media_a_reloaded = ContentMedia.unscoped.find(media_a.id)
    media_a_reloaded.undo_takedown!

    # Both should be restored
    assert_not ContentMedia.unscoped.find(media_a.id).taken_down?
    assert_not ContentMedia.unscoped.find(media_b.id).taken_down?

    # Hash ban removed
    assert_not TakedownHash.exists?(content_hash: "sibling_hash_002")
  end

  # ─────────────────────────────────────────────────────────
  # Analysis Helpers
  # ─────────────────────────────────────────────────────────

  test "analysis_completed? returns true when analysis_completed_at is set" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :youtube,
      position: 0,
      analysis_completed_at: Time.current
    )

    assert media.analysis_completed?
  end

  test "analysis_completed? returns false when analysis_completed_at is nil" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :youtube,
      position: 0
    )

    assert_not media.analysis_completed?
  end

  test "needs_analysis? returns true when has text but no analysis" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :youtube,
      position: 0,
      extracted_text: "Some transcript content"
    )

    assert media.needs_analysis?
  end

  test "needs_analysis? returns true when has summary but no analysis" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :youtube,
      position: 0
    )
    media.update_column(:generated_summary, "A summary of the video")

    assert media.needs_analysis?
  end

  test "needs_analysis? returns true when has visual_description but no analysis" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      visual_description: "A photo of city hall"
    )

    assert media.needs_analysis?
  end

  test "needs_analysis? returns false when analysis already completed" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :youtube,
      position: 0,
      extracted_text: "Some transcript content",
      analysis_completed_at: Time.current
    )

    assert_not media.needs_analysis?
  end

  test "needs_analysis? returns false when no text content at all" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0
    )

    assert_not media.needs_analysis?
  end

  test "analysis_data reads from metadata" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :youtube,
      position: 0,
      metadata: { "analysis" => { "summary" => "Key findings from the meeting" } }
    )

    assert_equal({ "summary" => "Key findings from the meeting" }, media.analysis_data)
  end

  test "analysis_data returns nil when no analysis in metadata" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :youtube,
      position: 0,
      metadata: {}
    )

    assert_nil media.analysis_data
  end

  test "analysis_data= writes to metadata preserving other keys" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :youtube,
      position: 0,
      metadata: { "source" => "youtube", "channel" => "City Hall TV" }
    )

    media.analysis_data = { "summary" => "Budget discussion", "key_beats" => [] }
    media.save!
    media.reload

    assert_equal "youtube", media.metadata["source"]
    assert_equal "City Hall TV", media.metadata["channel"]
    assert_equal({ "summary" => "Budget discussion", "key_beats" => [] }, media.metadata["analysis"])
  end

  test "full_transcript returns extracted_text without truncation" do
    long_text = "word " * 5000
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :youtube,
      position: 0,
      extracted_text: long_text
    )

    assert_equal long_text, media.full_transcript
  end

  test "source_url delegates to content_source" do
    source = ContentSource.create!(
      source_type: :youtube_video,
      source_url: "https://youtube.com/watch?v=abc123",
      crawl_status: :crawl_complete
    )
    media = ContentMedia.create!(
      content_source: source,
      media_type: :youtube,
      position: 0
    )

    assert_equal "https://youtube.com/watch?v=abc123", media.source_url
  end

  test "research_instructions is persisted" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :youtube,
      position: 0,
      research_instructions: "Look for campaign finance connections"
    )
    media.reload

    assert_equal "Look for campaign finance connections", media.research_instructions
  end

  # ─────────────────────────────────────────────────────────
  # ai_generated?
  # ─────────────────────────────────────────────────────────

  test "ai_generated? returns true when metadata source is ai_generated" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      metadata: { "source" => "ai_generated" }
    )

    assert media.ai_generated?
  end

  test "ai_generated? returns true when content_source is ai_generated_image type" do
    ai_source = ContentSource.create!(
      source_type: :ai_generated_image,
      source_url: "ai-image://#{SecureRandom.uuid}"
    )
    media = ai_source.content_media.create!(
      media_type: :photo,
      position: 0
    )

    assert media.ai_generated?
  end

  test "ai_generated? returns false for regular photo media" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      metadata: { "width" => 1200, "height" => 800 }
    )

    assert_not media.ai_generated?
  end
end
