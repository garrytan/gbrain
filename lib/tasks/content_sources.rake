namespace :content_sources do
  desc "Backfill missing media for existing content sources"
  task backfill_media: :environment do
    puts "Backfilling missing media..."

    # Step 1: Process articles missing og:image
    puts "\n=== Articles missing og:image ==="
    articles_without_media = ContentSource.where(source_type: [:news, :substack, :blog_post])
      .left_joins(:content_media)
      .where(content_media: { id: nil })

    total = articles_without_media.count
    puts "Found #{total} articles without media"

    articles_without_media.find_each.with_index do |source, index|
      print "\r  [#{index + 1}/#{total}] Processing #{source.source_url.truncate(50)}..."
      $stdout.flush
      ContentMediaProcessor.process(source, verbose: false)
    end
    puts "\n  Done with articles!"

    # Step 2: Run OCR on images missing extracted_text
    puts "\n=== Running OCR on images without text ==="
    images_without_ocr = ContentMedia.where(media_type: "photo")
      .where(extracted_text: nil)
      .where.not(s3_key: nil)

    total = images_without_ocr.count
    puts "Found #{total} images needing OCR"

    images_without_ocr.find_each.with_index do |media, index|
      print "\r  [#{index + 1}/#{total}] OCR on media #{media.id}..."
      $stdout.flush
      MediaTextExtractor.new(verbose: false).extract_text(media)
    end
    puts "\n  Done with OCR!"

    puts "\nBackfill complete!"
  end

  desc "Re-fetch and process media for tweets (requires X API)"
  task :refetch_tweet_media, [:username, :since_date] => :environment do |t, args|
    username = args[:username]
    since_date = args[:since_date] ? Date.parse(args[:since_date]) : nil
    raise "Username required. Usage: rails content_sources:refetch_tweet_media[username,2026-01-01]" unless username.present?

    x_account = XAccount.find_by!(username: username)
    x_api = XApiService.new

    # Find tweets for this account, optionally filtered by date
    tweets_query = ContentSource.where(source_type: :tweet)
      .where("content_sources.metadata->>'author_username' = ?", username)

    if since_date
      tweets_query = tweets_query.where("published_at >= ?", since_date)
      puts "Checking @#{username} tweets since #{since_date}..."
    else
      puts "Checking ALL @#{username} tweets..."
    end

    # Get tweets without media
    tweets_without_media = tweets_query
      .left_joins(:content_media)
      .where(content_media: { id: nil })
      .order(:published_at)

    total = tweets_without_media.count
    total_tweets = tweets_query.count
    puts "Found #{total} tweets without media (out of #{total_tweets} total)"
    puts "Note: Not all tweets have media attachments. Fetching from X API to check...\n\n"

    processed = 0
    media_found = 0
    errors = 0

    tweets_without_media.find_each.with_index do |source, index|
      tweet_id = source.metadata["tweet_id"]
      next unless tweet_id

      print "\r  [#{index + 1}/#{total}] Checking tweet #{tweet_id} (#{source.published_at&.strftime('%Y-%m-%d')})..."
      $stdout.flush
      processed += 1

      begin
        tweet = x_api.fetch_tweet(tweet_id)
        next unless tweet

        # Check if tweet has media attachments
        media_keys = tweet.dig("attachments", "media_keys")
        if media_keys.present?
          puts "\n    Found #{media_keys.length} media item(s), processing..."
          ContentMediaProcessor.process(source, context: {
            x_api_media: tweet["_media_includes"] || [],
            tweet_data: tweet
          }, verbose: true)
          media_found += 1
        end

        sleep(0.3) # Rate limit protection
      rescue XApiService::ApiError => e
        if e.message.include?("429") || e.message.include?("Rate limited")
          puts "\n    Rate limited, waiting 60s..."
          sleep(60)
          retry
        else
          puts "\n    Error: #{e.message}"
          errors += 1
        end
      end
    end

    puts "\n\n=== Summary ==="
    puts "Checked: #{processed} tweets"
    puts "Found media: #{media_found}"
    puts "Errors: #{errors}"
  end

  desc "Full integrity check for tweets since a date - media, bundles, threads"
  task :integrity_check, [:username, :since_date] => :environment do |t, args|
    username = args[:username]
    since_date = args[:since_date] ? Date.parse(args[:since_date]) : Date.new(2026, 1, 1)
    raise "Username required" unless username.present?

    puts "=== Integrity Check for @#{username} since #{since_date} ===\n\n"

    tweets = ContentSource.where(source_type: :tweet)
      .where("content_sources.metadata->>'author_username' = ?", username)
      .where("published_at >= ?", since_date)
      .order(:published_at)

    total = tweets.count
    puts "Total tweets: #{total}\n\n"

    # Check media coverage
    with_media_ids = ContentMedia.where(content_source_id: tweets.pluck(:id))
      .select(:content_source_id).distinct.pluck(:content_source_id)
    puts "Tweets with media on S3: #{with_media_ids.length}"
    puts "Tweets without media: #{total - with_media_ids.length}"

    # Check bundles
    bundled_ids = ContentBundleItem.where(content_source_id: tweets.pluck(:id))
      .select(:content_source_id).distinct.pluck(:content_source_id)
    puts "Tweets in bundles: #{bundled_ids.length}"
    puts "Tweets not bundled: #{total - bundled_ids.length}"

    # Check conversation_id coverage
    with_convo = tweets.where.not(conversation_id: nil).count
    puts "Tweets with conversation_id: #{with_convo}"
    puts "Tweets without conversation_id: #{total - with_convo}"

    # Check for reposts
    reposts = tweets.where("content_sources.metadata->>'tweet_type' = ?", "retweet").count
    puts "Reposts: #{reposts}"

    # Date breakdown
    puts "\n=== By Month ==="
    tweets.group_by { |t| t.published_at&.strftime("%Y-%m") }.each do |month, month_tweets|
      puts "#{month}: #{month_tweets.count} tweets"
    end
  end
  desc "Canonicalize all existing URLs and merge duplicates"
  task canonicalize_urls: :environment do
    puts "Canonicalizing URLs for all ContentSources..."

    duplicates_merged = 0
    urls_updated = 0

    # Process in batches to handle large datasets
    ContentSource.find_each do |source|
      original_url = source.source_url
      canonical_url = ContentSource.canonicalize_url(original_url)

      next if original_url == canonical_url

      # Check if canonical URL already exists
      existing = ContentSource.find_by(source_url: canonical_url)

      if existing && existing.id != source.id
        # Merge: keep the older one, transfer any relationships
        keeper = existing.created_at < source.created_at ? existing : source
        duplicate = existing.created_at < source.created_at ? source : existing

        puts "  Merging duplicate: #{duplicate.source_url} -> #{keeper.source_url}"

        # Transfer all foreign key relationships (avoiding unique constraint violations)
        TweetLink.where(linked_content_id: duplicate.id).find_each do |link|
          existing = TweetLink.find_by(linked_content_id: keeper.id, x_account_id: link.x_account_id)
          if existing
            link.destroy  # Already have this link to keeper
          else
            link.update_column(:linked_content_id, keeper.id)
          end
        end

        TweetLink.where(tweet_id: duplicate.id).find_each do |link|
          existing = TweetLink.find_by(tweet_id: keeper.id, linked_content_id: link.linked_content_id)
          if existing
            link.destroy
          else
            link.update_column(:tweet_id, keeper.id)
          end
        end

        ArticleCrawl.where(content_source_id: duplicate.id).update_all(content_source_id: keeper.id) rescue nil
        ContentChunk.where(content_source_id: duplicate.id).destroy_all  # Delete chunks, keeper has its own
        ContentBundleItem.where(content_source_id: duplicate.id).destroy_all  # Delete bundle items
        ContentMedia.where(content_source_id: duplicate.id).destroy_all  # Delete media

        # Delete duplicate
        duplicate.destroy
        duplicates_merged += 1
      else
        # Just update the URL
        # Skip validation to avoid uniqueness check issues during batch update
        source.update_column(:source_url, canonical_url)
        urls_updated += 1
        puts "  Updated: #{original_url} -> #{canonical_url}"
      end
    end

    puts ""
    puts "Done!"
    puts "  URLs updated: #{urls_updated}"
    puts "  Duplicates merged: #{duplicates_merged}"
  end

  desc "Find duplicate URLs that would be canonicalized to the same value"
  task find_duplicates: :environment do
    puts "Finding potential duplicate URLs..."

    # Group by canonical URL
    canonical_map = Hash.new { |h, k| h[k] = [] }

    ContentSource.find_each do |source|
      canonical = ContentSource.canonicalize_url(source.source_url)
      canonical_map[canonical] << { id: source.id, original: source.source_url }
    end

    duplicates = canonical_map.select { |_, sources| sources.length > 1 }

    if duplicates.empty?
      puts "No duplicates found!"
    else
      puts "Found #{duplicates.length} groups of duplicates:"
      puts ""

      duplicates.each do |canonical, sources|
        puts "Canonical: #{canonical}"
        sources.each do |s|
          puts "  - ID #{s[:id]}: #{s[:original]}"
        end
        puts ""
      end
    end
  end
end
