module Newsrooms
  module Posts
    class ReviewLinksController < Newsrooms::BaseController
      permit roles: [:author, :editor, :admin]
      before_action :set_post

      def create
        unless @post.draft?
          render json: { error: "Only draft posts can have review links" }, status: :unprocessable_entity
          return
        end

        token = Post.generate_review_token(post_id: @post.id)
        Rails.logger.info "[DraftReview] Review link generated post=#{@post.id} by=#{current_user.id}"
        render json: { url: review_url(token) }
      end
    end
  end
end
