module Desk
  module Posts
    class RejectionsController < Desk::BaseController
      permit roles: [:editor, :admin]
      before_action :set_post
      after_action :bust_nav_cache

      def create
        @post.reject!

        respond_to do |format|
          format.turbo_stream { render turbo_stream: turbo_stream.remove("post_row_#{@post.id}") }
          format.html { redirect_back fallback_location: pending_newsroom_posts_path, notice: "Post rejected" }
        end
      end

      def destroy
        @post.unreject!

        respond_to do |format|
          format.turbo_stream { render turbo_stream: turbo_stream.remove("post_row_#{@post.id}") }
          format.html { redirect_back fallback_location: rejected_newsroom_posts_path, notice: "Post moved back to drafts" }
        end
      end
    end
  end
end
