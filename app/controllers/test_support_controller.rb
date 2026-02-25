# Only available in test environment — provides Playwright E2E test helpers
class TestSupportController < ApplicationController
  allow_unauthenticated_access

  before_action do
    head :not_found unless Rails.env.test?
  end

  # GET /test/magic_link_token?email=...
  # Returns a fresh magic link token for the given user.
  def magic_link_token
    user = User.find_by(email_address: params[:email])
    return render json: { error: "not_found" }, status: :unprocessable_entity unless user

    render json: { token: user.generate_token_for(:magic_link) }
  end
end
