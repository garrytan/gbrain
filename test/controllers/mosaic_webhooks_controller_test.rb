# frozen_string_literal: true

require "test_helper"

class MosaicWebhooksControllerTest < ActionDispatch::IntegrationTest
  setup do
    @user = users(:one)
    @video_gen = VideoGen.create!(
      topic: "Test", instructions: "Test instructions",
      created_by: @user, status: "mosaic_processing",
      mosaic_run_id: "run_webhook_test"
    )
    @valid_payload = {
      run_id: "run_webhook_test",
      flag: "RUN_STARTED"
    }.to_json
  end

  test "accepts valid signature" do
    secret = "test_webhook_secret_123"
    Rails.application.credentials.stubs(:dig).with(:mosaic, :webhook_secret).returns(secret)

    post webhooks_mosaic_path,
      params: @valid_payload,
      headers: { "Content-Type" => "application/json", "X-Mosaic-Signature" => secret }

    assert_response :ok
  end

  test "rejects invalid signature" do
    secret = "test_webhook_secret_123"
    Rails.application.credentials.stubs(:dig).with(:mosaic, :webhook_secret).returns(secret)

    post webhooks_mosaic_path,
      params: @valid_payload,
      headers: { "Content-Type" => "application/json", "X-Mosaic-Signature" => "wrong_secret" }

    assert_response :bad_request
  end

  test "rejects missing signature when secret is configured" do
    secret = "test_webhook_secret_123"
    Rails.application.credentials.stubs(:dig).with(:mosaic, :webhook_secret).returns(secret)

    post webhooks_mosaic_path,
      params: @valid_payload,
      headers: { "Content-Type" => "application/json" }

    assert_response :bad_request
  end

  test "rejects in production when no secret configured" do
    Rails.application.credentials.stubs(:dig).with(:mosaic, :webhook_secret).returns(nil)
    Rails.stubs(:env).returns(ActiveSupport::StringInquirer.new("production"))

    post webhooks_mosaic_path,
      params: @valid_payload,
      headers: { "Content-Type" => "application/json" }

    assert_response :unauthorized
  end

  test "rejects in production when no secret configured even with dummy signature" do
    Rails.application.credentials.stubs(:dig).with(:mosaic, :webhook_secret).returns(nil)
    Rails.stubs(:env).returns(ActiveSupport::StringInquirer.new("production"))

    post webhooks_mosaic_path,
      params: @valid_payload,
      headers: { "Content-Type" => "application/json", "X-Mosaic-Signature" => "attacker_dummy" }

    assert_response :unauthorized
  end

  test "allows in development when no secret configured" do
    Rails.application.credentials.stubs(:dig).with(:mosaic, :webhook_secret).returns(nil)

    post webhooks_mosaic_path,
      params: @valid_payload,
      headers: { "Content-Type" => "application/json" }

    assert_response :ok
  end

  test "rejects invalid JSON" do
    Rails.application.credentials.stubs(:dig).with(:mosaic, :webhook_secret).returns(nil)

    post webhooks_mosaic_path,
      params: "not valid json {{{",
      headers: { "Content-Type" => "application/json" }

    assert_response :bad_request
  end

  test "delegates to MosaicWebhookHandler" do
    Rails.application.credentials.stubs(:dig).with(:mosaic, :webhook_secret).returns(nil)

    MosaicWebhookHandler.any_instance.expects(:handle).with(has_key("run_id"))

    post webhooks_mosaic_path,
      params: @valid_payload,
      headers: { "Content-Type" => "application/json" }

    assert_response :ok
  end
end
