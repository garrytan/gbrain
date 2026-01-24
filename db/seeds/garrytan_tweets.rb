# db/seeds/garrytan_tweets.rb
# Auto-generated seed file for @garrytan tweets
# Generated at: 2026-01-24T22:46:04Z

seed_dir = Rails.root.join("db/seeds/garrytan_tweets")

puts "Loading @garrytan tweet seeds..."

# Load ContentSources
sources_data = JSON.parse(File.read(seed_dir.join("content_sources.json")))
sources_data.each do |data|
  source = ContentSource.find_or_initialize_by(source_url: data["source_url"])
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
puts "Loaded #{sources_data.count} ContentSources"

# Load ContentChunks (with embeddings) - only if file exists (gitignored due to size)
chunks_file = seed_dir.join("content_chunks.json")
if File.exist?(chunks_file)
  chunks_data = JSON.parse(File.read(chunks_file))
  chunks_data.each do |data|
    source = ContentSource.find_by(source_url: data["source_url"])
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
  puts "Loaded #{chunks_data.count} ContentChunks"
else
  puts "Skipping ContentChunks (file not found - regenerate with ContentIngestionService)"
end

# Load ContentBundles
bundles_data = JSON.parse(File.read(seed_dir.join("content_bundles.json")))
bundles_data.each do |data|
  root_source = ContentSource.find_by(source_url: data["root_source_url"])
  next unless root_source

  bundle = ContentBundle.find_or_initialize_by(root_content_source: root_source)
  bundle.assign_attributes(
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
    item_source = ContentSource.find_by(source_url: item_data["source_url"])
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
puts "Loaded #{bundles_data.count} ContentBundles"

puts "Done loading @garrytan tweet seeds!"
