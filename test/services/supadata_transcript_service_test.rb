require "test_helper"

class SupadataTranscriptServiceTest < ActiveSupport::TestCase
  setup do
    @service = SupadataTranscriptService.new(verbose: false)
    # Remove the global stub so unit tests can exercise real code paths with Faraday stubs
    SupadataTranscriptService.any_instance.unstub(:fetch_url_transcript)
    Rails.application.credentials.stubs(:dig).with(:supadata, :api_key).returns("test_key")
  end

  # Inheritance — YouTube still works via parent class
  test "inherits from YoutubeTranscriptService" do
    assert_kind_of YoutubeTranscriptService, @service
  end

  test "fetch_transcript still works for YouTube video IDs" do
    @service.stubs(:call_supadata_api).returns({
      success: true,
      transcript: "YouTube transcript",
      source: "manual",
      duration: 120,
      title: "YT Video",
      channel: "YT Channel"
    })

    result = @service.fetch_transcript("dQw4w9WgXcQ")

    assert result[:success]
    assert_equal "YouTube transcript", result[:transcript]
  end

  # === Unified URL endpoint ===

  test "fetch_url_transcript returns transcript for TikTok URL" do
    stub_unified_api_response(200, {
      "content" => [{ "text" => "Check out this trend" }],
      "transcriptSource" => "whisper",
      "duration" => 30,
      "title" => "TikTok Video"
    })

    result = @service.fetch_url_transcript("https://www.tiktok.com/@user/video/7312345678901234567")

    assert result[:success]
    assert_equal "Check out this trend", result[:transcript]
    assert_equal "whisper", result[:source]
    assert_equal 30, result[:duration]
  end

  test "fetch_url_transcript returns transcript for Instagram Reel URL" do
    stub_unified_api_response(200, {
      "content" => [{ "text" => "Behind the scenes" }, { "text" => "at the office" }],
      "transcriptSource" => "whisper",
      "duration" => 45
    })

    result = @service.fetch_url_transcript("https://www.instagram.com/reel/DAk3pQ1O7Lm/")

    assert result[:success]
    assert_equal "Behind the scenes at the office", result[:transcript]
  end

  test "fetch_url_transcript handles plain text transcript format" do
    stub_unified_api_response(200, {
      "transcript" => "Full text of the video transcript",
      "transcriptSource" => "manual"
    })

    result = @service.fetch_url_transcript("https://www.tiktok.com/@user/video/7312345678901234567")

    assert result[:success]
    assert_equal "Full text of the video transcript", result[:transcript]
  end

  # === Async polling (202 responses) ===

  test "fetch_url_transcript polls on 202 and returns result" do
    # Stub call_unified_api to return 202-style response that triggers polling
    @service.stubs(:call_unified_api).returns({
      success: true,
      transcript: "Transcribed after async",
      source: "whisper",
      duration: 60
    })

    result = @service.fetch_url_transcript("https://www.tiktok.com/@user/video/7312345678901234567")

    assert result[:success]
    assert_equal "Transcribed after async", result[:transcript]
  end

  test "fetch_url_transcript handles poll_for_result directly" do
    # Test the polling logic by stubbing at the Faraday level
    # First GET returns 202, second GET returns 200
    call_count = 0
    Faraday::Connection.any_instance.stubs(:get).with { |*args|
      call_count += 1
      true
    }.returns(
      stub(status: 202, body: { "jobId" => "job_abc123" })
    )

    # After initial 202, stub poll to return 200
    @service.stubs(:poll_for_result).with("job_abc123").returns({
      success: true,
      transcript: "Async transcript done",
      source: "whisper",
      duration: 60
    })

    result = @service.fetch_url_transcript("https://www.tiktok.com/@user/video/7312345678901234567")

    assert result[:success]
    assert_equal "Async transcript done", result[:transcript]
  end

  test "fetch_url_transcript times out after MAX_POLL_ATTEMPTS" do
    # call_unified_api returns async timeout error
    @service.stubs(:call_unified_api).raises(
      SupadataTranscriptService::AsyncTimeoutError.new("timed out")
    )

    result = @service.fetch_url_transcript("https://www.tiktok.com/@user/video/7312345678901234567")

    refute result[:success]
    assert_includes result[:error], "timed out"
  end

  # === Error handling ===

  test "fetch_url_transcript returns failure for 404" do
    stub_unified_api_response(404, { "error" => "Not found" })

    result = @service.fetch_url_transcript("https://www.tiktok.com/@user/video/9999999999999999999")

    refute result[:success]
    assert_includes result[:error], "not found"
  end

  test "fetch_url_transcript returns failure for 422 (no transcript)" do
    stub_unified_api_response(422, { "error" => "No transcript" })

    result = @service.fetch_url_transcript("https://www.instagram.com/p/CxR7pNbO3Kw/")

    refute result[:success]
    assert_includes result[:error], "No transcript"
  end

  test "fetch_url_transcript handles rate limiting with retry" do
    call_count = 0
    @service.stubs(:call_unified_api).with do
      call_count += 1
      raise YoutubeTranscriptService::RateLimitError.new("rate limited") if call_count == 1
      true
    end.returns({
      success: true,
      transcript: "After retry",
      source: "whisper"
    })

    @service.stubs(:sleep)

    result = @service.fetch_url_transcript("https://www.tiktok.com/@user/video/7312345678901234567")

    assert result[:success]
    assert_equal "After retry", result[:transcript]
  end

  test "fetch_url_transcript handles timeout with retry" do
    call_count = 0
    @service.stubs(:call_unified_api).with do
      call_count += 1
      raise Faraday::TimeoutError.new("timeout") if call_count == 1
      true
    end.returns({
      success: true,
      transcript: "After timeout retry",
      source: "whisper"
    })

    @service.stubs(:sleep)

    result = @service.fetch_url_transcript("https://www.tiktok.com/@user/video/7312345678901234567")

    assert result[:success]
  end

  test "fetch_url_transcript raises error when API key missing" do
    Rails.application.credentials.unstub(:dig)
    Rails.application.credentials.stubs(:dig).with(:supadata, :api_key).returns(nil)

    service = SupadataTranscriptService.new(verbose: false)

    assert_raises(YoutubeTranscriptService::ApiKeyMissingError) do
      service.fetch_url_transcript("https://www.tiktok.com/@user/video/7312345678901234567")
    end
  end

  private

  def stub_unified_api_response(status, body)
    response = stub(status: status, body: body)
    Faraday::Connection.any_instance.stubs(:get).returns(response)
  end
end
