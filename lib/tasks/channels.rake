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

  desc "Classify all unclassified @garrytan bundles"
  task classify: :environment do
    service = ChannelClassificationService.new(verbose: true)
    stats = service.classify_all
    puts "\nFinal stats: #{stats.inspect}"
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

  desc "Preview keyword matches for a channel"
  task :preview, [:channel_name] => :environment do |_t, args|
    channel_name = args[:channel_name]

    unless channel_name
      puts "Usage: bin/rails 'channels:preview[housing]'"
      exit 1
    end

    channel = Channel.find_by(name: channel_name)
    unless channel
      puts "Channel not found: #{channel_name}"
      puts "Available channels: #{Channel.pluck(:name).join(', ')}"
      exit 1
    end

    puts "\n=== Preview: #{channel.display_name} ===\n"
    puts "Keywords: #{channel.keywords.join(', ')}"
    puts ""

    # Find unclassified sources that would match
    sources = ContentSource
      .where(source_type: :tweet)
      .where("metadata->>'author_username' = ?", "garrytan")
      .where(classified_at: nil)
      .limit(100)

    matches = []
    sources.find_each do |source|
      text = source.raw_content.to_s.downcase
      matching_keywords = channel.keywords.select { |kw| text.include?(kw.downcase) }

      if matching_keywords.any?
        matches << {
          id: source.id,
          text: source.raw_content.to_s.truncate(100),
          keywords: matching_keywords
        }
      end
    end

    puts "Found #{matches.count} matches (from #{sources.count} unclassified):\n"
    matches.first(20).each do |m|
      puts "  [#{m[:id]}] #{m[:text]}"
      puts "    Keywords: #{m[:keywords].join(', ')}"
      puts ""
    end

    if matches.count > 20
      puts "  ... and #{matches.count - 20} more"
    end
  end

  desc "Reclassify all content (resets classified_at)"
  task reclassify: :environment do
    puts "Resetting classification status..."
    ContentSource
      .where("metadata->>'author_username' = ?", "garrytan")
      .update_all(classified_at: nil)

    puts "Deleting existing classifications..."
    ContentClassification.delete_all

    puts "Running classification..."
    Rake::Task["channels:classify"].invoke
  end
end
