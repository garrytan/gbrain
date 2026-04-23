module Newsrooms
  module Posts
    class VersionsController < Newsrooms::BaseController
      include PostEditorShell

      permit roles: [:editor, :admin]

      def index
        @versions = @post.post_versions.order(created_at: :desc)
      end

      def restore
        version = @post.post_versions.find(params[:id])
        version.restore_to_post!
        @post.broadcast_refresh_later_to(@post, :editor)
        redirect_to edit_newsrooms_post_path(@newsroom, @post), notice: "Version restored"
      end

      def preview
        @version = @post.post_versions.find(params[:id])
        @preview_snapshot = @version.content_snapshot
        @post_for_preview = @post
        @post_for_preview.assign_attributes(@preview_snapshot.slice(*PostVersion::SNAPSHOT_FIELDS))
        render :preview
      end
    end
  end
end
