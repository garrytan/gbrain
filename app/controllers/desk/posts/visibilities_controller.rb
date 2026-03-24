module Desk
  module Posts
    class VisibilitiesController < Desk::BaseController
      permit roles: [:editor, :admin]
      before_action :set_post

      def update
        if params[:visible].to_s == "true"
          @post.unhide!
          notice = "Post visible in feeds"
        else
          @post.hide!
          notice = "Post hidden from feeds"
        end

        respond_to do |format|
          format.turbo_stream
          format.html { redirect_back fallback_location: published_newsroom_posts_path, notice: notice }
        end
      end
    end
  end
end
