# Unified view of all email batch runs (digests + event emails + generic
# emails). Read-only index — create/show/actions stay on their respective
# controllers.
#
# Pagination strategy:
#   Single type: standard Pagy on the AR scope
#   All types: SQL UNION for ordering, manual Pagy for pagination, AR hydration
class Admin::EmailRunsController < Admin::BaseController
  def index
    @filter = params[:filter] || "active"
    @type_filter = params[:type] || "all"
    @event_filter = params[:event_id].present? ? Event.find_by(id: params[:event_id]) : nil
    @frequency_filter = params[:frequency].presence

    case @type_filter
    when "digest"
      scope = digest_scope
      scope = scope.where(frequency: @frequency_filter) if @frequency_filter
      @pagy, records = pagy(scope.recent, limit: 20)
      @runs = records.map { |r| Admin::UnifiedRunPresenter.new(r) }
    when "event_email"
      scope = event_scope
      scope = scope.where(event_id: @event_filter.id) if @event_filter
      @pagy, records = pagy(scope.includes(:event).recent, limit: 20)
      @runs = records.map { |r| Admin::UnifiedRunPresenter.new(r) }
    when "generic_email"
      scope = generic_scope
      scope = scope.where(event_id: @event_filter.id) if @event_filter
      @pagy, records = pagy(scope.includes(:event).recent, limit: 20)
      @runs = records.map { |r| Admin::UnifiedRunPresenter.new(r) }
    else
      load_union_runs
    end

    # Data for create modals
    @default_period_end = Time.current
    @default_frequency = "daily"
    @default_period_start = DigestGenerationService.default_period_start(@default_period_end, frequency: @default_frequency)
    @subscriber_counts = compute_subscriber_counts
    @generic_audience_counts = compute_generic_audience_counts
    @events = Event.where("event_date >= ? OR event_date IS NULL", 1.month.ago).order(event_date: :desc)
    @event_invite_list_counts = EventInvitation.where(event_id: @events.map(&:id), status: "awaiting_reply")
      .group(:event_id)
      .count
    @event_actblue_contributor_counts = EventInvitation.where(event_id: @events.map(&:id), status: "confirmed")
      .group(:event_id)
      .count
    # "Not yet RSVPed" shows the base audience minus confirmed attendees.
    # Base = members + non-members (matches the "all" generic audience).
    @event_not_rsvped_counts = @events.map(&:id).index_with do |eid|
      confirmed = @event_actblue_contributor_counts[eid].to_i
      [@generic_audience_counts[:all].to_i - confirmed, 0].max
    end
  end

  private

  def digest_scope
    @filter == "archived" ? DigestRun.deleted : DigestRun.not_deleted
  end

  def event_scope
    @filter == "archived" ? EventEmailRun.deleted : EventEmailRun.not_deleted
  end

  def generic_scope
    # GenericEmailRun has no soft-delete column yet; archive filter is a no-op
    # for generic runs today — future work if they need lifecycle parity.
    GenericEmailRun.all
  end

  # SQL UNION across all three tables for the "All" view.
  # Paginated manually, then hydrated with AR models.
  def load_union_runs
    deleted_clause = @filter == "archived" ? "IS NOT NULL" : "IS NULL"
    event_where = @event_filter ? "AND event_id = #{@event_filter.id.to_i}" : ""
    generic_event_where = @event_filter ? "AND event_id = #{@event_filter.id.to_i}" : ""

    # GenericEmailRun has no deleted_at column; the archive filter only applies
    # to digest and event runs. When viewing archived, we exclude generic runs.
    generic_union_part = if @filter == "archived"
      ""
    else
      <<~SQL
        UNION ALL
        SELECT id, 'generic_email' AS run_type, created_at
        FROM generic_email_runs
        WHERE 1=1 #{generic_event_where}
      SQL
    end

    union_sql = <<~SQL
      SELECT id, 'digest' AS run_type, created_at
      FROM digest_runs
      WHERE deleted_at #{deleted_clause}
      UNION ALL
      SELECT id, 'event_email' AS run_type, created_at
      FROM event_email_runs
      WHERE deleted_at #{deleted_clause} #{event_where}
      #{generic_union_part}
      ORDER BY created_at DESC
    SQL

    # Count for pagination
    total = ActiveRecord::Base.connection.select_value(
      "SELECT COUNT(*) FROM (#{union_sql}) AS combined"
    ).to_i

    page = [params[:page].to_i, 1].max
    per_page = 20

    pagy_options = Pagy.options.merge(count: total, page: page, limit: per_page, request: request)
    pagy_options[:request] = Pagy::Request.new(pagy_options)
    @pagy = Pagy::Offset.new(**pagy_options)

    # Fetch this page's rows
    page_rows = ActiveRecord::Base.connection.select_all(
      "#{union_sql} LIMIT #{@pagy.limit} OFFSET #{@pagy.offset}"
    ).to_a

    # Hydrate with AR models
    digest_ids  = page_rows.select { |r| r["run_type"] == "digest"        }.map { |r| r["id"] }
    event_ids   = page_rows.select { |r| r["run_type"] == "event_email"   }.map { |r| r["id"] }
    generic_ids = page_rows.select { |r| r["run_type"] == "generic_email" }.map { |r| r["id"] }

    digests_by_id  = digest_ids.any?  ? DigestRun.where(id: digest_ids).index_by(&:id) : {}
    events_by_id   = event_ids.any?   ? EventEmailRun.where(id: event_ids).includes(:event).index_by(&:id) : {}
    generics_by_id = generic_ids.any? ? GenericEmailRun.where(id: generic_ids).includes(:event).index_by(&:id) : {}

    # Preserve UNION ordering
    @runs = page_rows.filter_map do |row|
      ar_record = case row["run_type"]
      when "digest"        then digests_by_id[row["id"]]
      when "event_email"   then events_by_id[row["id"]]
      when "generic_email" then generics_by_id[row["id"]]
      end
      Admin::UnifiedRunPresenter.new(ar_record) if ar_record
    end
  end

  def compute_subscriber_counts
    base = User.real.not_blocked.where.not(email_address: [nil, ""])
      .joins(:membership).where.not(memberships: { status: "rejected" })
    {
      daily: base.where(email_frequency: "daily").distinct.count,
      # TODO: revert to weekly-only when we relaunch daily digests
      weekly: base.where(email_frequency: %w[daily weekly]).distinct.count
    }
  end

  def compute_generic_audience_counts
    {
      members_only: count_generic_audience(["member"]),
      non_members_only: count_generic_audience(["non_member"]),
      all: count_generic_audience(%w[member non_member])
    }
  rescue StandardError
    { members_only: 0, non_members_only: 0, all: 0 }
  end

  def count_generic_audience(statuses)
    fake = GenericEmailRun.new(
      audience_filter: { "membership_status" => statuses, "exclude_press" => true, "exclude_unsubscribed" => true }
    )
    EmailRunRecipientResolver.new(fake).users.count
  end
end
