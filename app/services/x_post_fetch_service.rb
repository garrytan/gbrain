# Fetches tweets from X API and caches in x_posts table
# This is a thin wrapper - just caches raw JSON, nothing else
class XPostFetchService
  def initialize(x_account)
    @x_account = x_account
    @x_api = XApiService.new
  end

  # Fetch and cache tweets. Returns { total:, new:, cached: }
  def fetch(since_date: nil)
    tweets = @x_api.search_user_tweets(
      username: @x_account.username,
      start_time: since_date,
      include_retweets: true
    )

    stats = { total: tweets.count, new: 0, cached: 0 }

    tweets.each do |tweet|
      if cache_tweet(tweet)
        stats[:new] += 1
      else
        stats[:cached] += 1
      end
    end

    stats
  end

  # Cache a single tweet. Returns the XPost if new, nil if already cached.
  def cache_tweet(tweet)
    tweet_id = tweet["id"]
    return nil if XPost.exists?(tweet_id: tweet_id)

    author = tweet.dig("author", "username") || @x_account.username

    XPost.find_or_create_by!(tweet_id: tweet_id) do |xpost|
      xpost.author_username = author
      xpost.author_id = tweet["author_id"]
      xpost.text = @x_api.full_text(tweet)
      xpost.tweeted_at = Time.parse(tweet["created_at"])
      xpost.raw_api_response = tweet
      xpost.conversation_id = tweet["conversation_id"]
      xpost.x_account = @x_account
    end
  rescue ActiveRecord::RecordNotUnique
    nil  # Rare race condition, already cached
  end
end
