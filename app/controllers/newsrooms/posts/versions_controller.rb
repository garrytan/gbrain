module Newsrooms
  module Posts
    class VersionsController < Newsrooms::BaseController
      permit roles: [:editor, :admin]
      before_action :set_post

      def index
        @versions = @post.post_versions.order(created_at: :desc)
      end

      def restore
        version = @post.post_versions.find(params[:id])
        version.restore_to_post!
        redirect_to edit_newsrooms_post_path(@newsroom, @post), notice: "Version restored"
      end

      def preview
        @version = @post.post_versions.find(params[:id])
        @preview_snapshot = @version.content_snapshot
        @post_for_preview = @post
        @post_for_preview.assign_attributes(@preview_snapshot.slice(*PostVersion::SNAPSHOT_FIELDS))
        render "admin/post_versions/preview"
      end
    end
  end
end
