module Newsrooms
  module Posts
    class RejectionsController < Newsrooms::BaseController
      permit roles: [:editor, :admin]
      before_action :set_post
      after_action :bust_nav_cache, only: [:create, :destroy]

      def new
        # Confirmation page before rejecting
      end

      def create
        @post.reject!

        respond_to do |format|
          format.turbo_stream { render turbo_stream: turbo_stream.remove("post_row_#{@post.id}") }
          format.html { redirect_back fallback_location: pending_newsrooms_posts_path(@newsroom), notice: "Post rejected", status: :see_other }
        end
      end

      def destroy
        @post.unreject!

        respond_to do |format|
          format.turbo_stream { render turbo_stream: turbo_stream.remove("post_row_#{@post.id}") }
          format.html { redirect_back fallback_location: rejected_newsrooms_posts_path(@newsroom), notice: "Post moved back to drafts", status: :see_other }
        end
      end
    end
  end
end
