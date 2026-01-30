namespace :channels do
  desc "Seed all channels from db/seeds/channels.rb"
  task seed: :environment do
    load Rails.root.join("db/seeds/channels.rb")
  end

  desc "Generate embeddings for all channels"
  task generate_embeddings: :environment do
    puts "Generating embeddings for #{Channel.count} channels..."

    embedding_service = EmbeddingService.new

    Channel.find_each do |channel|
      # Build text for embedding: name, display name, description, keywords
      text_parts = [
        channel.display_name,
        channel.description,
        channel.keywords.join(", ")
      ].compact.join(". ")

      next if text_parts.blank?

      embedding = embedding_service.generate(text_parts)
      channel.update!(embedding: embedding)
      puts "  Generated embedding for: #{channel.display_name}"
    end

    puts "Done! Generated embeddings for #{Channel.where.not(embedding: nil).count} channels."
  end

  desc "DEPRECATED: Channel classification now happens during post generation"
  task classify: :environment do
    puts "This task is deprecated. Channel classification now happens during post generation."
    puts "To classify posts, regenerate them using bin/rails 'posts:regenerate[post_id]'"
  end

  desc "Show channel classification coverage stats"
  task stats: :environment do
    puts "\n=== Channel Statistics ===\n"

    # Channel counts by type
    puts "Channels by type:"
    Channel.group(:channel_type).count.each do |type, count|
      puts "  #{type}: #{count}"
    end
    puts "  Total: #{Channel.count}"

    # Classification coverage
    total_bundles = ContentBundle.joins(:root_content_source)
      .where("content_sources.metadata->>'author_username' = ?", "garrytan")
      .count

    classified = ContentSource.classified
      .where("metadata->>'author_username' = ?", "garrytan")
      .count

    unclassified = ContentSource.unclassified
      .where("metadata->>'author_username' = ?", "garrytan")
      .count

    puts "\nClassification coverage:"
    puts "  Total @garrytan bundles: #{total_bundles}"
    puts "  Classified sources: #{classified}"
    puts "  Unclassified sources: #{unclassified}"
    puts "  Coverage: #{total_bundles > 0 ? (classified.to_f / total_bundles * 100).round(1) : 0}%"

    # Classification method breakdown
    puts "\nClassification methods:"
    ContentClassification.group(:classification_source).count.each do |source, count|
      puts "  #{source}: #{count}"
    end

    # Top channels by content
    puts "\nTop 10 channels by content count:"
    Channel.left_joins(:content_classifications)
      .group(:id)
      .order("COUNT(content_classifications.id) DESC")
      .limit(10)
      .count("content_classifications.id")
      .each do |channel_id, count|
        channel = Channel.find(channel_id)
        puts "  #{channel.display_name}: #{count}"
      end

    puts ""
  end

  desc "DEPRECATED: Keyword matching removed. Channels classified during post generation."
  task :preview, [:channel_name] => :environment do |_t, args|
    puts "This task is deprecated. Keyword matching has been removed."
    puts "Channel classification now happens during post generation via LLM."
  end

  desc "DEPRECATED: Channel classification now happens during post generation"
  task reclassify: :environment do
    puts "This task is deprecated. To reclassify content, regenerate the posts."
    puts "Channel classification now happens during post generation via LLM."
  end

  desc "Generate summaries for all channels (missing_only=true to skip channels with summaries)"
  task generate_summaries: :environment do
    log_file = Rails.root.join("log/channel_summaries.log")
    file = File.open(log_file, "w")
    file.sync = true

    log = ->(msg) {
      line = "[#{Time.current.strftime('%H:%M:%S')}] #{msg}"
      puts line
      file.puts line
      $stdout.flush
    }

    begin
      log.call "Log file: #{log_file}"
      missing_only = ENV["missing_only"] == "true"

      channels = Channel.real.active
      channels = channels.where(summary: [nil, ""]) if missing_only

      total = channels.count
      log.call "Generating summaries for #{total} channels#{' (missing only)' if missing_only}..."

      completed = 0
      skipped = 0
      failed = 0
      start_time = Time.current

      channels.find_each.with_index do |channel, i|
        posts_count = channel.posts.published.count
        if posts_count == 0
          log.call "[#{i + 1}/#{total}] #{channel.display_name} - skipped (no posts)"
          skipped += 1
          next
        end

        begin
          log.call "[#{i + 1}/#{total}] #{channel.display_name} (#{posts_count} posts)..."
          ChannelSummaryJob.perform_now(channel.id)
          channel.reload
          log.call "  → #{channel.summary&.truncate(80) || 'no summary generated'}"
          completed += 1
        rescue => e
          failed += 1
          log.call "  ERROR: #{e.class}: #{e.message}"
          e.backtrace.first(3).each { |line| log.call "    #{line}" }
        end

        # ETA calculation
        elapsed = Time.current - start_time
        rate = (i + 1) / elapsed
        remaining = (total - i - 1) / rate
        log.call "  ETA: #{(remaining / 60).floor}m #{(remaining % 60).round}s" if i > 0 && i < total - 1
      end

      log.call "Done. Completed: #{completed}, Skipped: #{skipped}, Failed: #{failed}"
    rescue => e
      log.call "FATAL: #{e.class}: #{e.message}"
      e.backtrace.each { |line| log.call "  #{line}" }
      raise
    ensure
      file.close
    end
  end

  desc "Queue summary generation for all channels (async, missing_only=true to skip existing)"
  task queue_summaries: :environment do
    missing_only = ENV["missing_only"] == "true"

    channels = Channel.real.active
    channels = channels.where(summary: [nil, ""]) if missing_only

    count = 0
    channels.find_each do |channel|
      next if channel.posts.published.count == 0

      ChannelSummaryJob.perform_later(channel.id)
      count += 1
    end

    puts "Queued #{count} channel summary jobs."
  end
end
