namespace :rag do
  desc "Sync all published posts to RAG"
  task sync_posts: :environment do
    puts "Syncing published posts to RAG..."
    results = BlogPostRagService.sync_all
    puts ""
    puts "=== Results ==="
    puts "Synced: #{results[:synced]}"
    puts "Skipped (unchanged): #{results[:skipped]}"
    puts "Failed: #{results[:failed]}"
    puts ""
    puts "Total blog posts in RAG: #{ContentSource.blog_post.count}"
  end

  desc "Ingest all GrowSF blog posts"
  task ingest_growsf: :environment do
    puts "Starting GrowSF blog ingestion..."
    results = GrowsfScraperService.ingest_to_rag

    puts "\n=== Results ==="
    puts "Success: #{results[:success]}"
    puts "Failed: #{results[:failed]}"
    puts "Skipped (already exists): #{results[:skipped]}"
    puts "\nTotal GrowSF articles in database: #{ContentSource.growsf.count}"
    puts "Total content chunks: #{ContentChunk.count}"
  end

  desc "Refresh all GrowSF content"
  task refresh_growsf: :environment do
    puts "Refreshing GrowSF content..."
    GrowsfScraperService.refresh_all
    puts "Done!"
  end

  desc "Ingest a single GrowSF article by URL"
  task :ingest_growsf_article, [:url] => :environment do |t, args|
    unless args[:url].present?
      puts "Usage: rails rag:ingest_growsf_article[URL]"
      exit 1
    end

    puts "Ingesting: #{args[:url]}"
    source = GrowsfScraperService.ingest_article(args[:url])

    if source
      puts "Success! Created source ID: #{source.id}"
      puts "Title: #{source.title}"
      puts "Chunks: #{source.content_chunks.count}"
    else
      puts "Failed to ingest article"
    end
  end

  desc "Import @garrytan tweets from Twitter archive"
  task :ingest_tweets, [:archive_path] => :environment do |t, args|
    unless args[:archive_path].present?
      puts "Usage: rails rag:ingest_tweets[/path/to/twitter-archive-folder]"
      puts ""
      puts "To get your Twitter archive:"
      puts "1. Go to X Settings → Your Account → Download an archive of your data"
      puts "2. Request archive and wait 24-48 hours"
      puts "3. Download and extract the ZIP file"
      puts "4. Run this task with the path to the extracted folder"
      exit 1
    end

    unless File.directory?(args[:archive_path])
      puts "Error: Directory not found: #{args[:archive_path]}"
      exit 1
    end

    puts "Importing tweets from #{args[:archive_path]}..."
    importer = TwitterArchiveImporter.new(args[:archive_path])
    results = importer.import

    puts "\n=== Results ==="
    puts "Success: #{results[:success]}"
    puts "Failed: #{results[:failed]}"
    puts "Skipped (already exists): #{results[:skipped]}"
    puts "\nTotal tweets in database: #{ContentSource.tweet.count}"
  end

  desc "Preview tweets that would be imported"
  task :preview_tweets, [:archive_path, :limit] => :environment do |t, args|
    unless args[:archive_path].present?
      puts "Usage: rails rag:preview_tweets[/path/to/twitter-archive,50]"
      exit 1
    end

    limit = (args[:limit] || 20).to_i
    importer = TwitterArchiveImporter.new(args[:archive_path])
    importer.preview(limit: limit)
  end

  desc "Show tweet archive stats"
  task :tweet_stats, [:archive_path] => :environment do |t, args|
    unless args[:archive_path].present?
      puts "Usage: rails rag:tweet_stats[/path/to/twitter-archive]"
      exit 1
    end

    importer = TwitterArchiveImporter.new(args[:archive_path])
    stats = importer.stats

    puts "=== Twitter Archive Stats ==="
    puts "Total tweets: #{stats[:total_tweets]}"
    puts "Political/civic tweets: #{stats[:political_tweets]}"

    if stats[:date_range]
      puts "\nDate range:"
      puts "  Earliest: #{stats[:date_range][:earliest]}"
      puts "  Latest: #{stats[:date_range][:latest]}"
    end

    puts "\nTopic breakdown:"
    stats[:top_topics].each do |topic, count|
      puts "  #{topic}: #{count}"
    end

    puts "\nEngagement:"
    puts "  Total retweets: #{stats[:engagement][:total_retweets]}"
    puts "  Total likes: #{stats[:engagement][:total_likes]}"
    puts "  Avg retweets: #{stats[:engagement][:avg_retweets]}"
    puts "  Avg likes: #{stats[:engagement][:avg_likes]}"
  end

  desc "Ingest content from a URL"
  task :ingest_url, [:url, :type, :title] => :environment do |t, args|
    unless args[:url].present? && args[:type].present?
      puts "Usage: rails rag:ingest_url[URL,type,title]"
      puts "Types: blog_post, substack, growsf, cayimby"
      exit 1
    end

    puts "Ingesting: #{args[:url]} as #{args[:type]}"
    source = ContentIngestionService.ingest_url(
      args[:url],
      source_type: args[:type].to_sym,
      title: args[:title]
    )

    if source.embedded?
      puts "Success! Created source ID: #{source.id}"
      puts "Title: #{source.title}"
      puts "Chunks: #{source.content_chunks.count}"
    else
      puts "Failed to ingest content"
    end
  end

  desc "Re-embed all content sources"
  task reembed_all: :environment do
    puts "Re-embedding all content sources..."

    ContentSource.find_each do |source|
      puts "  Processing: #{source.title || source.source_url}"
      ContentIngestionService.new(source).ingest
      sleep 0.1  # Rate limit API calls
    end

    puts "\nDone! #{ContentSource.count} sources, #{ContentChunk.count} chunks"
  end

  desc "Search RAG content"
  task :search, [:query, :limit] => :environment do |t, args|
    unless args[:query].present?
      puts "Usage: rails rag:search[query,limit]"
      exit 1
    end

    limit = (args[:limit] || 5).to_i
    results = ContentChunk.search(args[:query], limit: limit)

    puts "=== Search Results for '#{args[:query]}' ==="
    puts ""

    results.each_with_index do |chunk, i|
      source = chunk.content_source
      puts "#{i + 1}. [#{source.source_type}] #{source.title}"
      puts "   URL: #{source.source_url}"
      puts "   Preview: #{chunk.chunk_text.truncate(200)}"
      puts ""
    end

    puts "Found #{results.count} results"
  end

  desc "Show RAG statistics"
  task stats: :environment do
    puts "=== RAG Statistics ==="
    puts ""
    puts "Content Sources:"
    ContentSource.source_types.keys.each do |type|
      count = ContentSource.where(source_type: type).count
      puts "  #{type}: #{count}" if count > 0
    end
    puts "  Total: #{ContentSource.count}"
    puts ""
    puts "Content Chunks: #{ContentChunk.count}"
    puts "Embedded Chunks: #{ContentChunk.embedded.count}"
    puts ""
    puts "Sources needing embedding: #{ContentSource.needs_embedding.count}"
  end

  desc "Process body images for all articles"
  task process_article_images: :environment do
    puts "Processing body images for articles..."

    articles = ContentSource.where(source_type: [:news, :blog_post, :substack])
      .where.not(raw_content: nil)
      .where("length(raw_content) > 500")

    total = articles.count
    puts "Found #{total} articles to process"

    processed = 0
    new_images = 0
    errors = 0

    articles.find_each.with_index do |article, idx|
      print "\r[#{idx + 1}/#{total}] Processing: #{article.title&.truncate(50)}..."

      begin
        before_count = article.content_media.count
        processor = ContentMediaProcessor.new(article, verbose: false)
        processor.process
        article.reload
        after_count = article.content_media.count

        added = after_count - before_count
        new_images += added if added > 0
        processed += 1
      rescue => e
        errors += 1
        puts "\n  ERROR: #{e.message}"
      end
    end

    puts "\n\n=== Results ==="
    puts "Processed: #{processed}"
    puts "New images: #{new_images}"
    puts "Errors: #{errors}"
    puts "Total article media: #{ContentMedia.joins(:content_source).where(content_sources: { source_type: [:news, :blog_post, :substack] }).count}"
  end

  desc "Clear all RAG content"
  task clear: :environment do
    puts "WARNING: This will delete all RAG content!"
    print "Type 'yes' to confirm: "
    confirm = STDIN.gets.chomp

    if confirm == "yes"
      ContentChunk.delete_all
      ContentSource.delete_all
      puts "All RAG content deleted"
    else
      puts "Cancelled"
    end
  end
end
