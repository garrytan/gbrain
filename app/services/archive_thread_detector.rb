# Detects self-reply threads in Twitter archive data
# Groups tweets into threads by finding self-replies (where in_reply_to_user_id matches author)
class ArchiveThreadDetector
  GARRY_USER_ID = "14386507".freeze

  attr_reader :tweets

  def initialize(tweets)
    @tweets = tweets
    @tweet_index = tweets.index_by { |t| t["id_str"] }
  end

  # Group tweets into threads
  # Returns hash of { thread_root_id => [array of tweets in thread order] }
  def detect_threads
    threads = {}
    processed = Set.new

    @tweets.each do |tweet|
      next if processed.include?(tweet["id_str"])

      # Find the root of this thread
      root = find_thread_root(tweet)
      thread_id = root["id_str"]

      # Collect all tweets in this thread
      threads[thread_id] ||= []
      collect_thread_tweets(root, threads[thread_id], processed)
    end

    # Only return actual threads (more than 1 tweet)
    threads.select { |_, tweets| tweets.length > 1 }
  end

  # Check if a tweet is part of a thread (either starts or continues one)
  def is_thread_tweet?(tweet)
    # Is it a self-reply?
    return true if is_self_reply?(tweet)

    # Does it have children that are self-replies?
    has_thread_children?(tweet)
  end

  private

  def find_thread_root(tweet)
    current = tweet
    while current["in_reply_to_status_id"].present? && is_self_reply?(current)
      parent = @tweet_index[current["in_reply_to_status_id"]]
      break unless parent
      current = parent
    end
    current
  end

  def collect_thread_tweets(root, collection, processed)
    return if processed.include?(root["id_str"])

    collection << root
    processed.add(root["id_str"])

    # Find all direct self-replies to this tweet
    children = @tweets.select do |t|
      t["in_reply_to_status_id"] == root["id_str"] && is_self_reply?(t)
    end

    # Sort by created_at to maintain thread order
    sorted_children = children.sort_by do |t|
      parse_twitter_date(t["created_at"]) || Time.at(0)
    end

    sorted_children.each { |child| collect_thread_tweets(child, collection, processed) }
  end

  def is_self_reply?(tweet)
    in_reply_to_user = tweet["in_reply_to_user_id_str"]
    return false if in_reply_to_user.blank?

    # For archive tweets, we don't have author_id directly,
    # but since all tweets are from garrytan's archive, we can check against GARRY_USER_ID
    in_reply_to_user == GARRY_USER_ID
  end

  def has_thread_children?(tweet)
    tweet_id = tweet["id_str"]
    @tweets.any? do |t|
      t["in_reply_to_status_id"] == tweet_id && is_self_reply?(t)
    end
  end

  def parse_twitter_date(date_str)
    return nil unless date_str.present?

    # Handle both ISO8601 (note-tweets) and Twitter format
    if date_str.include?("T")
      Time.parse(date_str)
    else
      Time.strptime(date_str, "%a %b %d %H:%M:%S %z %Y")
    end
  rescue ArgumentError
    nil
  end
end
