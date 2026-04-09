module Newsrooms
  module Posts
    class VisibilitiesController < Newsrooms::BaseController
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
          format.html { redirect_back fallback_location: edit_newsrooms_post_path(@newsroom, @post), notice: notice, status: :see_other }
        end
      end
    end
  end
end
