# Fetches YouTube video transcripts via Supadata API
#
# Supadata handles:
#   - Proxy rotation and rate limit management
#   - Multiple transcript sources: manual captions, auto-generated, Whisper V3 fallback
#
# Usage:
#   service = YoutubeTranscriptService.new(verbose: true)
#   result = service.fetch_transcript("dQw4w9WgXcQ")
#   # => { success: true, transcript: "Never gonna...", source: "manual", duration: 213 }
#
class YoutubeTranscriptService
  include VerboseLogging
  include GracefulShutdown

  def kill_file_name
    "youtube"
  end

  BASE_URL = "https://api.supadata.ai/v1/youtube"

  MAX_RETRIES = 3
  BASE_DELAY = 2  # seconds

  class TranscriptError < StandardError; end
  class RateLimitError < TranscriptError; end
  class VideoNotFoundError < TranscriptError; end
  class NoTranscriptError < TranscriptError; end
  class ApiKeyMissingError < TranscriptError; end

  attr_reader :verbose

  def initialize(verbose: false)
    @verbose = verbose
    self.verbose_logging = verbose
  end

  # Fetch transcript for a video ID
  # Returns hash: { success: true/false, transcript: string, source: string, duration: int, error: string }
  def fetch_transcript(video_id)
    raise ApiKeyMissingError, "SUPADATA_API_KEY not configured" unless api_key.present?

    log "[YoutubeTranscriptService:#{video_id}].fetch_transcript - calling Supadata API"

    result = call_api_with_retry(video_id)

    indent do
      if result[:success]
        log "[YoutubeTranscriptService:#{video_id}].fetch_transcript - success, #{result[:transcript]&.length || 0} chars, source=#{result[:source]}"
      else
        log "[YoutubeTranscriptService:#{video_id}].fetch_transcript - failed: #{result[:error]}"
      end
    end

    result
  end

  # Fetch transcript with timestamped segments preserved.
  # Returns hash: { success:, transcript:, segments: [{"text":, "start":}], source:, duration:, error: }
  def fetch_transcript_with_segments(video_id)
    raise ApiKeyMissingError, "SUPADATA_API_KEY not configured" unless api_key.present?

    log "[YoutubeTranscriptService:#{video_id}].fetch_transcript_with_segments - calling Supadata API"

    result = call_api_with_retry_segments(video_id)

    indent do
      if result[:success]
        log "[YoutubeTranscriptService:#{video_id}].fetch_transcript_with_segments - success, #{result[:segments]&.length || 0} segments, source=#{result[:source]}"
      else
        log "[YoutubeTranscriptService:#{video_id}].fetch_transcript_with_segments - failed: #{result[:error]}"
      end
    end

    result
  end

  # Fetch and store transcript in ContentMedia
  # NOTE: This class method is used by youtube.rake tasks for legacy ContentMedia objects.
  # The new ingestion flow uses UrlContentFetcher which creates ContentSource objects instead.
  # Both flows are valid - do not remove this method.
  def self.fetch_and_store(media, verbose: false)
    return unless media.youtube?

    service = new(verbose: verbose)
    result = service.fetch_transcript(media.source_id)

    if result[:success]
      media.update!(
        extracted_text: result[:transcript],
        ocr_completed_at: Time.current,
        processing_status: :complete,
        metadata: (media.metadata || {}).merge(
          transcript_source: result[:source],
          video_duration_seconds: result[:duration],
          video_title: result[:title],
          video_channel: result[:channel]
        )
      )
    else
      media.mark_error!(result[:error])
    end

    result
  end

  private

  def api_key
    @api_key ||= Rails.application.credentials.dig(:supadata, :api_key) ||
                 ENV["SUPADATA_API_KEY"]
  end

  def call_api_with_retry(video_id)
    retries = 0

    begin
      call_supadata_api(video_id)
    rescue RateLimitError => e
      retries += 1
      if retries <= MAX_RETRIES
        delay = BASE_DELAY * (2**(retries - 1))  # Exponential: 2, 4, 8 seconds
        indent do
          log "[YoutubeTranscriptService:#{video_id}].fetch_transcript - rate limited, retry #{retries}/#{MAX_RETRIES} in #{delay}s"
        end
        sleep(delay)
        retry
      else
        indent do
          log "[YoutubeTranscriptService:#{video_id}].fetch_transcript - max retries exceeded"
        end
        { success: false, error: "Rate limit exceeded after #{MAX_RETRIES} retries" }
      end
    rescue Faraday::TimeoutError => e
      retries += 1
      if retries <= MAX_RETRIES
        delay = BASE_DELAY * retries  # Linear: 2, 4, 6 seconds
        indent do
          log "[YoutubeTranscriptService:#{video_id}].fetch_transcript - timeout, retry #{retries}/#{MAX_RETRIES} in #{delay}s"
        end
        sleep(delay)
        retry
      else
        { success: false, error: "Timeout after #{MAX_RETRIES} retries" }
      end
    rescue VideoNotFoundError => e
      { success: false, error: "Video not found: #{video_id}" }
    rescue NoTranscriptError => e
      { success: false, error: "No transcript available for video: #{video_id}" }
    rescue => e
      { success: false, error: "#{e.class}: #{e.message}" }
    end
  end

  def call_supadata_api(video_id)
    conn = Faraday.new(url: BASE_URL) do |f|
      f.request :json
      f.response :json
      f.adapter Faraday.default_adapter
      f.options.timeout = 30
      f.options.open_timeout = 10
    end

    response = conn.get("transcript") do |req|
      req.params["videoId"] = video_id
      req.headers["x-api-key"] = api_key
    end

    handle_response(response, video_id)
  end

  def handle_response(response, video_id)
    case response.status
    when 200
      body = response.body

      # Supadata returns content in various formats
      transcript_text = extract_transcript_text(body)

      {
        success: true,
        transcript: transcript_text,
        source: body["transcriptSource"] || "unknown",
        duration: body["duration"]&.to_i,
        title: body["title"],
        channel: body["channel"]
      }
    when 404
      raise VideoNotFoundError, "Video not found: #{video_id}"
    when 422
      # No transcript available
      raise NoTranscriptError, "No transcript available"
    when 429
      raise RateLimitError, "Rate limited by Supadata API"
    else
      raise TranscriptError, "API error: #{response.status} - #{response.body}"
    end
  end

  def call_api_with_retry_segments(video_id)
    retries = 0

    begin
      call_supadata_api_segments(video_id)
    rescue RateLimitError => e
      retries += 1
      if retries <= MAX_RETRIES
        delay = BASE_DELAY * (2**(retries - 1))
        indent { log "[YoutubeTranscriptService:#{video_id}].fetch_transcript_with_segments - rate limited, retry #{retries}/#{MAX_RETRIES} in #{delay}s" }
        sleep(delay)
        retry
      else
        { success: false, error: "Rate limit exceeded after #{MAX_RETRIES} retries" }
      end
    rescue Faraday::TimeoutError => e
      retries += 1
      if retries <= MAX_RETRIES
        delay = BASE_DELAY * retries
        indent { log "[YoutubeTranscriptService:#{video_id}].fetch_transcript_with_segments - timeout, retry #{retries}/#{MAX_RETRIES} in #{delay}s" }
        sleep(delay)
        retry
      else
        { success: false, error: "Timeout after #{MAX_RETRIES} retries" }
      end
    rescue VideoNotFoundError
      { success: false, error: "Video not found: #{video_id}" }
    rescue NoTranscriptError
      { success: false, error: "No transcript available for video: #{video_id}" }
    rescue => e
      { success: false, error: "#{e.class}: #{e.message}" }
    end
  end

  def call_supadata_api_segments(video_id)
    conn = Faraday.new(url: BASE_URL) do |f|
      f.request :json
      f.response :json
      f.adapter Faraday.default_adapter
      f.options.timeout = 30
      f.options.open_timeout = 10
    end

    response = conn.get("transcript") do |req|
      req.params["videoId"] = video_id
      req.headers["x-api-key"] = api_key
    end

    handle_response_with_segments(response, video_id)
  end

  def handle_response_with_segments(response, video_id)
    case response.status
    when 200
      body = response.body
      transcript_text = extract_transcript_text(body)
      segments = extract_transcript_segments(body)

      {
        success: true,
        transcript: transcript_text,
        segments: segments,
        source: body["transcriptSource"] || "unknown",
        duration: body["duration"]&.to_i,
        title: body["title"],
        channel: body["channel"]
      }
    when 404
      raise VideoNotFoundError, "Video not found: #{video_id}"
    when 422
      raise NoTranscriptError, "No transcript available"
    when 429
      raise RateLimitError, "Rate limited by Supadata API"
    else
      raise TranscriptError, "API error: #{response.status} - #{response.body}"
    end
  end

  # Extract timestamped segments from Supadata response
  def extract_transcript_segments(body)
    if body["content"].is_a?(Array)
      body["content"].map do |seg|
        { "text" => seg["text"], "start" => seg["start"]&.to_f }
      end
    else
      # No segment data available — return nil (caller uses plain text only)
      nil
    end
  end

  def extract_transcript_text(body)
    # Supadata can return transcript in different formats:
    # 1. { "content": [{ "text": "...", "start": 0.0 }, ...] }
    # 2. { "transcript": "full text" }
    # 3. { "text": "full text" }

    if body["content"].is_a?(Array)
      # Array of timestamped segments - combine into full text
      body["content"].map { |seg| seg["text"] }.join(" ")
    elsif body["transcript"].present?
      body["transcript"]
    elsif body["text"].present?
      body["text"]
    else
      ""
    end
  end
end
