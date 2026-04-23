class Admin::BackgroundRunsController < Admin::BaseController
  RUN_SOURCES = {
    "processing" => { model: ProcessingRun, includes: [:x_post, :post, :user], time_col: :started_at },
    "digest" => { model: DigestRun, includes: [:writing_voice], time_col: :created_at },
    "generic_email" => { model: GenericEmailRun, includes: [:event], time_col: :created_at },
    "enrichment" => { model: EnrichmentRun, includes: [:election], time_col: :created_at },
    "crawl" => { model: CrawlRun, includes: [:publication], time_col: :created_at },
    "voice_lab" => { model: VoiceLabRun, includes: [:writing_voice, :user], time_col: :created_at }
  }.freeze

  # Loads up to 3K records into Ruby (6 sources × 500 limit) for cross-model
  # sorting and filtering. Acceptable at current volumes; revisit with a UNION
  # query if run counts grow significantly.
  def index
    since = time_range_since
    sources = params[:type].present? ? RUN_SOURCES.slice(params[:type]) : RUN_SOURCES

    all_runs = sources.flat_map { |_, cfg| query_runs(cfg, since) }
                      .filter_map { |r| Admin::BackgroundRunPresenter.wrap(r) }

    all_runs.select! { |r| r.status_category == params[:status].to_sym } if params[:status].present?

    all_runs.sort_by! { |r| r.started_at || Time.at(0) }.reverse!

    @total_count = all_runs.size
    @active_count = all_runs.count(&:active?)
    @failed_count = all_runs.count { |r| r.status_category == :failed }
    @completed_count = all_runs.count { |r| r.status_category == :completed }

    @page = (params[:page] || 1).to_i
    @per_page = 50
    @total_pages = (@total_count.to_f / @per_page).ceil
    @page = @page.clamp(1, [@total_pages, 1].max)
    offset = (@page - 1) * @per_page
    @runs = all_runs[offset, @per_page] || []
  end

  private

  def query_runs(cfg, since)
    table = cfg[:model].arel_table
    cfg[:model]
      .includes(*cfg[:includes])
      .where(table[cfg[:time_col]].gt(since))
      .order(cfg[:time_col] => :desc)
      .limit(500)
  rescue => e
    Rails.logger.error("[BackgroundRuns] Failed to query #{cfg[:model]}: #{e.message}")
    raise unless Rails.env.production?
    []
  end

  def time_range_since
    case params[:range]
    when "1h" then 1.hour.ago
    when "7d" then 7.days.ago
    when "30d" then 30.days.ago
    else 24.hours.ago
    end
  end
end
