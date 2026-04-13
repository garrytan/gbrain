module Newsrooms
  module Posts
    class FeaturedMediaController < Newsrooms::BaseController
      permit roles: [:editor, :admin]
      before_action :set_post

      def show
      end

      def update
        bundle = @post.content_bundle
        raise ActiveRecord::RecordNotFound, "No bundle" unless bundle

        media = ContentMedia.joins(:content_source)
          .where(content_sources: { id: bundle.content_source_ids })
          .find(params[:media_id])

        unless media.displayable_as_image?
          respond_to do |format|
            format.json { render json: { error: "Media is not displayable as image" }, status: :unprocessable_entity }
            format.html { redirect_to edit_newsrooms_post_path(@newsroom, @post), alert: "Media is not displayable as image" }
          end
          return
        end

        @post.featured_content_media = media
        @post.structured_content ||= {}
        @post.structured_content["featured_media_id"] = media.id
        @post.save!

        caption_cache_key = "ai_caption:#{@post.id}:#{SecureRandom.hex(8)}"
        GenerateCaptionJob.perform_later(@post.id, media.id, caption_cache_key)

        respond_to do |format|
          format.json { render json: { success: true, media_id: media.id, caption_cache_key: caption_cache_key } }
          format.html { redirect_to edit_newsrooms_post_path(@newsroom, @post), notice: "Featured media updated" }
        end
      rescue ActiveRecord::RecordNotFound
        respond_to do |format|
          format.json { render json: { error: "Media not found" }, status: :not_found }
          format.html { redirect_to edit_newsrooms_post_path(@newsroom, @post), alert: "Media not found" }
        end
      end

      def destroy
        @post.update!(featured_content_media: nil)
        redirect_to edit_newsrooms_post_path(@newsroom, @post), notice: "Featured media cleared"
      end
    end
  end
end
