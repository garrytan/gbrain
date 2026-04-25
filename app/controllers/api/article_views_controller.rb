class Api::ArticleViewsController < ApplicationController
  allow_unauthenticated_access
  skip_before_action :enforce_gate
  skip_before_action :verify_authenticity_token, only: :create

  def create
    # Silently ignore if not logged in (anonymous beacons just 204)
    return head :no_content unless authenticated?

    # Scope to current outlet's newsroom — prevents an authenticated visitor on
    # one outlet from writing view rows against another outlet's posts (which
    # would pollute view_count_7d and warp the other outlet's homepage order).
    post = Post.for_outlet.published.find_by(id: params[:post_id])
    return head :not_found unless post

    ArticleView.create!(
      user: current_user,
      post: post,
      duration_seconds: params[:duration].to_i.clamp(0, 1800),
      visited_at: Time.current
    )

    head :created
  end
end
