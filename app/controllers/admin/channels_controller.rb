module Admin
  class ChannelsController < Admin::BaseController
    before_action :set_channel, only: [:show, :edit, :update, :regenerate_summary, :scan_now]

    def index
      @channels = Channel.real
        .left_joins(:posts)
        .group("channels.id")
        .select("channels.*, COUNT(posts.id) as posts_count")
        .order("COUNT(posts.id) DESC, channels.display_name ASC")
    end

    def show
      @recent_scans = NewsScan.complete.recent.limit(10)
      @latest_scan = @recent_scans.first

      # Load clusters and unclustered articles for this channel from the latest scan
      if @latest_scan
        @clusters = @latest_scan.news_scan_clusters
          .for_channel(@channel)
          .by_score
          .includes(:news_scan)
        @unclustered_articles = @latest_scan.news_scan_articles
          .for_channel(@channel)
          .where.not(id: @clusters.flat_map(&:article_ids))
          .order(published_date: :desc)
      else
        @clusters = NewsScanCluster.none
        @unclustered_articles = NewsScanArticle.none
      end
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

    def scan_now
      NewsScanService.new(verbose: true).run_for_channel!(@channel)
      redirect_to admin_channel_path(@channel), notice: "Scan complete for #{@channel.display_name}."
    rescue => e
      redirect_to admin_channel_path(@channel), alert: "Scan failed: #{e.message}"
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
