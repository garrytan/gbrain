module Newsrooms
  module Posts
    class CaptionsController < Newsrooms::BaseController
      permit roles: [:author, :editor, :admin]
      before_action :set_post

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
