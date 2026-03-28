module Newsrooms
  module Posts
    class ArchivesController < Newsrooms::BaseController
      permit roles: [:editor, :admin]
      before_action :set_post

      def new
        # Confirmation page before archiving
      end

      def create
        @post.archive!

        respond_to do |format|
          format.turbo_stream { render turbo_stream: turbo_stream.remove("post_row_#{@post.id}") }
          format.html { redirect_back fallback_location: newsrooms_posts_path(@newsroom), notice: "Post archived", status: :see_other }
        end
      end
    end
  end
end
