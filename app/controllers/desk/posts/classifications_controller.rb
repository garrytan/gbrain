module Desk
  module Posts
    class ClassificationsController < Desk::BaseController
      permit roles: [:editor, :admin]
      before_action :set_post

      def create
        ClassifyPostJob.perform_later(@post.id)

        respond_to do |format|
          format.turbo_stream
          format.html { redirect_back fallback_location: newsroom_post_path(@newsroom, @post), notice: "Reclassification started" }
        end
      end
    end
  end
end
