module Newsrooms
  module Posts
    class ClassificationsController < Newsrooms::BaseController
      permit roles: [:editor, :admin]
      before_action :set_post

      def create
        ClassifyPostJob.perform_later(@post.id)

        respond_to do |format|
          format.turbo_stream
          format.html { redirect_back fallback_location: newsrooms_post_path(@newsroom, @post), notice: "Reclassification started" }
        end
      end
    end
  end
end
