require "net/http"
require "json"

class XApiService
  BASE_URL = "https://api.twitter.com/2".freeze

  # Rate limit retry delays (seconds): 15s, 60s, 4min
  RATE_LIMIT_DELAYS = [15, 60, 240].freeze
  MAX_RATE_LIMIT_RETRIES = 3

  TWEET_FIELDS = %w[
    article
    author_id
    conversation_id
    created_at
    entities
    in_reply_to_user_id
    public_metrics
    referenced_tweets
    text
    note_tweet
  ].freeze

  TWEET_EXPANSIONS = %w[
    article.cover_media
    article.media_entities
    author_id
    referenced_tweets.id
    referenced_tweets.id.author_id
    attachments.media_keys
    entities.mentions.username
  ].freeze

  USER_FIELDS = %w[
    id
    name
    username
    description
    public_metrics
    profile_image_url
    verified_type
  ].freeze

  MEDIA_FIELDS = %w[
    media_key
    type
    url
    preview_image_url
    width
    height
    alt_text
    variants
  ].freeze

  class ApiError < StandardError
    attr_reader :response

    def initialize(message, response = nil)
      super(message)
      @response = response
    end
  end

  # Specific error for rate limits - allows caller to handle retry logic
  class RateLimitError < ApiError
    attr_reader :retry_delay, :reset_time

    def initialize(message, response, retry_count: 0)
      super(message, response)
      @reset_time = response["x-rate-limit-reset"]
      @retry_delay = RATE_LIMIT_DELAYS[retry_count] || RATE_LIMIT_DELAYS.last
    end
  end

  def initialize(logger: nil, rate_limit_retry_count: 0, bearer_token: nil)
    @bearer_token = bearer_token || Rails.application.credentials.dig(:x, :bearer_token)
    raise "X API bearer token not configured" if @bearer_token.blank?
    @logger = logger  # Optional callback for external logging
    @rate_limit_retry_count = rate_limit_retry_count
  end

  def log(msg)
    @logger&.call(msg)
    Rails.logger.info(msg)
  end

  # Batch lookup users by IDs (max 100 per request)
  # Returns array of user hashes with id, name, username, description, profile_image_url, public_metrics
  def lookup_users_by_ids(ids)
    return [] if ids.blank?

    ids = Array(ids).first(100)

    uri = URI("#{BASE_URL}/users")
    uri.query = URI.encode_www_form(
      "ids" => ids.join(","),
      "user.fields" => USER_FIELDS.join(",")
    )

    log "[XApiService] GET /users (#{ids.length} ids)"
    response = make_request(uri)
    users = response["data"] || []
    log "[XApiService]   -> #{users.length} users returned"
    users
  end

  # Lookup user ID from username
  def lookup_user(username)
    uri = URI("#{BASE_URL}/users/by/username/#{username}")
    uri.query = URI.encode_www_form(
      "user.fields" => USER_FIELDS.join(",")
    )

    log "[XApiService] GET /users/by/username/#{username}"
    response = make_request(uri)
    user = response["data"]
    log "[XApiService]   -> user_id: #{user&.dig('id') || 'not found'}"
    user
  end

  # Fetch the authenticated user's profile using their OAuth 2.0 token.
  # Returns user hash with all USER_FIELDS, or nil on failure.
  def fetch_me(token:)
    uri = URI("https://api.x.com/2/users/me")
    uri.query = URI.encode_www_form("user.fields" => USER_FIELDS.join(","))

    http = Net::HTTP.new(uri.host, uri.port)
    http.use_ssl = true
    http.open_timeout = 10
    http.read_timeout = 10

    request = Net::HTTP::Get.new(uri)
    request["Authorization"] = "Bearer #{token}"

    response = http.request(request)
    return nil unless response.is_a?(Net::HTTPSuccess)

    JSON.parse(response.body)["data"]
  rescue => e
    log "[XApiService] fetch_me failed: #{e.message}"
    nil
  end

  # Full archive search (Pro tier) - fetch all tweets from a user within a date range
  # Returns tweets in reverse chronological order (newest first)
  # Handles pagination automatically, yielding batches of tweets
  # Set include_retweets: true to include retweets (reposts)
  def search_user_tweets(username:, start_time: nil, end_time: nil, max_tweets: nil, include_retweets: false)
    api_start_time = Time.current
    all_tweets = []
    next_token = nil
    batch_count = 0

    log "[XApiService] Starting full archive search for @#{username}"
    log "[XApiService]   start_time: #{start_time&.iso8601 || 'none'}"
    log "[XApiService]   end_time: #{end_time&.iso8601 || 'none'}"
    log "[XApiService]   include_retweets: #{include_retweets}"

    loop do
      batch_count += 1

      uri = URI("#{BASE_URL}/tweets/search/all")

      query = "from:#{username}"
      query += " -is:retweet" unless include_retweets

      params = {
        "query" => query,
        "max_results" => 100,  # Max per request
        "tweet.fields" => TWEET_FIELDS.join(","),
        "expansions" => TWEET_EXPANSIONS.join(","),
        "user.fields" => USER_FIELDS.join(","),
        "media.fields" => MEDIA_FIELDS.join(","),
        "sort_order" => "recency"
      }

      # Date filters (ISO 8601 format)
      # Note: end_time must be at least 10 seconds before request time
      params["start_time"] = start_time.iso8601 if start_time
      if end_time
        params["end_time"] = (end_time - 30.seconds).iso8601
      end
      params["next_token"] = next_token if next_token

      uri.query = URI.encode_www_form(params)

      log "[XApiService] Batch #{batch_count}: GET #{uri.path}?query=from:#{username}#{next_token ? "&next_token=..." : ""}"

      response = make_request(uri)
      tweets = response["data"] || []
      includes = response["includes"] || {}

      result_count = response.dig("meta", "result_count") || tweets.length
      log "[XApiService] Batch #{batch_count}: Got #{result_count} tweets (total so far: #{all_tweets.length + tweets.length})"

      break if tweets.empty?

      # Enrich tweets with expanded data
      enriched = tweets.map { |tweet| enrich_tweet(tweet, includes) }
      all_tweets.concat(enriched)

      # Check if we've hit the max
      if max_tweets && all_tweets.length >= max_tweets
        all_tweets = all_tweets.first(max_tweets)
        break
      end

      # Check for more pages
      next_token = response.dig("meta", "next_token")
      break unless next_token

      # Rate limit protection
      sleep(1)
    end

    duration_ms = ((Time.current - api_start_time) * 1000).round
    ApiUsageLog.track!(
      service: "x_api", operation: "search_user_tweets", duration_ms: duration_ms,
      status: "success", metadata: { account: username, tweets: all_tweets.length, batches: batch_count },
      correlation_id: Thread.current[:active_job_id]
    )

    log "[XApiService] Completed: #{all_tweets.length} tweets total in #{batch_count} batches"
    all_tweets
  rescue => e
    duration_ms = api_start_time ? ((Time.current - api_start_time) * 1000).round : nil
    ApiUsageLog.track!(
      service: "x_api", operation: "search_user_tweets", duration_ms: duration_ms,
      status: "error", error_class: e.class.name,
      metadata: { account: username, tweets: all_tweets&.length || 0 }
    )
    raise
  end

  # Fetch recent tweets from a user's timeline (Basic tier, last 7 days only)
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
      "user.fields" => USER_FIELDS.join(","),
      "media.fields" => MEDIA_FIELDS.join(",")
    }
    params["since_id"] = since_id if since_id.present?

    uri.query = URI.encode_www_form(params)

    response = make_request(uri)
    tweets = response["data"] || []
    includes = response["includes"] || {}

    # Enrich tweets with expanded data (including media)
    tweets.map { |tweet| enrich_tweet(tweet, includes) }
  end

  # Fetch a single tweet with full details
  def fetch_tweet(tweet_id)
    uri = URI("#{BASE_URL}/tweets/#{tweet_id}")
    uri.query = URI.encode_www_form(
      "tweet.fields" => TWEET_FIELDS.join(","),
      "expansions" => TWEET_EXPANSIONS.join(","),
      "user.fields" => USER_FIELDS.join(","),
      "media.fields" => MEDIA_FIELDS.join(",")
    )

    log "[XApiService] GET /tweets/#{tweet_id}"
    response = make_request(uri)
    tweet = response["data"]
    log "[XApiService]   -> #{tweet ? "found" : "not found"}"
    return nil unless tweet

    includes = response["includes"] || {}
    enrich_tweet(tweet, includes)
  end

  # Extract URLs from tweet entities (including articles and note_tweet for long tweets)
  def extract_urls(tweet)
    # For long tweets, URLs are in note_tweet.entities.urls
    # NOTE: We intentionally skip article.entities.urls — those are inline links
    # within X Article body text, which is already captured by full_text().
    # Crawling dozens of inline article links causes timeouts.
    urls = tweet.dig("note_tweet", "entities", "urls") ||
           tweet.dig("entities", "urls") ||
           []

    urls.filter_map do |url|
      expanded_url = url["expanded_url"]

      # If no expanded_url, try to resolve the t.co URL ourselves
      if expanded_url.blank? && url["url"]&.include?("t.co/")
        expanded_url = resolve_tco_url(url["url"])
      end

      expanded_url ||= url["url"]
      next if expanded_url.blank?
      next if twitter_url?(expanded_url)

      expanded_url
    end
  end

  # Resolve a t.co URL by following the redirect
  def resolve_tco_url(tco_url)
    uri = URI.parse(tco_url)
    response = Net::HTTP.start(uri.host, uri.port, use_ssl: true, open_timeout: 5, read_timeout: 5) do |http|
      http.head(uri.request_uri)
    end

    response["location"] if response.is_a?(Net::HTTPRedirection)
  rescue => e
    log "[XApiService] Failed to resolve #{tco_url}: #{e.message}"
    nil
  end

  # Get full text from tweet (handles articles and long tweets with note_tweet)
  def full_text(tweet)
    tweet.dig("article", "plain_text") || tweet.dig("note_tweet", "text") || tweet["text"]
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
      "media.fields" => MEDIA_FIELDS.join(","),
      "sort_order" => "recency"
    }

    uri.query = URI.encode_www_form(params)

    log "[XApiService] GET /tweets/search/recent conversation_id:#{conversation_id}#{author_id ? " from:#{author_id}" : ""}"
    response = make_request(uri)
    tweets = response["data"] || []
    includes = response["includes"] || {}
    log "[XApiService]   -> #{tweets.length} tweets in thread"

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
      "user.fields" => USER_FIELDS.join(","),
      "media.fields" => MEDIA_FIELDS.join(",")
    )

    log "[XApiService] GET /tweets (#{tweet_ids.length} ids: #{tweet_ids.first(3).join(',')}#{tweet_ids.length > 3 ? '...' : ''})"
    response = make_request(uri)
    tweets = response["data"] || []
    includes = response["includes"] || {}
    log "[XApiService]   -> #{tweets.length} tweets returned"

    tweets.map { |tweet| enrich_tweet(tweet, includes) }
  end

  # Fetch users blocked by the authenticated user.
  # Requires user OAuth token with block.read scope.
  # Rate limit: 15 req/15 min per user. Waits for actual reset on 429.
  # 1000 users/page, so 50k blocks = 50 pages = ~4 rate limit windows = ~50 min.
  #
  # With block: yields each page of users as they arrive (streaming).
  # Without block: returns all users as a single array (legacy).
  def fetch_blocked_users(user_id:, max_results: 1000, on_token_refresh: nil, &block)
    fetch_list_users(user_id: user_id, list_name: "blocking", max_results: max_results, on_token_refresh: on_token_refresh, &block)
  end

  # Fetch users muted by the authenticated user.
  # Requires user OAuth token with mute.read scope.
  # Same rate limits and pagination as fetch_blocked_users.
  def fetch_muted_users(user_id:, max_results: 1000, on_token_refresh: nil, &block)
    fetch_list_users(user_id: user_id, list_name: "muting", max_results: max_results, on_token_refresh: on_token_refresh, &block)
  end

  # ─── Write operations (OAuth 2.0 user context) ─────────────────

  # Create a tweet. Requires OAuth 2.0 user token with tweet.write scope.
  #
  # @param text [String] Tweet text (max 280 weighted chars)
  # @param reply_to_tweet_id [String, nil] Tweet ID to reply to (for threading)
  # @param quote_tweet_id [String, nil] Tweet ID to quote
  # @param media_ids [Array<String>, nil] Media IDs to attach
  # @param token [String] OAuth 2.0 user access token
  # @return [Hash] { "data" => { "id" => "tweet_id", "text" => "..." } }
  def create_tweet(text:, reply_to_tweet_id: nil, quote_tweet_id: nil, media_ids: nil, token:)
    uri = URI("https://api.x.com/2/tweets")

    body = { text: text }
    body[:reply] = { in_reply_to_tweet_id: reply_to_tweet_id } if reply_to_tweet_id
    body[:quote_tweet_id] = quote_tweet_id if quote_tweet_id
    body[:media] = { media_ids: media_ids } if media_ids&.any?

    log "[XApiService] POST /2/tweets (text=#{text.truncate(50)}, reply_to=#{reply_to_tweet_id || 'none'})"
    make_authenticated_request(uri, body: body, token: token)
  end

  # Delete a tweet. Requires OAuth 2.0 user token with tweet.write scope.
  def delete_tweet(tweet_id:, token:)
    uri = URI("https://api.x.com/2/tweets/#{tweet_id}")
    log "[XApiService] DELETE /2/tweets/#{tweet_id}"
    make_authenticated_delete(uri, token: token)
  end

  # Upload media via X API v2 dedicated upload endpoints (INIT → APPEND → FINALIZE).
  # Uses OAuth 2.0 user token with media.write scope.
  #
  # ┌─────────────────────────────────────────────────────────────────┐
  # │  INIT     → POST /2/media/upload/initialize                    │
  # │             JSON body: { media_type, total_bytes, media_category }
  # │             returns { id: "MEDIA_ID" }                          │
  # │  APPEND   → POST /2/media/upload/:id/append                    │
  # │             multipart: segment_index=0, media (binary)          │
  # │             returns 2xx (empty body or minimal JSON)             │
  # │  FINALIZE → POST /2/media/upload/:id/finalize                  │
  # │             empty POST, returns { id, processing_info }         │
  # │             raise if processing_info.state == "failed"          │
  # └─────────────────────────────────────────────────────────────────┘
  #
  # @param file_data [String] Raw binary media data
  # @param media_type [String] MIME type (e.g., "image/jpeg")
  # @param token [String] OAuth 2.0 user access token
  # @return [Hash] { "data" => { "id" => "media_id_string" } }
  # 5MB chunk size for multi-segment APPEND (X API requirement for large files)
  MEDIA_CHUNK_SIZE = 5 * 1024 * 1024

  def upload_media(file_data:, media_type:, token:)
    total_bytes = file_data.bytesize
    is_video = media_type.to_s.start_with?("video/")
    log "[XApiService] upload_media starting (type=#{media_type}, size=#{total_bytes} bytes)"

    http = Net::HTTP.new("api.x.com", 443)
    http.use_ssl = true
    http.open_timeout = 10
    http.read_timeout = is_video ? 120 : 60
    begin
      http.start

      # Step 1: INIT
      media_id = media_init(http, media_type: media_type, total_bytes: total_bytes, token: token)
      log "[XApiService] media INIT → media_id=#{media_id}"

      # Step 2: APPEND — chunked for large files, single segment for small
      if total_bytes > MEDIA_CHUNK_SIZE
        chunk_count = (total_bytes.to_f / MEDIA_CHUNK_SIZE).ceil
        log "[XApiService] media APPEND chunked: #{chunk_count} chunks of #{MEDIA_CHUNK_SIZE / 1024 / 1024}MB"
        chunk_count.times do |i|
          offset = i * MEDIA_CHUNK_SIZE
          chunk = file_data.byteslice(offset, MEDIA_CHUNK_SIZE)
          media_append(http, media_id: media_id, file_data: chunk, segment_index: i, token: token)
          log "[XApiService] media APPEND chunk #{i + 1}/#{chunk_count} (#{chunk.bytesize} bytes)"
        end
      else
        media_append(http, media_id: media_id, file_data: file_data, segment_index: 0, token: token)
        log "[XApiService] media APPEND complete"
      end

      # Step 3: FINALIZE
      result = media_finalize(http, media_id: media_id, token: token)
      log "[XApiService] media FINALIZE → #{result.inspect}"

      # Step 4: Poll for async processing (videos/GIFs need server-side processing)
      state = result.dig("data", "processing_info", "state")
      if state && state != "succeeded"
        result = poll_media_processing(http, media_id: media_id, token: token)
      end

      result
    ensure
      http.finish if http.started?
    end
  end

  private

  # Shared paginated fetch for user list endpoints (blocking, muting).
  # list_name: "blocking" or "muting" — maps to /2/users/:id/<list_name>
  def fetch_list_users(user_id:, list_name:, max_results: 1000, on_token_refresh: nil, &block)
    all_users = []
    pagination_token = nil
    page = 0
    retries = 0
    max_retries = 10
    transient_retries = 0
    max_transient_retries = 3

    loop do
      page += 1
      uri = URI("#{BASE_URL}/users/#{user_id}/#{list_name}")
      params = {
        "max_results" => [max_results, 1000].min,
        "user.fields" => USER_FIELDS.join(",")
      }
      params["pagination_token"] = pagination_token if pagination_token
      uri.query = URI.encode_www_form(params)

      log "[XApiService] GET /users/#{user_id}/#{list_name} (page #{page})"

      begin
        response = make_request(uri)
        retries = 0
        transient_retries = 0
      rescue RateLimitError => e
        retries += 1
        if retries > max_retries
          log "[XApiService] Rate limit retries exhausted (#{max_retries}), fetched #{all_users.length} users so far"
          break
        end

        wait_time = if e.reset_time
          [e.reset_time.to_i - Time.now.to_i + 1, 5].max
        else
          e.retry_delay
        end
        reset_at = (Time.now + wait_time).strftime("%H:%M:%S")

        log "[XApiService] Rate limited (15 req/15min window, #{all_users.length} users so far)"
        log "[XApiService]   Waiting #{wait_time}s until #{reset_at}... (retry #{retries}/#{max_retries})"
        sleep(wait_time)
        page -= 1
        retry
      rescue ApiError => e
        status_code = e.response&.code.to_i

        if status_code == 401 && on_token_refresh
          log "[XApiService] 401 Unauthorized — attempting token refresh"
          new_token = on_token_refresh.call
          if new_token
            @bearer_token = new_token
            log "[XApiService]   Token refreshed, retrying"
            page -= 1
            retry
          else
            log "[XApiService]   Token refresh failed — cannot continue"
            break
          end
        end

        if status_code >= 500
          transient_retries += 1
          if transient_retries <= max_transient_retries
            wait = transient_retries * 5
            log "[XApiService] Server error #{status_code}, retrying in #{wait}s (#{transient_retries}/#{max_transient_retries})"
            sleep(wait)
            page -= 1
            retry
          end
        end

        log "[XApiService] API error #{status_code}: #{e.message}, fetched #{all_users.length} users so far"
        raise
      rescue Errno::ECONNRESET, Errno::ETIMEDOUT, Errno::ECONNREFUSED,
             Net::OpenTimeout, Net::ReadTimeout, OpenSSL::SSL::SSLError => e
        transient_retries += 1
        if transient_retries <= max_transient_retries
          wait = transient_retries * 5
          log "[XApiService] Network error: #{e.class} — retrying in #{wait}s (#{transient_retries}/#{max_transient_retries})"
          sleep(wait)
          page -= 1
          retry
        end
        log "[XApiService] Network error retries exhausted: #{e.class}: #{e.message}"
        raise
      end

      users = response["data"] || []
      all_users.concat(users)
      log "[XApiService]   -> page #{page}: #{users.length} users (total: #{all_users.length})"

      yield users if block && users.any?

      pagination_token = response.dig("meta", "next_token")
      break unless pagination_token

      sleep(1)
    end

    log "[XApiService] fetch_list_users(#{list_name}) complete: #{all_users.length} users in #{page} pages"
    all_users
  end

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
      # Rate limited - raise specific error so caller can handle retry
      raise RateLimitError.new("Rate limited", response, retry_count: @rate_limit_retry_count)
    else
      error_body = begin
        JSON.parse(response.body)
      rescue StandardError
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
          # Also add media of referenced tweet (for quoted tweets with images)
          if includes["media"]&.any? && referenced.dig("attachments", "media_keys")&.any?
            ref_media_keys = referenced["attachments"]["media_keys"]
            ref_media = includes["media"].select { |m| ref_media_keys.include?(m["media_key"]) }
            ref["tweet"]["_media_includes"] = ref_media if ref_media.any?
          end
        end
      end
    end

    # Add media data - attach the full includes for downstream processing
    if includes["media"]&.any?
      tweet["_media_includes"] = includes["media"]
    end

    tweet
  end

  def twitter_url?(url)
    uri = URI.parse(url)
    host = uri.host.to_s.downcase

    # X article URLs (x.com/i/article/...) are Twitter URLs — their content
    # is already captured via full_text() from the article.plain_text field.
    # No need to crawl them separately (and Firecrawl can't scrape them anyway).

    # Match twitter.com, x.com and their subdomains (e.g., mobile.twitter.com)
    # Match t.co exactly (no subdomains, and avoid matching "nypost.com" which contains "t.co")
    host == "t.co" ||
      host == "twitter.com" || host.end_with?(".twitter.com") ||
      host == "x.com" || host.end_with?(".x.com")
  rescue URI::InvalidURIError
    false
  end

  # POST with OAuth 2.0 user token (for write operations)
  def make_authenticated_request(uri, body:, token:)
    http = Net::HTTP.new(uri.host, uri.port)
    http.use_ssl = true
    http.open_timeout = 10
    http.read_timeout = 30

    request = Net::HTTP::Post.new(uri)
    request["Authorization"] = "Bearer #{token}"
    request["Content-Type"] = "application/json"
    request.body = body.to_json

    response = http.request(request)

    case response
    when Net::HTTPSuccess, Net::HTTPCreated
      JSON.parse(response.body)
    when Net::HTTPTooManyRequests
      raise RateLimitError.new("Rate limited", response, retry_count: @rate_limit_retry_count)
    else
      error_body = begin
        JSON.parse(response.body)
      rescue StandardError
        { "error" => response.body }
      end
      raise ApiError.new("API error: #{response.code} - #{error_body}", response)
    end
  end

  # DELETE with OAuth 2.0 user token
  def make_authenticated_delete(uri, token:)
    http = Net::HTTP.new(uri.host, uri.port)
    http.use_ssl = true
    http.open_timeout = 10
    http.read_timeout = 30

    request = Net::HTTP::Delete.new(uri)
    request["Authorization"] = "Bearer #{token}"

    response = http.request(request)

    case response
    when Net::HTTPSuccess, Net::HTTPNoContent
      response.body.present? ? JSON.parse(response.body) : { "data" => { "deleted" => true } }
    when Net::HTTPTooManyRequests
      raise RateLimitError.new("Rate limited", response, retry_count: @rate_limit_retry_count)
    else
      error_body = begin
        JSON.parse(response.body)
      rescue StandardError
        { "error" => response.body }
      end
      raise ApiError.new("API error: #{response.code} - #{error_body}", response)
    end
  end

  # ─── v2 Media Upload helpers (dedicated endpoints) ───────────

  MEDIA_UPLOAD_BASE = "/2/media/upload".freeze

  # INIT: create upload session via POST /2/media/upload/initialize
  # JSON body, returns media_id string
  def media_init(http, media_type:, total_bytes:, token:)
    request = Net::HTTP::Post.new("#{MEDIA_UPLOAD_BASE}/initialize")
    request["Authorization"] = "Bearer #{token}"
    request["Content-Type"] = "application/json"
    request.body = {
      media_type: media_type,
      total_bytes: total_bytes,
      media_category: media_category_for(media_type)
    }.to_json

    response = http.request(request)
    handle_media_response!(response, "INIT")

    result = JSON.parse(response.body)
    media_id = result.dig("data", "id") || result["id"]
    raise ApiError.new("No media_id in INIT response: #{result.inspect}") unless media_id
    media_id
  end

  # APPEND: upload file data via POST /2/media/upload/:id/append
  # Multipart body with segment_index and media binary.
  # For chunked uploads, call multiple times with incrementing segment_index.
  def media_append(http, media_id:, file_data:, segment_index: 0, token:)
    boundary = "----XUpload#{SecureRandom.hex(16)}"

    body = "".b
    # segment_index field
    body << "--#{boundary}\r\n"
    body << "Content-Disposition: form-data; name=\"segment_index\"\r\n\r\n"
    body << "#{segment_index}\r\n"
    # media file data (binary)
    body << "--#{boundary}\r\n"
    body << "Content-Disposition: form-data; name=\"media\"; filename=\"media\"\r\n"
    body << "Content-Type: application/octet-stream\r\n\r\n"
    body << file_data
    body << "\r\n"
    body << "--#{boundary}--\r\n"

    request = Net::HTTP::Post.new("#{MEDIA_UPLOAD_BASE}/#{media_id}/append")
    request["Authorization"] = "Bearer #{token}"
    request["Content-Type"] = "multipart/form-data; boundary=#{boundary}"
    request.body = body

    response = http.request(request)
    handle_media_response!(response, "APPEND")
  end

  # FINALIZE: complete the upload via POST /2/media/upload/:id/finalize
  # Empty POST, returns parsed response with media_id and processing_info
  def media_finalize(http, media_id:, token:)
    request = Net::HTTP::Post.new("#{MEDIA_UPLOAD_BASE}/#{media_id}/finalize")
    request["Authorization"] = "Bearer #{token}"

    response = http.request(request)
    handle_media_response!(response, "FINALIZE")

    result = JSON.parse(response.body)

    # Check processing state — images are usually instant, but verify
    state = result.dig("data", "processing_info", "state")
    if state == "failed"
      raise ApiError.new("Media processing failed after FINALIZE: #{result.inspect}")
    end

    result
  end

  # Poll GET /2/media/upload?command=STATUS&media_id=... until processing completes.
  # X API returns check_after_secs hint for how long to wait between polls.
  def poll_media_processing(http, media_id:, token:, max_attempts: 30)
    max_attempts.times do |i|
      request = Net::HTTP::Get.new("#{MEDIA_UPLOAD_BASE}?command=STATUS&media_id=#{media_id}")
      request["Authorization"] = "Bearer #{token}"

      response = http.request(request)
      handle_media_response!(response, "STATUS")

      result = JSON.parse(response.body)
      # STATUS response may use "processing_info" at top level (v1-style) or nested under "data"
      info = result.dig("data", "processing_info") || result["processing_info"] || {}
      state = info["state"]

      log "[XApiService] media processing poll ##{i + 1}: state=#{state}"

      case state
      when "succeeded", nil
        return result
      when "failed"
        error = info["error"]
        raise ApiError.new("Media processing failed: #{error || result.inspect}")
      else
        # pending or in_progress — wait the suggested time (default 5s)
        wait = (info["check_after_secs"] || 5).to_i.clamp(1, 30)
        sleep(wait)
      end
    end

    raise ApiError.new("Media processing timed out after #{max_attempts} polls for media_id=#{media_id}")
  end

  # Map MIME type to X API media_category
  def media_category_for(media_type)
    case media_type
    when "image/gif" then "tweet_gif"
    when %r{^video/} then "tweet_video"
    else "tweet_image"
    end
  end

  # Shared error handler for media upload steps
  def handle_media_response!(response, step)
    return if response.is_a?(Net::HTTPSuccess) || response.is_a?(Net::HTTPCreated)

    error_body = begin
      JSON.parse(response.body)
    rescue
      { "error" => response.body }
    end

    if response.is_a?(Net::HTTPTooManyRequests)
      raise RateLimitError.new("Media #{step} rate limited", response, retry_count: @rate_limit_retry_count)
    end

    raise ApiError.new("Media #{step} failed: #{response.code} - #{error_body}", response)
  end
end
