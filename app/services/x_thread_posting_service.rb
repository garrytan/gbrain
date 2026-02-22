# Posts an XThread to X/Twitter as a thread of tweets.
#
# ─── Posting Pipeline ─────────────────────────────────────────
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
#   │  Upload media (if any)           │  ContentMedia → download → upload to X
#   │  → media_ids array              │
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

    token = fetch_oauth_token!
    transition_to_posting!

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

      # Upload media if needed
      media_ids = upload_tweet_media(tweet, token)

      # Extract quote tweet ID from URL
      quote_tweet_id = extract_quote_tweet_id(tweet["quote_tweet_url"])

      # Post the tweet
      response = @api.create_tweet(
        text: tweet["text"],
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

  def transition_to_posting!
    if @x_thread.draft? || @x_thread.scheduled?
      @x_thread.post_now!
    elsif @x_thread.failed?
      @x_thread.retry!
    else
      raise "Cannot post thread in #{@x_thread.status} status"
    end
  end

  def fetch_oauth_token!
    garry = User.garry_tan
    raise "Garry Tan user not found" unless garry

    connection = garry.social_connections.active.x.first
    raise "No active X social connection found" unless connection

    token = connection.fresh_access_token!
    raise "Failed to get fresh access token (may need re-authorization at /auth/x)" unless token

    token
  end

  def upload_tweet_media(tweet, token)
    media_content_media_ids = tweet["media_content_media_ids"] || []
    return nil if media_content_media_ids.empty?

    media_content_media_ids.filter_map do |cm_id|
      cm = ContentMedia.find_by(id: cm_id)
      next unless cm

      # Download from CDN
      file_data = download_media(cm.public_url)
      next unless file_data

      # Upload to X
      result = @api.upload_media(
        file_data: Base64.strict_encode64(file_data),
        media_type: cm.content_type || "image/jpeg",
        token: token
      )

      media_id = result["media_id_string"] || result["media_id"]&.to_s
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

  def save_tweets!(tweets)
    @x_thread.update!(tweets: tweets)
  end
end
