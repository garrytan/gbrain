require "test_helper"

class ContentMediaCoreTest < ActiveSupport::TestCase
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
end
