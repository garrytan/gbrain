module Admin
  class StoryFinderController < Admin::BaseController
    def index
      @source = params[:source].in?(%w[news meetings]) ? params[:source] : "news"

      if @source == "meetings"
        load_meeting_scans
      else
        load_news_scans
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

    private

    def load_news_scans
      @recent_scans = NewsScan.complete.news_sourced.recent.limit(10)
      @selected_scan = if params[:scan_id].present?
        @recent_scans.find { |s| s.id == params[:scan_id].to_i } || @recent_scans.first
      else
        @recent_scans.first
      end
      @active_scan = NewsScan.active.first

      # Day-grouped pills: deduplicate scans to one pill per day (latest scan wins).
      @scan_day_groups = @recent_scans
        .group_by { |s| s.created_at.in_time_zone(Time.zone).to_date }
        .map { |date, scans| [date, scans.first] }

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

      # For "New / Developing" badges — compare against previous DAY's latest scan.
      if @selected_scan
        selected_date = @selected_scan.created_at.in_time_zone(Time.zone).to_date
        @previous_scan = NewsScan.complete.news_sourced
          .where(created_at: ...selected_date.in_time_zone(Time.zone).beginning_of_day)
          .recent.first
        @previous_article_id_sets = if @previous_scan
          @previous_scan.news_scan_clusters.visible.pluck(:article_ids)
        else
          []
        end
      end
    end

    def load_meeting_scans
      @meeting_scans = NewsScan.complete.meeting_sourced
        .includes(meeting: :office)
        .recent.limit(40)

      @selected_scan = if params[:scan_id].present?
        @meeting_scans.find { |s| s.id == params[:scan_id].to_i } || @meeting_scans.first
      else
        @meeting_scans.first
      end

      if @selected_scan
        @clusters = @selected_scan.news_scan_clusters.by_score.includes(news_scan: :meeting)
      else
        @clusters = NewsScanCluster.none
      end
    end
  end
end
