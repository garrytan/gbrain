module Newsrooms
  module Posts
    class SourceSearchesController < Newsrooms::BaseController
      permit roles: [:author, :editor, :admin]
      before_action :set_post

      def create
        search_id = SecureRandom.uuid
        query = params[:query].presence || @post.title

        PostSourceSearchJob.perform_later(@post.id, query, search_id)

        render json: { search_id: search_id, status: "searching" }
      end

      def show
        search_id = params[:id]
        cache_key = PostSourceSearchJob.cache_key(@post.id, search_id)
        cached = Rails.cache.read(cache_key)

        if cached
          render json: cached
        else
          render json: { status: "not_found" }
        end
      end
    end
  end
end
