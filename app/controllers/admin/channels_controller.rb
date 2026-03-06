module Admin
  class ChannelsController < Admin::BaseController
    include GenerationStalenessDetector

    before_action :set_channel, only: [:show, :edit, :update, :regenerate_summary, :summary_status, :scan_now, :scan_status]

    def index
      @channels = Channel.real
        .left_joins(:posts)
        .group("channels.id")
        .select("channels.*, COUNT(posts.id) as posts_count")
        .order("COUNT(posts.id) DESC, channels.display_name ASC")
    end

    def show
      # Scans that have results for this channel (articles or clusters)
      @recent_scans = NewsScan.complete.recent
        .joins(:news_scan_articles)
        .where(news_scan_articles: { channel_id: @channel.id })
        .distinct
        .limit(10)

      # Select a specific scan or default to latest
      @selected_scan = if params[:scan_id].present?
        NewsScan.find_by(id: params[:scan_id]) || @recent_scans.first
      else
        @recent_scans.first
      end

      # Check for in-progress scan for this channel (ignore stale scans > 15 min)
      @active_scan = NewsScan.active.for_channel(@channel).recent.first

      # Load clusters and unclustered articles for this channel from the selected scan
      if @selected_scan
        @clusters = @selected_scan.news_scan_clusters
          .for_channel(@channel)
          .by_score
          .includes(:news_scan)
        @unclustered_articles = @selected_scan.news_scan_articles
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
      @channel.update_columns(summary_generation_status: "generating", summary_generation_started_at: Time.current)
      ChannelSummaryJob.perform_later(@channel.id)
      redirect_back fallback_location: edit_admin_channel_path(@channel), notice: "Summary generation started."
    end

    def summary_status
      clear_stale_generation!(@channel,
        status_field: :summary_generation_status,
        active_values: %w[generating],
        timeout: 5.minutes,
        started_field: :summary_generation_started_at)

      render json: {
        status: @channel.summary_generation_status,
        message: @channel.summary_generation_status == "generating" ? "Generating summary..." : nil
      }
    end

    def scan_now
      scan = NewsScan.create!(channel: @channel)
      NewsScanChannelJob.perform_later(scan.id, @channel.id)
      redirect_to admin_channel_path(@channel), notice: "Scanning #{@channel.display_name}..."
    end

    def scan_status
      scan = NewsScan.active.for_channel(@channel).recent.first

      if scan
        render json: {
          status: scan.status,
          started_at: scan.started_at&.iso8601
        }
      else
        latest = NewsScan.for_channel(@channel).recent.first
        status = latest&.stale? ? "failed" : (latest&.status || "none")
        render json: {
          status: status,
          article_count: latest&.article_count,
          cluster_count: latest&.cluster_count,
          error_message: latest&.stale? ? "Scan timed out" : latest&.error_message
        }
      end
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
