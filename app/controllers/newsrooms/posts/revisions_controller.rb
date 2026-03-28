module Newsrooms
  module Posts
    class RevisionsController < Newsrooms::BaseController
      permit roles: [:editor, :admin]
      before_action :set_post

      def update
        @post.update!(user_prompt: params[:user_prompt].to_s)

        redirect_back fallback_location: edit_newsrooms_post_path(@newsroom, @post, revise_open: 1), notice: "Saved."
      end
    end
  end
end
