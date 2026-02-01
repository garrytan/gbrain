# Transcribes video and audio files using OpenAI Whisper API
#
# Features:
# - GracefulShutdown support (kill file: tmp/.kill.transcribe)
# - Batch processing with progress logging
# - Large file handling via ffmpeg audio extraction
# - Cost: ~$0.006/minute of audio
#
# Usage:
#   VideoTranscriber.new(verbose: true).transcribe_batch(ContentMedia.needs_transcript)
#   VideoTranscriber.new.transcribe_single(content_media)
#
class VideoTranscriber
  include GracefulShutdown

  WHISPER_MODEL = "whisper-1"
  MAX_FILE_SIZE = 25.megabytes  # Whisper API limit
  SUPPORTED_AUDIO_FORMATS = %w[mp3 mp4 mpeg mpga m4a wav webm].freeze
  MAX_RETRIES = 5
  BASE_RETRY_DELAY = 10  # seconds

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

      result = transcribe_single(media)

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
  # Returns :success, :skipped, or :error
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
      log "  ERROR: No file attached" if @verbose
      @stats[:errors] += 1
      return :error
    end

    # Download and transcribe
    transcript = transcribe_file(media)
    if transcript.present?
      media.update!(
        extracted_text: transcript,
        ocr_completed_at: Time.current
      )
      @stats[:processed] += 1
      :success
    else
      log "  No transcript returned (silent video?)" if @verbose
      media.update!(ocr_completed_at: Time.current)  # Mark as processed
      @stats[:skipped] += 1
      :skipped
    end
  rescue => e
    log_error "Media #{media.id}: #{e.class}: #{e.message}"
    log_error e.backtrace.first(3).join("\n") if e.backtrace
    Sentry.capture_exception(e, level: :warning, extra: { media_id: media.id })
    @stats[:errors] += 1
    :error
  end

  # Cost estimation for a batch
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
    cost = minutes * 0.006  # $0.006/minute

    {
      videos: count,
      total_minutes: minutes.round(1),
      estimated_cost: cost.round(2)
    }
  end

  private

  def transcribe_file(media)
    Tempfile.create(["video", ".mp4"], binmode: true) do |tempfile|
      tempfile.write(media.attached_file.download)
      tempfile.rewind

      video_size = File.size(tempfile.path)

      # Always extract audio to ensure compatibility with Whisper API
      # (raw MP4 videos may have incompatible audio codecs)
      log "  Extracting audio (#{(video_size / 1.megabyte.to_f).round(1)}MB video)..." if @verbose
      file_path = extract_audio(tempfile.path)

      # Call Whisper API with retry for rate limits
      log "  Calling Whisper API..." if @verbose
      response = call_whisper_with_retry(file_path)

      # Clean up extracted audio
      File.delete(file_path) if file_path != tempfile.path && File.exist?(file_path)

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
      error_body = e.response&.dig(:body) rescue nil
      log "  API Error: #{e.message}"
      log "  Response: #{error_body}" if error_body
      log "  File size: #{(File.size(file_path) / 1.kilobyte.to_f).round(1)}KB" if file_path && File.exist?(file_path)
      raise
    end
  end

  def call_whisper_with_retry(file_path)
    retries = 0
    begin
      openai_client.audio.transcribe(
        parameters: {
          model: WHISPER_MODEL,
          file: File.open(file_path, "rb"),
          response_format: "text"
        }
      )
    rescue Faraday::TooManyRequestsError => e
      retries += 1
      if retries <= MAX_RETRIES
        # Parse Retry-After header if available, otherwise use exponential backoff
        retry_after = e.response&.dig(:headers, "retry-after")&.to_i
        delay = retry_after.present? && retry_after > 0 ? retry_after : BASE_RETRY_DELAY * (2 ** (retries - 1))
        delay = [delay, 120].min  # Cap at 2 minutes

        log "  Rate limited (429). Waiting #{delay}s before retry #{retries}/#{MAX_RETRIES}..."
        sleep(delay)
        retry
      else
        log_error "Rate limit exceeded after #{MAX_RETRIES} retries"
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

    # Extract audio only, compress to 64kbps mono (good enough for speech)
    system(
      "ffmpeg", "-i", video_path,
      "-vn",               # No video
      "-acodec", "libmp3lame",
      "-ab", "64k",        # 64kbps bitrate
      "-ac", "1",          # Mono
      "-y",                # Overwrite
      audio_path,
      out: File::NULL, err: File::NULL
    )

    raise "ffmpeg audio extraction failed" unless File.exist?(audio_path)

    audio_size = File.size(audio_path)
    log "  Extracted audio: #{(audio_size / 1.megabyte.to_f).round(2)}MB" if @verbose

    # Very small audio files (<1KB) likely have no real audio content
    if audio_size < 1024
      File.delete(audio_path) if File.exist?(audio_path)
      raise "Audio track too short or empty"
    end

    audio_path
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

  def openai_client
    @openai_client ||= OpenAI::Client.new(
      access_token: Rails.application.credentials.dig(:openai, :api_key) || ENV["OPENAI_API_KEY"]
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
