require "test_helper"
require_relative "../../lib/backup_cache"

class BackupCacheTest < ActiveSupport::TestCase
  setup do
    @original_cache_dir = BackupCache::CACHE_DIR
    @tmp_cache_dir = Dir.mktmpdir("backup_cache_test")
    @tmp_local_dir = Dir.mktmpdir("backup_local_test")

    # Override CACHE_DIR for testing
    BackupCache.send(:remove_const, :CACHE_DIR) if BackupCache.const_defined?(:CACHE_DIR)
    BackupCache.const_set(:CACHE_DIR, @tmp_cache_dir)

    @filename = "2026-02-21-abc12.sql"
    @s3_key = "db_backups/prod/#{@filename}"
    @bucket = "test-bucket"
    @fake_content = "fake pg_dump content for testing"
  end

  teardown do
    # Restore original CACHE_DIR
    BackupCache.send(:remove_const, :CACHE_DIR) if BackupCache.const_defined?(:CACHE_DIR)
    BackupCache.const_set(:CACHE_DIR, @original_cache_dir)

    FileUtils.rm_rf(@tmp_cache_dir)
    FileUtils.rm_rf(@tmp_local_dir)
  end

  test "cache miss downloads from S3 and caches the file" do
    s3_client = mock("s3_client")
    s3_client.expects(:get_object).with(bucket: @bucket, key: @s3_key).yields(@fake_content)

    local_path = BackupCache.fetch(
      s3_client: s3_client,
      bucket: @bucket,
      s3_key: @s3_key,
      filename: @filename,
      local_dir: @tmp_local_dir
    )

    # File should exist in cache
    cached_path = File.join(@tmp_cache_dir, @filename)
    assert File.exist?(cached_path), "File should be cached"
    assert_equal @fake_content, File.read(cached_path)

    # File should exist at local path
    assert File.exist?(local_path), "File should exist at local path"
    assert_equal @fake_content, File.read(local_path)
    assert_equal File.join(@tmp_local_dir, @filename), local_path
  end

  test "cache hit skips S3 download" do
    # Pre-populate cache
    cached_path = File.join(@tmp_cache_dir, @filename)
    File.write(cached_path, @fake_content)

    s3_client = mock("s3_client")
    s3_client.expects(:get_object).never

    local_path = BackupCache.fetch(
      s3_client: s3_client,
      bucket: @bucket,
      s3_key: @s3_key,
      filename: @filename,
      local_dir: @tmp_local_dir
    )

    assert File.exist?(local_path), "File should exist at local path"
    assert_equal @fake_content, File.read(local_path)
  end

  test "partial download file is cleaned up and not treated as cache hit" do
    # Simulate interrupted download
    downloading_path = File.join(@tmp_cache_dir, "#{@filename}.downloading")
    File.write(downloading_path, "partial content")

    s3_client = mock("s3_client")
    s3_client.expects(:get_object).with(bucket: @bucket, key: @s3_key).yields(@fake_content)

    BackupCache.fetch(
      s3_client: s3_client,
      bucket: @bucket,
      s3_key: @s3_key,
      filename: @filename,
      local_dir: @tmp_local_dir
    )

    # .downloading file should be gone
    assert_not File.exist?(downloading_path), ".downloading file should be cleaned up"

    # Real cached file should exist with correct content
    cached_path = File.join(@tmp_cache_dir, @filename)
    assert_equal @fake_content, File.read(cached_path)
  end

  test "overwrites pre-existing local file from prior run" do
    # Pre-populate cache
    cached_path = File.join(@tmp_cache_dir, @filename)
    File.write(cached_path, @fake_content)

    # Simulate a leftover file at local_path from a previous run
    local_path = File.join(@tmp_local_dir, @filename)
    File.write(local_path, "stale content from prior run")

    s3_client = mock("s3_client")
    s3_client.expects(:get_object).never

    result = BackupCache.fetch(
      s3_client: s3_client,
      bucket: @bucket,
      s3_key: @s3_key,
      filename: @filename,
      local_dir: @tmp_local_dir
    )

    assert File.exist?(result), "File should exist at local path"
    assert_equal @fake_content, File.read(result)
  end

  test "falls back to copy when hardlink fails with EXDEV" do
    # Pre-populate cache
    cached_path = File.join(@tmp_cache_dir, @filename)
    File.write(cached_path, @fake_content)

    s3_client = mock("s3_client")

    # Make FileUtils.ln raise EXDEV to simulate cross-filesystem
    FileUtils.stubs(:ln).raises(Errno::EXDEV)

    local_path = BackupCache.fetch(
      s3_client: s3_client,
      bucket: @bucket,
      s3_key: @s3_key,
      filename: @filename,
      local_dir: @tmp_local_dir
    )

    assert File.exist?(local_path), "File should exist via copy fallback"
    assert_equal @fake_content, File.read(local_path)
  end

  test "creates cache directory if it does not exist" do
    FileUtils.rm_rf(@tmp_cache_dir)
    assert_not Dir.exist?(@tmp_cache_dir)

    s3_client = mock("s3_client")
    s3_client.expects(:get_object).with(bucket: @bucket, key: @s3_key).yields(@fake_content)

    BackupCache.fetch(
      s3_client: s3_client,
      bucket: @bucket,
      s3_key: @s3_key,
      filename: @filename,
      local_dir: @tmp_local_dir
    )

    assert Dir.exist?(@tmp_cache_dir), "Cache directory should be auto-created"
  end

  test "list returns cached files with metadata" do
    # Create some cached files
    File.write(File.join(@tmp_cache_dir, "2026-02-20-xyz99.sql"), "a" * 1000)
    File.write(File.join(@tmp_cache_dir, "2026-02-21-abc12.sql"), "b" * 2000)

    entries = BackupCache.list
    assert_equal 2, entries.size

    # Most recent first
    assert_equal "2026-02-21-abc12.sql", entries.first[:filename]
    assert_equal 2000, entries.first[:size_bytes]
    assert_kind_of Time, entries.first[:cached_at]
  end

  test "list returns empty array when cache dir does not exist" do
    FileUtils.rm_rf(@tmp_cache_dir)
    assert_equal [], BackupCache.list
  end

  test "clear deletes all cached files and returns bytes freed" do
    File.write(File.join(@tmp_cache_dir, "file1.sql"), "a" * 1000)
    File.write(File.join(@tmp_cache_dir, "file2.sql"), "b" * 2000)

    freed = BackupCache.clear
    assert_equal 3000, freed
    assert_equal [], Dir.glob(File.join(@tmp_cache_dir, "*"))
  end

  test "clear returns 0 when cache dir does not exist" do
    FileUtils.rm_rf(@tmp_cache_dir)
    assert_equal 0, BackupCache.clear
  end
end
