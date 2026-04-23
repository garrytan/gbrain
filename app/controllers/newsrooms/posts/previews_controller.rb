module Newsrooms
  module Posts
    class PreviewsController < Newsrooms::BaseController
      include PostEditorShell

      permit roles: [:author, :editor, :admin]

      def show
        @post_for_preview = @post
        @draft_comments = @post.draft_comments.oldest_first.includes(user: { avatar_attachment: :blob })
        @full = params[:full].present?
        render layout: "preview" if @full
      end
    end
  end
end
