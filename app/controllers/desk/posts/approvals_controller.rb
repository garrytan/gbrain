module Desk
  module Posts
    class ApprovalsController < Desk::BaseController
      permit roles: [:editor, :admin]
      before_action :set_post
      after_action :bust_nav_cache

      def create
        @post.update!(
          status: "published",
          published_at: Time.current,
          approved_at: Time.current,
          approved_by: current_user
        )

        respond_to do |format|
          format.turbo_stream { render turbo_stream: turbo_stream.remove("post_row_#{@post.id}") }
          format.html { redirect_back fallback_location: pending_newsroom_posts_path, notice: "Post published!" }
        end
      end

      def destroy
        @post.update!(
          status: "draft",
          published_at: nil,
          approved_at: nil,
          approved_by: nil
        )

        respond_to do |format|
          format.turbo_stream
          format.html { redirect_back fallback_location: newsroom_post_path(@post), notice: "Post unapproved" }
        end
      end
    end
  end
end
