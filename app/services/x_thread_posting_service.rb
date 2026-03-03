# Posts an XThread to X/Twitter as a thread of tweets.
#
# Auth: uses posted_by user's X OAuth token (set by controller at post_now time).
# Falls back to created_by if posted_by is nil (e.g. scheduled threads).
#
# ─── Entry Points ───────────────────────────────────────────
#
#   Controller (post_now)           Controller (retry_post)
#   ├─ set posted_by                ├─ set posted_by
#   ├─ x_thread.post_now!          └─ enqueue XThreadPostJob
#   │  (draft/scheduled → posting)     (thread stays failed)
#   └─ enqueue XThreadPostJob
#                 │                          │
#                 ▼                          ▼
#   XThreadPostJob#perform ─► XThreadPostingService#post!
#                              ├─ auto_approve_post! (if flagged)
#                              ├─ fetch_oauth_token!
#                              ├─ transition_to_posting!
#                              │  ├─ posting? → noop (already transitioned)
#                              │  ├─ draft/scheduled? → post_now!
#                              │  └─ failed? → retry!
#                              ├─ guard: post must be published (auto-approve only)
#                              └─ post tweets...
#
# ─── Per-Tweet Pipeline ─────────────────────────────────────
#
#   For each tweet (in position order):
#
#   ┌──────────────────────────────────┐
#   │  Skip if already posted          │  (x_tweet_id present → recovery)
#   │  (supports resume after failure) │
#   └──────────┬───────────────────────┘
#              │ not posted
#              ▼
#   ┌──────────────────────────────────┐
#   │  Upload media (if any)           │  For each ContentMedia:
#   │  → media_ids array              │    1. Download from CDN
#   │                                  │    2. v2 INIT  (media_type, total_bytes)
#   │                                  │    3. v2 APPEND (binary file data)
#   │                                  │    4. v2 FINALIZE → media_id
#   └──────────┬───────────────────────┘
#              ▼
#   ┌──────────────────────────────────┐
#   │  Extract quote_tweet_id          │  Parse URL → tweet ID
#   │  (if quote_tweet_url set)        │
#   └──────────┬───────────────────────┘
#              ▼
#   ┌──────────────────────────────────┐
#   │  POST /2/tweets                  │  text + media + reply_to + quote
#   │  → x_tweet_id                   │
#   └──────────┬───────────────────────┘
#              ▼
#   ┌──────────────────────────────────┐
#   │  Save x_tweet_id + posted_at    │  (recovery point per tweet)
#   └──────────────────────────────────┘
#
class XThreadPostingService
  include VerboseLogging

  def initialize(x_thread)
    @x_thread = x_thread
    @api = XApiService.new
  end

  # Post the thread to X. Updates XThread status and tweet metadata in place.
  #
  # @return [XThread] the updated thread
  def post!
    log "[XThreadPostingService:#{@x_thread.id}].post! - starting (#{@x_thread.tweets.length} tweets)"

    # Auto-approve the post if flagged (single-tweet "Post to X" flow)
    auto_approve_post! if @x_thread.auto_approve_post

    token = fetch_oauth_token!
    transition_to_posting!

    # Guard: never post a tweet linking to an unpublished post (auto-approve flow only).
    # Only checked when auto_approve_post is set — existing thread designer flow assumes
    # posts are already published (threads are only created for published posts).
    if @x_thread.auto_approve_post && !@x_thread.post.reload.published?
      raise "Post##{@x_thread.post.id} is not published — cannot post to X"
    end

    previous_tweet_id = nil
    tweets = @x_thread.tweets.deep_dup

    tweets.sort_by { |t| t["position"] }.each do |tweet|
      position = tweet["position"]

      # Skip already-posted tweets (resume from failure)
      if tweet["x_tweet_id"].present?
        previous_tweet_id = tweet["x_tweet_id"]
        log "[XThreadPostingService:#{@x_thread.id}] tweet #{position} already posted (#{tweet["x_tweet_id"]}), skipping"
        next
      end

      tweet_id = post_single_tweet_with_retry!(tweet, previous_tweet_id, tweets, token)
      previous_tweet_id = tweet_id
    end

    # All tweets posted successfully
    root_tweet_id = tweets.sort_by { |t| t["position"] }.first["x_tweet_id"]
    @x_thread.update!(
      status: "posted",
      posted_at: Time.current,
      root_tweet_id: root_tweet_id
    )

    log "[XThreadPostingService:#{@x_thread.id}].post! - success, root_tweet_id=#{root_tweet_id}"
    @x_thread
  rescue => e
    log "[XThreadPostingService:#{@x_thread.id}].post! - error: #{e.class}: #{e.message}"
    # Only mark_failed! if we're in posting status (transition succeeded)
    @x_thread.mark_failed!(e.message) if @x_thread.posting?
    @x_thread
  end

  private

  MAX_RATE_LIMIT_RETRIES = 3

  # Auto-approve a draft post before posting to X.
  # Only approves drafts — rejected/archived/hidden posts are intentionally skipped.
  def auto_approve_post!
    post = @x_thread.post
    return unless post.draft?

    post.update!(
      status: "published",
      published_at: Time.current,
      approved_at: Time.current,
      approved_by: @x_thread.posted_by || @x_thread.created_by
    )
    log "[XThreadPostingService:#{@x_thread.id}] Auto-approved Post##{post.id}"
  end

  # Posts a single tweet with rate limit retry. Returns the posted tweet ID.
  def post_single_tweet_with_retry!(tweet, previous_tweet_id, tweets, token)
    position = tweet["position"]
    retries = 0

    begin
      # Upload media if needed
      media_ids = upload_tweet_media(tweet, token)

      # Extract quote tweet ID from URL
      quote_tweet_id = extract_quote_tweet_id(tweet["quote_tweet_url"])

      # Post the tweet
      response = @api.create_tweet(
        text: strip_mentions(tweet["text"]),
        reply_to_tweet_id: previous_tweet_id,
        quote_tweet_id: quote_tweet_id,
        media_ids: media_ids,
        token: token
      )

      tweet_id = response.dig("data", "id")
      raise "No tweet ID in response: #{response.inspect}" unless tweet_id

      # Save recovery point
      tweet["x_tweet_id"] = tweet_id
      tweet["posted_at"] = Time.current.iso8601
      save_tweets!(tweets)

      log "[XThreadPostingService:#{@x_thread.id}] tweet #{position} posted → #{tweet_id}"
      tweet_id
    rescue XApiService::RateLimitError => e
      retries += 1
      if retries > MAX_RATE_LIMIT_RETRIES
        log "[XThreadPostingService:#{@x_thread.id}] tweet #{position} rate limited #{retries} times, giving up"
        raise
      end

      delay = e.retry_delay || 60
      log "[XThreadPostingService:#{@x_thread.id}] tweet #{position} rate limited, retry #{retries}/#{MAX_RATE_LIMIT_RETRIES} after #{delay}s"
      sleep(delay)
      retry
    end
  end

  def transition_to_posting!
    if @x_thread.posting?
      # Already transitioned by controller — nothing to do
      nil
    elsif @x_thread.draft? || @x_thread.scheduled?
      @x_thread.post_now!
    elsif @x_thread.failed?
      @x_thread.retry!
    else
      raise "Cannot post thread in #{@x_thread.status} status"
    end
  end

  # Fetches an OAuth token from the posting user's X social connection.
  # Uses posted_by (set by controller at post_now time), falls back to created_by.
  def fetch_oauth_token!
    poster = @x_thread.posted_by || @x_thread.created_by
    raise "No posting user set on XThread##{@x_thread.id}" unless poster

    connection = poster.social_connections.active.x.first
    raise "No active X social connection found for #{poster.email}" unless connection

    token = connection.fresh_access_token!
    raise "Failed to get fresh access token for #{poster.email} (re-authorize at /account)" unless token

    token
  end

  def upload_tweet_media(tweet, token)
    media_content_media_ids = tweet["media_content_media_ids"] || []
    return nil if media_content_media_ids.empty?

    media_content_media_ids.map do |cm_id|
      cm = ContentMedia.find_by(id: cm_id)
      unless cm
        Rails.logger.error("[XThreadPostingService:#{@x_thread.id}] ContentMedia##{cm_id} not found")
        raise "ContentMedia##{cm_id} not found — cannot post tweet without intended media"
      end

      # Download from CDN
      file_data = download_media(cm.public_url)
      unless file_data
        Rails.logger.error("[XThreadPostingService:#{@x_thread.id}] Failed to download media from #{cm.public_url}")
        raise "Failed to download media from #{cm.public_url} — cannot post tweet without intended media"
      end

      # Upload to X (v2 API takes raw binary, not base64)
      result = @api.upload_media(
        file_data: file_data,
        media_type: cm.content_type || "image/jpeg",
        token: token
      )

      media_id = result.dig("data", "id")
      raise "No media_id in upload response: #{result.inspect}" unless media_id
      log "[XThreadPostingService:#{@x_thread.id}] media uploaded: ContentMedia##{cm_id} → #{media_id}"
      media_id
    end
  end

  def download_media(url)
    return nil if url.blank?

    uri = URI(url)
    response = Net::HTTP.get_response(uri)
    response.body if response.is_a?(Net::HTTPSuccess)
  rescue => e
    log "[XThreadPostingService:#{@x_thread.id}] media download failed: #{e.message}"
    nil
  end

  def extract_quote_tweet_id(url)
    return nil if url.blank?

    match = url.match(%r{x\.com/\w+/status/(\d+)})
    match ? match[1] : nil
  end

  # Strip @mentions to avoid X API 403 errors.
  # Replaces @username with just username.
  def strip_mentions(text)
    text.gsub(/@(\w+)/, '\1')
  end

  def save_tweets!(tweets)
    @x_thread.update!(tweets: tweets)
  end
end
