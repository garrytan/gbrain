module Newsrooms
  module Posts
    class RenderedMediaController < Newsrooms::BaseController
      permit roles: [:author, :editor, :admin]
      before_action :set_post

      def show
        bundle = @post.content_bundle
        return head :not_found unless bundle

        media = ContentMedia.includes(:content_source, file_attachment: :blob)
          .find_by(id: params[:id])

        unless media && bundle.content_sources.exists?(id: media.content_source_id)
          return head :not_found
        end

        is_featured = @post.featured_content_media_id == media.id
        render partial: "newsrooms/posts/rendered_media/source_media", locals: { media: media, post: @post, is_featured: is_featured }
      end
    end
  end
end
