# frozen_string_literal: true

namespace :reingest do
  desc "Re-ingest worthy bundles from X API, recrawl links, download images, OCR, and regenerate posts"
  task worthy_bundles: :environment do
    include GracefulShutdown

    def kill_file_name = "reingest"

    start_time = Time.current
    cleanup_kill_file

    # Find worthy bundles since Jan 1 2026
    bundles = ContentBundle.joins(:root_content_source)
      .where(post_worthy: true)
      .where("content_sources.published_at >= ?", Date.new(2026, 1, 1))
      .order("content_sources.published_at DESC")

    total = bundles.count
    log "=== Re-ingesting #{total} worthy bundles ==="
    log "To stop gracefully: touch tmp/.kill.reingest"
    log ""

    x_api = XApiService.new
    stats = { refreshed: 0, urls_crawled: 0, images_processed: 0, posts_generated: 0, errors: 0 }

    bundles.each_with_index do |bundle, idx|
      if should_stop?
        log_shutdown(->(msg) { log(msg) })
        break
      end

      pct = ((idx + 1).to_f / total * 100).round(1)
      root = bundle.root_content_source
      log "[#{idx + 1}/#{total}] (#{pct}%) Bundle #{bundle.id} - #{root.source_url.split('/').last}"

      begin
        # 1. Re-fetch all tweets in bundle from X API
        refreshed = refresh_bundle_tweets(bundle, x_api)
        stats[:refreshed] += refreshed
        log "  Refreshed #{refreshed} tweets"

        # 2. Crawl any URLs that weren't previously crawled
        urls_crawled = crawl_missing_urls(bundle, x_api)
        stats[:urls_crawled] += urls_crawled
        log "  Crawled #{urls_crawled} URLs" if urls_crawled > 0

        # 3. Process images (download + OCR) for all sources including linked articles
        images = process_all_images(bundle)
        stats[:images_processed] += images
        log "  Processed #{images} images" if images > 0

        # 4. Delete old post and regenerate
        old_post = Post.find_by(content_bundle_id: bundle.id)
        if old_post
          old_title = old_post.title
          old_post.destroy
          log "  Deleted old post: #{old_title.truncate(40)}"
        end

        new_post = PostGenerationService.new(bundle).generate!
        stats[:posts_generated] += 1
        log "  Generated: #{new_post.title.truncate(50)}"
        log "  Featured image: #{new_post.featured_image.attached? ? 'YES' : 'NO'}"

      rescue => e
        stats[:errors] += 1
        log "  ERROR: #{e.message}"
        Rails.logger.error "[Reingest] Bundle #{bundle.id}: #{e.message}\n#{e.backtrace.first(3).join("\n")}"
      end

      log ""
    end

    duration = Time.current - start_time
    log "=== Complete ==="
    log "Duration: #{duration.round(1)}s"
    log "Tweets refreshed: #{stats[:refreshed]}"
    log "URLs crawled: #{stats[:urls_crawled]}"
    log "Images processed: #{stats[:images_processed]}"
    log "Posts generated: #{stats[:posts_generated]}"
    log "Errors: #{stats[:errors]}"
  end

  def refresh_bundle_tweets(bundle, x_api)
    count = 0

    bundle.content_sources.where(source_type: :tweet).each do |source|
      tweet_id = source.metadata&.dig("tweet_id") || source.source_url.split("/").last
      next unless tweet_id

      begin
        tweet = x_api.fetch_tweet(tweet_id)
        next unless tweet

        # Get full text
        full_text = x_api.full_text(tweet)

        # Rebuild content with full quoted tweet text if applicable
        content = build_full_content(tweet, x_api)

        # Update if different
        if source.raw_content != content
          source.update!(raw_content: content)
          count += 1
        end

        # Update metadata with fresh data
        source.update!(
          metadata: source.metadata.merge(
            "public_metrics" => tweet["public_metrics"],
            "has_note_tweet" => tweet["note_tweet"].present?
          )
        )
      rescue XApiService::ApiError => e
        Rails.logger.warn "[Reingest] Could not fetch tweet #{tweet_id}: #{e.message}"
      end
    end

    count
  end

  def build_full_content(tweet, x_api)
    full_text = x_api.full_text(tweet)
    tweet_type = determine_tweet_type(tweet)

    if tweet_type == :quote && tweet["referenced_tweets"]
      quoted = tweet["referenced_tweets"].find { |r| r["type"] == "quoted" }
      if quoted && quoted["tweet"]
        quoted_author = quoted.dig("tweet", "author", "username") || "unknown"
        quoted_text = x_api.full_text(quoted["tweet"])
        return full_text + "\n\n[Quoting @#{quoted_author}]:\n" + quoted_text
      end
    elsif tweet_type == :retweet && tweet["referenced_tweets"]
      retweeted = tweet["referenced_tweets"].find { |r| r["type"] == "retweeted" }
      if retweeted && retweeted["tweet"]
        rt_author = retweeted.dig("tweet", "author", "username") || "unknown"
        rt_text = x_api.full_text(retweeted["tweet"])
        return full_text + "\n\n[Reposted from @#{rt_author}]:\n" + rt_text
      end
    end

    full_text
  end

  def determine_tweet_type(tweet)
    referenced = tweet["referenced_tweets"]
    return :original if referenced.blank?

    ref_types = referenced.map { |r| r["type"] }
    if ref_types.include?("retweeted")
      :retweet
    elsif ref_types.include?("quoted")
      :quote
    elsif ref_types.include?("replied_to")
      :reply
    else
      :original
    end
  end

  def crawl_missing_urls(bundle, x_api)
    count = 0
    x_account = XAccount.find_by(username: "garrytan")

    bundle.content_sources.where(source_type: :tweet).each do |source|
      tweet_id = source.metadata&.dig("tweet_id") || source.source_url.split("/").last

      begin
        tweet = x_api.fetch_tweet(tweet_id)
        next unless tweet

        urls = x_api.extract_urls(tweet)

        urls.each do |url|
          # Skip if already have this linked article
          next if source.linked_articles.exists?(source_url: url)

          # Check if URL already exists - if so, just create the TweetLink
          existing_source = ContentSource.find_by(source_url: url)
          if existing_source
            if x_account
              TweetLink.find_or_create_by!(
                tweet: source,
                linked_content: existing_source,
                x_account: x_account
              ) do |link|
                link.sentiment = "positive"
              end
            end
            # Process og:image if missing
            if existing_source.content_media.empty?
              ContentMediaProcessor.process(existing_source)
            end
            next
          end

          # Crawl the URL
          begin
            article_data = FirecrawlService.scrape(url)
            next if article_data[:content].blank?

            linked_source = ContentSource.create!(
              source_url: url,
              source_type: determine_source_type(url),
              title: article_data[:title],
              author: article_data[:author],
              raw_content: article_data[:content],
              published_at: article_data[:published_at],
              metadata: article_data[:metadata].merge(
                linked_from_tweet: source.id,
                crawled_via: "reingest_task"
              )
            )

            # Create TweetLink
            if x_account
              TweetLink.find_or_create_by!(
                tweet: source,
                linked_content: linked_source,
                x_account: x_account
              ) do |link|
                link.sentiment = "positive"
              end
            end

            count += 1
          rescue FirecrawlService::Error => e
            Rails.logger.warn "[Reingest] Could not crawl #{url}: #{e.message}"
          end
        end
      rescue XApiService::ApiError
        # Already logged above
      end
    end

    count
  end

  def determine_source_type(url)
    uri = URI.parse(url)
    host = uri.host.to_s.downcase

    if host.include?("substack.com")
      :substack
    elsif host.include?("sfstandard.com") || host.include?("sfexaminer.com") ||
          host.include?("sfchronicle.com") || host.include?("missionlocal.org")
      :news
    else
      :blog_post
    end
  rescue URI::InvalidURIError
    :blog_post
  end

  def process_all_images(bundle)
    count = 0

    # Process images for all tweets in bundle
    bundle.content_sources.each do |source|
      source.content_media.where(extracted_text: nil).each do |media|
        next unless media.photo?
        next unless media.file.attached?

        MediaTextExtractor.new.extract_text(media)
        count += 1
      end

      # Process images for linked articles
      source.linked_articles.each do |article|
        # Download og:image if missing
        if article.content_media.empty?
          ContentMediaProcessor.process(article)
        end

        # OCR any unprocessed images
        article.content_media.where(extracted_text: nil).each do |media|
          next unless media.photo?
          next unless media.file.attached?

          MediaTextExtractor.new.extract_text(media)
          count += 1
        end
      end
    end

    count
  end

  def log(msg)
    timestamp = Time.current.strftime("%Y-%m-%d %H:%M:%S")
    line = "[#{timestamp}] [Reingest] #{msg}"
    puts line
    $stdout.flush

    # Also log to file
    File.open(Rails.root.join("log/reingest.log"), "a") do |f|
      f.puts line
      f.flush
    end
  end
end
