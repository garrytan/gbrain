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
          format.html { redirect_back fallback_location: edit_newsroom_post_path(@newsroom, @post), notice: notice, status: :see_other }
        end
      end
    end
  end
end
