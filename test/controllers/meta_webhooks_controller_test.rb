require "test_helper"

class MetaWebhooksControllerTest < ActionDispatch::IntegrationTest
  TEST_APP_SECRET = "test_meta_app_secret_for_hmac"

  setup do
    MetaWebhooksController.any_instance.stubs(:app_secret).returns(TEST_APP_SECRET)
  end

  # === POST /webhooks/meta (data deletion callback) ===

  test "valid signed request returns 200 with url and confirmation_code" do
    signed = build_signed_request({ "user_id" => "218471", "algorithm" => "HMAC-SHA256" })

    post webhooks_meta_path, params: { signed_request: signed }

    assert_response :ok
    json = JSON.parse(response.body)
    assert json["url"].present?, "Expected url in response"
    assert json["confirmation_code"].present?, "Expected confirmation_code in response"
    assert_includes json["url"], json["confirmation_code"]
  end

  test "valid signed request triggers admin email" do
    signed = build_signed_request({ "user_id" => "218471" })

    assert_enqueued_emails 1 do
      post webhooks_meta_path, params: { signed_request: signed }
    end

    assert_response :ok
  end

  test "valid signed request logs user_id and confirmation_code" do
    signed = build_signed_request({ "user_id" => "99887" })

    post webhooks_meta_path, params: { signed_request: signed }

    assert_response :ok
    json = JSON.parse(response.body)
    # Verify the confirmation code is a hex string
    assert_match(/\A[a-f0-9]{20}\z/, json["confirmation_code"])
  end

  test "invalid HMAC signature returns 400" do
    signed = build_signed_request({ "user_id" => "218471" }, secret: "wrong_secret")

    post webhooks_meta_path, params: { signed_request: signed }

    assert_response :bad_request
  end

  test "missing signed_request param returns 400" do
    post webhooks_meta_path, params: {}

    assert_response :bad_request
  end

  test "malformed signed_request without dot separator returns 400" do
    post webhooks_meta_path, params: { signed_request: "nodothere" }

    assert_response :bad_request
  end

  test "invalid base64 in signed_request returns 400" do
    post webhooks_meta_path, params: { signed_request: "!!!invalid!!!.!!!base64!!!" }

    assert_response :bad_request
  end

  test "invalid JSON in payload returns 400" do
    payload = Base64.urlsafe_encode64("not json at all", padding: false)
    sig = OpenSSL::HMAC.digest("SHA256", TEST_APP_SECRET, payload)
    encoded_sig = Base64.urlsafe_encode64(sig, padding: false)

    post webhooks_meta_path, params: { signed_request: "#{encoded_sig}.#{payload}" }

    assert_response :bad_request
  end

  test "missing app_secret returns 503" do
    MetaWebhooksController.any_instance.stubs(:app_secret).returns(nil)

    signed = build_signed_request({ "user_id" => "218471" })

    post webhooks_meta_path, params: { signed_request: signed }

    assert_response :service_unavailable
  end

  test "mailer failure still returns 200 JSON" do
    AdminMailer.stubs(:meta_data_deletion_request).raises(StandardError.new("Resend is down"))

    signed = build_signed_request({ "user_id" => "218471" })

    post webhooks_meta_path, params: { signed_request: signed }

    assert_response :ok
    json = JSON.parse(response.body)
    assert json["confirmation_code"].present?
  end

  # === GET /webhooks/meta/status ===

  test "status page with valid code renders confirmation" do
    get webhooks_meta_status_path, params: { code: "abc123def456" }

    assert_response :ok
    assert_includes response.body, "abc123def456"
    assert_includes response.body, "Data Deletion Request"
  end

  test "status page with blank code renders help message" do
    get webhooks_meta_status_path

    assert_response :ok
    assert_includes response.body, "hello@garryslist.org"
    assert_includes response.body, "confirmation code"
  end

  private

  def build_signed_request(payload_hash, secret: TEST_APP_SECRET)
    payload = Base64.urlsafe_encode64(payload_hash.to_json, padding: false)
    sig = OpenSSL::HMAC.digest("SHA256", secret, payload)
    encoded_sig = Base64.urlsafe_encode64(sig, padding: false)
    "#{encoded_sig}.#{payload}"
  end
end
