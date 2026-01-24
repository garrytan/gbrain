# Parses tweets.js from a Twitter archive and filters tweets for import
# Filters: June 2021+, no pure retweets, replies must have 20+ favorites
class TwitterArchiveImportService
  CUTOFF_DATE = Date.new(2021, 6, 1)
  MIN_REPLY_FAVORITES = 20

  attr_reader :archive_path

  def initialize(archive_path)
    @archive_path = archive_path
  end

  # Parse and filter tweets from the archive
  # Returns array of tweet hashes meeting all criteria
  def parse_and_filter
    tweets = parse_archive

    tweets.select do |tweet|
      published_at = parse_twitter_date(tweet["created_at"])
      next false if published_at.nil? || published_at < CUTOFF_DATE

      # Skip pure retweets
      is_retweet = tweet["full_text"]&.start_with?("RT @")
      next false if is_retweet

      # Replies must have 20+ favorites
      is_reply = tweet["in_reply_to_status_id"].present?
      if is_reply
        favorite_count = tweet["favorite_count"].to_i
        next false if favorite_count < MIN_REPLY_FAVORITES
      end

      true
    end
  end

  # Parse the archive file and return all tweets
  def parse_archive
    raise "Archive file not found: #{archive_path}" unless File.exist?(archive_path)

    content = File.read(archive_path)
    # Twitter archives have a JS prefix like "window.YTD.tweets.part0 = "
    json_content = content.sub(/^window\.YTD\.tweets\.part\d+\s*=\s*/, "")
    JSON.parse(json_content).map { |item| item["tweet"] }.compact
  end

  # Get stats about the archive without importing
  def stats
    tweets = parse_archive
    filtered = parse_and_filter

    originals = filtered.count { |t| t["in_reply_to_status_id"].nil? }
    replies = filtered.count { |t| t["in_reply_to_status_id"].present? }

    urls = filtered.flat_map { |t| extract_external_urls(t) }

    {
      total_in_archive: tweets.count,
      qualifying_tweets: filtered.count,
      originals: originals,
      replies_with_engagement: replies,
      external_urls: urls.uniq.count,
      date_range: date_range(filtered)
    }
  end

  private

  def parse_twitter_date(date_str)
    return nil unless date_str.present?
    Time.strptime(date_str, "%a %b %d %H:%M:%S %z %Y")
  rescue ArgumentError
    nil
  end

  def date_range(tweets)
    dates = tweets.filter_map { |t| parse_twitter_date(t["created_at"]) }
    return nil if dates.empty?

    {
      earliest: dates.min,
      latest: dates.max
    }
  end

  def extract_external_urls(tweet)
    (tweet.dig("entities", "urls") || []).filter_map do |url_entity|
      expanded_url = url_entity["expanded_url"]
      next if expanded_url.blank?
      next if expanded_url.match?(/x\.com|twitter\.com|t\.co/)
      expanded_url
    end
  end
end
