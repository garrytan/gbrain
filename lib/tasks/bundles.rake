namespace :bundles do
  desc "Backfill embeddings for evaluated ContentBundles (worthy + not_worthy)"
  task embed: :environment do
    include GracefulShutdown

    log_path = Rails.root.join("log/bundles_embed.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true
    log = ->(msg) {
      line = "[#{Time.current.strftime('%H:%M:%S.%L')}] #{msg}"
      puts line
      log_file.puts(line)
    }

    def kill_file_name; "bundles_embed"; end

    begin
      task_start = Time.current
      log.call "═" * 60
      log.call "▶ BUNDLES EMBED"
      log.call "  Log file: #{log_path}"
      log.call "  Kill file: touch tmp/.kill.bundles_embed"
      log.call "═" * 60

      bundles = ContentBundle.where.not(post_worthy: nil).where(embedding: nil)
      total = bundles.count
      log.call "  #{total} evaluated bundles need embeddings"

      if total == 0
        log.call "✓ Nothing to do"
        next
      end

      log.call ""
      log.call "▶ Step 1: Generate topic summaries and embeddings"
      log.call "─" * 60

      processed = 0
      errors = 0
      step_start = Time.current

      bundles.find_each do |bundle|
        break if should_stop?
        processed += 1

        if processed <= 10 || processed % 100 == 0 || processed == total
          elapsed = Time.current - step_start
          rate = processed > 0 ? (elapsed / processed) : 0
          remaining = (total - processed) * rate
          eta = remaining > 1 ? " ETA: #{(remaining / 60).to_i}m #{(remaining % 60).to_i}s" : ""
          pct = total > 0 ? ((processed.to_f / total) * 100).round(1) : 0
          log.call "  → [#{processed}/#{total}] (#{pct}%)#{eta} [ContentBundle:#{bundle.id}] #{bundle.bundle_type} worthy=#{bundle.post_worthy}"
        end

        begin
          BundlePromotionEvaluator.generate_embedding!(bundle)
        rescue => e
          errors += 1
          log.call "  ✗ [ContentBundle:#{bundle.id}] #{e.class}: #{e.message}"
          log.call e.backtrace.first(3).map { |l| "    #{l}" }.join("\n")
        end
      end

      duration = (Time.current - step_start).round(1)
      log.call "✓ Step 1 complete: #{processed} processed, #{errors} errors (#{duration}s)"

      # Step 2: Re-embed bundles that have posts using rich content (title + TLDR + body)
      # This replaces short topic_summary embeddings with ones that capture the full article,
      # giving meaningful cosine distances for the admin suggested-posts feature.
      log.call ""
      log.call "▶ Step 2: Re-embed bundles with rich post content"
      log.call "─" * 60

      post_bundles = ContentBundle.joins(:post)
        .where.not(posts: { structured_content: nil })
        .where.not(posts: { status: "rejected" })
      post_total = post_bundles.count
      log.call "  #{post_total} bundles with posts to re-embed"

      post_processed = 0
      post_errors = 0
      step2_start = Time.current

      post_bundles.find_each do |bundle|
        break if should_stop?
        post_processed += 1

        if post_processed <= 10 || post_processed % 100 == 0 || post_processed == post_total
          elapsed = Time.current - step2_start
          rate = post_processed > 0 ? (elapsed / post_processed) : 0
          remaining = (post_total - post_processed) * rate
          eta = remaining > 1 ? " ETA: #{(remaining / 60).to_i}m #{(remaining % 60).to_i}s" : ""
          pct = post_total > 0 ? ((post_processed.to_f / post_total) * 100).round(1) : 0
          log.call "  → [#{post_processed}/#{post_total}] (#{pct}%)#{eta} [ContentBundle:#{bundle.id}] #{bundle.post.title.to_s.truncate(40)}"
        end

        begin
          bundle.embed_from_post!
        rescue => e
          post_errors += 1
          log.call "  ✗ [ContentBundle:#{bundle.id}] #{e.class}: #{e.message}"
        end
      end

      duration2 = (Time.current - step2_start).round(1)
      log.call "✓ Step 2 complete: #{post_processed} re-embedded, #{post_errors} errors (#{duration2}s)"

      total_duration = (Time.current - task_start).round(1)
      log.call ""
      log.call "═" * 60
      log.call "✓ BUNDLES EMBED COMPLETE (#{total_duration}s)"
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
