# Transcribes video and audio files using Groq's Whisper API
#
# Features:
# - GracefulShutdown support (kill file: tmp/.kill.transcribe)
# - Batch processing with progress logging
# - Large file handling via ffmpeg audio extraction
# - Cost: ~$0.00067/minute of audio ($0.04/hour)
# - Speed: 228x real-time (5 min video = ~1.3 seconds)
#
# Usage:
#   VideoTranscriber.new(verbose: true).transcribe_batch(ContentMedia.needs_transcript)
#   VideoTranscriber.new.transcribe_single(content_media)
#
class VideoTranscriber
  include GracefulShutdown

  WHISPER_MODEL = "whisper-large-v3-turbo"
  MAX_FILE_SIZE = 25.megabytes  # Groq enforces 25MB even for URL-based (despite docs saying 100MB for paid)
  SUPPORTED_AUDIO_FORMATS = %w[mp3 mp4 mpeg mpga m4a wav webm].freeze
  MAX_RETRIES = 5
  BASE_RETRY_DELAY = 10  # seconds
  # Progressive bitrates: try highest quality first, step down until under 25MB
  BITRATES = %w[64k 48k 32k 24k 16k].freeze

  def kill_file_name = "transcribe"

  def initialize(verbose: false)
    @verbose = verbose
    @stats = { processed: 0, skipped: 0, errors: 0 }
  end

  # Transcribe a batch of ContentMedia records
  def transcribe_batch(media_scope)
    cleanup_kill_file
    total = media_scope.count
    return @stats if total == 0

    log "Transcribing #{total} videos..."
    log kill_file_instructions
    log ""

    start_time = Time.current
    times = []

    media_scope.find_each.with_index do |media, index|
      if should_stop?
        log_shutdown(->(msg) { log(msg) })
        report_shutdown(processed: @stats[:processed], remaining: total - index, log_method: ->(msg) { log(msg) })
        return @stats
      end

      item_start = Time.current

      # Calculate ETA
      pct = ((index + 1).to_f / total * 100).round(1)
      if times.any?
        avg_time = times.sum / times.size
        remaining_secs = (total - index - 1) * avg_time
        eta = "ETA: #{(remaining_secs / 60).floor}m #{(remaining_secs % 60).round}s"
      else
        eta = "ETA: calculating..."
      end

      log "[#{index + 1}/#{total}] (#{pct}%) #{eta} - Media ##{media.id}"

      result = transcribe_single_safe(media)

      elapsed = Time.current - item_start
      times << elapsed
      times.shift if times.size > 20  # Rolling average

      case result
      when :success then log "  ✓ Transcribed (#{elapsed.round(1)}s)"
      when :skipped then log "  → Skipped"
      when :error then log "  × Error"
      end
    end

    total_time = Time.current - start_time
    log ""
    log "Done in #{(total_time / 60).floor}m #{(total_time % 60).round}s"
    log "  Transcribed: #{@stats[:processed]}, Skipped: #{@stats[:skipped]}, Errors: #{@stats[:errors]}"

    @stats
  end

  # Transcribe a single ContentMedia record
  # Returns :success, :skipped
  # Raises on error (caller should catch and handle)
  def transcribe_single(media)
    # Skip conditions
    if media.youtube?
      log "  Skipping YouTube video (no local file)" if @verbose
      @stats[:skipped] += 1
      return :skipped
    end

    if media.animated_gif?
      log "  Skipping animated GIF (no audio)" if @verbose
      @stats[:skipped] += 1
      return :skipped
    end

    if media.extracted_text.present?
      log "  Skipping (already has transcript)" if @verbose
      @stats[:skipped] += 1
      return :skipped
    end

    # Check for duplicate - copy transcript from original
    if media.duplicate?
      original = media.duplicate_of
      if original&.extracted_text.present?
        media.update!(
          extracted_text: original.extracted_text,
          ocr_completed_at: Time.current
        )
        log "  Copied transcript from original ##{original.id}" if @verbose
        @stats[:processed] += 1
        return :success
      end
    end

    # Check if file is attached
    unless media.attached_file.attached?
      raise "No file attached to ContentMedia ##{media.id}"
    end

    # Download and transcribe
    transcript = transcribe_file(media)
    if transcript.present?
      media.update!(
        extracted_text: transcript,
        ocr_completed_at: Time.current,
        processing_status: :complete
      )
      @stats[:processed] += 1
      :success
    else
      log "  No transcript returned (silent video?)" if @verbose
      media.update!(
        ocr_completed_at: Time.current,
        processing_status: :complete  # Mark as complete even without transcript (silent video)
      )
      @stats[:skipped] += 1
      :skipped
    end
  end

  # Transcribe a single ContentMedia with timestamped segments.
  # Stores both extracted_text (plain) and transcript_segments (JSONB).
  # Returns :success, :skipped
  # Raises on error (caller should catch and handle)
  def transcribe_with_timestamps(media)
    # Same skip logic as transcribe_single
    if media.youtube?
      log "  Skipping YouTube video (no local file)" if @verbose
      @stats[:skipped] += 1
      return :skipped
    end

    if media.animated_gif?
      log "  Skipping animated GIF (no audio)" if @verbose
      @stats[:skipped] += 1
      return :skipped
    end

    if media.transcript_segments.present?
      log "  Skipping (already has timestamped transcript)" if @verbose
      @stats[:skipped] += 1
      return :skipped
    end

    unless media.attached_file.attached?
      raise "No file attached to ContentMedia ##{media.id}"
    end

    result = transcribe_file_with_timestamps(media)
    if result && result[:text].present?
      media.update!(
        extracted_text: result[:text],
        transcript_segments: result[:segments],
        ocr_completed_at: Time.current,
        processing_status: :complete
      )
      @stats[:processed] += 1
      :success
    else
      log "  No transcript returned (silent video?)" if @verbose
      media.update!(
        ocr_completed_at: Time.current,
        processing_status: :complete
      )
      @stats[:skipped] += 1
      :skipped
    end
  end

  # Transcribe a single media, catching errors for batch processing
  # Returns :success, :skipped, or :error
  def transcribe_single_safe(media)
    transcribe_single(media)
  rescue => e
    log_error "Media #{media.id}: #{e.class}: #{e.message}"
    log_error e.backtrace.first(3).join("\n") if e.backtrace
    Sentry.capture_exception(e, level: :warning, extra: { media_id: media.id })
    @stats[:errors] += 1
    :error
  end

  # Cost estimation for a batch
  # Groq pricing: $0.04/hour = $0.000667/minute
  def self.estimate_cost(media_scope)
    total_duration_ms = 0
    count = 0

    media_scope.find_each do |media|
      next if media.youtube? || media.animated_gif?
      duration_ms = media.metadata&.dig("duration_millis")
      if duration_ms
        total_duration_ms += duration_ms
        count += 1
      end
    end

    minutes = total_duration_ms / 60_000.0
    cost = minutes * 0.000667  # $0.04/hour = $0.000667/minute

    {
      videos: count,
      total_minutes: minutes.round(1),
      estimated_cost: cost.round(4)
    }
  end

  private

  # Like transcribe_file but returns { text:, segments: } with timestamps
  def transcribe_file_with_timestamps(media)
    Tempfile.create(["video", ".mp4"], binmode: true) do |tempfile|
      tempfile.write(media.attached_file.download)
      tempfile.rewind

      video_size = File.size(tempfile.path)
      log "  Extracting audio (#{(video_size / 1.megabyte.to_f).round(1)}MB video)..." if @verbose
      audio_path = extract_audio(tempfile.path)
      audio_size = File.size(audio_path)
      log "  Audio: #{(audio_size / 1.megabyte.to_f).round(2)}MB" if @verbose

      response = call_whisper_verbose_with_retry(audio_path)

      File.delete(audio_path) if audio_path != tempfile.path && File.exist?(audio_path)

      text = response&.dig("text").to_s.strip.presence
      segments = response&.dig("segments")&.map do |seg|
        { "text" => seg["text"]&.strip, "start" => seg["start"]&.to_f, "end" => seg["end"]&.to_f }
      end

      if text
        log "  Transcript: #{text.truncate(100)}" if @verbose
        log "  Segments: #{segments&.length || 0}" if @verbose
        Rails.logger.info "[VideoTranscriber] Media ##{media.id}: transcribed #{text.length} chars, #{segments&.length || 0} segments"
      else
        Rails.logger.info "[VideoTranscriber] Media ##{media.id}: no transcript (silent video?)"
      end

      { text: text, segments: segments }
    rescue Faraday::BadRequestError => e
      status = e.response&.dig(:status) || 400
      error_body = e.response&.dig(:body) rescue nil
      log "  HTTP #{status}: Bad request - #{e.message}"
      log "  Response: #{error_body}" if error_body
      raise
    end
  end

  def transcribe_file(media)
    Tempfile.create(["video", ".mp4"], binmode: true) do |tempfile|
      tempfile.write(media.attached_file.download)
      tempfile.rewind

      video_size = File.size(tempfile.path)

      # Always extract audio to ensure compatibility with Whisper API
      # (raw MP4 videos may have incompatible audio codecs)
      log "  Extracting audio (#{(video_size / 1.megabyte.to_f).round(1)}MB video)..." if @verbose
      audio_path = extract_audio(tempfile.path)
      audio_size = File.size(audio_path)

      log "  Audio: #{(audio_size / 1.megabyte.to_f).round(2)}MB" if @verbose
      response = call_whisper_with_retry(audio_path)

      # Clean up local extracted audio
      File.delete(audio_path) if audio_path != tempfile.path && File.exist?(audio_path)

      transcript = response.to_s.strip.presence
      if transcript
        log "  Transcript: #{transcript.truncate(100)}" if @verbose
        Rails.logger.info "[VideoTranscriber] Media ##{media.id}: transcribed #{transcript.length} chars"
      else
        Rails.logger.info "[VideoTranscriber] Media ##{media.id}: no transcript (silent video?)"
      end
      transcript
    rescue Faraday::BadRequestError => e
      # Log detailed error info for 400 errors
      status = e.response&.dig(:status) || 400
      error_body = e.response&.dig(:body) rescue nil
      log "  HTTP #{status}: Bad request - #{e.message}"
      log "  Response: #{error_body}" if error_body
      log "  File size: #{(File.size(audio_path) / 1.kilobyte.to_f).round(1)}KB" if defined?(audio_path) && audio_path && File.exist?(audio_path)
      raise
    end
  end

  def call_whisper_with_retry(file_path)
    retries = 0
    begin
      start_time = Time.current
      result = groq_client.audio.transcribe(
        parameters: {
          model: WHISPER_MODEL,
          file: File.open(file_path, "rb"),
          response_format: "text"
        }
      )
      elapsed = Time.current - start_time
      log "  Groq API: 200 OK (#{elapsed.round(2)}s)" if @verbose
      result
    rescue Faraday::UnauthorizedError => e
      # 401 - API key issue, don't retry
      status = e.response&.dig(:status) || 401
      log_error "HTTP #{status}: Invalid or missing Groq API key"
      raise
    rescue Faraday::TooManyRequestsError => e
      retries += 1
      status = e.response&.dig(:status) || 429
      # Extract response body for better error messages
      error_body = begin
        e.response&.dig(:body)
      rescue StandardError
        nil
      end
      headers = begin
        e.response&.dig(:headers)
      rescue StandardError
        {}
      end

      if retries <= MAX_RETRIES
        # Parse Retry-After header if available, otherwise use exponential backoff
        retry_after = headers&.dig("retry-after")&.to_i
        delay = retry_after.present? && retry_after > 0 ? retry_after : BASE_RETRY_DELAY * (2 ** (retries - 1))
        delay = [delay, 120].min  # Cap at 2 minutes

        log "  HTTP #{status}: Rate limited. Waiting #{delay}s before retry #{retries}/#{MAX_RETRIES}..."
        log "  Response: #{error_body}" if error_body && @verbose
        sleep(delay)
        retry
      else
        log_error "HTTP #{status}: Rate limit exceeded after #{MAX_RETRIES} retries"
        log_error "Response body: #{error_body}" if error_body
        log_error "Headers: #{headers}" if headers.present?
        # Re-raise with detailed message including response body
        raise Faraday::TooManyRequestsError.new(
          "Rate limit exceeded after #{MAX_RETRIES} retries. Response: #{error_body || 'no body'}",
          e.response
        )
      end
    rescue Faraday::ServerError => e
      # 500/502/503 - Server issues, retry with backoff
      retries += 1
      status = e.response&.dig(:status) || 500
      error_body = begin
        e.response&.dig(:body)
      rescue StandardError
        nil
      end

      if retries <= MAX_RETRIES
        delay = BASE_RETRY_DELAY * (2 ** (retries - 1))
        delay = [delay, 120].min  # Cap at 2 minutes

        log "  HTTP #{status}: Server error. Waiting #{delay}s before retry #{retries}/#{MAX_RETRIES}..."
        log "  Response: #{error_body}" if error_body && @verbose
        sleep(delay)
        retry
      else
        log_error "HTTP #{status}: Server error persisted after #{MAX_RETRIES} retries"
        log_error "Response body: #{error_body}" if error_body
        raise
      end
    end
  end

  # Like call_whisper_with_retry but requests verbose_json to get segments with timestamps
  def call_whisper_verbose_with_retry(file_path)
    retries = 0
    begin
      start_time = Time.current
      result = groq_client.audio.transcribe(
        parameters: {
          model: WHISPER_MODEL,
          file: File.open(file_path, "rb"),
          response_format: "verbose_json"
        }
      )
      elapsed = Time.current - start_time
      log "  Groq API (verbose_json): 200 OK (#{elapsed.round(2)}s)" if @verbose
      result
    rescue Faraday::UnauthorizedError => e
      status = e.response&.dig(:status) || 401
      log_error "HTTP #{status}: Invalid or missing Groq API key"
      raise
    rescue Faraday::TooManyRequestsError => e
      retries += 1
      if retries <= MAX_RETRIES
        headers = begin
          e.response&.dig(:headers)
        rescue StandardError
          {}
        end
        retry_after = headers&.dig("retry-after")&.to_i
        delay = retry_after.present? && retry_after > 0 ? retry_after : BASE_RETRY_DELAY * (2 ** (retries - 1))
        delay = [delay, 120].min
        log "  HTTP 429: Rate limited. Waiting #{delay}s before retry #{retries}/#{MAX_RETRIES}..."
        sleep(delay)
        retry
      else
        raise
      end
    rescue Faraday::ServerError => e
      retries += 1
      if retries <= MAX_RETRIES
        delay = BASE_RETRY_DELAY * (2 ** (retries - 1))
        delay = [delay, 120].min
        log "  HTTP 5xx: Server error. Waiting #{delay}s before retry #{retries}/#{MAX_RETRIES}..."
        sleep(delay)
        retry
      else
        raise
      end
    end
  end

  def extract_audio(video_path)
    # Check if video has an audio stream using ffprobe
    unless has_audio_stream?(video_path)
      raise "Video has no audio track"
    end

    audio_path = video_path.sub(/\.\w+$/, ".mp3")

    # Try progressively lower bitrates until under MAX_FILE_SIZE
    BITRATES.each do |bitrate|
      system(
        "ffmpeg", "-i", video_path,
        "-vn",               # No video
        "-acodec", "libmp3lame",
        "-ab", bitrate,
        "-ac", "1",          # Mono
        "-y",                # Overwrite
        audio_path,
        out: File::NULL, err: File::NULL
      )

      raise "ffmpeg audio extraction failed" unless File.exist?(audio_path)

      audio_size = File.size(audio_path)

      # Very small audio files (<1KB) likely have no real audio content
      if audio_size < 1024
        File.delete(audio_path) if File.exist?(audio_path)
        raise "Audio track too short or empty"
      end

      # If under limit, we're done
      if audio_size <= MAX_FILE_SIZE
        log "  Extracted audio: #{(audio_size / 1.megabyte.to_f).round(2)}MB @ #{bitrate}" if @verbose
        return audio_path
      end

      log "  #{bitrate}: #{(audio_size / 1.megabyte.to_f).round(2)}MB (too large, trying lower...)" if @verbose
    end

    # Even lowest bitrate exceeded limit - this is a very long video
    final_size = File.size(audio_path)
    File.delete(audio_path) if File.exist?(audio_path)
    raise "Audio exceeds 25MB even at 16kbps (#{(final_size / 1.megabyte.to_f).round(1)}MB) - video too long (>3.5 hours)"
  end

  def has_audio_stream?(video_path)
    # Use ffprobe to check for audio streams
    # Use Open3 to avoid command injection vulnerability
    require "open3"
    stdout, _stderr, _status = Open3.capture3(
      "ffprobe", "-v", "error", "-select_streams", "a",
      "-show_entries", "stream=codec_type", "-of", "csv=p=0",
      video_path
    )
    stdout.strip == "audio"
  end

  def groq_client
    @groq_client ||= OpenAI::Client.new(
      access_token: Rails.application.credentials.dig(:groq, :api_key) || ENV["GROQ_API_KEY"],
      uri_base: "https://api.groq.com/openai/v1"
    )
  end

  def log(message)
    if @verbose
      puts "[VideoTranscriber] #{message}"
      $stdout.flush
    end
    Rails.logger.info "[VideoTranscriber] #{message}"
  end

  def log_error(message)
    # Errors always go to stdout, not just when verbose
    puts "[VideoTranscriber] ERROR: #{message}"
    $stdout.flush
    Rails.logger.error "[VideoTranscriber] #{message}"
  end
end
