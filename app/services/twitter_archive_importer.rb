require "json"

class TwitterArchiveImporter
  # Keywords to identify political/civic content
  POLITICAL_KEYWORDS = %w[
    vote election mayor supervisor prop measure ballot recall referendum
    housing yimby nimby zoning development affordab permitting
    crime safety police homeless fentanyl drug addict
    transit muni bart downtown embarcadero
    sf san\ francisco california governor senator assembly congress
    democrat republican progressive moderate conservative
    tax budget spending bond pension deficit
    education school board sfusd
    permit bureaucra regulation reform
    growsf tippingpoint
    endorsement endorsing endorse
    city\ hall supervisor board
  ].freeze

  attr_reader :archive_path

  def initialize(archive_path)
    @archive_path = archive_path
  end

  # Import political tweets from the archive
  def import
    tweets = parse_archive
    political_tweets = filter_political(tweets)

    puts "Found #{tweets.length} total tweets"
    puts "Found #{political_tweets.length} political/civic tweets"

    results = { success: 0, failed: 0, skipped: 0 }

    political_tweets.each_with_index do |tweet, index|
      tweet_url = "https://x.com/garrytan/status/#{tweet['id']}"

      # Skip if already exists (using canonicalized URL)
      if ContentSource.url_exists?(tweet_url)
        results[:skipped] += 1
        next
      end

      begin
        source = ContentSource.new(
          source_url: tweet_url,
          source_type: :tweet,
          title: truncate_for_title(tweet["full_text"]),
          raw_content: tweet["full_text"],
          author: "Garry Tan",
          published_at: parse_twitter_date(tweet["created_at"]),
          metadata: {
            "retweets" => tweet["retweet_count"],
            "likes" => tweet["favorite_count"],
            "is_reply" => tweet["in_reply_to_status_id"].present?,
            "reply_to" => tweet["in_reply_to_screen_name"],
            "tweet_id" => tweet["id"]
          }
        )
        source.save!

        # Ingest into RAG
        if ContentIngestionService.new(source).ingest
          results[:success] += 1
        else
          results[:failed] += 1
        end

        # Progress update every 50 tweets
        if (index + 1) % 50 == 0
          puts "  Processed #{index + 1}/#{political_tweets.length} tweets"
        end
      rescue => e
        puts "  Error importing tweet #{tweet['id']}: #{e.message}"
        results[:failed] += 1
      end
    end

    results
  end

  # Import only specific tweet IDs
  def import_tweets(tweet_ids)
    tweets = parse_archive
    selected = tweets.select { |t| tweet_ids.include?(t["id"]) }

    results = { success: 0, failed: 0 }

    selected.each do |tweet|
      tweet_url = "https://x.com/garrytan/status/#{tweet['id']}"

      source = ContentSource.find_or_initialize_by(source_url: tweet_url)
      source.assign_attributes(
        source_type: :tweet,
        title: truncate_for_title(tweet["full_text"]),
        raw_content: tweet["full_text"],
        author: "Garry Tan",
        published_at: parse_twitter_date(tweet["created_at"]),
        metadata: {
          "retweets" => tweet["retweet_count"],
          "likes" => tweet["favorite_count"]
        }
      )
      source.save!

      if ContentIngestionService.new(source).ingest
        results[:success] += 1
      else
        results[:failed] += 1
      end
    end

    results
  end

  # Preview what would be imported
  def preview(limit: 20)
    tweets = parse_archive
    political_tweets = filter_political(tweets)

    puts "Total tweets in archive: #{tweets.length}"
    puts "Political/civic tweets: #{political_tweets.length}"
    puts "\nSample tweets (first #{limit}):\n"

    political_tweets.first(limit).each_with_index do |tweet, i|
      date = parse_twitter_date(tweet["created_at"])&.strftime("%Y-%m-%d") || "unknown"
      text = tweet["full_text"].truncate(100)
      puts "#{i + 1}. [#{date}] #{text}"
    end

    political_tweets.length
  end

  # Get stats about the archive
  def stats
    tweets = parse_archive
    political_tweets = filter_political(tweets)

    {
      total_tweets: tweets.length,
      political_tweets: political_tweets.length,
      date_range: date_range(political_tweets),
      top_topics: analyze_topics(political_tweets),
      engagement: calculate_engagement(political_tweets)
    }
  end

  private

  def parse_archive
    tweets_file = find_tweets_file
    raise "Could not find tweets file in archive" unless tweets_file

    content = File.read(tweets_file)

    # Twitter archives have a JS prefix like "window.YTD.tweets.part0 = "
    json_str = content.sub(/^window\.YTD\.tweets\.part\d+ = /, "")
    data = JSON.parse(json_str)

    # Each item is wrapped in a "tweet" key
    data.map { |item| item["tweet"] }.compact
  end

  def find_tweets_file
    # Try different possible paths in Twitter archive structure
    paths = [
      File.join(archive_path, "data", "tweets.js"),
      File.join(archive_path, "data", "tweet.js"),
      File.join(archive_path, "tweets.js"),
      # Twitter archives may have multiple parts
      *Dir.glob(File.join(archive_path, "data", "tweets-part*.js")),
      *Dir.glob(File.join(archive_path, "data", "tweet-part*.js"))
    ]

    paths.find { |p| File.exist?(p) }
  end

  def filter_political(tweets)
    tweets.select do |tweet|
      text = tweet["full_text"].downcase

      # Skip pure retweets (we want original content)
      next false if text.start_with?("rt @")

      # Check for political keywords
      POLITICAL_KEYWORDS.any? { |kw| text.include?(kw) }
    end
  end

  def parse_twitter_date(date_str)
    # Twitter date format: "Mon Jan 15 12:00:00 +0000 2024"
    Time.parse(date_str)
  rescue
    nil
  end

  def truncate_for_title(text)
    # Remove URLs and truncate
    clean = text.gsub(%r{https?://\S+}, "").strip
    clean.truncate(100)
  end

  def date_range(tweets)
    dates = tweets.map { |t| parse_twitter_date(t["created_at"]) }.compact
    return nil if dates.empty?

    {
      earliest: dates.min,
      latest: dates.max
    }
  end

  def analyze_topics(tweets)
    topic_counts = Hash.new(0)

    topic_groups = {
      "housing" => %w[housing yimby nimby zoning development permitting],
      "public_safety" => %w[crime safety police homeless fentanyl drug],
      "elections" => %w[vote election mayor supervisor ballot recall],
      "transit" => %w[transit muni bart downtown],
      "state_politics" => %w[california governor senator assembly],
      "local_politics" => %w[sf san\ francisco board city\ hall]
    }

    tweets.each do |tweet|
      text = tweet["full_text"].downcase
      topic_groups.each do |topic, keywords|
        if keywords.any? { |kw| text.include?(kw) }
          topic_counts[topic] += 1
        end
      end
    end

    topic_counts.sort_by { |_, v| -v }.to_h
  end

  def calculate_engagement(tweets)
    total_retweets = tweets.sum { |t| t["retweet_count"].to_i }
    total_likes = tweets.sum { |t| t["favorite_count"].to_i }

    {
      total_retweets: total_retweets,
      total_likes: total_likes,
      avg_retweets: tweets.any? ? (total_retweets.to_f / tweets.length).round(1) : 0,
      avg_likes: tweets.any? ? (total_likes.to_f / tweets.length).round(1) : 0
    }
  end
end
