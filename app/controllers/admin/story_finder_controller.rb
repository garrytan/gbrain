module Admin
  class StoryFinderController < Admin::BaseController
    def index
      # Only cron scans (channel_id: nil) — they search ALL channels.
      # Per-channel admin scans stay on their respective channel pages.
      @recent_scans = NewsScan.complete.where(channel_id: nil).recent.limit(10)
      @selected_scan = if params[:scan_id].present?
        NewsScan.find_by(id: params[:scan_id]) || @recent_scans.first
      else
        @recent_scans.first
      end
      @active_scan = NewsScan.active.first

      if @selected_scan
        clusters_scope = @selected_scan.news_scan_clusters.by_score.includes(:channel)
        if (channel = Channel.find_by(id: params[:channel_id]))
          clusters_scope = clusters_scope.for_channel(channel)
        end
        @clusters = clusters_scope
      else
        @clusters = NewsScanCluster.none
      end

      @channels = Channel.active.real.ordered

      # For "New / Developing" badges — compare against previous scan's clusters
      if @selected_scan
        @previous_scan = NewsScan.complete.where(channel_id: nil)
          .where("id < ?", @selected_scan.id).recent.first
        @previous_article_id_sets = if @previous_scan
          @previous_scan.news_scan_clusters.visible.pluck(:article_ids)
        else
          []
        end
      end
    end

    def scan_all
      if NewsScan.active.any?
        redirect_to admin_story_finder_path, alert: "A scan is already in progress."
        return
      end
      NewsScanJob.perform_later(send_digest: false)
      redirect_to admin_story_finder_path, notice: "Scanning all channels..."
    end

    def scan_status
      active = NewsScan.active.count
      if active > 0
        render json: { status: "scanning", active_count: active }
      else
        render json: { status: "complete" }
      end
    end
  end
end
