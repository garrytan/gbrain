module Admin
  class ChannelsController < Admin::BaseController
    before_action :set_channel, only: [:show, :edit, :update, :destroy, :regenerate_summary]

    def index
      @channels = Channel.real
        .left_joins(:posts)
        .group("channels.id")
        .select("channels.*, COUNT(posts.id) as posts_count")
        .order("COUNT(posts.id) DESC, channels.display_name ASC")
    end

    def show
      redirect_to edit_admin_channel_path(@channel)
    end

    def edit
    end

    def update
      if @channel.update(channel_params)
        redirect_back fallback_location: admin_channels_path, notice: "Channel updated."
      else
        render :edit, status: :unprocessable_entity
      end
    end

    def regenerate_summary
      ChannelSummaryJob.perform_later(@channel.id)
      redirect_back fallback_location: edit_admin_channel_path(@channel), notice: "Summary generation queued."
    end

    private

    def set_channel
      @channel = Channel.find(params[:id])
    end

    def channel_params
      params.require(:channel).permit(:display_name, :description, :summary, :is_active, :position, keywords: [])
    end
  end
end
