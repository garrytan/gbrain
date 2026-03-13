# frozen_string_literal: true

require "test_helper"

class MosaicApiServiceTest < ActiveSupport::TestCase
  setup do
    Rails.application.credentials.stubs(:dig).with(:mosaic, :api_key).returns("mk_test_key")
  end

  test "raises auth error when no API key configured" do
    Rails.application.credentials.unstub(:dig)
    Rails.application.credentials.stubs(:dig).with(:mosaic, :api_key).returns(nil)

    assert_raises(MosaicApiService::MosaicAuthError) do
      MosaicApiService.new
    end
  end

  test "error hierarchy is correct" do
    assert MosaicApiService::MosaicAuthError < MosaicApiService::MosaicApiError
    assert MosaicApiService::MosaicRateLimitError < MosaicApiService::MosaicApiError
    assert MosaicApiService::MosaicClientError < MosaicApiService::MosaicApiError
    assert MosaicApiService::MosaicServerError < MosaicApiService::MosaicApiError
  end

  test "validate_mosaic_url! accepts valid mosaic domains" do
    assert_nothing_raised { MosaicApiService.validate_mosaic_url!("https://mosaic.so/file.mp4") }
    assert_nothing_raised { MosaicApiService.validate_mosaic_url!("https://videos.mosaic.so/clip.mp4") }
    assert_nothing_raised { MosaicApiService.validate_mosaic_url!("https://cdn.mosaic.so/output.mp4") }
  end

  test "validate_mosaic_url! accepts GCS URLs with mosaic bucket prefix" do
    assert_nothing_raised { MosaicApiService.validate_mosaic_url!("https://storage.googleapis.com/mosaic-outputs/clip.mp4") }
    assert_nothing_raised { MosaicApiService.validate_mosaic_url!("https://storage.googleapis.com/mosaic/some/clip.mp4") }
  end

  test "validate_mosaic_url! rejects GCS URLs with non-mosaic bucket" do
    assert_raises(MosaicApiService::MosaicClientError) do
      MosaicApiService.validate_mosaic_url!("https://storage.googleapis.com/some-other-bucket/file.mp4")
    end
  end

  test "validate_mosaic_url! rejects GCS URLs with mosaic-prefix-but-different-bucket" do
    assert_raises(MosaicApiService::MosaicClientError) do
      MosaicApiService.validate_mosaic_url!("https://storage.googleapis.com/mosaicattacker/steal.mp4")
    end
  end

  test "validate_mosaic_url! rejects non-mosaic domains" do
    assert_raises(MosaicApiService::MosaicClientError) do
      MosaicApiService.validate_mosaic_url!("https://evil.com/steal.mp4")
    end
  end

  test "validate_mosaic_url! rejects invalid URLs" do
    assert_raises(MosaicApiService::MosaicClientError) do
      MosaicApiService.validate_mosaic_url!("not a url")
    end
  end

  test "run_agent calls POST and returns result" do
    api = MosaicApiService.new

    mock_response = stub(status: 200, body: { "run_id" => "run_abc123" })
    mock_conn = stub
    mock_conn.stubs(:post).returns(mock_response)
    api.instance_variable_set(:@connection, mock_conn)

    result = api.run_agent(
      agent_id: "agent123",
      video_urls: ["https://youtube.com/watch?v=test"],
      callback_url: "https://example.com/webhooks/mosaic"
    )

    assert_equal "run_abc123", result["run_id"]
  end

  test "get_agent_run calls GET and returns result" do
    api = MosaicApiService.new

    mock_response = stub(status: 200, body: { "status" => "completed", "outputs" => [] })
    mock_conn = stub
    mock_conn.stubs(:get).returns(mock_response)
    api.instance_variable_set(:@connection, mock_conn)

    result = api.get_agent_run(run_id: "run_abc123")

    assert_equal "completed", result["status"]
  end

  test "raises MosaicServerError on 500" do
    api = MosaicApiService.new

    mock_response = stub(status: 500, body: "Internal Server Error")
    mock_conn = stub
    mock_conn.stubs(:get).returns(mock_response)
    api.instance_variable_set(:@connection, mock_conn)

    assert_raises(MosaicApiService::MosaicServerError) do
      api.get_credits
    end
  end

  test "raises MosaicRateLimitError on 429" do
    api = MosaicApiService.new

    mock_response = stub(status: 429, body: "Rate limited")
    mock_conn = stub
    mock_conn.stubs(:get).returns(mock_response)
    api.instance_variable_set(:@connection, mock_conn)

    assert_raises(MosaicApiService::MosaicRateLimitError) do
      api.get_credits
    end
  end
end
