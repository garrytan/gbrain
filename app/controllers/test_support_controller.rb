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

  # GET /test/draft_review_token?post_slug=...
  # Returns a signed review token for the given draft post.
  def draft_review_token
    post = Post.find_by_slug(params[:post_slug])
    return render json: { error: "not_found" }, status: :unprocessable_entity unless post

    token = Post.generate_review_token(post_id: post.id)
    render json: { token: token, url: "/review/#{token}" }
  end
end
