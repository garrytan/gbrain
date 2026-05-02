module Newsrooms
  module Posts
    class FeaturedMediaController < Newsrooms::BaseController
      include PostEditorShell

      permit roles: [:editor, :admin]

      def show
        bundle = @post.content_bundle
        @available_media = if bundle
          ContentMedia.joins(:content_source)
            .where(content_sources: { id: bundle.content_source_ids })
            .where(media_type: [:photo, :video])
            .includes(:thumbnail)
            .order(:id)
            .select(&:displayable_as_image?)
        else
          []
        end
      end

      def update
        bundle = @post.content_bundle
        raise ActiveRecord::RecordNotFound, "No bundle" unless bundle

        media = nil
        if params[:media_id].present?
          media = ContentMedia.joins(:content_source)
            .where(content_sources: { id: bundle.content_source_ids })
            .find(params[:media_id])

          unless media.displayable_as_image?
            respond_to do |format|
              format.json { render json: { error: "Media is not displayable as image" }, status: :unprocessable_entity }
              format.html { redirect_to newsrooms_post_featured_media_path(@newsroom, @post), alert: "Media is not displayable as image" }
            end
            return
          end
        end

        media_changed = media && media.id != @post.featured_content_media_id

        if media
          @post.featured_content_media = media
          @post.structured_content ||= {}
          @post.structured_content["featured_media_id"] = media.id
        end

        if params[:post].is_a?(ActionController::Parameters)
          @post.assign_attributes(params[:post].permit(:image_caption, :featured_image_source_url, :lock_version))
        end

        @post.save!

        caption_cache_key = nil
        if media_changed
          caption_cache_key = "ai_caption:#{@post.id}:#{SecureRandom.hex(8)}"
          GenerateCaptionJob.perform_later(@post.id, media.id, caption_cache_key)
        end

        respond_to do |format|
          format.json { render json: { success: true, media_id: media&.id, caption_cache_key: caption_cache_key } }
          format.html { redirect_to newsrooms_post_featured_media_path(@newsroom, @post), notice: "Featured image saved" }
        end
      rescue ActiveRecord::RecordNotFound
        respond_to do |format|
          format.json { render json: { error: "Media not found" }, status: :not_found }
          format.html { redirect_to newsrooms_post_featured_media_path(@newsroom, @post), alert: "Media not found" }
        end
      rescue ActiveRecord::StaleObjectError
        # Optimistic locking: another editor saved between this user's GET and POST.
        respond_to do |format|
          format.json { render json: { error: "Stale" }, status: :conflict }
          format.html {
            redirect_to newsrooms_post_featured_media_path(@newsroom, @post),
              alert: "Someone else updated this post while you were editing. Reloaded."
          }
        end
      end

      def destroy
        @post.update!(featured_content_media: nil)
        redirect_to newsrooms_post_featured_media_path(@newsroom, @post), notice: "Featured image cleared"
      end
    end
  end
end
