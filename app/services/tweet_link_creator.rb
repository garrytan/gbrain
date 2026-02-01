class TweetLinkCreator
  # Use ID to avoid class reloading issues in long-running processes
  def initialize(x_account:)
    @x_account_id = x_account.is_a?(XAccount) ? x_account.id : x_account
  end

  def x_account
    @x_account_id ? XAccount.find(@x_account_id) : nil
  end

  # Collect URLs from a tweet for later crawling
  # Returns array of {url:, tweet_source:} hashes
  def collect_urls(tweet, source, x_api_service)
    urls = x_api_service.extract_all_urls(tweet)
    urls.map { |url| { url: url, tweet_source: source } }
  end

  # Create a TweetLink between a tweet and linked content
  def create(tweet_source, linked_source)
    # Check if link already exists for this x_account + linked_content
    # (uniqueness is scoped to those two fields, not tweet)
    existing = TweetLink.find_by(linked_content: linked_source, x_account: x_account)
    if existing
      # Update the tweet reference if this is a newer/different tweet
      existing.update(tweet: tweet_source) if existing.tweet_id != tweet_source.id
      return existing
    end

    sentiment_result = AffinityScoreAgent.analyze_tweet_sentiment(
      tweet_text: tweet_source.raw_content,
      article_title: linked_source.title || linked_source.source_url,
      username: x_account.username
    )

    link = TweetLink.create!(
      tweet: tweet_source,
      linked_content: linked_source,
      x_account: x_account,
      sentiment: sentiment_result[:sentiment],
      commentary: sentiment_result[:commentary],
      sentiment_confidence: sentiment_result[:confidence]
    )

    # Re-score linked content if it already has a score
    if linked_source.affinity_score.present?
      AffinityScoreAgent.new(linked_source).score!
    end

    link
  rescue ActiveRecord::RecordNotUnique, ActiveRecord::RecordInvalid => e
    # Race condition - another process created the link, return existing
    TweetLink.find_by!(linked_content: linked_source, x_account: x_account)
  end
end
