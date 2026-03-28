module Newsrooms
  module Posts
    class PreviewsController < Newsrooms::BaseController
      permit roles: [:author, :editor, :admin]
      before_action :set_post

      def show
        @post_for_preview = @post
        @draft_comments = @post.draft_comments.oldest_first.includes(user: { avatar_attachment: :blob })
        render "admin/posts/preview", layout: "preview"
      end
    end
  end
end
