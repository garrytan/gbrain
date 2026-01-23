require "net/http"
require "json"

class XApiService
  BASE_URL = "https://api.twitter.com/2".freeze

  TWEET_FIELDS = %w[
    author_id
    conversation_id
    created_at
    entities
    in_reply_to_user_id
    public_metrics
    referenced_tweets
    text
  ].freeze

  TWEET_EXPANSIONS = %w[
    author_id
    referenced_tweets.id
    referenced_tweets.id.author_id
    attachments.media_keys
  ].freeze

  USER_FIELDS = %w[
    id
    name
    username
    description
    public_metrics
  ].freeze

  class ApiError < StandardError
    attr_reader :response

    def initialize(message, response = nil)
      super(message)
      @response = response
    end
  end

  def initialize
    @bearer_token = Rails.application.credentials.dig(:x, :bearer_token)
    raise "X API bearer token not configured" if @bearer_token.blank?
  end

  # Lookup user ID from username
  def lookup_user(username)
    uri = URI("#{BASE_URL}/users/by/username/#{username}")
    uri.query = URI.encode_www_form(
      "user.fields" => USER_FIELDS.join(",")
    )

    response = make_request(uri)
    response["data"]
  end

  # Fetch recent tweets from a user's timeline
  def fetch_user_tweets(username: nil, user_id: nil, max_results: 100, since_id: nil)
    raise ArgumentError, "Must provide username or user_id" if username.blank? && user_id.blank?

    # Get user_id from username if not provided
    if user_id.blank?
      user = lookup_user(username)
      return [] unless user
      user_id = user["id"]
    end

    uri = URI("#{BASE_URL}/users/#{user_id}/tweets")

    params = {
      "max_results" => [max_results, 100].min,  # API max is 100
      "tweet.fields" => TWEET_FIELDS.join(","),
      "expansions" => TWEET_EXPANSIONS.join(","),
      "user.fields" => USER_FIELDS.join(",")
    }
    params["since_id"] = since_id if since_id.present?

    uri.query = URI.encode_www_form(params)

    response = make_request(uri)
    tweets = response["data"] || []
    includes = response["includes"] || {}

    # Enrich tweets with expanded data
    tweets.map { |tweet| enrich_tweet(tweet, includes) }
  end

  # Fetch a single tweet with full details
  def fetch_tweet(tweet_id)
    uri = URI("#{BASE_URL}/tweets/#{tweet_id}")
    uri.query = URI.encode_www_form(
      "tweet.fields" => TWEET_FIELDS.join(","),
      "expansions" => TWEET_EXPANSIONS.join(","),
      "user.fields" => USER_FIELDS.join(",")
    )

    response = make_request(uri)
    tweet = response["data"]
    return nil unless tweet

    includes = response["includes"] || {}
    enrich_tweet(tweet, includes)
  end

  # Extract URLs from tweet entities
  def extract_urls(tweet)
    urls = tweet.dig("entities", "urls") || []

    urls.filter_map do |url|
      expanded_url = url["expanded_url"] || url["url"]
      next if expanded_url.blank?
      next if twitter_url?(expanded_url)

      expanded_url
    end
  end

  # Extract URLs from tweet and all referenced tweets
  def extract_all_urls(tweet)
    urls = extract_urls(tweet)

    tweet["referenced_tweets"]&.each do |ref|
      urls.concat(extract_urls(ref["tweet"])) if ref["tweet"]
    end

    urls.uniq
  end

  # Fetch all tweets in a thread by conversation_id
  # If author_id is provided, only returns self-replies (same author)
  def fetch_thread(conversation_id, author_id: nil, max_results: 100)
    query = "conversation_id:#{conversation_id}"
    query += " from:#{author_id}" if author_id
    query += " -is:retweet"

    uri = URI("#{BASE_URL}/tweets/search/recent")

    params = {
      "query" => query,
      "max_results" => [max_results, 100].min,
      "tweet.fields" => TWEET_FIELDS.join(","),
      "expansions" => TWEET_EXPANSIONS.join(","),
      "user.fields" => USER_FIELDS.join(","),
      "sort_order" => "recency"
    }

    uri.query = URI.encode_www_form(params)

    response = make_request(uri)
    tweets = response["data"] || []
    includes = response["includes"] || {}

    # Enrich and sort chronologically (oldest first for thread order)
    enriched = tweets.map { |tweet| enrich_tweet(tweet, includes) }
    enriched.sort_by { |t| Time.parse(t["created_at"]) }
  end

  # Fetch multiple tweets by ID in a single call
  def fetch_tweets(tweet_ids)
    return [] if tweet_ids.blank?

    # API allows max 100 tweet IDs per request
    tweet_ids = Array(tweet_ids).first(100)

    uri = URI("#{BASE_URL}/tweets")
    uri.query = URI.encode_www_form(
      "ids" => tweet_ids.join(","),
      "tweet.fields" => TWEET_FIELDS.join(","),
      "expansions" => TWEET_EXPANSIONS.join(","),
      "user.fields" => USER_FIELDS.join(",")
    )

    response = make_request(uri)
    tweets = response["data"] || []
    includes = response["includes"] || {}

    tweets.map { |tweet| enrich_tweet(tweet, includes) }
  end

  private

  def make_request(uri, method: :get)
    http = Net::HTTP.new(uri.host, uri.port)
    http.use_ssl = true
    http.open_timeout = 10
    http.read_timeout = 30

    request = case method
    when :get
      Net::HTTP::Get.new(uri)
    when :post
      Net::HTTP::Post.new(uri)
    end

    request["Authorization"] = "Bearer #{@bearer_token}"
    request["Content-Type"] = "application/json"

    response = http.request(request)

    case response
    when Net::HTTPSuccess
      JSON.parse(response.body)
    when Net::HTTPTooManyRequests
      # Rate limited - raise with retry info
      reset_time = response["x-rate-limit-reset"]
      raise ApiError.new("Rate limited. Reset at: #{reset_time}", response)
    else
      error_body = begin
        JSON.parse(response.body)
      rescue
        { "error" => response.body }
      end
      raise ApiError.new("API error: #{response.code} - #{error_body}", response)
    end
  end

  def enrich_tweet(tweet, includes)
    # Add author info
    if tweet["author_id"] && includes["users"]
      author = includes["users"].find { |u| u["id"] == tweet["author_id"] }
      tweet["author"] = author if author
    end

    # Add referenced tweet details
    if tweet["referenced_tweets"] && includes["tweets"]
      tweet["referenced_tweets"].each do |ref|
        referenced = includes["tweets"].find { |t| t["id"] == ref["id"] }
        if referenced
          ref["tweet"] = referenced
          # Also add author of referenced tweet
          if referenced["author_id"] && includes["users"]
            ref_author = includes["users"].find { |u| u["id"] == referenced["author_id"] }
            ref["tweet"]["author"] = ref_author if ref_author
          end
        end
      end
    end

    tweet
  end

  def twitter_url?(url)
    uri = URI.parse(url)
    host = uri.host.to_s.downcase
    host.include?("twitter.com") || host.include?("x.com") || host.include?("t.co")
  rescue URI::InvalidURIError
    false
  end
end
