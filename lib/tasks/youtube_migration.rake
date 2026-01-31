# YouTube data migration tasks
# Migrate existing ContentMedia.youtube to ContentSource.youtube_video
#
# Run migration:
#   rake youtube:migration_stats   # Check what needs migration
#   rake youtube:migrate_to_content_source   # Run migration
#   rake youtube:verify_migration   # Verify migration complete

namespace :youtube do
  desc "Stats on YouTube data needing migration"
  task migration_stats: :environment do
    media_count = ContentMedia.youtube.count
    source_count = ContentSource.youtube_videos.count

    puts "=" * 60
    puts "YouTube Migration Stats"
    puts "=" * 60
    puts "YouTube ContentMedia (old): #{media_count}"
    puts "YouTube ContentSource (new): #{source_count}"
    puts "-" * 60

    if media_count == 0
      puts "No ContentMedia.youtube records to migrate."
    else
      # Count how many are already migrated
      already_migrated = 0
      needs_migration = 0

      ContentMedia.youtube.find_each do |media|
        video_id = media.source_id
        if ContentSource.youtube_videos.exists?(["metadata->>'video_id' = ?", video_id])
          already_migrated += 1
        else
          needs_migration += 1
        end
      end

      puts "Already have ContentSource: #{already_migrated}"
      puts "Need migration: #{needs_migration}"
    end
    puts "=" * 60
  end

  desc "Migrate YouTube ContentMedia to ContentSource"
  task migrate_to_content_source: :environment do
    log_file = Rails.root.join("log", "youtube_migration.log")
    puts "Logging to: #{log_file}"

    File.open(log_file, "w") do |log|
      log.sync = true

      log_and_puts = ->(msg) {
        timestamp = Time.current.strftime("%H:%M:%S")
        line = "[#{timestamp}] #{msg}"
        puts line
        log.puts line
      }

      log_and_puts.call("=" * 60)
      log_and_puts.call("YouTube Migration: ContentMedia -> ContentSource")
      log_and_puts.call("=" * 60)

      total = ContentMedia.youtube.count
      migrated = 0
      skipped = 0
      errors = 0

      ContentMedia.youtube.find_each.with_index do |media, idx|
        video_id = media.source_id

        begin
          # Skip if ContentSource already exists
          if ContentSource.youtube_videos.exists?(["metadata->>'video_id' = ?", video_id])
            skipped += 1
            log_and_puts.call("[#{idx + 1}/#{total}] SKIP video_id=#{video_id} (already exists)")
            next
          end

          # Determine canonical URL
          canonical_url = YoutubeUrlDetector.normalize_url(media.original_url) ||
                         "https://www.youtube.com/watch?v=#{video_id}"

          # Check if URL already exists (different video_id lookup)
          existing = ContentSource.find_by(source_url: canonical_url)
          if existing
            skipped += 1
            log_and_puts.call("[#{idx + 1}/#{total}] SKIP video_id=#{video_id} (URL exists as CS##{existing.id})")
            next
          end

          # Create ContentSource
          youtube_source = ContentSource.create!(
            source_url: canonical_url,
            source_type: :youtube_video,
            title: media.metadata&.dig("video_title") || "YouTube Video",
            raw_content: media.extracted_text,  # transcript
            crawl_status: media.extracted_text.present? ? :crawl_complete : :crawl_pending,
            last_fetched_at: media.ocr_completed_at,
            word_count: media.extracted_text&.split(/\s+/)&.count,
            metadata: {
              "video_id" => video_id,
              "channel" => media.metadata&.dig("video_channel"),
              "duration_seconds" => media.metadata&.dig("video_duration_seconds"),
              "transcript_source" => media.metadata&.dig("transcript_source"),
              "thumbnail_url" => YoutubeUrlDetector.thumbnail_url(video_id),
              "migrated_from_content_media_id" => media.id
            }
          )

          # Create TweetLink from original tweet to YouTube
          if media.content_source&.tweet?
            TweetLink.find_or_create_by!(
              tweet: media.content_source,
              linked_content: youtube_source
            ) do |link|
              link.sentiment = :neutral
            end
          end

          migrated += 1
          log_and_puts.call("[#{idx + 1}/#{total}] MIGRATED video_id=#{video_id} -> CS##{youtube_source.id}")

        rescue => e
          errors += 1
          log_and_puts.call("[#{idx + 1}/#{total}] ERROR video_id=#{video_id}: #{e.message}")
          log.puts "  Backtrace: #{e.backtrace.first(3).join("\n  ")}"
        end
      end

      log_and_puts.call("-" * 60)
      log_and_puts.call("Migration complete!")
      log_and_puts.call("  Migrated: #{migrated}")
      log_and_puts.call("  Skipped (already exist): #{skipped}")
      log_and_puts.call("  Errors: #{errors}")
      log_and_puts.call("=" * 60)
    end
  end

  desc "Verify YouTube migration (all ContentMedia have corresponding ContentSource)"
  task verify_migration: :environment do
    puts "=" * 60
    puts "Verifying YouTube Migration"
    puts "=" * 60

    missing = []
    ContentMedia.youtube.find_each do |media|
      video_id = media.source_id
      unless ContentSource.youtube_videos.exists?(["metadata->>'video_id' = ?", video_id])
        missing << { media_id: media.id, video_id: video_id }
      end
    end

    if missing.empty?
      puts "SUCCESS: All #{ContentMedia.youtube.count} ContentMedia.youtube have corresponding ContentSource"
    else
      puts "INCOMPLETE: #{missing.count} ContentMedia.youtube without ContentSource:"
      missing.first(10).each do |m|
        puts "  - ContentMedia##{m[:media_id]} video_id=#{m[:video_id]}"
      end
      if missing.count > 10
        puts "  ... and #{missing.count - 10} more"
      end
    end

    puts "-" * 60
    puts "Summary:"
    puts "  ContentMedia.youtube: #{ContentMedia.youtube.count}"
    puts "  ContentSource.youtube_video: #{ContentSource.youtube_videos.count}"
    puts "  Missing migration: #{missing.count}"
    puts "=" * 60
  end
end
