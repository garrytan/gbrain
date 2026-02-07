class OgImagesController < ApplicationController
  # Skip auth checks - crawlers need access
  skip_before_action :require_authentication
  skip_before_action :require_invite_or_login

  def show
    post = Post.find(params[:id])
    cdn_url = post.featured_content_media&.og_url

    if cdn_url.present?
      redirect_to cdn_url, allow_other_host: true, status: :moved_permanently
    else
      # Fallback to default OG image
      redirect_to ActionController::Base.helpers.asset_url("og-default.png"), status: :moved_permanently
    end
  rescue ActiveRecord::RecordNotFound
    redirect_to ActionController::Base.helpers.asset_url("og-default.png"), status: :moved_permanently
  end
end
