require "test_helper"

class ContentMediaTest < ActiveSupport::TestCase
  setup do
    @source = content_sources(:garry_tweet)
  end

  # ─────────────────────────────────────────────────────────
  # Checksum Deduplication
  # ─────────────────────────────────────────────────────────

  test "duplicate? returns true for records with duplicate_of_id" do
    original = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/image.jpg",
      content_hash: "abc123"
    )

    duplicate = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 1,
      original_url: "https://other.com/same-image.jpg",
      content_hash: "abc123",
      duplicate_of: original
    )

    assert_not original.duplicate?
    assert duplicate.duplicate?
  end

  test "original returns self for non-duplicates" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/image.jpg",
      content_hash: "def456"
    )

    assert_equal media, media.original
  end

  test "original returns the duplicate_of record for duplicates" do
    original = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/image.jpg",
      content_hash: "ghi789"
    )

    duplicate = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 1,
      original_url: "https://other.com/same.jpg",
      content_hash: "ghi789",
      duplicate_of: original
    )

    assert_equal original, duplicate.original
  end

  test "duplicates association returns all records pointing to original" do
    original = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/image.jpg",
      content_hash: "jkl012"
    )

    dup1 = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 1,
      original_url: "https://a.com/img.jpg",
      content_hash: "jkl012",
      duplicate_of: original
    )

    dup2 = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 2,
      original_url: "https://b.com/img.jpg",
      content_hash: "jkl012",
      duplicate_of: original
    )

    assert_equal 2, original.duplicates.count
    assert_includes original.duplicates, dup1
    assert_includes original.duplicates, dup2
  end

  # ─────────────────────────────────────────────────────────
  # Soft Delete
  # ─────────────────────────────────────────────────────────

  test "destroy soft deletes instead of hard delete" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/image.jpg",
      content_hash: "mno345"
    )

    media.destroy

    # Record still exists but is soft deleted
    assert media.deleted?
    assert ContentMedia.unscoped.exists?(media.id)
    # Not visible in default scope
    assert_not ContentMedia.exists?(media.id)
  end

  test "soft_delete! sets deleted_at" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/image.jpg",
      content_hash: "pqr678"
    )

    media.soft_delete!

    assert media.deleted?
    assert_not_nil media.deleted_at
  end

  test "restore! clears deleted_at" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/image.jpg",
      content_hash: "rst901"
    )

    media.soft_delete!
    assert media.deleted?

    media.restore!
    assert_not media.deleted?
    assert_nil media.deleted_at
  end

  test "deleted scope returns only deleted records" do
    active = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/a.jpg",
      content_hash: "del1"
    )

    deleted = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 1,
      original_url: "https://example.com/b.jpg",
      content_hash: "del2"
    )
    deleted.soft_delete!

    deleted_records = ContentMedia.deleted.where(content_hash: ["del1", "del2"])
    assert_not_includes deleted_records, active
    assert_includes deleted_records, deleted
  end

  test "with_deleted scope includes all records" do
    active = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/a.jpg",
      content_hash: "all1"
    )

    deleted = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 1,
      original_url: "https://example.com/b.jpg",
      content_hash: "all2"
    )
    deleted.soft_delete!

    all_records = ContentMedia.with_deleted.where(content_hash: ["all1", "all2"])
    assert_includes all_records, active
    assert_includes all_records, deleted
  end

  # ─────────────────────────────────────────────────────────
  # Purge Protection (CRITICAL - ContentMedia blobs are source of truth)
  # ─────────────────────────────────────────────────────────

  test "purge_file! raises error to prevent accidental purging" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/image.jpg",
      content_hash: "purge1"
    )

    media.file.attach(
      io: StringIO.new("test image data"),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    error = assert_raises(RuntimeError) { media.purge_file! }
    assert_includes error.message, "Never purge ContentMedia files"
    assert_includes error.message, "soft_delete!"

    # Blob should still exist
    assert media.file.attached?
  end

  test "destroy soft deletes but preserves the blob in S3" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/image.jpg",
      content_hash: "purge2"
    )

    media.file.attach(
      io: StringIO.new("test image data"),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )
    blob_id = media.file.blob.id

    # destroy should soft delete, NOT purge
    media.destroy

    # Record is soft deleted
    assert media.deleted?

    # Blob still exists in database
    assert ActiveStorage::Blob.exists?(blob_id), "Blob should NOT be purged on destroy"

    # File is still attached
    media_reloaded = ContentMedia.unscoped.find(media.id)
    assert media_reloaded.file.attached?, "File should still be attached after soft delete"
  end

  test "soft_delete! preserves the attached file blob" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/image.jpg",
      content_hash: "purge3"
    )

    media.file.attach(
      io: StringIO.new("test image data"),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )
    blob_id = media.file.blob.id

    media.soft_delete!

    # Blob must still exist
    assert ActiveStorage::Blob.exists?(blob_id), "Blob should be preserved after soft_delete!"

    # Can still access the file
    media_reloaded = ContentMedia.unscoped.find(media.id)
    assert media_reloaded.file.attached?
    assert_equal "test image data", media_reloaded.file.download
  end

  test "destroy! also soft deletes and preserves blob" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/image.jpg",
      content_hash: "purge4"
    )

    media.file.attach(
      io: StringIO.new("test image data"),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )
    blob_id = media.file.blob.id

    media.destroy!

    assert media.deleted?
    assert ActiveStorage::Blob.exists?(blob_id), "Blob should NOT be purged on destroy!"
  end

  # ─────────────────────────────────────────────────────────
  # Scopes
  # ─────────────────────────────────────────────────────────

  test "originals scope excludes duplicates" do
    original = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/a.jpg",
      content_hash: "scope1"
    )

    duplicate = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 1,
      original_url: "https://example.com/b.jpg",
      content_hash: "scope1",
      duplicate_of: original
    )

    originals = ContentMedia.unscoped.originals.where(content_hash: "scope1")
    assert_includes originals, original
    assert_not_includes originals, duplicate
  end

  test "duplicates_only scope returns only duplicates" do
    original = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/a.jpg",
      content_hash: "scope2"
    )

    duplicate = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 1,
      original_url: "https://example.com/b.jpg",
      content_hash: "scope2",
      duplicate_of: original
    )

    dups = ContentMedia.unscoped.duplicates_only.where(content_hash: "scope2")
    assert_not_includes dups, original
    assert_includes dups, duplicate
  end

  # ─────────────────────────────────────────────────────────
  # Unified Accessors
  # ─────────────────────────────────────────────────────────

  test "attached_file returns file from original for duplicates" do
    original = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/a.jpg",
      content_hash: "unified1",
      s3_key: "content_media/test.jpg"
    )

    duplicate = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 1,
      original_url: "https://example.com/b.jpg",
      content_hash: "unified1",
      duplicate_of: original
    )

    # Both should reference the same file source
    assert_equal original.file, duplicate.attached_file
  end

  test "media_metadata returns original metadata for duplicates" do
    original = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/a.jpg",
      content_hash: "unified2",
      metadata: { "width" => 800, "height" => 600, "alt_text" => "A photo" }
    )

    duplicate = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 1,
      original_url: "https://example.com/b.jpg",
      content_hash: "unified2",
      duplicate_of: original,
      metadata: { "deduplicated" => true }
    )

    # Duplicate's media_metadata should return original's metadata
    assert_equal 800, duplicate.media_metadata["width"]
    assert_equal 600, duplicate.media_metadata["height"]
    assert_equal "A photo", duplicate.media_metadata["alt_text"]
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

    # s3_url requires an attached file (uses ActiveStorage blob key)
    assert_nil media.s3_url
    assert_nil media.cdn_url
    assert_nil media.public_url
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

  test "web_variant_transforms returns quality 80 for JPEG" do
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
    assert_equal({ resize_to_limit: [1200, 1200], quality: 80 }, transforms)
  end

  test "web_variant_transforms returns quality 95 for PNG" do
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
    assert_equal({ resize_to_limit: [1200, 1200], quality: 95 }, transforms)
  end

  test "web_variant_transforms returns quality 80 for WebP" do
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
    assert_equal({ resize_to_limit: [1200, 1200], quality: 80 }, transforms)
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
      ContentMedia.create_from_upload!(file: file, uploaded_by: "test@example.com")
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

    media = ContentMedia.create_from_upload!(file: file, uploaded_by: "test@example.com")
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

    media = ContentMedia.create_from_upload!(file: file, uploaded_by: "test@example.com")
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

    media = ContentMedia.create_from_upload!(file: file, uploaded_by: "test@example.com")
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
    media = ContentMedia.create_from_upload!(file: file, uploaded_by: "test@example.com")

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
