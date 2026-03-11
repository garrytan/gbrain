class Admin::BlockedAccountsController < Admin::BaseController
  def index
    scope = BlockedAccount.all

    # Search
    if params[:q].present?
      q = "%#{params[:q].downcase}%"
      scope = scope.where("LOWER(username) LIKE ? OR LOWER(display_name) LIKE ?", q, q)
    end

    # Filters
    scope = scope.where(hydration_status: params[:status]) if params[:status].present?
    scope = scope.tagged(params[:tag]) if params[:tag].present?
    case params[:source]
    when "blocked" then scope = scope.blocked_by_garrytan
    when "muted" then scope = scope.muted_by_garrytan
    when "both" then scope = scope.blocked_by_garrytan.muted_by_garrytan
    end

    # Sort by followers desc
    scope = scope.order(Arel.sql("(public_metrics->>'followers_count')::int DESC NULLS LAST"))

    @pagy, @blocked_accounts = pagy(scope, limit: 50)

    # Stats
    @total = BlockedAccount.count
    @enriched_count = BlockedAccount.enriched.count
    @classified_count = BlockedAccount.classified.count
    @unclassified_count = BlockedAccount.unclassified.count
    @blocked_count = BlockedAccount.blocked_by_garrytan.count
    @muted_count = BlockedAccount.muted_by_garrytan.count
    @match_count = BlockListMatch.distinct.count(:blocked_account_id)
    @member_match_count = BlockListMatch.distinct.count(:user_id)

    # Tag breakdown
    @tag_counts = tag_breakdown

    # Sync health
    @last_sync = CronLog.last_run("blocklist-sync-daily")

    # Pipeline progress for Stimulus controller initial state
    @pipeline_status_json = pipeline_status_data.to_json
  end

  def show
    @blocked_account = BlockedAccount.find(params[:id])
    @member_matches = BlockListMatch.where(blocked_account_id: @blocked_account.id)
      .includes(user: :membership).order(confidence: :asc)
  end

  def update
    @blocked_account = BlockedAccount.find(params[:id])

    attrs = {}
    attrs[:notes] = params[:blocked_account][:notes] if params[:blocked_account][:notes]

    if params[:blocked_account][:tags].present?
      tags = Array(params[:blocked_account][:tags]).reject(&:blank?)
      if tags.any?
        attrs[:tags] = tags
        attrs[:tag_source] = "admin"
        attrs[:classified_at] = Time.current
      end
    end

    if @blocked_account.update(attrs)
      redirect_to admin_blocked_account_path(@blocked_account), notice: "Updated."
    else
      redirect_to admin_blocked_account_path(@blocked_account), alert: @blocked_account.errors.full_messages.join(", ")
    end
  end

  def sync_and_process
    last_run = CronLog.last_run("blocklist-sync-daily")
    if last_run&.status == "running"
      redirect_to admin_blocked_accounts_path, notice: "Pipeline already running."
      return
    end

    Rails.cache.write(BlocklistSyncJob::PIPELINE_CACHE_KEY,
      { stage: "queued", started_at: Time.current, stage_started_at: Time.current },
      expires_in: 2.hours)

    BlocklistSyncJob.perform_later
    redirect_to admin_blocked_accounts_path
  end

  def pipeline_status
    render json: pipeline_status_data
  end

  private

  def pipeline_status_data
    pipeline = Rails.cache.read(BlocklistSyncJob::PIPELINE_CACHE_KEY) || {}
    enrich = Rails.cache.read("block_list_enrich_progress")
    classify = Rails.cache.read("block_list_classify_progress")

    {
      stage: pipeline[:stage] || "idle",
      started_at: pipeline[:started_at]&.iso8601,
      stage_started_at: pipeline[:stage_started_at]&.iso8601,
      blocks_fetched: pipeline[:blocks_fetched] || 0,
      mutes_fetched: pipeline[:mutes_fetched] || 0,
      enriched: enrich&.dig(:enriched) || 0,
      enrich_total: enrich&.dig(:total) || 0,
      classified: classify&.dig(:classified) || 0,
      classify_total: classify&.dig(:total) || 0,
      scanned: pipeline[:scanned] || 0,
      scan_total: pipeline[:scan_total] || 0,
      completed_at: pipeline[:completed_at]&.iso8601,
      error: pipeline[:error]
    }
  end

  def tag_breakdown
    # Unnest tags JSONB array and count per tag
    result = BlockedAccount.connection.execute(<<~SQL)
      SELECT tag, COUNT(*) as cnt
      FROM blocked_accounts, jsonb_array_elements_text(tags) AS tag
      GROUP BY tag
      ORDER BY cnt DESC
    SQL
    result.to_a.to_h { |row| [row["tag"], row["cnt"].to_i] }
  end
end
