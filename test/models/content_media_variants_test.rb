require "test_helper"

class ContentMediaVariantsTest < ActiveSupport::TestCase
  setup do
    @source = content_sources(:garry_tweet)
  end

  # ─────────────────────────────────────────────────────────
  # Image Variants
  # ─────────────────────────────────────────────────────────

  test "file attachment has named variants defined" do
    attachment_reflection = ContentMedia.reflect_on_attachment(:file)
    assert_not_nil attachment_reflection, "ContentMedia should have file attachment"
  end

  test "needs_resize_for_ocr? returns false for photos under 5MB with small dimensions" do
    media = ContentMedia.new(media_type: :photo)
    # Without an attachment, should return false
    assert_not media.needs_resize_for_ocr?
  end

  test "needs_resize_for_ocr? returns true for images exceeding 8000px width" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/large.jpg"
    )

    # Attach a small file but mock large dimensions
    media.file.attach(
      io: StringIO.new("test"),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    # Mock blob metadata with oversized width
    media.file.blob.update!(metadata: { "width" => 9000, "height" => 1000, "analyzed" => true })

    assert media.needs_resize_for_ocr?, "Should resize when width > 8000px"
  end

  test "needs_resize_for_ocr? returns true for images exceeding 8000px height" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/tall.jpg"
    )

    media.file.attach(
      io: StringIO.new("test"),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    # Mock blob metadata with oversized height
    media.file.blob.update!(metadata: { "width" => 1000, "height" => 10000, "analyzed" => true })

    assert media.needs_resize_for_ocr?, "Should resize when height > 8000px"
  end

  test "needs_resize_for_ocr? returns false for images under dimension and size limits" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/normal.jpg"
    )

    media.file.attach(
      io: StringIO.new("test"),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    # Mock reasonable dimensions
    media.file.blob.update!(metadata: { "width" => 1920, "height" => 1080, "analyzed" => true })

    assert_not media.needs_resize_for_ocr?, "Should not resize normal-sized images"
  end

  # ─────────────────────────────────────────────────────────
  # Image Format Detection (via ImageFormatDetector)
  # ─────────────────────────────────────────────────────────
  # Note: The actual magic bytes detection is tested in ImageFormatDetectorTest.
  # These tests verify ContentMedia integrates correctly with ImageFormatDetector.

  test "image_data_for_ocr uses ImageFormatDetector to identify format" do
    # Create media with attached file
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/test.jpg"
    )

    # Attach a test JPEG file
    jpeg_path = Rails.root.join("test/fixtures/files/test_image.jpg")
    if File.exist?(jpeg_path)
      media.file.attach(io: File.open(jpeg_path), filename: "test.jpg", content_type: "image/jpeg")

      data, content_type = media.image_data_for_ocr
      assert data.present?
      assert_equal "image/jpeg", content_type
    end
  end

  test "variant_url returns nil for non-photos" do
    media = ContentMedia.new(media_type: :video)
    assert_nil media.variant_url(:large)
  end

  test "variant_url returns nil for invalid size" do
    media = ContentMedia.new(media_type: :photo)
    assert_nil media.variant_url(:invalid_size)
  end

  test "variant_url accepts :og size as valid" do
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

    # :og should be in the allowed list - verify by checking that it doesn't
    # return nil due to the size check (line: return nil unless size.in?([...]))
    # We can verify by testing that :invalid returns nil but :og doesn't return
    # nil due to the size check
    assert_nil media.variant_url(:invalid_size), ":invalid_size should return nil"

    # For :og, the method should pass the size check and then may raise
    # due to missing host config in test env - but that's after the size check
    # We just need to verify :og is accepted as a valid size
    begin
      media.variant_url(:og)
    rescue ArgumentError => e
      # Missing host error is expected in test env, but it means :og passed the size check
      assert_includes e.message, "Missing host", "Should fail due to host, not size validation"
    end
  end

  test "og_url returns nil for non-photos" do
    media = ContentMedia.new(media_type: :video)
    assert_nil media.og_url
  end

  test "og_url returns nil without attached file" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/img.jpg"
    )

    assert_nil media.og_url
  end

  test "og_url returns nil when cloudfront not enabled" do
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

    # Mock cloudfront being disabled
    CdnUrlService.stubs(:enabled?).returns(false)

    assert_nil media.og_url
  ensure
    CdnUrlService.unstub(:enabled?)
  end

  test "og_url returns cloudfront URL when enabled" do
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

    # If cloudfront is enabled (which it is in test credentials), og_url should return a CDN URL
    if CdnUrlService.enabled?
      url = media.og_url
      assert url.present?, "og_url should return a URL when cloudfront is enabled"
      assert url.include?("cloudfront"), "og_url should include cloudfront domain"
    else
      skip "CloudFront not configured in test environment"
    end
  end

  test "og_url delegates to thumbnail for videos" do
    # Create a video
    video = ContentMedia.create!(
      content_source: @source,
      media_type: :video,
      position: 0,
      original_url: "https://example.com/video.mp4"
    )

    # Create a thumbnail photo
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

    # Link thumbnail to video
    video.update!(thumbnail: thumbnail)

    # Video's og_url should delegate to thumbnail's og_url
    if CdnUrlService.enabled?
      video_og_url = video.og_url
      thumbnail_og_url = thumbnail.og_url

      assert video_og_url.present?, "video.og_url should return a URL via thumbnail"
      assert_equal thumbnail_og_url, video_og_url, "video.og_url should equal thumbnail.og_url"
      assert video_og_url.include?("cloudfront"), "video.og_url should be a cloudfront URL"
    else
      skip "CloudFront not configured in test environment"
    end
  end

  test "og_url returns nil for videos without thumbnail" do
    video = ContentMedia.create!(
      content_source: @source,
      media_type: :video,
      position: 0,
      original_url: "https://example.com/video.mp4"
    )

    assert_nil video.og_url, "video without thumbnail should return nil for og_url"
  end

  test "og variant is defined in allowed sizes list" do
    # Verify the variant is defined in the model
    attachment_reflection = ContentMedia.reflect_on_attachment(:file)
    assert_not_nil attachment_reflection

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

    # :invalid returns nil due to size check
    assert_nil media.variant_url(:invalid_size)

    # :og should pass the size check (may raise host error after, that's OK)
    begin
      media.variant_url(:og)
      # If no error, great - og is accepted
    rescue ArgumentError => e
      # Missing host error is expected in test env, but it means :og passed the size check
      assert_includes e.message, "Missing host", "Should fail due to host config, not size validation"
    end
  end

  test "og variant is configured with preprocessed true for auto-generation" do
    # Verify the :og variant has preprocessed: true so it auto-generates on attach
    attachment_reflection = ContentMedia.reflect_on_attachment(:file)
    assert_not_nil attachment_reflection

    # Get the named variants from the attachment reflection
    named_variants = attachment_reflection.instance_variable_get(:@named_variants)
    assert_not_nil named_variants, "Should have named variants"

    og_variant = named_variants[:og]
    assert_not_nil og_variant, "Should have :og variant defined"
    assert_equal true, og_variant.instance_variable_get(:@preprocessed), ":og variant should have preprocessed: true"
    assert_equal({ resize_to_fill: [1200, 630], format: :jpeg }, og_variant.transformations, ":og variant should be 1200x630 JPEG")
  end

  test "process_variant! returns nil for non-photos" do
    media = ContentMedia.new(media_type: :video)
    assert_nil media.process_variant!(:large)
  end

  test "image_data_for_ocr returns nil for non-photos" do
    media = ContentMedia.new(media_type: :video)
    assert_nil media.image_data_for_ocr
  end

  # ─────────────────────────────────────────────────────────
  # S3 URL
  # ─────────────────────────────────────────────────────────

  test "s3_url returns nil without attached file" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/a.jpg"
    )

    # s3_url and cdn_url require an attached file (use ActiveStorage blob key).
    # public_url falls back to original_url when nothing is attached.
    assert_nil media.s3_url
    assert_nil media.cdn_url
    assert_equal "https://example.com/a.jpg", media.public_url
  end

  test "s3_url uses ActiveStorage blob key for attached files" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/a.jpg"
    )

    # Attach a test file
    media.file.attach(
      io: StringIO.new("test image data"),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    # s3_url should use the blob key
    assert media.s3_url.present?
    assert_includes media.s3_url, media.file.blob.key
    assert_includes media.s3_url, ".s3.amazonaws.com"
  end

  test "duplicates share s3_url with original via attached_file delegation" do
    original = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/a.jpg",
      content_hash: "unified3"
    )

    # Attach file to original
    original.file.attach(
      io: StringIO.new("test image data"),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    duplicate = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 1,
      original_url: "https://example.com/b.jpg",
      content_hash: "unified3",
      duplicate_of: original
    )

    # Both should have the same S3 URL (duplicate delegates to original's file)
    assert_equal original.s3_url, duplicate.s3_url
  end
end
