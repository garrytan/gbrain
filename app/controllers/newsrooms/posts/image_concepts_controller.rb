module Newsrooms
  module Posts
    class ImageConceptsController < Newsrooms::BaseController
      permit roles: [:author, :editor, :admin]
      before_action :set_post

      def create
        text = @post.body.presence || @post.content&.to_plain_text
        if text.blank?
          return render json: { error: "Post has no content to generate concepts from" }, status: :unprocessable_entity
        end

        cache_key = "ai_concepts:#{@post.id}:#{SecureRandom.hex(8)}"
        section_text = params[:section_text].presence
        GenerateConceptsJob.perform_later(@post.id, cache_key, section_text: section_text)

        render json: { cache_key: cache_key }
      end

      def show
        cache_key = params[:id]
        cached = Rails.cache.read(cache_key)

        if cached.nil?
          render json: { status: "pending" }
        else
          render json: cached
        end
      end
    end
  end
end
