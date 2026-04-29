module Newsrooms
  module Posts
    class ImagesController < Newsrooms::BaseController
      include PostBundleCreation

      permit roles: [:author, :editor, :admin]
      before_action :set_post

      def create
        concept = params[:concept].to_s.strip
        if concept.blank?
          return render json: { error: "No concept provided" }, status: :unprocessable_entity
        end

        bundle = @post.content_bundle || create_bundle_for_post(@post)

        source = ContentSource.create!(
          newsroom: @post.newsroom,
          source_type: :ai_generated_image,
          source_url: "ai-image://#{SecureRandom.uuid}",
          title: "AI generated: #{@post.title.to_s.truncate(80)}",
          crawl_status: :crawl_complete,
          metadata: {
            "concept" => concept,
            "model" => "dall-e-3",
            "post_id" => @post.id
          }
        )

        bundle.content_bundle_items.create!(
          content_source: source,
          role: :ai_generated_image,
          position: bundle.content_bundle_items.maximum(:position).to_i + 1
        )

        media = source.content_media.create!(
          media_type: :photo,
          processing_status: :downloading,
          metadata: { "source" => "ai_generated", "concept" => concept.truncate(500) }
        )

        caption_cache_key = "ai_caption:#{@post.id}:#{SecureRandom.hex(8)}"
        GenerateCaptionJob.perform_later(@post.id, media.id, caption_cache_key, section_text: params[:section_text].presence)
        GenerateImageJob.perform_later(media.id, concept)

        render json: { media_id: media.id, caption_cache_key: caption_cache_key }
      rescue ActiveRecord::RecordInvalid, ActiveRecord::RecordNotFound => e
        Rails.logger.error("[generate_image] #{e.class}: #{e.message}")
        render json: { error: e.message }, status: :unprocessable_entity
      end
    end
  end
end
