# frozen_string_literal: true

require "fileutils"

# Local cache for S3 database backups, shared across all worktrees.
#
# Flow:
#   fetch(s3_client:, bucket:, s3_key:, filename:, local_dir:, subdir: nil)
#     │
#     ├─ cache_dir/{subdir}/{filename} exists?
#     │   ├─ YES → skip S3 download
#     │   └─ NO  → download to {filename}.downloading → atomic rename
#     │
#     └─ hardlink (or copy) cached file → local_dir/{filename}
#         returns local_dir/{filename}
#
module BackupCache
  CACHE_DIR = File.expand_path("~/.garryslist_cache/prod_db_cache")

  class << self
    def cache_dir
      CACHE_DIR
    end

    # Downloads a backup from S3 (or uses cached copy) and places it in local_dir.
    # Returns the local file path ready for pg_restore.
    # Use subdir: "lite" for lite backups (cached separately from full backups).
    #
    # Options:
    #   max_download_seconds: if estimated download time exceeds this, fall back to
    #                         the most recent cached backup instead. nil = no limit.
    def fetch(s3_client:, bucket:, s3_key:, filename:, local_dir:, subdir: nil, max_download_seconds: nil)
      target_cache_dir = subdir ? File.join(cache_dir, subdir) : cache_dir
      FileUtils.mkdir_p(target_cache_dir)
      cached_path = File.join(target_cache_dir, filename)
      downloading_path = "#{cached_path}.downloading"
      local_path = File.join(local_dir.to_s, filename)

      # Clean up any interrupted previous download
      File.delete(downloading_path) if File.exist?(downloading_path)

      if File.exist?(cached_path)
        cached_size_mb = (File.size(cached_path) / 1024.0 / 1024.0).round(2)
        puts "[#{timestamp}] Using cached copy: #{cached_path} (#{cached_size_mb} MB)"
      else
        # Check if download would be too slow — fall back to newest cached file
        if max_download_seconds
          fallback = try_fallback_to_cache(s3_client, bucket, s3_key, target_cache_dir, max_download_seconds)
          if fallback
            cached_path = fallback
            filename = File.basename(fallback)
            local_path = File.join(local_dir.to_s, filename)
          end
        end

        # Download if we didn't fall back
        unless File.exist?(cached_path)
          puts "[#{timestamp}] Downloading #{filename} to cache..."
          File.open(downloading_path, "wb") do |file|
            s3_client.get_object(bucket: bucket, key: s3_key) do |chunk|
              file.write(chunk)
            end
          end
          File.rename(downloading_path, cached_path)

          cached_size_mb = (File.size(cached_path) / 1024.0 / 1024.0).round(2)
          puts "[#{timestamp}] Downloaded and cached: #{cached_size_mb} MB"
        end
      end

      # Hardlink to local workspace tmp/ (instant, zero-copy on same filesystem).
      # Falls back to regular copy if on a different filesystem.
      FileUtils.mkdir_p(local_dir)
      File.delete(local_path) if File.exist?(local_path)
      begin
        FileUtils.ln(cached_path, local_path)
      rescue Errno::EXDEV
        FileUtils.cp(cached_path, local_path)
      end

      local_path
    end

    # Lists all cached backup files with sizes.
    # Returns array of { filename:, size_bytes:, cached_at: }
    def list(subdir: nil)
      target_dir = subdir ? File.join(cache_dir, subdir) : cache_dir
      return [] unless Dir.exist?(target_dir)

      Dir.glob(File.join(target_dir, "*.sql")).sort_by { |f| File.mtime(f) }.reverse.map do |path|
        {
          filename: File.basename(path),
          size_bytes: File.size(path),
          cached_at: File.mtime(path)
        }
      end
    end

    # Deletes all cached backup files. Returns total bytes freed.
    def clear
      return 0 unless Dir.exist?(cache_dir)

      total = 0
      Dir.glob(File.join(cache_dir, "**", "*")).each do |path|
        next unless File.file?(path)
        total += File.size(path)
        File.delete(path)
      end
      total
    end

    private

    # Estimates download time by fetching a small range and measuring throughput.
    # If estimated time > max_seconds, returns the path of the newest cached file.
    # Returns nil if no fallback is needed or no cached files exist.
    def try_fallback_to_cache(s3_client, bucket, s3_key, target_cache_dir, max_seconds)
      cached_files = Dir.glob(File.join(target_cache_dir, "*.sql")).sort_by { |f| File.mtime(f) }
      return nil if cached_files.empty?

      begin
        head = s3_client.head_object(bucket: bucket, key: s3_key)
        total_bytes = head.content_length

        # Download a 1MB probe to measure speed
        probe_bytes = 1_048_576
        probe_start = Process.clock_gettime(Process::CLOCK_MONOTONIC)
        s3_client.get_object(bucket: bucket, key: s3_key, range: "bytes=0-#{probe_bytes - 1}")
        probe_elapsed = Process.clock_gettime(Process::CLOCK_MONOTONIC) - probe_start

        bytes_per_sec = probe_bytes / probe_elapsed
        estimated_seconds = total_bytes / bytes_per_sec

        if estimated_seconds > max_seconds
          newest = cached_files.last
          newest_age_hours = ((Time.now - File.mtime(newest)) / 3600.0).round(1)
          newest_size_mb = (File.size(newest) / 1024.0 / 1024.0).round(2)
          puts "[#{timestamp}] Download would take ~#{estimated_seconds.round(0)}s (#{(total_bytes / 1024.0 / 1024.0).round(0)} MB at #{(bytes_per_sec / 1024.0 / 1024.0).round(1)} MB/s)"
          puts "[#{timestamp}] Using cached backup instead: #{File.basename(newest)} (#{newest_size_mb} MB, #{newest_age_hours}h old)"
          return newest
        else
          puts "[#{timestamp}] Download estimated at #{estimated_seconds.round(0)}s — proceeding"
        end
      rescue => e
        puts "[#{timestamp}] Speed check failed (#{e.class}), downloading normally"
      end

      nil
    end

    def timestamp
      Time.now.strftime("%H:%M:%S")
    end
  end
end
