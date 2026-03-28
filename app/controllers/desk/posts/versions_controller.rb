module Desk
  module Posts
    class VersionsController < Desk::BaseController
      permit roles: [:editor, :admin]
      before_action :set_post

      def index
        @versions = @post.post_versions.order(created_at: :desc)
      end

      def restore
        version = @post.post_versions.find(params[:id])
        version.restore!
        redirect_to edit_newsroom_post_path(@newsroom, @post), notice: "Version restored"
      end

      def preview
        @version = @post.post_versions.find(params[:id])
      end
    end
  end
end
