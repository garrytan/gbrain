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

        # URL the editor's "View on Site" button opens. Drafts can't use the
        # public /posts/:slug route (it 404s for non-published), so route them
        # through the existing token-gated /review/:token path. Built in the
        # controller (not the view) so we only generate one signed payload per
        # request — view-side `Post.generate_review_token` would rotate the
        # URL on every render and defeat Turbo Drive page caching.
        @view_url = view_on_site_url(@post)

        render layout: "preview" if @full
      end

      private

      def view_on_site_url(post)
        host = post.newsroom.outlet.host
        if post.draft?
          review_url(Post.generate_review_token(post_id: post.id), host: host)
        else
          post_url(post, host: host)
        end
      end
    end
  end
end
