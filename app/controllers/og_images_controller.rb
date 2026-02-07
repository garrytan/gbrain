class OgImagesController < ApplicationController
  # Skip all checks - crawlers need unrestricted access
  skip_before_action :require_authentication
  skip_before_action :require_invite_or_login
  skip_before_action :set_current_session
  allow_browser versions: :all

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
