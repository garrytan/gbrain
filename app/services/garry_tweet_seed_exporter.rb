# Exports tweets to seed files for reproducible deployment
# Usage: GarryTweetSeedExporter.new(username: "garrytan").export_all
class GarryTweetSeedExporter
  attr_reader :verbose, :username, :seed_dir

  def initialize(username: "garrytan", verbose: false)
    @username = username
    @verbose = verbose
    @seed_dir = Rails.root.join("db/seeds/#{username}_tweets")
  end

  def export_all
    FileUtils.mkdir_p(seed_dir)

    export_content_sources
    export_content_bundles
    export_content_chunks

    generate_loader_file

    log "[Exporter] Complete. Files written to #{seed_dir}"
  end

  private

  def export_content_sources
    sources = garry_sources.order(:published_at)

    data = sources.map do |s|
      {
        source_url: s.source_url,
        source_type: s.source_type,
        title: s.title,
        author: s.author,
        raw_content: s.raw_content,
        published_at: s.published_at&.iso8601,
        conversation_id: s.conversation_id,
        in_reply_to_tweet_id: s.in_reply_to_tweet_id,
        thread_position: s.thread_position,
        relationship_type: s.relationship_type,
        affinity_score: s.affinity_score,
        affinity_reasoning: s.affinity_reasoning,
        metadata: s.metadata
      }
    end

    File.write(
      seed_dir.join("content_sources.json"),
      JSON.pretty_generate(data)
    )

    log "[Exporter] Exported #{data.count} ContentSources"
  end

  def export_content_bundles
    bundles = ContentBundle.joins(:root_content_source)
      .where(content_sources: { id: garry_sources.select(:id) })

    data = bundles.map do |b|
      {
        root_source_url: b.root_content_source.source_url,
        bundle_type: b.bundle_type,
        published_at: b.published_at&.iso8601,
        display_headline: b.display_headline,
        primary_author: b.primary_author,
        feed_eligible: b.feed_eligible,
        formatted_context: b.formatted_context,
        metadata: b.metadata,
        items: b.content_bundle_items.order(:position).map do |item|
          {
            source_url: item.content_source.source_url,
            role: item.role,
            position: item.position
          }
        end
      }
    end

    File.write(
      seed_dir.join("content_bundles.json"),
      JSON.pretty_generate(data)
    )

    log "[Exporter] Exported #{data.count} ContentBundles"
  end

  def export_content_chunks
    chunks = ContentChunk.where(content_source: garry_sources)

    data = chunks.map do |c|
      {
        source_url: c.content_source.source_url,
        chunk_text: c.chunk_text,
        chunk_position: c.chunk_position,
        token_count: c.token_count,
        embedding: c.embedding&.to_a  # Convert pgvector to array
      }
    end

    File.write(
      seed_dir.join("content_chunks.json"),
      JSON.pretty_generate(data)
    )

    log "[Exporter] Exported #{data.count} ContentChunks"
  end

  def generate_loader_file
    loader = <<~RUBY
      # db/seeds/#{username}_tweets.rb
      # Auto-generated seed file for @#{username} tweets
      # Generated at: #{Time.current.iso8601}
      # Garry tweet seeds load into the GL newsroom.

      seed_dir = Rails.root.join("db/seeds/#{username}_tweets")
      newsroom = Newsroom.find_by!(slug: "garrys-list")

      puts "Loading @#{username} tweet seeds..."

      # Load ContentSources
      sources_data = JSON.parse(File.read(seed_dir.join("content_sources.json")))
      sources_data.each do |data|
        source = ContentSource.find_or_initialize_by(
          source_url: ContentSource.canonicalize_url(data["source_url"]),
          newsroom_id: newsroom.id
        )
        source.assign_attributes(
          source_type: data["source_type"],
          title: data["title"],
          author: data["author"],
          raw_content: data["raw_content"],
          published_at: data["published_at"],
          conversation_id: data["conversation_id"],
          in_reply_to_tweet_id: data["in_reply_to_tweet_id"],
          thread_position: data["thread_position"],
          relationship_type: data["relationship_type"],
          affinity_score: data["affinity_score"],
          affinity_reasoning: data["affinity_reasoning"],
          metadata: data["metadata"]
        )
        source.save!
      end
      puts "Loaded \#{sources_data.count} ContentSources"

      # Load ContentChunks (with embeddings) - only if file exists (gitignored due to size)
      chunks_file = seed_dir.join("content_chunks.json")
      if File.exist?(chunks_file)
        chunks_data = JSON.parse(File.read(chunks_file))
        chunks_data.each do |data|
          source = ContentSource.find_by(
            source_url: ContentSource.canonicalize_url(data["source_url"]),
            newsroom_id: newsroom.id
          )
          next unless source

          chunk = ContentChunk.find_or_initialize_by(
            content_source: source,
            chunk_position: data["chunk_position"]
          )
          chunk.assign_attributes(
            chunk_text: data["chunk_text"],
            token_count: data["token_count"],
            embedding: data["embedding"]
          )
          chunk.save!
        end
        puts "Loaded \#{chunks_data.count} ContentChunks"
      else
        puts "Skipping ContentChunks (file not found - regenerate with ContentIngestionService)"
      end

      # Load ContentBundles
      bundles_data = JSON.parse(File.read(seed_dir.join("content_bundles.json")))
      bundles_data.each do |data|
        root_source = ContentSource.find_by(
          source_url: ContentSource.canonicalize_url(data["root_source_url"]),
          newsroom_id: newsroom.id
        )
        next unless root_source

        bundle = ContentBundle.find_or_initialize_by(root_content_source: root_source)
        bundle.assign_attributes(
          newsroom_id: newsroom.id,
          bundle_type: data["bundle_type"],
          published_at: data["published_at"],
          display_headline: data["display_headline"],
          primary_author: data["primary_author"],
          feed_eligible: data["feed_eligible"],
          formatted_context: data["formatted_context"],
          metadata: data["metadata"]
        )
        bundle.save!

        # Create bundle items
        data["items"].each do |item_data|
          item_source = ContentSource.find_by(
            source_url: ContentSource.canonicalize_url(item_data["source_url"]),
            newsroom_id: newsroom.id
          )
          next unless item_source

          ContentBundleItem.find_or_create_by!(
            content_bundle: bundle,
            content_source: item_source
          ) do |item|
            item.role = item_data["role"]
            item.position = item_data["position"]
          end
        end
      end
      puts "Loaded \#{bundles_data.count} ContentBundles"

      puts "Done loading @#{username} tweet seeds!"
    RUBY

    File.write(Rails.root.join("db/seeds/#{username}_tweets.rb"), loader)
    log "[Exporter] Generated seed loader at db/seeds/#{username}_tweets.rb"
  end

  def garry_sources
    ContentSource.where(source_type: :tweet)
      .where("metadata->>'author_username' = ?", username)
  end

  def log(message)
    if verbose
      puts message
      $stdout.flush
    end
    Rails.logger.info message
  end
end
