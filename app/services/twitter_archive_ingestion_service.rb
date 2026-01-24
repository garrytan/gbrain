# Creates ContentSources from parsed Twitter archive tweets
# Matches the format of X API-ingested tweets for consistency
# Uses LLM filtering to only import political/civic content
class TwitterArchiveIngestionService
  attr_reader :tweets, :verbose, :username, :user_id, :display_name

  def initialize(tweets, username:, user_id:, display_name:, verbose: false, skip_politics_filter: false)
    @tweets = tweets
    @username = username
    @user_id = user_id
    @display_name = display_name
    @x_account = XAccount.find_by(username: username)
    @organization = @x_account&.organization
    @verbose = verbose
    @skip_politics_filter = skip_politics_filter
    @stats = { created: 0, skipped: 0, failed: 0, filtered_out: 0 }
    @politics_filter = PoliticsFilterService.new(verbose: verbose)
    @logger = ArchiveImportLogger.new("stage1_import")
  end

  # Ingest all tweets (with optional politics filtering)
  def ingest_all
    tweets_to_process = @skip_politics_filter ? tweets : filter_political_tweets

    @logger.log_start(tweets_to_process.count)

    tweets_to_process.each_with_index do |tweet, index|
      @logger.log_progress(index + 1, tweets_to_process.count, "#{tweet['id_str']}")
      ingest_tweet(tweet)
    end

    @logger.log_complete(@stats)
    @stats
  end

  # Filter tweets to only political/civic content
  def filter_political_tweets
    filter_logger = ArchiveImportLogger.new("stage1_filter")
    filter_logger.log_start(tweets.count)

    political_tweets = []

    tweets.each_with_index do |tweet, index|
      result = @politics_filter.classify_tweet(tweet)

      if result[:is_political]
        political_tweets << tweet
        filter_logger.log_progress(index + 1, tweets.count, "KEEP (#{result[:category]}): #{tweet['full_text']&.truncate(40)}")
      else
        @stats[:filtered_out] += 1
        filter_logger.log_progress(index + 1, tweets.count, "SKIP (#{result[:category]}): #{tweet['full_text']&.truncate(40)}")
      end

      # Rate limit to avoid hitting API limits
      sleep(0.1) if index % 10 == 9
    end

    filter_logger.log_complete({ political: political_tweets.count, filtered_out: @stats[:filtered_out] })
    political_tweets
  end

  # Ingest a single tweet
  def ingest_tweet(archive_tweet)
    tweet_id = archive_tweet["id_str"]
    url = "https://x.com/#{username}/status/#{tweet_id}"

    # Skip if already exists
    if ContentSource.url_exists?(url)
      @stats[:skipped] += 1
      return nil
    end

    # Create ContentSource
    source = ContentSource.create!(
      source_url: url,
      source_type: :tweet,
      title: "Tweet by @#{username}",
      author: display_name,
      raw_content: build_raw_content(archive_tweet),
      published_at: parse_date(archive_tweet),
      organization: @organization,
      in_reply_to_tweet_id: archive_tweet["in_reply_to_status_id"],
      metadata: build_metadata(archive_tweet)
    )

    # Chunk and embed
    ContentIngestionService.new(source).ingest

    @stats[:created] += 1
    source
  rescue => e
    log "[Archive] Failed to create #{tweet_id}: #{e.message}"
    @stats[:failed] += 1
    nil
  end

  private

  def build_metadata(tweet)
    is_note = tweet["_source"] == "note_tweet"
    {
      "tweet_id" => tweet["id_str"],
      "author_id" => user_id,
      "author_username" => username,
      "author_name" => display_name,
      "tweet_type" => is_note ? "note" : determine_tweet_type(tweet),
      "public_metrics" => {
        "like_count" => tweet["favorite_count"].to_i,
        "retweet_count" => tweet["retweet_count"].to_i
      },
      "source" => is_note ? "twitter_archive_note" : "twitter_archive",
      "in_reply_to_user_id" => tweet["in_reply_to_user_id_str"],
      "in_reply_to_status_id" => tweet["in_reply_to_status_id"]
    }
  end

  def build_raw_content(tweet)
    text = tweet["full_text"] || ""
    # Expand t.co URLs to full URLs
    (tweet.dig("entities", "urls") || []).each do |url_entity|
      short_url = url_entity["url"]
      expanded_url = url_entity["expanded_url"]
      text = text.gsub(short_url, expanded_url) if short_url && expanded_url
    end
    text
  end

  def determine_tweet_type(tweet)
    return "reply" if tweet["in_reply_to_status_id"].present?
    return "quote" if has_quote_url?(tweet)
    "original"
  end

  def has_quote_url?(tweet)
    (tweet.dig("entities", "urls") || []).any? do |url|
      url["expanded_url"]&.match?(%r{x\.com/\w+/status/\d+|twitter\.com/\w+/status/\d+})
    end
  end

  def parse_date(tweet)
    date_str = tweet["created_at"]
    return nil if date_str.blank?

    # Note-tweets use ISO8601, regular tweets use Twitter's format
    if tweet["_source"] == "note_tweet"
      Time.parse(date_str)
    else
      Time.strptime(date_str, "%a %b %d %H:%M:%S %z %Y")
    end
  rescue ArgumentError
    nil
  end

  def log(message)
    if verbose
      puts message
      $stdout.flush
    end
    Rails.logger.info message
  end
end
