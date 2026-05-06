module Newsrooms
  module Posts
    class PreviewsController < Newsrooms::BaseController
      include PostEditorShell

      permit roles: [:author, :editor, :admin]

      def show
        @post_for_preview = @post
        @draft_comments = @post.draft_comments.oldest_first.includes(user: { avatar_attachment: :blob })
        @full = params[:full].present?
        # Themed preview: render the article content with the active outlet's
        # public-site CSS rules (body.<outlet_key>) so authors see exactly
        # what readers will see post-publish. Admin chrome (sidebar, top bar)
        # stays admin-styled via explicit Source Sans 3 fallbacks in the
        # newsroom layout's <style> block.
        @outlet_themed = true
        render layout: "preview" if @full
      end
    end
  end
end
