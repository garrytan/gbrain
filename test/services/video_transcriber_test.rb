require "test_helper"

class VideoTranscriberTest < ActiveSupport::TestCase
  setup do
    @transcriber = VideoTranscriber.new(verbose: false)
    @content_source = content_sources(:garry_tweet)
  end

  # ─────────────────────────────────────────────────────────
  # Initialization
  # ─────────────────────────────────────────────────────────

  test "initializes with default stats" do
    transcriber = VideoTranscriber.new

    assert_equal "transcribe", transcriber.kill_file_name
  end

  test "kill file path is correct" do
    expected = Rails.root.join("tmp", ".kill.transcribe")
    assert_equal expected, @transcriber.kill_file_path
  end

  # ─────────────────────────────────────────────────────────
  # Skip Conditions
  # ─────────────────────────────────────────────────────────

  test "transcribe_single skips YouTube videos" do
    youtube_media = ContentMedia.new(
      content_source: @content_source,
      media_type: "youtube",
      position: 0,
      source_id: "youtube123"
    )

    result = @transcriber.transcribe_single(youtube_media)

    assert_equal :skipped, result
  end

  test "transcribe_single skips animated GIFs" do
    gif_media = ContentMedia.new(
      content_source: @content_source,
      media_type: "animated_gif",
      position: 0,
      source_id: "gif123"
    )

    result = @transcriber.transcribe_single(gif_media)

    assert_equal :skipped, result
  end

  test "transcribe_single skips media with existing transcript" do
    media = ContentMedia.new(
      content_source: @content_source,
      media_type: "video",
      position: 0,
      source_id: "video123",
      extracted_text: "Already transcribed"
    )

    result = @transcriber.transcribe_single(media)

    assert_equal :skipped, result
  end

  # ─────────────────────────────────────────────────────────
  # Cost Estimation
  # ─────────────────────────────────────────────────────────

  test "estimate_cost calculates based on duration_millis" do
    # Create test media with duration
    media1 = ContentMedia.create!(
      content_source: @content_source,
      media_type: "video",
      position: 0,
      source_id: "cost_test_1",
      metadata: { "duration_millis" => 60000 }  # 1 minute
    )

    media2 = ContentMedia.create!(
      content_source: @content_source,
      media_type: "video",
      position: 1,
      source_id: "cost_test_2",
      metadata: { "duration_millis" => 120000 }  # 2 minutes
    )

    estimate = VideoTranscriber.estimate_cost(ContentMedia.where(id: [media1.id, media2.id]))

    assert_equal 2, estimate[:videos]
    assert_equal 3.0, estimate[:total_minutes]
    assert_equal 0.002, estimate[:estimated_cost]  # 3 min * $0.000667 (Groq pricing)
  end

  test "estimate_cost handles videos without duration" do
    media = ContentMedia.create!(
      content_source: @content_source,
      media_type: "video",
      position: 0,
      source_id: "no_duration_test",
      metadata: {}  # No duration_millis
    )

    estimate = VideoTranscriber.estimate_cost(ContentMedia.where(id: media.id))

    assert_equal 0, estimate[:videos], "Videos without duration should not be counted"
    assert_equal 0.0, estimate[:total_minutes]
  end

  test "estimate_cost excludes YouTube and GIFs" do
    youtube = ContentMedia.create!(
      content_source: @content_source,
      media_type: "youtube",
      position: 0,
      source_id: "youtube_cost_test",
      metadata: { "duration_millis" => 300000 }
    )

    gif = ContentMedia.create!(
      content_source: @content_source,
      media_type: "animated_gif",
      position: 1,
      source_id: "gif_cost_test",
      metadata: { "duration_millis" => 5000 }
    )

    estimate = VideoTranscriber.estimate_cost(ContentMedia.where(id: [youtube.id, gif.id]))

    assert_equal 0, estimate[:videos]
  end

  # ─────────────────────────────────────────────────────────
  # Duplicate Handling
  # ─────────────────────────────────────────────────────────

  test "transcribe_single copies transcript from original for duplicates" do
    # Create original with transcript
    original = ContentMedia.create!(
      content_source: @content_source,
      media_type: "video",
      position: 0,
      source_id: "original_video",
      extracted_text: "This is the transcript from original",
      ocr_completed_at: Time.current
    )

    # Create duplicate pointing to original
    duplicate = ContentMedia.create!(
      content_source: @content_source,
      media_type: "video",
      position: 1,
      source_id: "duplicate_video",
      duplicate_of: original
    )

    result = @transcriber.transcribe_single(duplicate)

    assert_equal :success, result
    duplicate.reload
    assert_equal "This is the transcript from original", duplicate.extracted_text
    assert_not_nil duplicate.ocr_completed_at
  end

  # ─────────────────────────────────────────────────────────
  # Graceful Shutdown
  # ─────────────────────────────────────────────────────────

  test "includes GracefulShutdown concern" do
    assert @transcriber.respond_to?(:should_stop?)
    assert @transcriber.respond_to?(:kill_file_path)
    assert @transcriber.respond_to?(:cleanup_kill_file)
  end

  test "kill_file_instructions returns correct path" do
    instructions = @transcriber.kill_file_instructions

    assert_includes instructions, "tmp/.kill.transcribe"
  end

  # ─────────────────────────────────────────────────────────
  # Rate Limit Retry
  # ─────────────────────────────────────────────────────────

  test "call_whisper_with_retry retries on 429 error" do
    transcriber = VideoTranscriber.new(verbose: true)
    call_count = 0

    # Create a mock OpenAI client
    mock_client = Object.new
    mock_audio = Object.new

    # First call raises 429, second succeeds
    mock_audio.define_singleton_method(:transcribe) do |_args|
      call_count += 1
      if call_count == 1
        error_response = { status: 429, headers: { "retry-after" => "1" }, body: "" }
        raise Faraday::TooManyRequestsError.new(nil, error_response)
      end
      "transcribed text"
    end

    mock_client.define_singleton_method(:audio) { mock_audio }
    transcriber.instance_variable_set(:@groq_client, mock_client)

    # Use a temp file for the test
    Tempfile.create(["test_audio", ".mp3"]) do |file|
      file.write("dummy audio content")
      file.rewind

      result = transcriber.send(:call_whisper_with_retry, file.path)

      assert_equal "transcribed text", result
      assert_equal 2, call_count, "Should have retried once after 429"
    end
  end

  test "call_whisper_with_retry gives up after MAX_RETRIES" do
    transcriber = VideoTranscriber.new(verbose: true)
    call_count = 0

    # Stub BASE_RETRY_DELAY to speed up test
    original_delay = VideoTranscriber::BASE_RETRY_DELAY
    VideoTranscriber.send(:remove_const, :BASE_RETRY_DELAY)
    VideoTranscriber.const_set(:BASE_RETRY_DELAY, 0.1)

    mock_client = Object.new
    mock_audio = Object.new

    # Always raise 429
    mock_audio.define_singleton_method(:transcribe) do |_args|
      call_count += 1
      error_response = { status: 429, headers: {}, body: "" }
      raise Faraday::TooManyRequestsError.new(nil, error_response)
    end

    mock_client.define_singleton_method(:audio) { mock_audio }
    transcriber.instance_variable_set(:@groq_client, mock_client)

    Tempfile.create(["test_audio", ".mp3"]) do |file|
      file.write("dummy audio content")
      file.rewind

      assert_raises(Faraday::TooManyRequestsError) do
        transcriber.send(:call_whisper_with_retry, file.path)
      end

      assert_equal VideoTranscriber::MAX_RETRIES + 1, call_count, "Should try MAX_RETRIES + 1 times"
    end
  ensure
    # Restore original constant
    VideoTranscriber.send(:remove_const, :BASE_RETRY_DELAY)
    VideoTranscriber.const_set(:BASE_RETRY_DELAY, original_delay) if original_delay
  end

  test "call_whisper_with_retry does not retry on 401 unauthorized" do
    transcriber = VideoTranscriber.new(verbose: true)
    call_count = 0

    mock_client = Object.new
    mock_audio = Object.new

    # Always raise 401
    mock_audio.define_singleton_method(:transcribe) do |_args|
      call_count += 1
      error_response = { status: 401, body: "Invalid API key" }
      raise Faraday::UnauthorizedError.new(nil, error_response)
    end

    mock_client.define_singleton_method(:audio) { mock_audio }
    transcriber.instance_variable_set(:@groq_client, mock_client)

    Tempfile.create(["test_audio", ".mp3"]) do |file|
      file.write("dummy audio content")
      file.rewind

      assert_raises(Faraday::UnauthorizedError) do
        transcriber.send(:call_whisper_with_retry, file.path)
      end

      assert_equal 1, call_count, "Should not retry on 401"
    end
  end

  test "call_whisper_with_retry retries on 500 server error" do
    transcriber = VideoTranscriber.new(verbose: true)
    call_count = 0

    # Stub BASE_RETRY_DELAY to speed up test
    original_delay = VideoTranscriber::BASE_RETRY_DELAY
    VideoTranscriber.send(:remove_const, :BASE_RETRY_DELAY)
    VideoTranscriber.const_set(:BASE_RETRY_DELAY, 0.1)

    mock_client = Object.new
    mock_audio = Object.new

    # First call raises 500, second succeeds
    mock_audio.define_singleton_method(:transcribe) do |_args|
      call_count += 1
      if call_count == 1
        error_response = { status: 500, body: "Internal server error" }
        raise Faraday::ServerError.new(nil, error_response)
      end
      "transcribed after server recovery"
    end

    mock_client.define_singleton_method(:audio) { mock_audio }
    transcriber.instance_variable_set(:@groq_client, mock_client)

    Tempfile.create(["test_audio", ".mp3"]) do |file|
      file.write("dummy audio content")
      file.rewind

      result = transcriber.send(:call_whisper_with_retry, file.path)

      assert_equal "transcribed after server recovery", result
      assert_equal 2, call_count, "Should have retried once after 500"
    end
  ensure
    VideoTranscriber.send(:remove_const, :BASE_RETRY_DELAY)
    VideoTranscriber.const_set(:BASE_RETRY_DELAY, original_delay) if original_delay
  end

  test "call_whisper_with_retry gives up on persistent server errors" do
    transcriber = VideoTranscriber.new(verbose: true)
    call_count = 0

    # Stub BASE_RETRY_DELAY to speed up test
    original_delay = VideoTranscriber::BASE_RETRY_DELAY
    VideoTranscriber.send(:remove_const, :BASE_RETRY_DELAY)
    VideoTranscriber.const_set(:BASE_RETRY_DELAY, 0.1)

    mock_client = Object.new
    mock_audio = Object.new

    # Always raise 503
    mock_audio.define_singleton_method(:transcribe) do |_args|
      call_count += 1
      error_response = { status: 503, body: "Service unavailable" }
      raise Faraday::ServerError.new(nil, error_response)
    end

    mock_client.define_singleton_method(:audio) { mock_audio }
    transcriber.instance_variable_set(:@groq_client, mock_client)

    Tempfile.create(["test_audio", ".mp3"]) do |file|
      file.write("dummy audio content")
      file.rewind

      assert_raises(Faraday::ServerError) do
        transcriber.send(:call_whisper_with_retry, file.path)
      end

      assert_equal VideoTranscriber::MAX_RETRIES + 1, call_count, "Should try MAX_RETRIES + 1 times"
    end
  ensure
    VideoTranscriber.send(:remove_const, :BASE_RETRY_DELAY)
    VideoTranscriber.const_set(:BASE_RETRY_DELAY, original_delay) if original_delay
  end

  test "call_whisper_with_retry logs success with timing" do
    transcriber = VideoTranscriber.new(verbose: true)

    mock_client = Object.new
    mock_audio = Object.new

    mock_audio.define_singleton_method(:transcribe) do |_args|
      sleep(0.01)  # Small delay to test timing
      "transcribed text"
    end

    mock_client.define_singleton_method(:audio) { mock_audio }
    transcriber.instance_variable_set(:@groq_client, mock_client)

    Tempfile.create(["test_audio", ".mp3"]) do |file|
      file.write("dummy audio content")
      file.rewind

      # Capture stdout to verify logging
      output = capture_io do
        result = transcriber.send(:call_whisper_with_retry, file.path)
        assert_equal "transcribed text", result
      end

      assert_match(/Groq API: 200 OK \(\d+\.\d+s\)/, output.first, "Should log success with timing")
    end
  end

  # ─────────────────────────────────────────────────────────
  # Timestamped Transcription
  # ─────────────────────────────────────────────────────────

  test "transcribe_with_timestamps skips YouTube videos" do
    youtube_media = ContentMedia.new(
      content_source: @content_source,
      media_type: "youtube",
      position: 0,
      source_id: "youtube_ts_1"
    )

    result = @transcriber.transcribe_with_timestamps(youtube_media)
    assert_equal :skipped, result
  end

  test "transcribe_with_timestamps skips animated GIFs" do
    gif_media = ContentMedia.new(
      content_source: @content_source,
      media_type: "animated_gif",
      position: 0,
      source_id: "gif_ts_1"
    )

    result = @transcriber.transcribe_with_timestamps(gif_media)
    assert_equal :skipped, result
  end

  test "transcribe_with_timestamps skips media with existing segments" do
    media = ContentMedia.new(
      content_source: @content_source,
      media_type: "video",
      position: 0,
      source_id: "seg_ts_1",
      transcript_segments: [{ "text" => "hello", "start" => 0.0, "end" => 1.0 }]
    )

    result = @transcriber.transcribe_with_timestamps(media)
    assert_equal :skipped, result
  end

  test "transcribe_with_timestamps stores both text and segments" do
    media = ContentMedia.create!(
      content_source: @content_source,
      media_type: "video",
      position: 0,
      source_id: "ts_store_test",
      processing_status: :pending
    )

    # Stub the internal method to return verbose_json-style result
    @transcriber.stubs(:transcribe_file_with_timestamps).returns({
      text: "Hello world. How are you?",
      segments: [
        { "text" => "Hello world.", "start" => 0.0, "end" => 1.5 },
        { "text" => "How are you?", "start" => 1.5, "end" => 3.0 }
      ]
    })

    # Stub file check
    media.stubs(:attached_file).returns(stub(attached?: true))

    result = @transcriber.transcribe_with_timestamps(media)

    assert_equal :success, result
    media.reload
    assert_equal "Hello world. How are you?", media.extracted_text
    assert_equal 2, media.transcript_segments.length
    assert_equal "Hello world.", media.transcript_segments[0]["text"]
    assert_equal 0.0, media.transcript_segments[0]["start"]
    assert_equal 1.5, media.transcript_segments[0]["end"]
    assert_not_nil media.ocr_completed_at
    assert_equal "complete", media.processing_status
  end

  test "transcribe_with_timestamps handles silent video" do
    media = ContentMedia.create!(
      content_source: @content_source,
      media_type: "video",
      position: 0,
      source_id: "ts_silent_test",
      processing_status: :pending
    )

    @transcriber.stubs(:transcribe_file_with_timestamps).returns({
      text: nil,
      segments: nil
    })
    media.stubs(:attached_file).returns(stub(attached?: true))

    result = @transcriber.transcribe_with_timestamps(media)

    assert_equal :skipped, result
    media.reload
    assert_nil media.extracted_text
    assert_nil media.transcript_segments
    assert_equal "complete", media.processing_status
  end

  # ─────────────────────────────────────────────────────────
  # Progressive Bitrate Extraction
  # ─────────────────────────────────────────────────────────

  test "constants define file size limit and bitrates" do
    assert_equal 25.megabytes, VideoTranscriber::MAX_FILE_SIZE
    assert_equal %w[64k 48k 32k 24k 16k], VideoTranscriber::BITRATES
  end

  test "BITRATES are ordered from highest to lowest quality" do
    bitrates = VideoTranscriber::BITRATES.map { |b| b.to_i }
    assert_equal bitrates.sort.reverse, bitrates
  end
end
