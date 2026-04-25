class OgImagesController < ActionController::Base
  # Inherit from Base, not ApplicationController, to skip all filters
  # Crawlers need unrestricted access

  def show
    post = Post.find(params[:id])
    cdn_url = post.featured_content_media&.og_url

    if cdn_url.present?
      redirect_to cdn_url, allow_other_host: true, status: :moved_permanently
    else
      # Fallback to the post's outlet OG image. Newsroom#outlet falls back to
      # GarrysList for nil/unknown outlet keys, so this is safe even with
      # orphaned newsrooms (replication lag, soft deletes).
      outlet = post.newsroom&.outlet || Outlets::GarrysList
      redirect_to ActionController::Base.helpers.asset_url(outlet.og_image), status: :moved_permanently
    end
  rescue ActiveRecord::RecordNotFound
    redirect_to ActionController::Base.helpers.asset_url(Outlets::GarrysList.og_image), status: :moved_permanently
  end
end
