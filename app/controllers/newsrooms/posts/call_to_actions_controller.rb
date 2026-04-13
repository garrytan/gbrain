# frozen_string_literal: true

module Newsrooms
  module Posts
    class CallToActionsController < Newsrooms::BaseController
      permit roles: [:editor, :admin]

      before_action :set_post

      def show
        @cta = @post.call_to_action || {}
      end

      def update
        @post.structured_content ||= {}
        @post.structured_content["call_to_action"] = cta_params.to_h.compact_blank
        @post.save!

        redirect_to newsrooms_post_call_to_action_path(@newsroom, @post), notice: "Call to action updated"
      end

      def destroy
        @post.structured_content&.delete("call_to_action")
        @post.save!

        redirect_to newsrooms_post_call_to_action_path(@newsroom, @post), notice: "Call to action removed"
      end

      private

      def cta_params
        params.require(:call_to_action).permit(:type, :text, :url, :deadline)
      end
    end
  end
end
