# frozen_string_literal: true

module Newsrooms
  class ChannelsController < Newsrooms::BaseController
    permit roles: [:admin]

    before_action :set_channel, only: [:show, :edit, :update, :destroy]

    def index
      @channels = @newsroom.channels.real.ordered
    end

    def show
      @posts = @channel.posts
        .where(newsroom: @newsroom)
        .order(created_at: :desc)
    end

    def new
      @channel = @newsroom.channels.build
    end

    def create
      @channel = @newsroom.channels.build(channel_params)

      if @channel.save
        redirect_to newsrooms_channel_path(@newsroom, @channel), notice: "Channel created"
      else
        render :new, status: :unprocessable_entity
      end
    end

    def edit
    end

    def update
      if @channel.update(channel_params)
        redirect_to newsrooms_channel_path(@newsroom, @channel), notice: "Channel updated"
      else
        render :edit, status: :unprocessable_entity
      end
    end

    def destroy
      @channel.destroy
      redirect_to newsrooms_channels_path(@newsroom), notice: "#{@channel.display_name} deleted"
    end

    private

    def set_channel
      @channel = @newsroom.channels.real.find(params[:id])
    end

    def channel_params
      params.require(:channel).permit(:display_name, :name, :channel_type, :description, :is_active, :position)
    end
  end
end
