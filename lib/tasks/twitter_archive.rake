namespace :twitter_archive do
  # Helper to extract account info from archive
  def self.extract_account_info(archive_dir)
    account_path = File.join(archive_dir, "data", "account.js")
    raise "account.js not found at #{account_path}" unless File.exist?(account_path)

    content = File.read(account_path)
    json_content = content.sub(/^window\.YTD\.account\.part0\s*=\s*/, "")
    account_data = JSON.parse(json_content).first["account"]

    {
      username: account_data["username"],
      user_id: account_data["accountId"],
      display_name: account_data["accountDisplayName"]
    }
  end

  desc "Full import pipeline for Twitter archive (tweets.js + note-tweet.js)"
  task :import, [:archive_dir] => :environment do |t, args|
    archive_dir = args[:archive_dir]
    raise "Archive directory path required. Usage: bin/rails 'twitter_archive:import[/path/to/archive]'" unless archive_dir

    # Extract account info from archive
    account_info = TwitterArchive.extract_account_info(archive_dir)
    username = account_info[:username]
    user_id = account_info[:user_id]
    display_name = account_info[:display_name]

    # Setup logging
    log_dir = Rails.root.join("log/twitter_archive")
    FileUtils.mkdir_p(log_dir)
    main_log = File.open(log_dir.join("import_main.log"), "a")

    log = ->(msg) {
      line = "[#{Time.current.strftime('%Y-%m-%d %H:%M:%S')}] #{msg}"
      puts line
      main_log.puts(line)
      main_log.flush
    }

    log.call "=" * 60
    log.call "TWITTER ARCHIVE IMPORT STARTED"
    log.call "Archive: #{archive_dir}"
    log.call "Account: @#{username} (#{display_name}, ID: #{user_id})"
    log.call "Time: #{Time.current}"
    log.call "=" * 60

    # Update recovery notes
    recovery_file = log_dir.join("RECOVERY_NOTES.md")
    if File.exist?(recovery_file)
      content = File.read(recovery_file)
      content.sub!("**Started:** (will be updated when import starts)", "**Started:** #{Time.current}")
      File.write(recovery_file, content)
    end

    tweets_path = File.join(archive_dir, "data", "tweets.js")
    notes_path = File.join(archive_dir, "data", "note-tweet.js")

    all_tweets = []

    # Phase 1A: Parse tweets.js
    if File.exist?(tweets_path)
      log.call "Phase 1A: Parsing tweets.js..."
      parser = TwitterArchiveImportService.new(tweets_path)
      tweets = parser.parse_and_filter
      log.call "Found #{tweets.count} qualifying tweets (post-June 2021, no RTs, high-engagement replies)"
      all_tweets.concat(tweets)
    else
      log.call "Warning: tweets.js not found at #{tweets_path}"
    end

    # Phase 1B: Parse note-tweet.js
    if File.exist?(notes_path)
      log.call "Phase 1B: Parsing note-tweet.js..."
      note_parser = NoteTweetImportService.new(notes_path)
      notes = note_parser.parse_and_filter
      normalized_notes = notes.map { |n| note_parser.normalize_to_tweet_format(n) }
      log.call "Found #{normalized_notes.count} qualifying note-tweets"
      all_tweets.concat(normalized_notes)
    else
      log.call "Warning: note-tweet.js not found at #{notes_path}"
    end

    log.call ""
    log.call "=" * 60
    log.call "Total content to process: #{all_tweets.count}"
    log.call "=" * 60

    # Snapshot current state
    current_tweets = ContentSource.where(source_type: :tweet).where("metadata->>'author_username' = ?", username).count
    log.call "Current @#{username} tweets in DB: #{current_tweets}"

    # Phase 2: Create ContentSources (with politics filtering)
    log.call ""
    log.call "Phase 2: Creating ContentSources (with LLM politics filtering)..."
    log.call "This will take ~30-45 minutes for #{all_tweets.count} tweets..."
    ingester = TwitterArchiveIngestionService.new(
      all_tweets,
      username: username,
      user_id: user_id,
      display_name: display_name,
      verbose: true
    )
    stats = ingester.ingest_all
    log.call "Ingestion stats: #{stats.inspect}"

    # Phase 3: Enrich with X API context (optional, can be slow)
    if ENV["ENRICH_CONTEXT"] == "1"
      tier = ENV["X_API_TIER"]&.to_sym || :basic
      log.call ""
      log.call "Phase 3: Enriching with X API context (#{tier} tier, ~10s between requests)..."
      enricher = ArchiveContextEnricher.new(verbose: true, tier: tier)
      enricher.enrich_all
    else
      log.call ""
      log.call "Phase 3: Skipping X API enrichment (set ENRICH_CONTEXT=1 to enable)"
    end

    # Phase 4: Crawl URLs (optional, uses Firecrawl credits)
    if ENV["CRAWL_URLS"] == "1"
      log.call ""
      log.call "Phase 4: Crawling URLs..."
      crawler = ArchiveUrlCrawler.new(verbose: true)
      crawler.crawl_all
    else
      log.call ""
      log.call "Phase 4: Skipping URL crawling (set CRAWL_URLS=1 to enable)"
    end

    # Phase 5: Build bundles
    log.call ""
    log.call "Phase 5: Building ContentBundles..."
    ArchiveBundleBuilder.new(verbose: true).build_all

    # Phase 6: Export seeds
    log.call ""
    log.call "Phase 6: Exporting seed files..."
    GarryTweetSeedExporter.new(username: username, verbose: true).export_all

    # Final stats
    final_tweets = ContentSource.where(source_type: :tweet).where("metadata->>'author_username' = ?", username).count
    final_bundles = ContentBundle.count

    log.call ""
    log.call "=" * 60
    log.call "IMPORT COMPLETE!"
    log.call "Time: #{Time.current}"
    log.call "Tweets before: #{current_tweets}, after: #{final_tweets} (+#{final_tweets - current_tweets})"
    log.call "Total bundles: #{final_bundles}"
    log.call "Logs: #{log_dir}"
    log.call "Seeds: db/seeds/#{username}_tweets/"
    log.call "=" * 60

    main_log.close
  end

  desc "Preview archive stats without importing"
  task :preview, [:archive_dir] => :environment do |t, args|
    archive_dir = args[:archive_dir]
    raise "Archive directory path required" unless archive_dir

    tweets_path = File.join(archive_dir, "data", "tweets.js")
    notes_path = File.join(archive_dir, "data", "note-tweet.js")

    if File.exist?(tweets_path)
      puts "=== tweets.js ==="
      parser = TwitterArchiveImportService.new(tweets_path)
      stats = parser.stats
      puts "Total in archive: #{stats[:total_in_archive]}"
      puts "Qualifying tweets: #{stats[:qualifying_tweets]}"
      puts "  Originals: #{stats[:originals]}"
      puts "  Replies (20+ faves): #{stats[:replies_with_engagement]}"
      puts "External URLs: #{stats[:external_urls]}"
      puts "Date range: #{stats[:date_range]&.dig(:earliest)} to #{stats[:date_range]&.dig(:latest)}"
    else
      puts "tweets.js not found at #{tweets_path}"
    end

    if File.exist?(notes_path)
      puts "\n=== note-tweet.js ==="
      note_parser = NoteTweetImportService.new(notes_path)
      stats = note_parser.stats
      puts "Total in archive: #{stats[:total_in_archive]}"
      puts "Qualifying notes: #{stats[:qualifying_notes]}"
      puts "External URLs: #{stats[:external_urls]}"
      puts "Date range: #{stats[:date_range]&.dig(:earliest)} to #{stats[:date_range]&.dig(:latest)}"
    else
      puts "note-tweet.js not found at #{notes_path}"
    end
  end

  desc "Clean up existing non-political tweets from database (set FORCE=1 to skip confirmation)"
  task cleanup_existing: :environment do
    puts "Cleaning up non-political tweets..."
    filter = PoliticsFilterService.new(verbose: true)

    if ENV["FORCE"] == "1"
      # Direct cleanup without preview
      puts "\nRunning cleanup (FORCE=1)..."
      result = filter.cleanup_existing_tweets!
      puts "Done! Kept: #{result[:kept]}, Deleted: #{result[:deleted]}"
    else
      # Interactive mode with preview
      puts "\nAnalyzing existing @garrytan tweets..."
      results = filter.preview_cleanup

      puts "\n" + "=" * 60
      puts "WOULD KEEP: #{results[:keep].count} tweets"
      puts "WOULD DELETE: #{results[:delete].count} tweets"
      puts "=" * 60

      if results[:delete].any?
        puts "\nTweets to delete:"
        results[:delete].each_with_index do |entry, i|
          puts "  #{i + 1}. [#{entry[:category]}] #{entry[:text]}"
          puts "     Reason: #{entry[:reason]}"
        end
      end

      print "\nProceed with deletion? (yes/no): "
      response = $stdin.gets&.chomp

      if response == "yes"
        puts "\nDeleting non-political tweets..."
        filter.cleanup_existing_tweets!
        puts "Done!"
      else
        puts "Aborted."
      end
    end
  end

  desc "Enrich existing archive tweets with X API thread/quote context (standalone)"
  task enrich_context: :environment do
    tier = ENV["X_API_TIER"]&.to_sym || :basic
    log_file = Rails.root.join("log/twitter_archive/stage3_enrich.log")
    FileUtils.mkdir_p(File.dirname(log_file))

    File.open(log_file, "a") do |f|
      enricher = ArchiveContextEnricher.new(verbose: true, tier: tier, log_file: f)
      enricher.enrich_all
    end
  end

  desc "Fetch quoted tweet content for archive quote tweets (standalone)"
  task fetch_quotes: :environment do
    log_file = Rails.root.join("log/twitter_archive/stage3b_quotes.log")
    FileUtils.mkdir_p(File.dirname(log_file))

    File.open(log_file, "a") do |f|
      fetcher = ArchiveQuoteFetcher.new(verbose: true, log_file: f)
      fetcher.fetch_all
    end
  end

  desc "Crawl URLs from existing archive tweets (standalone)"
  task crawl_urls: :environment do
    puts "Crawling URLs from archive tweets..."
    crawler = ArchiveUrlCrawler.new(verbose: true)
    crawler.crawl_all
    puts "Done!"
  end

  desc "Build bundles for existing archive tweets (standalone)"
  task build_bundles: :environment do
    puts "Building ContentBundles for archive tweets..."
    ArchiveBundleBuilder.new(verbose: true).build_all
    puts "Done!"
  end

  desc "Export tweets to seed files. Usage: bin/rails 'twitter_archive:export_seeds[username]' (default: garrytan)"
  task :export_seeds, [:username] => :environment do |t, args|
    username = args[:username] || "garrytan"
    puts "Exporting @#{username} tweets to seed files..."
    GarryTweetSeedExporter.new(username: username, verbose: true).export_all
    puts "Done! Check db/seeds/#{username}_tweets/"
  end

  desc "Verify import results. Usage: bin/rails 'twitter_archive:verify[username]' (default: garrytan)"
  task :verify, [:username] => :environment do |t, args|
    username = args[:username] || "garrytan"

    tweets = ContentSource.where(source_type: :tweet)
      .where("metadata->>'author_username' = ?", username)

    bundles = ContentBundle.joins(:root_content_source)
      .where("content_sources.metadata->>'author_username' = ?", username)

    chunks = ContentChunk.joins(:content_source)
      .where("content_sources.metadata->>'author_username' = ?", username)

    puts "=== @#{username} Content Stats ==="
    puts "ContentSources (tweets): #{tweets.count}"
    puts "  From archive: #{tweets.where("metadata->>'source' LIKE ?", "twitter_archive%").count}"
    puts "  From X API: #{tweets.where("metadata->>'source' NOT LIKE ?", "twitter_archive%").count}"
    puts "ContentBundles: #{bundles.count}"
    puts "  Singles: #{bundles.where(bundle_type: :single).count}"
    puts "  Threads: #{bundles.where(bundle_type: :thread).count}"
    puts "ContentChunks: #{chunks.count}"

    puts "\nDate range:"
    earliest = tweets.minimum(:published_at)
    latest = tweets.maximum(:published_at)
    puts "  Earliest: #{earliest}"
    puts "  Latest: #{latest}"

    # Check for political vs non-political (based on affinity score)
    scored = tweets.where.not(affinity_score: nil)
    puts "\nScoring:"
    puts "  Scored: #{scored.count}"
    puts "  Unscored: #{tweets.count - scored.count}"
    if scored.any?
      puts "  Avg score: #{scored.average(:affinity_score).round(1)}"
      puts "  Score range: #{scored.minimum(:affinity_score)} to #{scored.maximum(:affinity_score)}"
    end
  end

  desc "Import media from archive and upload to S3"
  task import_media: :environment do
    log_file = Rails.root.join("log/twitter_archive/media_import.log")
    FileUtils.mkdir_p(File.dirname(log_file))

    File.open(log_file, "a") do |f|
      importer = ArchiveMediaImporter.new(verbose: true, log_file: f)
      importer.import_all
    end
  end

  desc "Download og:image from crawled articles"
  task download_article_images: :environment do
    log_file = Rails.root.join("log/twitter_archive/article_images.log")
    FileUtils.mkdir_p(File.dirname(log_file))

    File.open(log_file, "a") do |f|
      f.puts "[#{Time.current}] Starting article image download..."
      downloader = ArticleImageDownloader.new(verbose: true, log_file: f)
      stats = downloader.download_all
      f.puts "[#{Time.current}] Final stats: #{stats.inspect}"
    end

    puts "Done! Check log: #{log_file}"
  end

  desc "Verify article images - check which articles have/need images"
  task verify_article_images: :environment do
    total_articles = ContentSource.where(source_type: :news).count
    with_images = ContentSource.where(source_type: :news)
      .where(id: ContentMedia.select(:content_source_id)).count
    with_og_image = ContentSource.where(source_type: :news)
      .where("metadata->>'og:image' IS NOT NULL OR metadata->>'ogImage' IS NOT NULL").count

    puts "=== Article Image Stats ==="
    puts "Total articles: #{total_articles}"
    puts "With og:image in metadata: #{with_og_image}"
    puts "With downloaded image: #{with_images}"
    puts "Missing images: #{total_articles - with_images}"
    puts
    puts "To download missing: bin/rails twitter_archive:download_article_images"
  end

  desc "Run OCR on imported media images"
  task run_ocr: :environment do
    log_file = Rails.root.join("log/twitter_archive/media_ocr.log")
    FileUtils.mkdir_p(File.dirname(log_file))

    File.open(log_file, "a") do |f|
      extractor = MediaTextExtractor.new(verbose: true, log_file: f)
      extractor.extract_all
    end
  end

  desc "Run OCR with worker partitioning (for parallel execution)"
  task :run_ocr_worker, [:worker_id, :total_workers] => :environment do |t, args|
    worker_id = args[:worker_id].to_i
    total_workers = args[:total_workers].to_i

    log_file = Rails.root.join("log/twitter_archive/media_ocr_w#{worker_id}.log")
    FileUtils.mkdir_p(File.dirname(log_file))

    File.open(log_file, "a") do |f|
      extractor = MediaTextExtractor.new(
        verbose: true,
        log_file: f,
        worker_id: worker_id,
        total_workers: total_workers
      )
      extractor.extract_all
    end
  end

  desc "Run OCR with 5 parallel workers"
  task run_ocr_parallel: :environment do
    total_workers = 5
    pids = []

    puts "[OCR] Starting #{total_workers} parallel workers..."
    puts "[OCR] To stop all: touch tmp/.kill.ocr.0 (or .1, .2, etc for individual workers)"
    puts "[OCR] Logs: log/twitter_archive/media_ocr_w{0-4}.log"
    puts

    total_workers.times do |i|
      pid = spawn("bin/rails 'twitter_archive:run_ocr_worker[#{i},#{total_workers}]'",
                  out: "/dev/null", err: "/dev/null")
      pids << pid
      puts "[OCR] Started worker #{i} (PID: #{pid})"
    end

    puts
    puts "[OCR] All workers started. Monitor with:"
    puts "  tail -f log/twitter_archive/media_ocr_w*.log"
    puts
    puts "Waiting for workers to complete..."

    pids.each { |pid| Process.wait(pid) }
    puts "[OCR] All workers completed!"
  end

  desc "Sample classify tweets for testing the politics filter"
  task :sample_classify, [:archive_dir, :count] => :environment do |t, args|
    archive_dir = args[:archive_dir]
    count = (args[:count] || 20).to_i

    tweets_path = File.join(archive_dir, "data", "tweets.js")
    raise "tweets.js not found" unless File.exist?(tweets_path)

    parser = TwitterArchiveImportService.new(tweets_path)
    tweets = parser.parse_and_filter.sample(count)

    filter = PoliticsFilterService.new(verbose: true)

    puts "=== Sample Classification (#{count} tweets) ==="
    political = 0
    non_political = 0

    tweets.each_with_index do |tweet, i|
      result = filter.classify_tweet(tweet)
      status = result[:is_political] ? "POLITICAL" : "NON-POLITICAL"

      if result[:is_political]
        political += 1
      else
        non_political += 1
      end

      puts "\n#{i + 1}. [#{status}] (#{result[:category]})"
      puts "   #{tweet['full_text']&.truncate(100)}"
      puts "   Reason: #{result[:reason]}"

      sleep(0.1)
    end

    puts "\n" + "=" * 60
    puts "Summary: #{political} political, #{non_political} non-political"
  end
end
