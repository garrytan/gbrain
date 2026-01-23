class XIngestionJob < ApplicationJob
  queue_as :default

  def perform(x_account_id)
    x_account = XAccount.find(x_account_id)
    return unless x_account.active?

    Rails.logger.info "[XIngestionJob] Starting sync for @#{x_account.username}..."

    service = XApiService.new

    # Ensure we have the user_id
    if x_account.user_id.blank?
      user_data = service.lookup_user(x_account.username)
      if user_data
        x_account.update!(
          user_id: user_data["id"],
          display_name: user_data["name"]
        )
      else
        Rails.logger.error "[XIngestionJob] Could not lookup user @#{x_account.username}"
        return
      end
    end

    # Fetch tweets since last sync
    tweets = service.fetch_user_tweets(
      user_id: x_account.user_id,
      since_id: x_account.last_tweet_id
    )

    Rails.logger.info "[XIngestionJob] Found #{tweets.count} new tweets for @#{x_account.username}"

    tweets.each do |tweet|
      process_tweet(tweet, x_account, service)
    end

    # Update last sync info
    if tweets.any?
      x_account.update!(
        last_tweet_id: tweets.first["id"],
        last_synced_at: Time.current
      )
    else
      x_account.update!(last_synced_at: Time.current)
    end

    Rails.logger.info "[XIngestionJob] Completed sync for @#{x_account.username}"

  rescue XApiService::ApiError => e
    Rails.logger.error "[XIngestionJob] API error for @#{x_account.username}: #{e.message}"
    raise
  end

  private

  def process_tweet(tweet, x_account, service)
    tweet_id = tweet["id"]
    tweet_url = "https://x.com/#{x_account.username}/status/#{tweet_id}"

    # Skip if we already have this tweet
    return if ContentSource.exists?(source_url: tweet_url)

    Rails.logger.info "[XIngestionJob] Processing tweet #{tweet_id}..."

    # Determine tweet type
    tweet_type = determine_tweet_type(tweet)

    # Build content from tweet
    content = build_tweet_content(tweet, tweet_type)

    # Create ContentSource for the tweet
    tweet_source = ContentSource.create!(
      source_url: tweet_url,
      source_type: :tweet,
      title: "Tweet by @#{x_account.username}",
      author: x_account.display_name || x_account.username,
      raw_content: content,
      published_at: Time.parse(tweet["created_at"]),
      organization: x_account.organization,
      metadata: {
        tweet_id: tweet_id,
        author_username: x_account.username,
        tweet_type: tweet_type,
        public_metrics: tweet["public_metrics"],
        referenced_tweets: tweet["referenced_tweets"]&.map { |r| { type: r["type"], id: r["id"] } }
      }
    )

    # Ingest tweet content
    ContentIngestionService.new(tweet_source).ingest

    # Score the tweet itself if it's original content
    if tweet_type == :original && x_account.is_garry?
      AffinityScoreAgent.new(tweet_source).score!
    end

    # Extract and crawl linked URLs
    urls = service.extract_urls(tweet)
    urls.each do |url|
      crawl_linked_url(url, tweet_source, x_account)
    end

  rescue => e
    Rails.logger.error "[XIngestionJob] Failed to process tweet #{tweet['id']}: #{e.message}"
    Rails.logger.error e.backtrace.first(5).join("\n")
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

  def build_tweet_content(tweet, tweet_type)
    parts = []
    parts << tweet["text"]

    if tweet_type == :quote && tweet.dig("referenced_tweets")
      quoted = tweet["referenced_tweets"].find { |r| r["type"] == "quoted" }
      if quoted && quoted["tweet"]
        quoted_author = quoted.dig("tweet", "author", "username") || "unknown"
        quoted_text = quoted.dig("tweet", "text") || ""
        parts << "\n\n[Quoting @#{quoted_author}]:\n#{quoted_text}"
      end
    elsif tweet_type == :retweet && tweet.dig("referenced_tweets")
      retweeted = tweet["referenced_tweets"].find { |r| r["type"] == "retweeted" }
      if retweeted && retweeted["tweet"]
        rt_author = retweeted.dig("tweet", "author", "username") || "unknown"
        rt_text = retweeted.dig("tweet", "text") || ""
        parts << "\n\n[Reposted from @#{rt_author}]:\n#{rt_text}"
      end
    end

    parts.join
  end

  def crawl_linked_url(url, tweet_source, x_account)
    # Check if we already have this URL (canonicalized)
    existing_source = ContentSource.find_by_url(url)

    if existing_source
      # Create link between tweet and existing content
      create_tweet_link(tweet_source, existing_source, x_account)
      return
    end

    Rails.logger.info "[XIngestionJob] Crawling linked URL: #{url}"

    begin
      article_data = FirecrawlService.scrape(url)

      return unless article_data[:content].present?

      # Find organization from URL pattern
      org = OrganizationMatcher.find_for_url(url)

      linked_source = ContentSource.create!(
        source_url: url,
        source_type: determine_source_type(url),
        title: article_data[:title],
        author: article_data[:author],
        raw_content: article_data[:content],
        published_at: article_data[:published_at],
        organization: org,
        metadata: article_data[:metadata].merge(
          linked_from_tweet: tweet_source.id,
          crawled_via: "x_link"
        )
      )

      ContentIngestionService.new(linked_source).ingest

      # Create the link
      create_tweet_link(tweet_source, linked_source, x_account)

      # Score the linked content
      AffinityScoreAgent.new(linked_source).score!

    rescue FirecrawlService::Error => e
      Rails.logger.error "[XIngestionJob] Failed to crawl #{url}: #{e.message}"
    rescue => e
      Rails.logger.error "[XIngestionJob] Unexpected error crawling #{url}: #{e.message}"
    end
  end

  def create_tweet_link(tweet_source, linked_source, x_account)
    # Analyze sentiment of the tweet toward the linked content
    sentiment_result = AffinityScoreAgent.analyze_tweet_sentiment(
      tweet_text: tweet_source.raw_content,
      article_title: linked_source.title || linked_source.source_url,
      username: x_account.username
    )

    TweetLink.find_or_create_by!(
      tweet: tweet_source,
      linked_content: linked_source,
      x_account: x_account
    ) do |link|
      link.sentiment = sentiment_result[:sentiment]
      link.commentary = sentiment_result[:commentary]
      link.sentiment_confidence = sentiment_result[:confidence]
    end

    # Re-score the linked content now that we have a new signal
    if linked_source.affinity_score.present?
      AffinityScoreAgent.new(linked_source).score!
    end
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
end
