require "test_helper"

class StripeWebhooksControllerTest < ActionDispatch::IntegrationTest
  test "signature verification failure triggers Sentry warning" do
    Rails.application.credentials.stubs(:dig).with(:stripe, :webhook_signing_secret).returns("whsec_test_secret")
    Stripe::Webhook.stubs(:construct_event).raises(Stripe::SignatureVerificationError.new("invalid signature", "sig"))

    Sentry.expects(:capture_message).with(
      "Stripe webhook signature failed",
      has_entries(level: :warning)
    )

    post webhooks_stripe_path,
      params: { type: "checkout.session.completed" }.to_json,
      headers: { "Content-Type" => "application/json", "HTTP_STRIPE_SIGNATURE" => "bad_sig" }

    assert_response :bad_request
  end
end
