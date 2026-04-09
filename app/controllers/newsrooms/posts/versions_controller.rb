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
        @post_for_preview = @post
        @preview_snapshot = @version.content_snapshot
        PostVersion::SNAPSHOT_FIELDS.each do |field|
          next unless @preview_snapshot.key?(field)
          @post_for_preview.send("#{field}=", @preview_snapshot[field])
        end
        render "admin/post_versions/preview"
      end
    end
  end
end
