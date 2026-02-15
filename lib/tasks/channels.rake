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

  desc "Reclassify all published posts against current channel ontology (Haiku LLM)"
  task reclassify: :environment do
    log_file = Rails.root.join("log/channel_reclassify.log")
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

      # Build channel reference grouped by type
      channels = Channel.active.real.order(:name)
      channel_names_set = channels.pluck(:name).to_set
      grouped = channels.group_by(&:channel_type)

      topic_types = %w[issue race proposition politician]
      topic_channels = topic_types.flat_map { |t| grouped[t] || [] }
      region_channels = grouped["region"] || []

      channel_list = ""
      if topic_channels.any?
        channel_list += "**Topic channels (pick 1-3):**\n"
        channel_list += topic_channels.map { |ch| "- `#{ch.name}`: #{ch.description || ch.display_name}" }.join("\n")
      end
      if region_channels.any?
        channel_list += "\n\n**Region channels (pick 0-2 if geographically specific):**\n"
        channel_list += region_channels.map { |ch| "- `#{ch.name}`: #{ch.description || ch.display_name}" }.join("\n")
      end

      log.call "#{channels.count} active channels loaded (#{topic_channels.count} topic, #{region_channels.count} region)"

      # Select posts to reclassify
      scope = Post.published
      if ENV["since"]
        scope = scope.where("published_at >= ?", Date.parse(ENV["since"]))
        log.call "Filtering posts since #{ENV['since']}"
      end
      if ENV["post_id"]
        scope = scope.where(id: ENV["post_id"].to_i)
        log.call "Reclassifying single post ##{ENV['post_id']}"
      end

      posts = scope.order(:id)
      total = posts.count
      log.call "Reclassifying #{total} published posts..."

      llm = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU)
      completed = 0
      changed = 0
      failed = 0
      start_time = Time.current

      kill_file = Rails.root.join("tmp/.kill.reclassify")

      posts.find_each.with_index do |post, i|
        if File.exist?(kill_file)
          log.call "Kill file detected, stopping gracefully."
          FileUtils.rm_f(kill_file)
          break
        end

        begin
          # Get plain text: try ActionText content first, fall back to body string
          body_text = if post.content.present?
            post.content.to_plain_text.to_s.truncate(3000)
          else
            ActionController::Base.helpers.strip_tags(post.body.to_s).truncate(3000)
          end
          title = post.title.to_s

          if body_text.blank? && title.blank?
            log.call "[#{i + 1}/#{total}] Post ##{post.id} - skipped (no content)"
            next
          end

          old_channels = post.channels.pluck(:name).sort

          response = llm.chat(
            system: "You are a content classifier. Classify the given post into topic channels AND region channels. Return ONLY a JSON array of channel name strings. Use exact names from the provided list.",
            messages: [
              {
                role: "user",
                content: <<~PROMPT
                  CHANNELS (use these exact names):
                  #{channel_list}

                  POST TITLE: #{title}

                  POST BODY:
                  #{body_text}

                  Return a JSON array of 1-3 topic channel names plus 0-2 region channel names if the post is about a specific geographic area. Example: ["housing", "sf"]
                PROMPT
              }
            ]
          )

          # Parse the response - extract JSON array
          text = response[:content].to_s
          json_match = text.match(/\[.*?\]/m)
          unless json_match
            log.call "[#{i + 1}/#{total}] Post ##{post.id} \"#{title.truncate(50)}\" - failed to parse response"
            failed += 1
            next
          end

          new_channel_names = JSON.parse(json_match[0]).select { |n| channel_names_set.include?(n) }

          if new_channel_names.empty?
            log.call "[#{i + 1}/#{total}] Post ##{post.id} \"#{title.truncate(50)}\" - no valid channels returned"
            failed += 1
            next
          end

          new_channels_sorted = new_channel_names.sort

          # Update if different
          if old_channels != new_channels_sorted
            post.post_classifications.destroy_all
            new_channel_names.each do |name|
              channel = Channel.find_by!(name: name)
              post.post_classifications.create!(channel: channel, confidence: 1.0, inherited: false)
            end
            changed += 1
            log.call "[#{i + 1}/#{total}] Post ##{post.id} \"#{title.truncate(50)}\" - CHANGED: [#{old_channels.join(', ')}] → [#{new_channels_sorted.join(', ')}]"
          else
            log.call "[#{i + 1}/#{total}] Post ##{post.id} \"#{title.truncate(50)}\" - unchanged [#{old_channels.join(', ')}]"
          end

          completed += 1

          # ETA
          elapsed = Time.current - start_time
          rate = (i + 1) / elapsed
          remaining = (total - i - 1) / rate
          log.call "  ETA: #{(remaining / 60).floor}m #{(remaining % 60).round}s" if i > 0 && i < total - 1
        rescue => e
          failed += 1
          log.call "[#{i + 1}/#{total}] Post ##{post.id} - ERROR: #{e.class}: #{e.message}"
          e.backtrace.first(3).each { |line| log.call "    #{line}" }
        end
      end

      duration = Time.current - start_time
      log.call "Done in #{duration.round(1)}s. Completed: #{completed}, Changed: #{changed}, Failed: #{failed}"
    rescue => e
      log.call "FATAL: #{e.class}: #{e.message}"
      e.backtrace.each { |line| log.call "  #{line}" }
      raise
    ensure
      file.close
    end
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

  desc "Backfill channel preferences from membership applications for active members"
  task backfill_users: :environment do
    include GracefulShutdown
    self.kill_file_name = "channel_backfill"

    log_file = Rails.root.join("log", "channel_backfill.log")
    file = File.open(log_file, "w")
    file.sync = true

    tee = ->(msg) do
      puts msg
      file.puts msg
    end

    tee.call("[#{Time.current}] Channel backfill starting")
    tee.call("[#{Time.current}] Logging to #{log_file}")

    begin
      users = User.joins(:membership)
                   .where(memberships: { status: %w[active approved applied] })
                   .left_joins(:channel_preferences)
                   .where(user_channel_preferences: { id: nil })
                   .distinct

      total = users.count
      tee.call("[#{Time.current}] Found #{total} users without channel preferences")

      users.find_each.with_index(1) do |user, idx|
        if should_stop?
          tee.call("[#{Time.current}] Graceful shutdown requested")
          break
        end

        pct = (idx.to_f / total * 100).round(1)
        tee.call("[#{Time.current}] [#{idx}/#{total}] (#{pct}%) Processing #{user.name || user.email_address}")

        begin
          assigner = ApplicantChannelAssigner.new(user)
          assignments = assigner.assign!
          tee.call("[#{Time.current}]   → #{assignments.size} channels assigned")
        rescue => e
          tee.call("[#{Time.current}]   ✗ Error: #{e.class} #{e.message}")
          e.backtrace.first(3).each { |line| tee.call("[#{Time.current}]     #{line}") }
        end
      end

      cleanup_kill_file
      tee.call("[#{Time.current}] Channel backfill complete")
    rescue => e
      tee.call("[#{Time.current}] FATAL: #{e.class} #{e.message}")
      e.backtrace.first(5).each { |line| tee.call("[#{Time.current}]   #{line}") }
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
