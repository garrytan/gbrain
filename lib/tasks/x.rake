# frozen_string_literal: true

namespace :x do
  # ============================================================
  # x:ingest - Run the ingestion pipeline (IDEMPOTENT)
  #
  # With no args: uses last_synced_at -> now (hourly cron behavior)
  # With date: ingests from that date to today
  # With date range: ingests that range
  #
  # Idempotent: safe to run multiple times, skips already-processed tweets
  #
  # ENV options:
  #   skip_fetch=true   - Skip X API fetch, use cached XPosts (REQUIRES date range)
  #   sequential=true   - Run ProcessJob.perform_now (verbose logging)
  #
  # Examples:
  #   bin/rails x:ingest                              # Since last sync (cron)
  #   bin/rails "x:ingest[2026-01-01]"               # Jan 1 to today
  #   bin/rails "x:ingest[2026-01-01,2026-01-15]"    # Date range
  #   skip_fetch=true bin/rails "x:ingest[2026-01-01]"
  #   sequential=true bin/rails "x:ingest[2026-01-01]"
  # ============================================================
  desc "Ingest tweets (default: since last sync)"
  task :ingest, [:since_date, :until_date] => :environment do |_task, args|
    # Set up file logging per CLAUDE.md standard
    log_path = Rails.root.join("log/x_ingest.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true

    log = ->(msg) {
      ts = Time.current.strftime("%Y-%m-%d %H:%M:%S")
      line = "[#{ts}] #{msg}"
      puts line
      log_file.puts(line)
    }

    begin
      log.call "=" * 60
      log.call "x:ingest started"
      log.call "Log file: #{log_path}"
      log.call "=" * 60

      account = XAccount.find_by!(username: "garrytan")
      skip_fetch = ENV["skip_fetch"] == "true"
      sequential = ENV["sequential"] == "true"

      # Parse dates with error handling
      begin
        since_date = args[:since_date] ? Date.parse(args[:since_date]) : nil
        until_date = args[:until_date] ? Date.parse(args[:until_date]) : nil
      rescue ArgumentError => e
        log.call "ERROR: Invalid date format. Use YYYY-MM-DD (e.g., 2026-01-15)"
        log.call "  Got: since=#{args[:since_date].inspect}, until=#{args[:until_date].inspect}"
        exit 1
      end

      # skip_fetch REQUIRES a date range (otherwise how do we know what to process?)
      if skip_fetch && since_date.nil?
        log.call "ERROR: skip_fetch=true requires a date range"
        log.call "  Usage: skip_fetch=true bin/rails 'x:ingest[2026-01-01]'"
        exit 1
      end

      if since_date
        log.call "Ingesting @garrytan: #{since_date} -> #{until_date || 'now'}"
      else
        log.call "Ingesting @garrytan: since last sync (#{account.last_synced_at&.strftime('%Y-%m-%d %H:%M') || 'never'})"
      end
      log.call "  skip_fetch: #{skip_fetch}, sequential: #{sequential}"

      XIngestionJob.perform_now(
        account.id,
        since_date: since_date,
        until_date: until_date,
        skip_fetch: skip_fetch,
        sequential: sequential,
        verbose: true
      )

      log.call "Done. Drafts pending: #{Post.where(status: 'pending_review').count}"

    rescue => e
      log.call "FATAL ERROR: #{e.class}: #{e.message}"
      log.call e.backtrace.first(5).join("\n")
      raise
    ensure
      log_file.close
    end
  end

  # ============================================================
  # x:reingest - Re-process existing posts in place (IDEMPOTENT, SAFE)
  #
  # Re-processes posts without deleting anything:
  # - Discovers missing content (threads, quotes, URLs)
  # - Re-crawls articles, re-OCRs images, re-transcribes videos
  # - Regenerates post content with fresh data
  # - Preserves Post IDs and permaslugs (URLs keep working!)
  #
  # Uses the SAME code path as Admin UI reingest button.
  #
  # ENV options:
  #   sequential=true      - Run jobs synchronously (verbose logging)
  #   REINGEST_PUBLISHED=1 - Include published/hidden posts (default: drafts only)
  #
  # Examples:
  #   bin/rails "x:reingest[2026-01-01]"              # Re-process draft posts
  #   bin/rails "x:reingest[2026-01-01,2026-01-15]"   # Date range
  #   sequential=true bin/rails "x:reingest[2026-01-01]"
  #   REINGEST_PUBLISHED=1 bin/rails "x:reingest[2026-01-01]"  # Include published
  # ============================================================
  desc "Re-process existing posts in place (safe, no deletion)"
  task :reingest, [:since_date, :until_date] => :environment do |_task, args|
    # Set up file logging per CLAUDE.md standard
    log_path = Rails.root.join("log/x_reingest.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true

    log = ->(msg) {
      ts = Time.current.strftime("%Y-%m-%d %H:%M:%S")
      line = "[#{ts}] #{msg}"
      puts line
      log_file.puts(line)
    }

    begin
      log.call "=" * 60
      log.call "x:reingest started"
      log.call "Log file: #{log_path}"
      log.call "=" * 60

      # Parse dates with error handling
      begin
        since_date = args[:since_date] ? Date.parse(args[:since_date]) : Date.new(2026, 1, 1)
        until_date = args[:until_date] ? Date.parse(args[:until_date]) : Date.current
      rescue ArgumentError => e
        log.call "ERROR: Invalid date format. Use YYYY-MM-DD (e.g., 2026-01-15)"
        log.call "  Got: since=#{args[:since_date].inspect}, until=#{args[:until_date].inspect}"
        exit 1
      end

      sequential = ENV["sequential"] == "true"
      include_published = ENV["REINGEST_PUBLISHED"] == "1"

      log.call "REINGEST: Re-processing posts #{since_date} -> #{until_date}"
      log.call "  Mode: #{sequential ? 'sequential (verbose)' : 'concurrent (queued)'}"
      log.call "  Include published: #{include_published ? 'yes' : 'no (use REINGEST_PUBLISHED=1 to include)'}"
      log.call "  Safe: No data will be deleted"

      # Self-healing: clean up failed/orphaned PostReingestJob/BulkJob jobs
      orphaned_jobs = SolidQueue::Job
        .left_joins(:ready_execution, :claimed_execution, :scheduled_execution)
        .where(class_name: %w[PostReingestJob BulkJob])
        .where(solid_queue_ready_executions: { id: nil })
        .where(solid_queue_claimed_executions: { id: nil })
        .where(solid_queue_scheduled_executions: { id: nil })
      if orphaned_jobs.exists?
        count = orphaned_jobs.count
        # Delete failed executions first (foreign key), then jobs
        SolidQueue::FailedExecution.where(job_id: orphaned_jobs.pluck(:id)).delete_all
        orphaned_jobs.delete_all
        log.call "  Cleaned up #{count} failed/orphaned jobs"
      end

      # By default: only drafts and rejected (skip published, hidden, archived)
      # With REINGEST_PUBLISHED=1: all posts
      posts = Post.where.not(content_bundle_id: nil)
        .where(created_at: since_date.beginning_of_day..until_date.end_of_day)
        .order(created_at: :desc)

      unless include_published
        posts = posts.where(status: %w[draft rejected])
      end

      post_count = posts.count
      status_label = include_published ? "all" : "draft/rejected"

      if post_count == 0
        log.call "No #{status_label} posts to reingest in date range"
        next
      end

      log.call "Found #{post_count} #{status_label} posts to reingest"

      start_time = Time.current

      if sequential
        posts.find_each.with_index do |post, i|
          elapsed = Time.current - start_time
          avg_per_post = i > 0 ? elapsed / i : 0
          remaining = (post_count - i) * avg_per_post
          eta = remaining > 0 ? "ETA: #{(remaining / 60).to_i}m #{(remaining % 60).to_i}s" : ""
          pct = ((i + 1).to_f / post_count * 100).round(1)

          log.call "[#{i + 1}/#{post_count}] (#{pct}%) #{eta}"
          log.call "  [Post:#{post.id}] #{post.title&.truncate(50) || 'Untitled'}"
          begin
            PostReingestJob.perform_now(post.id)
            log.call "  Done"
          rescue => e
            log.call "  ERROR: #{e.class}: #{e.message}"
            log.call "    #{e.backtrace.first(3).join("\n    ")}"
          end
        end
      else
        queued = 0
        skipped = 0
        recovered = 0
        stuck_threshold = 16.minutes.ago  # OVERALL_TIMEOUT (15m) + 1m buffer

        posts.find_each do |post|
          # Check if already queued AND runnable (has ready or claimed execution)
          # This ignores failed/orphaned jobs that are stuck in the jobs table
          # Check both BulkJob (wrapping PostReingestJob) and direct PostReingestJob
          # BulkJob uses limits_concurrency → jobs land in blocked_execution, not ready
          already_queued = SolidQueue::Job
            .left_joins(:ready_execution, :claimed_execution, :blocked_execution)
            .where(class_name: %w[PostReingestJob BulkJob])
            .where("arguments LIKE ?", "%,#{post.id}]%")
            .where("solid_queue_ready_executions.id IS NOT NULL OR solid_queue_claimed_executions.id IS NOT NULL OR solid_queue_blocked_executions.id IS NOT NULL")
            .exists?

          # Check if actively reingesting (not stuck)
          actively_running = post.generation_status&.start_with?("step_") ||
                            (post.generation_status == "reingesting" && post.updated_at >= stuck_threshold)

          if already_queued
            log.call "  Skipped [Post:#{post.id}] - already queued"
            skipped += 1
          elsif actively_running
            log.call "  Skipped [Post:#{post.id}] - actively reingesting (#{post.generation_status})"
            skipped += 1
          else
            BulkJob.perform_later("PostReingestJob", post.id)
            log.call "  Queued [Post:#{post.id}] #{post.title&.truncate(50) || 'Untitled'} (via BulkJob)"
            queued += 1
          end
        end
        log.call ""
        log.call "Queued #{queued}, recovered #{recovered} stuck, skipped #{skipped}"
        log.call "Monitor with: rake queue:doing"
      end

      log.call ""
      log.call "Done. Drafts pending: #{Post.where(status: 'pending_review').count}"

    rescue => e
      log.call "FATAL ERROR: #{e.class}: #{e.message}"
      log.call e.backtrace.first(5).join("\n")
      raise
    ensure
      log_file.close
    end
  end

  # ============================================================
  # Utility tasks (keep these)
  # ============================================================

  desc "Show XPost statistics"
  task stats: :environment do
    puts "XPosts: #{XPost.count} total"
    puts "  Worthy: #{XPost.worthy.count}"
    puts "  Unclear: #{XPost.unclear.count}"
    puts "  Not worthy: #{XPost.not_worthy.count}"
    puts "  With bundles: #{XPost.where.not(content_bundle_id: nil).count}"
    puts "  With posts: #{XPost.where.not(post_id: nil).count}"
    puts ""
    puts "Draft posts pending: #{Post.where(status: 'pending_review').count}"
  end

  desc "Test X API connection"
  task test: :environment do
    user = XApiService.new.lookup_user("garrytan")
    puts "API works: #{user['name']} (@#{user['username']})"
  end

  # ============================================================
  # x:backfill_tweet_cards - Run ALL tweet card backfills at once
  #
  # Runs in order:
  #   1. x:backfill_entities   (entities.urls + mentions + author metadata)
  #   2. avatars:backfill_tweet_authors (download new avatars to S3/CDN)
  #   3. Propagate known CDN avatar URLs to all sources with same username
  #
  # Usage:
  #   bin/rails x:backfill_tweet_cards
  # ============================================================
  desc "Run all tweet card backfills (entities + avatars + propagate)"
  task backfill_tweet_cards: :environment do
    puts "=" * 60
    puts "▶ TWEET CARD BACKFILL (all-in-one)"
    puts "=" * 60
    puts ""

    start = Time.current

    puts "━━━ Step 1/3: Backfill entities + author metadata ━━━"
    Rake::Task["x:backfill_entities"].invoke

    puts ""
    puts "━━━ Step 2/3: Download new avatars to S3/CDN ━━━"
    Rake::Task["avatars:backfill_tweet_authors"].invoke

    puts ""
    puts "━━━ Step 3/3: Propagate CDN avatar URLs by username ━━━"
    # Most old tweets lack author_profile_image_url in XPost raw data,
    # but we already have the CDN avatar from at least one source per author.
    # Copy it to all other sources with the same username.
    known_avatars = ContentSource.where(source_type: "tweet")
      .where("metadata->>'author_avatar_cdn_url' IS NOT NULL")
      .where("metadata->>'author_avatar_cdn_url' != ''")
      .where("metadata->>'author_username' IS NOT NULL")
      .select("DISTINCT ON (metadata->>'author_username') metadata->>'author_username' AS username, metadata->>'author_avatar_cdn_url' AS cdn_url")

    propagated = 0
    known_avatars.each do |row|
      missing = ContentSource.where(source_type: "tweet")
        .where("metadata->>'author_username' = ?", row.username)
        .where("metadata->>'author_avatar_cdn_url' IS NULL OR metadata->>'author_avatar_cdn_url' = ''")

      count = missing.count
      next if count == 0

      missing.update_all(
        Arel.sql("metadata = metadata || jsonb_build_object('author_avatar_cdn_url', #{ActiveRecord::Base.connection.quote(row.cdn_url)})")
      )
      propagated += count
      puts "  @#{row.username}: #{count} sources"
    end
    puts "  Propagated: #{propagated} total"

    puts ""
    puts "━━━ Clearing page caches ━━━"
    Post.clear_all_page_caches
    puts "  Done — cached pages will re-render with updated tweet cards"

    duration = (Time.current - start).round(1)
    puts ""
    puts "=" * 60
    puts "✓ ALL TWEET CARD BACKFILLS COMPLETE (#{duration}s)"
    puts "=" * 60
  end

  # ============================================================
  # x:backfill_entities - Copy entities.urls + entities.mentions
  # from XPost.raw_api_response into ContentSource.metadata
  #
  # Required for URL expansion and @mention linkification in
  # tweet embed cards. Idempotent — skips sources that already
  # have entities_urls populated.
  #
  # Usage:
  #   bin/rails x:backfill_entities
  # ============================================================
  desc "Backfill entities.urls + entities.mentions from XPost into ContentSource metadata"
  task backfill_entities: :environment do
    log_path = Rails.root.join("log/x_backfill_entities.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true
    log = ->(msg) {
      line = "[#{Time.current.strftime('%H:%M:%S.%L')}] #{msg}"
      puts line
      log_file.puts(line)
    }

    begin
      task_start = Time.current
      log.call "═" * 60
      log.call "▶ BACKFILL TWEET ENTITIES"
      log.call "  Log file: #{log_path}"
      log.call "═" * 60

      sources = ContentSource.where(source_type: "tweet")
        .where("metadata->>'tweet_id' IS NOT NULL")
        .where("metadata->>'entities_urls' IS NULL OR metadata->>'author_profile_image_url' IS NULL")
      total = sources.count
      log.call "  #{total} tweet sources missing entities or author metadata"

      if total == 0
        log.call "  Nothing to do."
        next
      end

      log.call ""
      log.call "▶ Copying entities from XPost.raw_api_response"
      log.call "─" * 60

      processed = 0
      updated = 0
      no_xpost = 0
      failed = 0

      sources.find_each do |cs|
        processed += 1
        tweet_id = cs.metadata["tweet_id"]

        begin
          xpost = XPost.find_by(tweet_id: tweet_id)
          unless xpost&.raw_api_response
            no_xpost += 1
            status = "- no XPost"
          else
            raw = xpost.raw_api_response
            # Only backfill entities if not already set (avoid overwriting valid data with nil)
            entity_fields = {}
            if cs.metadata["entities_urls"].nil?
              entity_fields["entities_urls"] = raw.dig("note_tweet", "entities", "urls") || raw.dig("entities", "urls")
              entity_fields["entities_mentions"] = raw.dig("note_tweet", "entities", "mentions") || raw.dig("entities", "mentions")
            end

            # Also backfill author metadata needed for avatar + verified badge + engagement
            author_fields = {}
            if raw.dig("author", "profile_image_url").present? && cs.metadata["author_profile_image_url"].blank?
              author_fields["author_profile_image_url"] = raw.dig("author", "profile_image_url")
            end
            if raw.dig("author", "verified") && cs.metadata["author_verified"].nil?
              author_fields["author_verified"] = raw.dig("author", "verified")
            end
            if raw.dig("author", "name").present? && cs.metadata["author_name"].blank?
              author_fields["author_name"] = raw.dig("author", "name")
            end
            if raw["public_metrics"].present? && cs.metadata["public_metrics"].blank?
              author_fields["public_metrics"] = raw["public_metrics"]
            end

            cs.update!(metadata: cs.metadata.merge(entity_fields).merge(author_fields))
            updated += 1
            status = "✓ updated"
          end
        rescue => e
          failed += 1
          status = "✗ #{e.class}: #{e.message}"
          log.call "    #{e.backtrace.first(3).join("\n    ")}"
        end

        if processed <= 10 || processed % 100 == 0 || processed == total
          elapsed = Time.current - task_start
          rate = processed > 0 ? (elapsed / processed) : 0
          remaining = (total - processed) * rate
          eta = remaining > 1 ? " ETA: #{(remaining / 60).to_i}m #{(remaining % 60).to_i}s" : ""
          pct = ((processed.to_f / total) * 100).round(1)
          log.call "  → [#{processed}/#{total}] (#{pct}%)#{eta} tweet:#{tweet_id} #{status}"
        end
      end

      duration = (Time.current - task_start).round(1)
      log.call ""
      log.call "═" * 60
      log.call "✓ BACKFILL ENTITIES COMPLETE (#{duration}s)"
      log.call "  Processed: #{processed}, Updated: #{updated}, No XPost: #{no_xpost}, Failed: #{failed}"
      log.call "═" * 60
    rescue => e
      log.call "✗ FATAL: #{e.class}: #{e.message}"
      log.call e.backtrace.first(5).join("\n")
      raise
    ensure
      log_file.close
    end
  end
end
