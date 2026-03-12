# Unified Supadata transcript service for ALL supported platforms
#
# Extends YoutubeTranscriptService with the universal /v1/transcript?url= endpoint
# that supports TikTok, Instagram, X, Facebook, and file URLs.
#
# YouTube continues using the faster /v1/youtube/transcript?videoId= endpoint
# (inherited from YoutubeTranscriptService). Everything else uses the unified endpoint.
#
# Supadata may return HTTP 202 for longer videos (async processing).
# We poll with exponential backoff, capped at MAX_POLL_ATTEMPTS (~5 min total).
#
#   ┌─────────────────────────────────────────────────────┐
#   │  Platform   │ Endpoint              │ Async?        │
#   ├─────────────┼───────────────────────┼───────────────┤
#   │  YouTube    │ /v1/youtube/transcript │ No (fast)    │
#   │  TikTok     │ /v1/transcript?url=   │ Maybe (202)  │
#   │  Instagram  │ /v1/transcript?url=   │ Maybe (202)  │
#   │  X/Twitter  │ /v1/transcript?url=   │ Maybe (202)  │
#   │  Facebook   │ /v1/transcript?url=   │ Maybe (202)  │
#   └─────────────┴───────────────────────┴───────────────┘
#
# Usage:
#   service = SupadataTranscriptService.new(verbose: true)
#
#   # YouTube (uses fast endpoint via inherited method)
#   result = service.fetch_transcript("dQw4w9WgXcQ")
#
#   # TikTok/Instagram/etc (uses unified endpoint)
#   result = service.fetch_url_transcript("https://www.tiktok.com/@user/video/123")
#   # => { success: true, transcript: "...", source: "whisper", ... }
#
class SupadataTranscriptService < YoutubeTranscriptService
  UNIFIED_BASE_URL = "https://api.supadata.ai/v1"

  # Max poll attempts for async (202) responses
  # Exponential backoff: 2, 4, 8, 16, 32, 64, 64, 64, 64, 64 seconds ≈ 5 min total
  MAX_POLL_ATTEMPTS = 10
  POLL_BASE_DELAY = 2   # seconds
  POLL_MAX_DELAY = 64   # seconds (cap)

  class AsyncTimeoutError < TranscriptError; end

  def kill_file_name
    "supadata"
  end

  # Fetch transcript for any URL via the unified /v1/transcript endpoint
  # Returns hash: { success: true/false, transcript: string, error: string }
  def fetch_url_transcript(url)
    raise ApiKeyMissingError, "SUPADATA_API_KEY not configured" unless api_key.present?

    log "[SupadataTranscriptService].fetch_url_transcript - #{url.truncate(60)}"

    result = call_url_api_with_retry(url)

    indent do
      if result[:success]
        log "[SupadataTranscriptService].fetch_url_transcript - success, #{result[:transcript]&.length || 0} chars"
      else
        log "[SupadataTranscriptService].fetch_url_transcript - failed: #{result[:error]}"
      end
    end

    result
  end

  private

  # Expose api_key for use in this subclass
  def api_key
    super
  end

  def call_url_api_with_retry(url)
    retries = 0

    begin
      call_unified_api(url)
    rescue RateLimitError => e
      retries += 1
      if retries <= MAX_RETRIES
        delay = BASE_DELAY * (2**(retries - 1))
        indent { log "[SupadataTranscriptService] - rate limited, retry #{retries}/#{MAX_RETRIES} in #{delay}s" }
        sleep(delay)
        retry
      else
        { success: false, error: "Rate limit exceeded after #{MAX_RETRIES} retries" }
      end
    rescue Faraday::TimeoutError => e
      retries += 1
      if retries <= MAX_RETRIES
        delay = BASE_DELAY * retries
        indent { log "[SupadataTranscriptService] - timeout, retry #{retries}/#{MAX_RETRIES} in #{delay}s" }
        sleep(delay)
        retry
      else
        { success: false, error: "Timeout after #{MAX_RETRIES} retries" }
      end
    rescue AsyncTimeoutError => e
      { success: false, error: "Transcript processing timed out after #{MAX_POLL_ATTEMPTS} poll attempts" }
    rescue VideoNotFoundError => e
      { success: false, error: "Content not found at URL" }
    rescue NoTranscriptError => e
      { success: false, error: "No transcript available for this content" }
    rescue => e
      { success: false, error: "#{e.class}: #{e.message}" }
    end
  end

  def call_unified_api(url)
    conn = Faraday.new(url: UNIFIED_BASE_URL) do |f|
      f.request :json
      f.response :json
      f.adapter Faraday.default_adapter
      f.options.timeout = 30
      f.options.open_timeout = 10
    end

    response = conn.get("transcript") do |req|
      req.params["url"] = url
      req.headers["x-api-key"] = api_key
    end

    handle_unified_response(response, url)
  end

  def handle_unified_response(response, url)
    case response.status
    when 200
      body = response.body
      transcript_text = extract_transcript_text(body)

      {
        success: true,
        transcript: transcript_text,
        source: body["transcriptSource"] || "unknown",
        duration: body["duration"]&.to_i,
        title: body["title"],
        channel: body["channel"]
      }
    when 202
      # Async processing — poll for result
      job_id = response.body["jobId"]
      raise TranscriptError, "API returned 202 without jobId" unless job_id.present?
      indent { log "[SupadataTranscriptService] - async processing, jobId=#{job_id}" }
      poll_for_result(job_id)
    when 404
      raise VideoNotFoundError, "Content not found: #{url.truncate(60)}"
    when 422
      raise NoTranscriptError, "No transcript available"
    when 429
      raise RateLimitError, "Rate limited by Supadata API"
    else
      raise TranscriptError, "API error: #{response.status} - #{response.body}"
    end
  end

  def poll_for_result(job_id)
    MAX_POLL_ATTEMPTS.times do |attempt|
      delay = [POLL_BASE_DELAY * (2**attempt), POLL_MAX_DELAY].min
      indent { log "[SupadataTranscriptService] - polling attempt #{attempt + 1}/#{MAX_POLL_ATTEMPTS}, waiting #{delay}s" }
      sleep(delay)

      conn = Faraday.new(url: UNIFIED_BASE_URL) do |f|
        f.request :json
        f.response :json
        f.adapter Faraday.default_adapter
        f.options.timeout = 30
        f.options.open_timeout = 10
      end

      response = conn.get("transcript/#{job_id}") do |req|
        req.headers["x-api-key"] = api_key
      end

      case response.status
      when 200
        body = response.body
        transcript_text = extract_transcript_text(body)

        indent { log "[SupadataTranscriptService] - async complete, #{transcript_text&.length || 0} chars" }

        return {
          success: true,
          transcript: transcript_text,
          source: body["transcriptSource"] || "whisper",
          duration: body["duration"]&.to_i,
          title: body["title"],
          channel: body["channel"]
        }
      when 202
        next  # Still processing
      else
        raise TranscriptError, "Poll error: #{response.status} - #{response.body}"
      end
    end

    raise AsyncTimeoutError, "Transcript processing timed out after #{MAX_POLL_ATTEMPTS} attempts"
  end
end
