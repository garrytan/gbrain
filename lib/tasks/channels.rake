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
end
