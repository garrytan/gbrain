require "test_helper"

class YoutubeTranscriptServiceTest < ActiveSupport::TestCase
  setup do
    @service = YoutubeTranscriptService.new(verbose: false)

    # Stub API key
    Rails.application.credentials.stubs(:dig).with(:supadata, :api_key).returns("test_key")
  end

  test "fetch_transcript returns success result format" do
    # Stub the internal API call
    @service.stubs(:call_supadata_api).returns({
      success: true,
      transcript: "Never gonna give you up",
      source: "manual",
      duration: 213,
      title: "Test Video",
      channel: "Test Channel"
    })

    result = @service.fetch_transcript("dQw4w9WgXcQ")

    assert result[:success]
    assert_includes result[:transcript], "Never gonna"
    assert_equal "manual", result[:source]
  end

  test "fetch_transcript returns error on failure" do
    @service.stubs(:call_supadata_api).raises(YoutubeTranscriptService::VideoNotFoundError.new("not found"))

    result = @service.fetch_transcript("invalid")

    refute result[:success]
    assert_includes result[:error], "not found"
  end

  test "fetch_transcript handles rate limiting with retry" do
    # First call rate limited, second succeeds
    call_count = 0
    @service.stubs(:call_supadata_api).with do
      call_count += 1
      if call_count == 1
        raise YoutubeTranscriptService::RateLimitError.new("rate limited")
      end
      true
    end.returns({
      success: true,
      transcript: "Success after retry",
      source: "manual"
    })

    # Stub sleep to not actually wait
    @service.stubs(:sleep)

    result = @service.fetch_transcript("rate_test")

    assert result[:success]
    assert_equal "Success after retry", result[:transcript]
  end

  test "fetch_transcript gives up after max retries" do
    @service.stubs(:call_supadata_api).raises(YoutubeTranscriptService::RateLimitError.new("rate limited"))
    @service.stubs(:sleep)

    result = @service.fetch_transcript("always_rate_limited")

    refute result[:success]
    assert_includes result[:error], "Rate limit"
  end

  test "fetch_transcript raises error when API key missing" do
    Rails.application.credentials.unstub(:dig)
    Rails.application.credentials.stubs(:dig).with(:supadata, :api_key).returns(nil)

    service = YoutubeTranscriptService.new(verbose: false)

    assert_raises(YoutubeTranscriptService::ApiKeyMissingError) do
      service.fetch_transcript("any_video")
    end
  end

  # ─────────────────────────────────────────────────────────
  # fetch_transcript_with_segments
  # ─────────────────────────────────────────────────────────

  test "fetch_transcript_with_segments returns segments from content array" do
    @service.stubs(:call_supadata_api_segments).returns({
      success: true,
      transcript: "Hello world How are you",
      segments: [
        { "text" => "Hello world", "start" => 0.0 },
        { "text" => "How are you", "start" => 2.5 }
      ],
      source: "manual",
      duration: 5,
      title: "Test Video",
      channel: "Test Channel"
    })

    result = @service.fetch_transcript_with_segments("test123")

    assert result[:success]
    assert_equal 2, result[:segments].length
    assert_equal "Hello world", result[:segments][0]["text"]
    assert_equal 0.0, result[:segments][0]["start"]
    assert_equal "manual", result[:source]
  end

  test "fetch_transcript_with_segments returns nil segments when no content array" do
    @service.stubs(:call_supadata_api_segments).returns({
      success: true,
      transcript: "Full text only",
      segments: nil,
      source: "whisper",
      duration: 10
    })

    result = @service.fetch_transcript_with_segments("no_segments")

    assert result[:success]
    assert_equal "Full text only", result[:transcript]
    assert_nil result[:segments]
  end

  test "fetch_transcript_with_segments handles video not found" do
    @service.stubs(:call_supadata_api_segments).raises(
      YoutubeTranscriptService::VideoNotFoundError.new("not found")
    )

    result = @service.fetch_transcript_with_segments("invalid")

    refute result[:success]
    assert_includes result[:error], "not found"
  end

  test "fetch_transcript_with_segments retries on rate limit" do
    call_count = 0
    @service.stubs(:call_supadata_api_segments).with do
      call_count += 1
      if call_count == 1
        raise YoutubeTranscriptService::RateLimitError.new("rate limited")
      end
      true
    end.returns({
      success: true,
      transcript: "After retry",
      segments: [{ "text" => "After retry", "start" => 0.0 }],
      source: "manual"
    })
    @service.stubs(:sleep)

    result = @service.fetch_transcript_with_segments("retry_test")

    assert result[:success]
    assert_equal "After retry", result[:transcript]
  end

  # ─────────────────────────────────────────────────────────
  # extract_transcript_segments (private)
  # ─────────────────────────────────────────────────────────

  test "extract_transcript_segments parses content array" do
    body = {
      "content" => [
        { "text" => "Hello", "start" => 0.0 },
        { "text" => "World", "start" => 1.5 }
      ]
    }

    segments = @service.send(:extract_transcript_segments, body)

    assert_equal 2, segments.length
    assert_equal "Hello", segments[0]["text"]
    assert_equal 0.0, segments[0]["start"]
    assert_equal "World", segments[1]["text"]
    assert_equal 1.5, segments[1]["start"]
  end

  test "extract_transcript_segments returns nil when no content array" do
    body = { "transcript" => "plain text only" }

    segments = @service.send(:extract_transcript_segments, body)

    assert_nil segments
  end

  # ─────────────────────────────────────────────────────────
  # fetch_and_store
  # ─────────────────────────────────────────────────────────

  test "fetch_and_store updates ContentMedia with transcript" do
    source = ContentSource.create!(
      source_url: "https://twitter.com/test/123",
      source_type: :tweet,
      title: "Test Tweet"
    )

    media = ContentMedia.create!(
      content_source: source,
      media_type: :youtube,
      source_id: "test_video",
      position: 1,
      processing_status: :pending
    )

    YoutubeTranscriptService.any_instance.stubs(:fetch_transcript).returns({
      success: true,
      transcript: "Test transcript content",
      source: "manual",
      duration: 100,
      title: "Video Title",
      channel: "Channel"
    })

    YoutubeTranscriptService.fetch_and_store(media, verbose: false)

    media.reload
    assert_equal "complete", media.processing_status
    assert_equal "Test transcript content", media.extracted_text
    assert_equal "manual", media.metadata["transcript_source"]
  end

  test "fetch_and_store marks error on failure" do
    source = ContentSource.create!(
      source_url: "https://twitter.com/test/456",
      source_type: :tweet,
      title: "Test Tweet 2"
    )

    media = ContentMedia.create!(
      content_source: source,
      media_type: :youtube,
      source_id: "failing_video",
      position: 1,
      processing_status: :pending
    )

    YoutubeTranscriptService.any_instance.stubs(:fetch_transcript).returns({
      success: false,
      error: "No transcript available"
    })

    YoutubeTranscriptService.fetch_and_store(media, verbose: false)

    media.reload
    assert_equal "error", media.processing_status
    assert_includes media.last_error, "transcript"
  end
end
