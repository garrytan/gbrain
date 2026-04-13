# frozen_string_literal: true

module Newsrooms
  module Posts
    class ChannelsController < Newsrooms::BaseController
      permit roles: [:editor, :admin]

      before_action :set_post

      def index
        @channels = @post.channels.ordered
        @available = @newsroom.channels.real.ordered.where.not(id: @post.channel_ids)
      end

      def create
        channel = @newsroom.channels.find(params[:channel_id])

        unless @post.channels.include?(channel)
          @post.post_classifications.create!(channel: channel, inherited: false, confidence: 1.0)
        end

        redirect_to newsrooms_post_channels_path(@newsroom, @post)
      end

      def destroy
        classification = @post.post_classifications.find_by!(channel_id: params[:id])
        classification.destroy

        redirect_to newsrooms_post_channels_path(@newsroom, @post)
      end
    end
  end
end
