module Desk
  module Posts
    class ArchivesController < Desk::BaseController
      permit roles: [:editor, :admin]
      before_action :set_post

      def create
        @post.archive!

        respond_to do |format|
          format.turbo_stream { render turbo_stream: turbo_stream.remove("post_row_#{@post.id}") }
          format.html { redirect_back fallback_location: newsroom_posts_path, notice: "Post archived" }
        end
      end
    end
  end
end
