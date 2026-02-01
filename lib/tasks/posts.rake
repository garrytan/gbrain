namespace :posts do
  desc "Generate posts for post-worthy bundles that don't have one yet"
  task generate: :environment do
    include GracefulShutdown
    def kill_file_name; "post_gen"; end

    log = ->(msg) { puts "[#{Time.current.strftime('%Y-%m-%d %H:%M:%S')}] [PostGen] #{msg}"; $stdout.flush }

    # Find bundles without posts
    bundles_with_posts = Post.where.not(content_bundle_id: nil).pluck(:content_bundle_id)
    bundles = ContentBundle.where(post_worthy: true).where.not(id: bundles_with_posts).order(published_at: :desc)
    total = bundles.count
    start_time = Time.current

    log.call "Found #{total} post-worthy bundles without posts"
    log.call kill_file_instructions

    bundles.each_with_index do |bundle, idx|
      if should_stop?
        log.call "Graceful shutdown at #{idx}/#{total}"
        break
      end

      elapsed = Time.current - start_time
      rate = idx > 0 ? elapsed / idx : 0
      eta = rate > 0 ? ((total - idx) * rate).to_i : 0
      eta_str = "#{eta / 60}m #{eta % 60}s"
      pct = (idx.to_f / total * 100).round(1)

      begin
        post = PostGenerationService.new(bundle).generate!
        log.call "[#{idx + 1}/#{total}] (#{pct}%) ETA: #{eta_str} - #{post.title.truncate(50)}"
      rescue => e
        log.call "[#{idx + 1}/#{total}] ERROR: #{e.class}: #{e.message}"
        log.call "    #{e.backtrace.first(20).join("\n    ")}"
      end
    end

    cleanup_kill_file
    log.call "Done. Total posts: #{Post.count}"
  end

  desc "Evaluate and generate posts for @garrytan bundles from Jan 1, 2026+"
  task backfill: :environment do
    include GracefulShutdown

    def kill_file_name; "post_backfill"; end

    cutoff = Date.new(2026, 1, 1)

    bundles = ContentBundle
      .joins(:root_content_source)
      .where("content_sources.metadata->>'author_username' = ?", "garrytan")
      .where("content_sources.published_at >= ?", cutoff)
      .where(post_worthy: nil) # Not yet evaluated

    total = bundles.count
    start_time = Time.current
    worthy_count = 0
    not_worthy_count = 0

    log = ->(msg) { puts "[#{Time.current.strftime('%Y-%m-%d %H:%M:%S')}] [PostBackfill] #{msg}"; $stdout.flush }

    log.call "Found #{total} bundles to evaluate (Jan 2026+)"
    log.call kill_file_instructions

    bundles.find_each.with_index do |bundle, idx|
      if should_stop?
        log.call "Graceful shutdown at #{idx}/#{total}"
        break
      end

      elapsed = Time.current - start_time
      rate = idx > 0 ? elapsed / idx : 0
      eta = rate > 0 ? ((total - idx) * rate).to_i : 0
      eta_str = "#{eta / 60}m #{eta % 60}s"
      pct = (idx.to_f / total * 100).round(1)

      # Evaluate worthiness
      begin
        is_worthy = PostWorthinessEvaluator.new(bundle).evaluate!
        if is_worthy
          worthy_count += 1
          # Generate post for worthy bundles
          PostGenerationService.new(bundle).generate!
          log.call "[#{idx + 1}/#{total}] (#{pct}%) ETA: #{eta_str} - Bundle #{bundle.id} WORTHY - post generated"
        else
          not_worthy_count += 1
          log.call "[#{idx + 1}/#{total}] (#{pct}%) ETA: #{eta_str} - Bundle #{bundle.id} not worthy"
        end
      rescue => e
        log.call "[#{idx + 1}/#{total}] ERROR: #{e.message}"
      end

      sleep 0.5 # Rate limit
    end

    cleanup_kill_file
    log.call "Done. Worthy: #{worthy_count}, Not worthy: #{not_worthy_count}"
  end

  desc "Delete and regenerate all generated posts"
  task regenerate_all: :environment do
    include GracefulShutdown
    def kill_file_name; "post_regen"; end

    log = ->(msg) { puts "[#{Time.current.strftime('%Y-%m-%d %H:%M:%S')}] [PostRegen] #{msg}"; $stdout.flush }

    # Get posts that were generated from bundles
    posts = Post.where.not(content_bundle_id: nil).where(generation_status: [:generated, :failed])
    total = posts.count

    log.call "Found #{total} generated posts to regenerate"
    log.call kill_file_instructions
    log.call ""
    log.call "WARNING: This will delete and regenerate all AI-generated posts."
    log.call "Press Ctrl+C within 5 seconds to cancel..."
    sleep 5

    start_time = Time.current
    success = 0
    failed = 0

    posts.find_each.with_index do |post, idx|
      if should_stop?
        log.call "Graceful shutdown at #{idx}/#{total}"
        break
      end

      elapsed = Time.current - start_time
      rate = idx > 0 ? elapsed / idx : 0
      eta = rate > 0 ? ((total - idx) * rate).to_i : 0
      eta_str = "#{eta / 60}m #{eta % 60}s"
      pct = (idx.to_f / total * 100).round(1)

      begin
        bundle = post.content_bundle
        old_title = post.title

        # Delete the old post
        post.destroy!

        # Generate a new post
        new_post = PostGenerationService.new(bundle).generate!
        success += 1
        log.call "[#{idx + 1}/#{total}] (#{pct}%) ETA: #{eta_str} - #{new_post.title.truncate(50)}"
      rescue => e
        failed += 1
        log.call "[#{idx + 1}/#{total}] ERROR: #{e.class}: #{e.message}"
        log.call "    #{e.backtrace.first(20).join("\n    ")}"
      end
    end

    cleanup_kill_file
    log.call ""
    log.call "Done. Success: #{success}, Failed: #{failed}"
  end

  desc "Pre-process featured image variants (hero, card, thumb)"
  task :process_variants, [:size] => :environment do |_, args|
    size = (args[:size] || "hero").to_sym
    unless size.in?([:hero, :card, :thumb])
      puts "Invalid size. Use: hero, card, or thumb"
      exit 1
    end

    # Setup logging - tee stdout to log file
    log_path = Rails.root.join("log", "posts_process_variants.log")
    file = File.open(log_path, "w")
    file.sync = true

    original_stdout = $stdout
    $stdout = Class.new do
      def initialize(file, original)
        @file = file
        @original = original
      end
      def write(str)
        @file.write(str)
        @original.write(str)
      end
      def flush
        @file.flush
        @original.flush
      end
    end.new(file, original_stdout)

    at_exit { $stdout = original_stdout; file.close }

    log = ->(msg) {
      puts "[#{Time.current.strftime('%Y-%m-%d %H:%M:%S')}] [PostVariants] #{msg}"
    }

    format_duration = ->(seconds) {
      return "0s" if seconds <= 0
      minutes = (seconds / 60).to_i
      secs = (seconds % 60).to_i
      minutes > 0 ? "#{minutes}m #{secs}s" : "#{secs}s"
    }

    posts = Post.joins(:featured_image_attachment).where.not(active_storage_attachments: { id: nil })
    total = posts.count

    log.call "Starting :#{size} variant processing for #{total} posts"
    log.call "Log file: #{log_path}"

    processed = 0
    failed = 0
    skipped = 0
    start_time = Time.current

    posts.find_each.with_index do |post, idx|
      begin
        # .processed is already idempotent - won't reprocess if variant exists
        post.featured_image.variant(size).processed
        processed += 1
      rescue ActiveStorage::InvariableError
        skipped += 1
      rescue => e
        failed += 1
        log.call "ERROR post #{post.id}: #{e.class}: #{e.message}"
      end

      # Progress every 10 items or at end
      if (idx + 1) % 10 == 0 || idx == total - 1
        elapsed = Time.current - start_time
        rate = (idx + 1) / elapsed
        remaining = (total - idx - 1) / rate
        pct = ((idx + 1) * 100.0 / total).round(1)
        log.call "[#{idx + 1}/#{total}] (#{pct}%) ETA: #{format_duration.call(remaining)} - ok: #{processed}, skip: #{skipped}, fail: #{failed}"
      end
    end

    elapsed = Time.current - start_time
    log.call "Complete in #{format_duration.call(elapsed)}!"
    log.call "  Processed: #{processed}, Skipped (invariable): #{skipped}, Failed: #{failed}"
    file.close
  end

  desc "Regenerate posts in-place (non-destructive). Usage: posts:regen[2026-01-01]"
  task :regen, [:since_date] => :environment do |_, args|
    include GracefulShutdown
    def kill_file_name; "post_regen"; end

    since_date = args[:since_date] ? Date.parse(args[:since_date]) : Date.new(2026, 1, 1)

    log = ->(msg) { puts "[#{Time.current.strftime('%Y-%m-%d %H:%M:%S')}] [PostRegen] #{msg}"; $stdout.flush }

    # Get posts that were generated from bundles, from the given date onwards
    posts = Post.where.not(content_bundle_id: nil)
                .where("created_at >= ?", since_date)
                .order(created_at: :desc)
    total = posts.count

    log.call "Found #{total} generated posts since #{since_date} to regenerate"
    log.call kill_file_instructions
    log.call ""

    start_time = Time.current
    success = 0
    failed = 0
    errors = []

    posts.find_each.with_index do |post, idx|
      if should_stop?
        log.call "Graceful shutdown at #{idx}/#{total}"
        break
      end

      elapsed = Time.current - start_time
      rate = idx > 0 ? elapsed / idx : 0
      eta = rate > 0 ? ((total - idx) * rate).to_i : 0
      eta_str = "#{eta / 60}m #{eta % 60}s"
      pct = (idx.to_f / total * 100).round(1)

      begin
        old_title = post.title
        post.regenerate!
        success += 1
        log.call "[#{idx + 1}/#{total}] (#{pct}%) ETA: #{eta_str} - #{post.reload.title.truncate(50)}"
      rescue => e
        failed += 1
        errors << { post_id: post.id, title: post.title, error: e.message }
        log.call "[#{idx + 1}/#{total}] ERROR: #{post.title.truncate(30)} - #{e.class}: #{e.message}"
        log.call "    #{e.backtrace.first(20).join("\n    ")}"
      end
    end

    cleanup_kill_file
    log.call ""
    log.call "Done. Success: #{success}, Failed: #{failed}"

    if errors.any?
      log.call ""
      log.call "Failed posts:"
      errors.each { |e| log.call "  - Post #{e[:post_id]}: #{e[:title].truncate(40)} - #{e[:error]}" }
    end
  end

  desc "Migrate featured_image to featured_content_media_id"
  task migrate_featured_media: :environment do
    log = ->(msg) { puts "[#{Time.current.strftime('%Y-%m-%d %H:%M:%S')}] [FeaturedMediaMigrate] #{msg}"; $stdout.flush }

    migrated = 0
    skipped = 0
    not_found = 0

    # Find posts with featured_image but no featured_content_media_id
    posts = Post.where(featured_content_media_id: nil)
                .joins(:featured_image_attachment)
                .where.not(active_storage_attachments: { id: nil })

    total = posts.count
    log.call "Found #{total} posts with featured_image but no featured_content_media_id"

    posts.find_each.with_index do |post, idx|
      # Try to find matching ContentMedia from the bundle
      if post.content_bundle.present?
        bundle_media = ContentBundleFormatter.new(post.content_bundle).all_bundle_media

        # Match by stored featured_media_id in structured_content
        media_id = post.structured_content&.dig("featured_media_id")
        if media_id
          media = bundle_media.find { |m| m.id == media_id }
          if media
            post.update!(featured_content_media: media)
            log.call "[#{idx + 1}/#{total}] Post #{post.id}: migrated to ContentMedia #{media.id}"
            migrated += 1
            next
          end
        end
      end

      # No match found - leave as-is with featured_image fallback
      log.call "[#{idx + 1}/#{total}] Post #{post.id}: no ContentMedia match, keeping featured_image"
      not_found += 1
    end

    log.call ""
    log.call "Migration complete: #{migrated} migrated, #{not_found} using fallback, #{skipped} skipped"
  end

  desc "Show worthiness stats for content bundles"
  task stats: :environment do
    total = ContentBundle.count
    evaluated = ContentBundle.where.not(worthiness_evaluated_at: nil).count
    worthy = ContentBundle.worthy.count
    not_worthy = ContentBundle.not_worthy.count
    pending = ContentBundle.worthiness_unevaluated.count

    posts_generated = Post.where.not(content_bundle_id: nil).count
    posts_pending = Post.pending_review.count
    posts_published = Post.where.not(content_bundle_id: nil).published.count

    puts "Content Bundles:"
    puts "  Total: #{total}"
    puts "  Evaluated: #{evaluated} (#{(evaluated.to_f / total * 100).round(1)}%)"
    puts "  Worthy: #{worthy}"
    puts "  Not worthy: #{not_worthy}"
    puts "  Pending evaluation: #{pending}"
    puts ""
    puts "Generated Posts:"
    puts "  Total from bundles: #{posts_generated}"
    puts "  Pending review: #{posts_pending}"
    puts "  Published: #{posts_published}"
  end
end
