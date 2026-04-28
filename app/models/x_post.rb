class XPost < ApplicationRecord
  # == Data Documentation ==
  # Cached tweet from X/Twitter. Has processing pipeline status and worthiness evaluation.
  #
  # == Key Columns ==
  # author_id: string (nullable).
  # author_username: string.
  # bundle_created_at: datetime (nullable).
  # classification_category: string (nullable).
  # classification_confidence: string (nullable).
  # classification_reasoning: text (nullable).
  # classified_at: datetime (nullable).
  # content_bundle_id: integer (nullable).
  # content_source_id: integer (nullable).
  # conversation_id: string (nullable).
  # garrylist_worthy: boolean (nullable).
  # in_reply_to_id: integer (nullable).
  # post_generated_at: datetime (nullable).
  # post_id: integer (nullable).
  # quoted_id: integer (nullable).
  # raw_api_response: jsonb.
  # reposted_id: integer (nullable).
  # text: text.
  # tweet_id: string.
  # tweeted_at: datetime.
  # x_account_id: integer (nullable).
  # channel_id: integer (nullable).
  # processing_step: string (nullable).
  # processing_error: text (nullable).
  # processing_attempted_at: datetime (nullable).
  # degraded_reason: string (nullable).
  # degraded_details: jsonb (nullable).
  # can_retry: boolean (nullable).
  # metrics: jsonb.

  belongs_to :x_account, optional: true  # null for discovered tweets
  belongs_to :content_source, optional: true
  belongs_to :content_bundle, optional: true
  belongs_to :post, optional: true
  belongs_to :channel, optional: true    # channel-based classification (v0.10)

  # Tweet relationships (for future use - caching quoted/reposted tweets)
  belongs_to :reposted, class_name: "XPost", optional: true
  belongs_to :quoted, class_name: "XPost", optional: true
  belongs_to :in_reply_to, class_name: "XPost", optional: true

  has_many :ingest_logs, dependent: :destroy
  # Per-newsroom pipeline state lives on XPostIngestion (one row per
  # subscribing newsroom). Legacy columns (content_bundle_id, post_id,
  # processing_step, etc.) remain populated for the GL pipeline for
  # back-compat with admin views during the Code C ProcessJob refactor.
  has_many :ingestions, class_name: "XPostIngestion", dependent: :destroy

  validates :tweet_id, presence: true, uniqueness: true
  validates :author_username, presence: true
  validates :text, presence: true
  validates :tweeted_at, presence: true

  # Processing pipeline states (v0.13)
  # Use prefix: :step so methods are step_pending?, step_complete?, etc.
  # to avoid conflict with existing worthy scope (based on garrylist_worthy column)
  enum :processing_step, {
    pending: "pending",
    ingesting: "ingesting",
    ingested: "ingested",
    parallel_io: "parallel_io",
    checking_completeness: "checking_completeness",
    bundle_ready: "bundle_ready",
    evaluating: "evaluating",
    worthy: "worthy",
    not_worthy: "not_worthy",
    generating: "generating",
    complete: "complete",
    corpus_only: "corpus_only",  # Pre-2026: ingested for RAG, no post
    skipped: "skipped",          # Replies, non-Garry, etc.
    merged: "merged",            # Dedup: bundle merged into existing bundle
    failed: "failed"
  }, prefix: :step

  # Processing steps that indicate a long-running job should be running but may be stuck.
  # Used by StaleRunCleanupService Phase 2 to detect and recover stuck XPosts.
  STUCK_PROCESSING_STEPS = %w[ingesting parallel_io checking_completeness evaluating generating].freeze

  # Propagate worthiness to ContentSource when it changes
  after_commit :propagate_worthiness_to_content_source, on: [:create, :update],
               if: :saved_change_to_garrylist_worthy?

  # Back-compat: any direct write to legacy XPost pipeline columns also
  # syncs to the GL XPostIngestion row (creating one if missing). Lets
  # callers that haven't migrated yet (admin tools, tests, recovery
  # scripts) drive the per-newsroom pipeline state via XPost while the
  # canonical state lives on XPostIngestion. Pair with the
  # XPostIngestion#after_save callback that mirrors back to XPost.
  after_save :sync_legacy_columns_to_gl_ingestion

  XPOST_LEGACY_PIPELINE_COLUMNS = %w[
    processing_step processing_error processing_attempted_at
    bundle_created_at post_generated_at
    can_retry degraded_reason degraded_details
    content_source_id content_bundle_id post_id
  ].freeze

  # Extract tweet ID from an x.com or twitter.com status URL.
  # @param url [String] URL like "https://x.com/user/status/12345"
  # @return [String, nil] The tweet ID, or nil if URL is not a tweet status
  def self.extract_tweet_id(url)
    url.to_s[/(?:x\.com|twitter\.com)\/\w+\/status\/(\d+)/, 1]
  end

  # ─────────────────────────────────────────────────────────
  # XPost.retrieve - Single point of entry for all tweet fetching
  # Caches to x_posts table, never fetches same tweet twice
  # ─────────────────────────────────────────────────────────

  # Retrieve a tweet by ID. Returns cached XPost or fetches from X API.
  # @param tweet_id [String] The tweet ID to retrieve
  # @param x_account [XAccount] Optional - set for timeline tweets (makes them eligible)
  # @param tweet_data [Hash] Optional - pre-fetched tweet data (skips API call)
  # @return [XPost, nil] The cached or newly created XPost, or nil if fetch failed
  def self.retrieve(tweet_id, x_account: nil, tweet_data: nil)
    # Use ID to avoid class reloading issues in long-running processes
    x_account_id = x_account.is_a?(XAccount) ? x_account.id : x_account

    # Check cache first
    cached = find_by(tweet_id: tweet_id.to_s)
    if cached
      # If cached data is missing media that the tweet has, fetch fresh from API
      if media_missing_from_cache?(cached, tweet_data)
        fresh_data = fetch_from_api(tweet_id)
        if fresh_data && fresh_data["_media_includes"]&.any?
          cached.update!(raw_api_response: fresh_data)
        end
      end
      # Update x_account if provided and not already set (promotes discovered to eligible)
      cached.update!(x_account_id: x_account_id) if x_account_id && cached.x_account_id.nil?
      return cached
    end

    # Check if provided tweet_data has media attachments but no _media_includes
    # This happens with expansion data from quoted/referenced tweets - fetch full data instead
    if tweet_data && media_incomplete?(tweet_data)
      full_data = fetch_from_api(tweet_id)
      tweet_data = full_data if full_data
    end

    # Use provided data or fetch from X API
    data = tweet_data || fetch_from_api(tweet_id)
    return nil unless data

    # Cache and return
    cache_tweet(data, x_account_id: x_account_id)
  rescue ActiveRecord::RecordNotUnique
    # Rare race condition edge case - just return existing
    find_by(tweet_id: tweet_id.to_s)
  rescue ActiveRecord::RecordInvalid => e
    # Race condition on uniqueness validation - return existing if that's the error
    if e.message.include?("Tweet has already been taken")
      find_by(tweet_id: tweet_id.to_s)
    else
      raise
    end
  end

  # Check if tweet_data has media attachments but no _media_includes
  def self.media_incomplete?(tweet_data)
    return false unless tweet_data
    has_media_keys = tweet_data.dig("attachments", "media_keys")&.any?
    has_media_includes = tweet_data["_media_includes"]&.any?
    has_media_keys && !has_media_includes
  end
  private_class_method :media_incomplete?

  # Check if cached XPost is missing media that the tweet should have
  def self.media_missing_from_cache?(cached, tweet_data)
    return false unless tweet_data
    # If the new tweet_data shows media_keys but cache has no _media_includes
    has_media_keys = tweet_data.dig("attachments", "media_keys")&.any?
    cached_has_media = cached.raw_api_response&.dig("_media_includes")&.any?
    has_media_keys && !cached_has_media
  end
  private_class_method :media_missing_from_cache?

  # Retrieve from raw API response (used when we already have the data)
  # @param x_account [XAccount, Integer, nil] Optional - XAccount object or ID
  def self.retrieve_from_data(tweet_data, x_account: nil)
    tweet_id = tweet_data["id"]
    return nil unless tweet_id

    retrieve(tweet_id, x_account: x_account, tweet_data: tweet_data)
  end

  # Batch retrieve multiple tweets
  # @param tweet_ids [Array<String>] Tweet IDs to retrieve
  # @return [Array<XPost>] All retrieved XPosts (cached + newly fetched)
  def self.retrieve_many(tweet_ids)
    tweet_ids = tweet_ids.map(&:to_s).uniq
    return [] if tweet_ids.empty?

    # Find cached ones
    cached = where(tweet_id: tweet_ids).index_by(&:tweet_id)

    # Fetch missing
    missing_ids = tweet_ids - cached.keys
    fetched = missing_ids.filter_map { |id| retrieve(id) }

    # Return in original order
    tweet_ids.filter_map { |id| cached[id] || fetched.find { |x| x.tweet_id == id } }
  end

  MAX_API_RETRIES = 3
  API_DELAY = 1.0  # seconds between API calls (3,500/hr = ~1/sec)

  private_class_method def self.fetch_from_api(tweet_id, retries: 0)
    x_api = XApiService.new
    result = x_api.fetch_tweet(tweet_id)
    sleep(API_DELAY)  # Rate limit: don't hammer the API
    result
  rescue XApiService::ApiError => e
    if e.message.include?("Rate limited") && retries < MAX_API_RETRIES
      wait_time = parse_rate_limit_reset(e)
      Rails.logger.info "[XPost.retrieve] Rate limited. Waiting #{wait_time}s for reset..."
      sleep(wait_time)
      fetch_from_api(tweet_id, retries: retries + 1)
    else
      Rails.logger.error "[XPost.retrieve] API error for tweet #{tweet_id}: #{e.message}"
      nil
    end
  rescue => e
    Rails.logger.error "[XPost.retrieve] Failed to fetch tweet #{tweet_id}: #{e.message}"
    nil
  end

  private_class_method def self.parse_rate_limit_reset(error)
    if error.message =~ /Reset at: (\d+)/
      reset_timestamp = $1.to_i
      wait_seconds = reset_timestamp - Time.now.to_i
      return [wait_seconds + 2, 5].max  # At least 5s, with 2s buffer
    end

    if error.respond_to?(:response) && error.response
      reset_header = error.response["x-rate-limit-reset"]
      if reset_header
        reset_timestamp = reset_header.to_i
        wait_seconds = reset_timestamp - Time.now.to_i
        return [wait_seconds + 2, 5].max
      end
    end

    60  # Fallback
  end

  private_class_method def self.cache_tweet(data, x_account_id: nil)
    x_api = XApiService.new
    author_username = data.dig("author", "username") || "unknown"

    # Use find_or_create_by to handle duplicates gracefully
    find_or_create_by!(tweet_id: data["id"]) do |xpost|
      xpost.author_username = author_username
      xpost.author_id = data["author_id"]
      xpost.text = x_api.full_text(data)
      xpost.tweeted_at = Time.parse(data["created_at"])
      xpost.raw_api_response = data
      xpost.conversation_id = data["conversation_id"]
      xpost.x_account_id = x_account_id
    end
  end

  # Eligible = from a root-eligible account (writer linked OR can_become_root_content_source), not a reply
  scope :eligible, -> {
    joins(:x_account)
      .where("x_accounts.writer_id IS NOT NULL OR x_accounts.can_become_root_content_source = true")
      .where(in_reply_to_id: nil)
  }
  scope :for_user, ->(user) { joins(:x_account).where(x_accounts: { writer_id: user.id }) }
  scope :discovered, -> { where(x_account_id: nil) }

  scope :unclassified, -> { eligible.where(classified_at: nil) }
  scope :classified, -> { where.not(classified_at: nil) }
  scope :worthy, -> { where(garrylist_worthy: true) }
  scope :not_worthy, -> { where(garrylist_worthy: false) }
  # 3-state classification: unclear tweets (classified but garrylist_worthy is null)
  scope :unclear, -> { where(garrylist_worthy: nil).where.not(classified_at: nil) }
  # should_ingest: both worthy AND unclear tweets (everything except explicitly not_worthy)
  scope :should_ingest, -> { where(garrylist_worthy: [true, nil]).where.not(classified_at: nil) }

  # Channel-based classification (v0.10)
  # has_real_channel: classified into a real channel (not "ignored", not system)
  scope :with_channel, -> { where.not(channel_id: nil) }
  scope :ignored, -> { joins(:channel).where(channels: { name: "ignored" }) }

  scope :oldest_first, -> { order(tweeted_at: :asc) }
  scope :recent_first, -> { order(tweeted_at: :desc) }

  def tweet_url
    "https://x.com/#{author_username}/status/#{tweet_id}"
  end

  def eligible?
    (x_account&.writer_id.present? || x_account&.can_become_root_content_source?) && in_reply_to_id.nil?
  end

  def repost?
    reposted_id.present? || referenced_tweet_type?("retweeted")
  end

  def quote_tweet?
    quoted_id.present? || referenced_tweet_type?("quoted")
  end

  def reply?
    in_reply_to_id.present? || referenced_tweet_type?("replied_to")
  end

  # Check referenced_tweets in raw_api_response for a specific type
  def referenced_tweet_type?(type)
    refs = raw_api_response&.dig("referenced_tweets") || []
    refs.any? { |r| r["type"] == type }
  end

  # Extract URLs from the raw API response
  def extracted_urls
    # NOTE: We intentionally skip article.entities.urls — those are inline links
    # within X Article body text, which is already captured by full_text().
    # Crawling dozens of inline article links causes timeouts.
    urls = raw_api_response.dig("note_tweet", "entities", "urls") ||
           raw_api_response.dig("entities", "urls") ||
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

  private

  def propagate_worthiness_to_content_source
    return unless content_source
    content_source.update!(garrylist_worthy: garrylist_worthy)
  end

  def sync_legacy_columns_to_gl_ingestion
    changed = saved_changes.keys & XPOST_LEGACY_PIPELINE_COLUMNS
    return if changed.empty?

    gl = Newsroom.default
    return unless gl  # tests/specs that boot before the GL fixture loads

    ingestion = XPostIngestion.find_or_initialize_by(x_post_id: id, newsroom_id: gl.id)
    attrs = changed.each_with_object({}) { |col, h| h[col] = self[col] }

    if ingestion.new_record?
      ingestion.assign_attributes(attrs)
      ingestion.save!  # XPostIngestion#after_save would mirror back, but the values already match
    else
      # update_columns skips callbacks → avoids the mirror callback writing back to us
      ingestion.update_columns(attrs.merge(updated_at: Time.current))
    end
  end

  def twitter_url?(url)
    uri = URI.parse(url)
    host = uri.host.to_s.downcase
    # X article URLs are Twitter URLs — content already captured via API response
    host.include?("twitter.com") || host.include?("x.com") || host.include?("t.co")
  rescue URI::InvalidURIError
    false
  end

  # Resolve a t.co URL by following the redirect
  def resolve_tco_url(tco_url)
    uri = URI.parse(tco_url)
    response = Net::HTTP.start(uri.host, uri.port, use_ssl: true, open_timeout: 5, read_timeout: 5) do |http|
      http.head(uri.request_uri)
    end

    response["location"] if response.is_a?(Net::HTTPRedirection)
  rescue => e
    Rails.logger.warn "[XPost] Failed to resolve #{tco_url}: #{e.message}"
    nil
  end
end
